import type { AsyncTaskChanges } from "../async-tasks.js";
import type { RecordedUpdate } from "./history-tail.js";

/**
 * What the replay keeps of a tool use for a later task notification: its
 * name, the session that shows it, and of a Bash call only the command.
 */
export type ReplayToolUse = { name: string; input: unknown; sessionId: string };

/** A child entry of the replay (the `replayChildren` of `replaySessionHistory`). */
type ChildEntry = Record<string, unknown>;

/**
 * The kept replay of the history of one subagent launch: the updates of the
 * child and of the children that it launched, and what the replay state got
 * from them.
 */
type ReplayBlock = {
  agentId: string;
  /** The stamp of each transcript that the block replays: the child and each child that it launched. */
  transcripts: Map<string, string>;
  /** The agent id that the subagent metadata gave each launch of the block, or undefined. */
  launches: Map<string, string | undefined>;
  /** The fields of the child entry of the launch that the block reads, at its start (see {@link entryKey}). */
  entry: string;
  updates: RecordedUpdate[];
  /**
   * The child entries that the block added, in their order, with all their
   * fields (true), and the entries that it changed, with the changed fields (false).
   */
  children: [string, ChildEntry, boolean][];
  toolUses: [string, ReplayToolUse][];
  terminalStates: [string, string][];
  backgroundLaunches: string[];
  /** What the block gave the background tasks of the replay. */
  asyncTasks: AsyncTaskChanges;
};

/**
 * The replayed subagent histories of the last tail replay of one session, by
 * launch id. The next replay sends the kept updates of each child whose
 * transcripts did not change, and parses and converts only the others (see
 * {@link ReplaySplice}). It keeps the blocks of the last replay only.
 */
export class ReplayBlocks {
  private readonly blocks = new Map<string, ReplayBlock>();
  private readonly used = new Set<string>();
  /** The counts of the last replay: kept blocks that it sent, and blocks that it replayed and kept. */
  reused = 0;
  replayed = 0;

  /**
   * @param sharedTasks the ids and tool call ids of the background tasks that
   * a part of the replay outside their block reads. A block that creates one
   * of them is not kept.
   */
  constructor(readonly sharedTasks: ReadonlySet<string> = new Set()) {}

  get(launchId: string): ReplayBlock | undefined {
    return this.blocks.get(launchId);
  }

  set(launchId: string, block: ReplayBlock): void {
    this.blocks.set(launchId, block);
    this.used.add(launchId);
    this.replayed++;
  }

  /** Marks the block of `launchId` and the blocks of the launches in it as used by this replay. */
  use(launchId: string, block: ReplayBlock): void {
    this.used.add(launchId);
    for (const nested of block.launches.keys()) this.used.add(nested);
    this.reused++;
  }

  /** Drops the blocks that the replay that ended did not use, and starts new counts. */
  endReplay(): void {
    for (const launchId of this.blocks.keys()) {
      if (!this.used.has(launchId)) this.blocks.delete(launchId);
    }
    this.used.clear();
  }

  /** Starts the counts of a replay. */
  beginReplay(): void {
    this.used.clear();
    this.reused = 0;
    this.replayed = 0;
  }
}

/** The part of a detached {@link HistoryRecorder} that a {@link ReplaySplice} uses. */
export interface SplicedSink {
  /** The count of the body updates so far, and of the records without a `uuid`. */
  spliceMark(): { body: number; anonymous: number };
  /** The body updates from the index `body` on. */
  recordedSince(body: number): RecordedUpdate[];
  /** Adds `updates`, kept from an earlier replay, to the body. */
  appendRecorded(updates: readonly RecordedUpdate[]): void;
}

/** The replay state that a {@link ReplaySplice} reads and changes. */
export type ReplaySpliceState = {
  sink: SplicedSink;
  /** The stamp of the transcript of each agent (see `StoredSubagents.stamps`). */
  stamps: Map<string, string | undefined>;
  /** The agent id that the subagent metadata gives the launch `launchId`. */
  agentIdOf(launchId: string): string | undefined;
  children: Map<string, ChildEntry>;
  terminalStates: Map<string, string>;
  backgroundLaunches: Set<string>;
  toolUses: Map<string, ReplayToolUse>;
  /** The agents whose transcripts the replay sent. */
  replayed: Set<string>;
  /** The children whose checklist went out (see `SubagentChecklists`). */
  checklists?: Set<string>;
  /** The background tasks of the replay (see `AsyncTaskRuntime`). */
  asyncTasks: {
    beginChanges(): AsyncTaskChanges;
    endChanges(changes: AsyncTaskChanges): void;
    restoreChanges(changes: AsyncTaskChanges): void;
  };
};

/** A block that the replay records now. */
type Frame = {
  launchId: string;
  agentId: string;
  body: number;
  anonymous: number;
  asyncTasks: AsyncTaskChanges;
  checklists: string;
  /** A copy of each child entry at the start. */
  children: Map<string, ChildEntry>;
  entry: string;
  transcripts: Map<string, string | undefined>;
  launches: Map<string, string | undefined>;
  toolUses: [string, ReplayToolUse][];
  /** The ids of {@link toolUses}. */
  toolUseIds: Set<string>;
  terminalStates: [string, string][];
  backgroundLaunches: string[];
  /** Whether the updates of the block can depend on the replay state before it. */
  tainted: boolean;
};

/**
 * The splice of kept subagent histories into one tail replay. The replay
 * sends the history of a child inline at its launch, as a load does. A
 * child history depends only on its own transcripts, the transcripts of the
 * children that it launched, and the child entry of its launch. So when
 * these did not change, the replay sends the kept updates of the child and
 * applies what the child history gave the replay state, without a parse.
 *
 * A block that reads or changes other replay state is not kept, and the
 * blocks around it are not kept either. These are a task tool call (the
 * task list of the whole session), a task notification of a tool use outside
 * the block, a read of a background task that the block did not create, a
 * change of the shown subagent checklists, a record with no `uuid` or no
 * parent tool use, and a launch of an agent that the replay sent before. A
 * background task that a kept block created stays out of the replay state.
 * When a later record reads it, the replay goes again without kept blocks
 * (see `ReusedTaskConflict`).
 */
export class ReplaySplice {
  private readonly frames: Frame[] = [];

  constructor(
    private readonly blocks: ReplayBlocks,
    private readonly state: ReplaySpliceState,
  ) {}

  /** Tells that a launch of a block has the agent id `agentId` from the subagent metadata. */
  launch(launchId: string, agentId: string | undefined): void {
    for (const frame of this.frames) frame.launches.set(launchId, agentId);
  }

  /** Tells that a block made the tool use `id`. */
  toolUse(id: string, name: string, input: unknown, sessionId: string): void {
    if (this.frames.length === 0) return;
    const command =
      name === "Bash" && typeof input === "object" && input !== null && "command" in input
        ? { command: input.command }
        : undefined;
    const toolUse: ReplayToolUse = { name, input: command, sessionId };
    for (const frame of this.frames) {
      frame.toolUses.push([id, toolUse]);
      frame.toolUseIds.add(id);
    }
  }

  /** Tells that a block reads the tool use `id`, such as for a task notification. */
  readsToolUse(id: string): void {
    for (const frame of this.frames) if (!frame.toolUseIds.has(id)) frame.tainted = true;
  }

  /** Tells that a block set the terminal state of the launch `id` from its tool result. */
  terminalState(id: string, state: string): void {
    for (const frame of this.frames) frame.terminalStates.push([id, state]);
  }

  /** Tells that a block found the background launch `id`. */
  backgroundLaunch(id: string): void {
    for (const frame of this.frames) frame.backgroundLaunches.push(id);
  }

  /** Keeps none of the blocks that the replay records now. */
  taint(): void {
    for (const frame of this.frames) frame.tainted = true;
  }

  /**
   * Sends the kept block of the launch `launchId` of the agent `agentId`,
   * and gives the replay state what the block gave it. False when no block
   * is kept, or a transcript or an input of the block changed.
   */
  reuse(launchId: string, agentId: string): boolean {
    const block = this.blocks.get(launchId);
    const { children } = this.state;
    if (!block || block.agentId !== agentId) return false;
    for (const [id, stamp] of block.transcripts) {
      if (this.state.stamps.get(id) !== stamp || this.state.replayed.has(id)) return false;
    }
    for (const [id, agent] of block.launches) {
      if (this.state.agentIdOf(id) !== agent) return false;
    }
    if (entryKey(children.get(launchId)) !== block.entry) return false;
    for (const [id, , added] of block.children) {
      if (children.has(id) === added) return false;
    }
    for (const id of block.transcripts.keys()) this.state.replayed.add(id);
    for (const [id, entry, added] of block.children) {
      if (added) children.set(id, { ...entry });
      else Object.assign(children.get(id)!, entry);
    }
    for (const [id, toolUse] of block.toolUses) this.state.toolUses.set(id, toolUse);
    for (const [id, state] of block.terminalStates) this.state.terminalStates.set(id, state);
    for (const id of block.backgroundLaunches) this.state.backgroundLaunches.add(id);
    this.state.asyncTasks.restoreChanges(block.asyncTasks);
    for (const frame of this.frames) {
      for (const [id, stamp] of block.transcripts) frame.transcripts.set(id, stamp);
      for (const [id, agent] of block.launches) frame.launches.set(id, agent);
      frame.toolUses.push(...block.toolUses);
      for (const [id] of block.toolUses) frame.toolUseIds.add(id);
      frame.terminalStates.push(...block.terminalStates);
      frame.backgroundLaunches.push(...block.backgroundLaunches);
    }
    this.state.sink.appendRecorded(block.updates);
    this.blocks.use(launchId, block);
    return true;
  }

  /** Starts the block of the launch `launchId`, whose child is the agent `agentId`. */
  open(launchId: string, agentId: string): Frame {
    const stamp = this.state.stamps.get(agentId);
    const mark = this.state.sink.spliceMark();
    const children = new Map<string, ChildEntry>();
    for (const [id, entry] of this.state.children) children.set(id, { ...entry });
    const frame: Frame = {
      launchId,
      agentId,
      body: mark.body,
      anonymous: mark.anonymous,
      asyncTasks: this.state.asyncTasks.beginChanges(),
      checklists: checklistsKey(this.state.checklists),
      children,
      entry: entryKey(this.state.children.get(launchId)),
      transcripts: new Map(),
      launches: new Map(),
      toolUses: [],
      toolUseIds: new Set(),
      terminalStates: [],
      backgroundLaunches: [],
      tainted: false,
    };
    this.frames.push(frame);
    for (const open of this.frames) open.transcripts.set(agentId, stamp);
    if (stamp === undefined) this.taint();
    return frame;
  }

  /** Ends the block `frame`, the last one that {@link open} started, and keeps it when it can. */
  close(frame: Frame): void {
    this.frames.pop();
    this.state.asyncTasks.endChanges(frame.asyncTasks);
    const mark = this.state.sink.spliceMark();
    if (
      frame.tainted ||
      mark.anonymous !== frame.anonymous ||
      checklistsKey(this.state.checklists) !== frame.checklists ||
      frame.asyncTasks.external ||
      [...frame.asyncTasks.created].some(
        ([id, toolCallId]) =>
          this.blocks.sharedTasks.has(id) ||
          (toolCallId !== undefined && this.blocks.sharedTasks.has(toolCallId)),
      )
    ) {
      return;
    }
    const children: [string, ChildEntry, boolean][] = [];
    for (const [id, entry] of this.state.children) {
      const before = frame.children.get(id);
      if (!before) {
        children.push([id, { ...entry }, true]);
        continue;
      }
      const changed: ChildEntry = {};
      let any = false;
      for (const key of new Set([...Object.keys(before), ...Object.keys(entry)])) {
        if (before[key] === entry[key]) continue;
        changed[key] = entry[key];
        any = true;
      }
      if (any) children.push([id, changed, false]);
    }
    const transcripts = new Map<string, string>();
    for (const [id, stamp] of frame.transcripts) {
      if (stamp === undefined) return;
      transcripts.set(id, stamp);
    }
    this.blocks.set(frame.launchId, {
      agentId: frame.agentId,
      transcripts,
      launches: frame.launches,
      entry: frame.entry,
      updates: this.state.sink.recordedSince(frame.body),
      children,
      toolUses: frame.toolUses,
      terminalStates: frame.terminalStates,
      backgroundLaunches: frame.backgroundLaunches,
      asyncTasks: frame.asyncTasks,
    });
  }
}

/** The children whose checklist went out, as one text. */
function checklistsKey(checklists: Set<string> | undefined): string {
  return checklists ? [...checklists].join("\n") : "";
}

/** The fields of the child entry of a launch that its block reads. */
function entryKey(entry: ChildEntry | undefined): string {
  if (!entry) return "";
  return JSON.stringify([
    entry.sessionId,
    entry.parentToolUseId,
    entry.name,
    entry.task,
    entry.reconstructable,
    entry.announced,
    entry.model,
    entry.responseModel,
  ]);
}
