/**
 * The status read of a session's subagents: `_session/read` with
 * `filters.subagents: "status"`.
 *
 * The replay renders the root transcript and announces each child from its
 * metadata file, as the full replay does, but reads no child transcript. Of
 * each child it reads the file status and the end of the transcript, from
 * the last 64 KB (see `readTail`), for the model, the time of the last record
 * and whether the last turn ended.
 * A child whose metadata file names a parent (`parentAgentId`) is announced
 * under that parent. Its launch call, launch result and task notification are
 * in the parent's transcript, which is searched for the lines that name the
 * launch. Only those lines are parsed, and a later read searches only the
 * bytes appended since (see `readLaunches`).
 *
 * The read reports each announced child once more, in one update outside the
 * cursor (see {@link SubagentStatus.frame}). An append to a child that
 * launched no children changes only that update (see
 * {@link SubagentStatus.afterAppend}).
 */
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { open, type FileHandle } from "node:fs/promises";
import type { SubagentState } from "./acp-subagents.js";
import { HANDBACK_TOOL, type WorkState } from "./native-subagents.js";
import {
  isMissing,
  subagentLaunchIds,
  subagentTranscript,
  withPath,
  type SubagentHistory,
  type SubagentRecord,
} from "./subagent-history.js";
import { replayEndState, type ReplayChild } from "./subagent-replay.js";
import { taskNotificationsOf, type PersistedTaskNotification } from "./task-notifications.js";

/** The bytes read from the end of a child transcript. */
const TAIL = 64 * 1024;

/** What the end of a child transcript says. */
type ChildTail = {
  size: number;
  /** The model of the last assistant record. */
  model?: string;
  /** The `timestamp` of the last record. */
  updatedAt?: string;
  /** Whether the last turn ended: an answer that ends it (see `endsTurn`), or a hand-back that ends the transcript. */
  turnEnded: boolean;
};

/** One child of a status read, as the client gets it. */
export type SubagentStatusEntry = {
  sessionId: string;
  /** The child that launched it; absent for a child of the root. */
  parentSessionId?: string;
  /** A `subagent_state_update` state on v1 AIR clients, a `subagent_update` state otherwise. */
  state: string | WorkState;
  background?: true;
  agentType?: string;
  cwd?: string;
  model?: string;
  updatedAt?: string;
  /** The size of its transcript in bytes; absent when it has none yet. */
  size?: number;
};

/** The launches that a child made, from the lines of its transcript that name them. */
export type NestedLaunches = {
  /**
   * The launch calls and their results, each in a message of its own with
   * only that block. Each has `parent_tool_use_id`: the launch of the child,
   * as the messages of a child transcript have in the full replay.
   */
  messages: SessionMessage[];
  /** The task notifications of these launches. */
  notifications: PersistedTaskNotification[];
};

const NO_LAUNCHES: NestedLaunches = { messages: [], notifications: [] };

/** What a {@link SubagentStatusEntry} comes from, to build it again with new transcript ends. */
type EntrySource = {
  sessionId: string;
  parentSessionId: string | undefined;
  record: SubagentRecord | undefined;
  /** The state, from the child's transcript end when it has no end of its own (see `activity`). */
  state(status: SubagentStatus): SubagentStatusEntry["state"];
};

export class SubagentStatus {
  private readonly tails = new Map<string, ChildTail>();
  /** The launches of each child that launched children, by its agent id. */
  private readonly nested = new Map<string, NestedLaunches>();
  private reported: SubagentStatusEntry[] = [];
  private readonly sources = new WeakMap<SubagentStatusEntry, EntrySource>();
  /** The launches of each agent id that a metadata file names as `parentAgentId`. */
  private readonly launchers = new Map<string, string[]>();

  private constructor(readonly history: SubagentHistory) {
    for (const [launchId, record] of history.agents) {
      if (!record.parentAgentId) continue;
      this.launchers.set(record.parentAgentId, [
        ...(this.launchers.get(record.parentAgentId) ?? []),
        launchId,
      ]);
    }
  }

  /** Reads the transcript ends of the children of `history`, and the launches of nested children. */
  static async read(history: SubagentHistory): Promise<SubagentStatus> {
    const status = new SubagentStatus(history);
    await Promise.all([
      ...[...history.agents.values()].map(async ({ agentId }) => {
        const file = status.file(agentId);
        const tail = file ? await readTail(file) : undefined;
        if (tail) status.tails.set(agentId, tail);
      }),
      ...[...status.launchers].map(async ([agentId, launchIds]) => {
        const file = status.file(agentId);
        if (file) status.nested.set(agentId, await readLaunches(file, launchIds, history));
      }),
    ]);
    return status;
  }

  /** The launches that the child `agentId`, launched by `launchId`, made (see {@link NestedLaunches}). */
  launches(agentId: string, launchId: string): NestedLaunches {
    const nested = this.nested.get(agentId);
    if (!nested) return NO_LAUNCHES;
    return {
      ...nested,
      messages: nested.messages.map((message) => ({ ...message, parent_tool_use_id: launchId })),
    };
  }

  /**
   * The entry of a v1 AIR child (`replaySessionHistory` in the v1 agent): its
   * end, as the full replay's `subagent_state_update` names it, or `running`
   * or `idle` while it has none. Unlike that update, a background launch's
   * result is no end: the launch answers at once. A launch without a metadata
   * file and without an end is `disconnected`, as in that update.
   */
  airEntry(
    launchId: string,
    child: {
      sessionId: string;
      reconstructable: boolean;
      ended?: SubagentState;
      terminalState?: SubagentState;
      notifiedState?: SubagentState;
    },
    parentSessionId: string | undefined,
  ): SubagentStatusEntry {
    const record = this.history.agents.get(launchId);
    const end = child.reconstructable
      ? (child.ended ??
        child.notifiedState ??
        (record?.stoppedByUser ? "cancelled" : undefined) ??
        (record?.background ? undefined : child.terminalState))
      : "disconnected";
    // Without a metadata file there is no transcript to show that the child runs, as in the full replay.
    return this.entry(
      child.sessionId,
      parentSessionId,
      record,
      (status) => end ?? (record ? status.activity(record) : "disconnected"),
    );
  }

  /**
   * The entries of the announced `children` on the subagents RFD form (v1)
   * and on v2: the end of each (see `replayEndState`), or `running` or `idle`
   * while it has none.
   */
  transcriptEntries(children: Iterable<ReplayChild>, rootSessionId: string): SubagentStatusEntry[] {
    return [...children]
      .filter((child) => child.announced)
      .map((child) => {
        const ended =
          child.notified ?? (child.record.stoppedByUser ? "cancelled" : child.launchEnd);
        const end = ended ? replayEndState(child) : undefined;
        return this.entry(
          child.sessionId,
          child.parentSessionId === rootSessionId ? undefined : child.parentSessionId,
          child.record,
          (status) => end ?? { state: status.activity(child.record) },
        );
      });
  }

  /** Takes the entries of the replay's announced children. */
  report(entries: SubagentStatusEntry[]): void {
    this.reported = entries;
  }

  /**
   * The status after appends to the child transcripts `files`, which it
   * reads the ends of again, with the entries of the same replay. Undefined
   * when one of them is not the transcript of a child of `history`, or is
   * the transcript of a child that launched children whose launches changed
   * (see {@link launches}): the replay renders them, so it must render again.
   *
   * The replay depends on the other inputs only: the root transcript, the
   * metadata files and the launches of the children that launched children.
   * The caller checks that the first two are unchanged. The entries then
   * equal those of a new replay.
   */
  async afterAppend(files: string[]): Promise<SubagentStatus | undefined> {
    const agents = new Map(
      [...this.history.agents.values()].flatMap(({ agentId }) => {
        const file = this.file(agentId);
        return file ? [[file, agentId] as const] : [];
      }),
    );
    const changed = files.map((file) => agents.get(file));
    const sources = this.reported.map((entry) => this.sources.get(entry));
    if (
      changed.some((agentId) => agentId === undefined) ||
      sources.some((source) => source === undefined)
    )
      return undefined;
    const status = new SubagentStatus(this.history);
    for (const [agentId, tail] of this.tails) status.tails.set(agentId, tail);
    for (const [agentId, launches] of this.nested) status.nested.set(agentId, launches);
    // The scan continues from the bytes that the replay's scan read (see `readLaunches`).
    for (const agentId of changed as string[]) {
      const launchIds = this.launchers.get(agentId);
      if (!launchIds) continue;
      const launches = await readLaunches(this.file(agentId)!, launchIds, this.history);
      if (JSON.stringify(launches) !== JSON.stringify(this.nested.get(agentId) ?? NO_LAUNCHES))
        return undefined;
    }
    await Promise.all(
      (changed as string[]).map(async (agentId) => {
        const tail = await readTail(this.file(agentId)!);
        if (tail) status.tails.set(agentId, tail);
        else status.tails.delete(agentId);
      }),
    );
    status.report(
      (sources as EntrySource[]).map((source) =>
        status.entry(source.sessionId, source.parentSessionId, source.record, source.state),
      ),
    );
    return status;
  }

  /**
   * The status update of the root session `sessionId`, with the {@link report}ed
   * entries: `_subagent_status` on v2, which accepts custom variants that start
   * with `_`, and `session_info_update` with `_meta.sessionRead.subagents` on v1,
   * whose update variants are closed.
   */
  frame(sessionId: string, protocol: 1 | 2) {
    return {
      sessionId,
      update:
        protocol === 2
          ? { sessionUpdate: "_subagent_status", subagents: this.reported }
          : {
              sessionUpdate: "session_info_update",
              _meta: { sessionRead: { subagents: this.reported } },
            },
    };
  }

  /** `idle` when the child's last turn ended (see `tailOf`). A writer that died stays `running`. */
  private activity(record: SubagentRecord | undefined): "running" | "idle" {
    return record && this.tails.get(record.agentId)?.turnEnded ? "idle" : "running";
  }

  private entry(
    sessionId: string,
    parentSessionId: string | undefined,
    record: SubagentRecord | undefined,
    state: EntrySource["state"],
  ): SubagentStatusEntry {
    const tail = record && this.tails.get(record.agentId);
    const entry: SubagentStatusEntry = {
      sessionId,
      ...(parentSessionId ? { parentSessionId } : {}),
      state: state(this),
      ...(record?.background ? { background: true } : {}),
      ...(record?.agentType ? { agentType: record.agentType } : {}),
      ...(record?.cwd ? { cwd: record.cwd } : {}),
      ...(tail?.model ? { model: tail.model } : {}),
      ...(tail?.updatedAt ? { updatedAt: tail.updatedAt } : {}),
      ...(tail ? { size: tail.size } : {}),
    };
    this.sources.set(entry, { sessionId, parentSessionId, record, state });
    return entry;
  }

  private file(agentId: string): string | undefined {
    return this.history.directory && subagentTranscript(this.history.directory, agentId);
  }
}

/**
 * The end of the transcript `file`, undefined when it is missing. It reads
 * the last {@link TAIL} bytes, and twice as many each time those do not hold
 * the records it needs, up to {@link MAX_TAIL}. Past that it reports what it
 * found: a child without a whole record there is `running`, with no model or
 * time.
 */
async function readTail(file: string): Promise<ChildTail | undefined> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw withPath(error, file);
  }
  try {
    const size = Number((await handle.stat()).size);
    for (let window = TAIL; ; window *= 2) {
      const length = Math.min(size, window, MAX_TAIL);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, size - length);
      const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
      // The first line of a window that starts inside the file is cut.
      if (length < size) lines.shift();
      const tail = tailOf(lines);
      if (tail.done || length === size || length === MAX_TAIL) {
        return {
          size,
          ...(tail.model ? { model: tail.model } : {}),
          ...(tail.updatedAt ? { updatedAt: tail.updatedAt } : {}),
          turnEnded: tail.turnEnded ?? false,
        };
      }
    }
  } finally {
    await handle.close();
  }
}

/** The most bytes that {@link readTail} reads from the end of one transcript. */
const MAX_TAIL = 4 * 1024 * 1024;

type TailRecord = {
  type?: unknown;
  timestamp?: unknown;
  message?: { model?: unknown; stop_reason?: unknown; content?: unknown };
};

const SYNTHETIC_MODEL = "<synthetic>";

/** Stop reasons after which the model continues the same turn. */
const CONTINUING_STOP_REASONS = new Set(["tool_use", "pause_turn"]);

/**
 * Whether the assistant `record` ends its turn: a message that no model wrote,
 * such as an API error, or an answer with any stop reason after which the
 * model does not continue (`end_turn`, `max_tokens`, `refusal`, ...).
 */
function endsTurn(record: TailRecord): boolean {
  if (record.message?.model === SYNTHETIC_MODEL) return true;
  const reason = record.message?.stop_reason;
  return typeof reason === "string" && !CONTINUING_STOP_REASONS.has(reason);
}

/**
 * What the whole `lines` at the end of a transcript say, from the last one
 * back. `done` when they had all of it. The last turn ended with an
 * answer that ends it (see `endsTurn`), or with a successful SubagentHandback call whose result
 * is the last record: the child then waits, as after an answer.
 */
function tailOf(lines: string[]): Omit<ChildTail, "size" | "turnEnded"> & {
  turnEnded?: boolean;
  done: boolean;
} {
  let model: string | undefined;
  let updatedAt: string | undefined;
  let turnEnded: boolean | undefined;
  /** The calls of the results in the last record, while their calls are not found yet. */
  let pending: Set<string> | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const record = parse(lines[i]!) as TailRecord | null;
    if (!record) continue;
    if (typeof record.timestamp === "string") updatedAt ??= record.timestamp;
    const content = Array.isArray(record.message?.content)
      ? (record.message.content as { type?: unknown; id?: unknown; name?: unknown }[])
      : [];
    if (record.type === "assistant") {
      const recordModel = record.message?.model;
      // `<synthetic>` marks a message that no model wrote, such as an API error.
      if (typeof recordModel === "string" && recordModel !== SYNTHETIC_MODEL) model ??= recordModel;
      if (pending) {
        for (const block of content) {
          if (block?.type !== "tool_use" || !pending.has(block.id as string)) continue;
          if (block.name !== HANDBACK_TOOL) turnEnded = false;
          pending.delete(block.id as string);
        }
        if (pending.size === 0) {
          turnEnded ??= true;
          pending = undefined;
        }
      } else {
        turnEnded ??= endsTurn(record);
      }
    } else if (record.type === "user") {
      if (turnEnded === undefined && !pending) {
        pending = handbackResults(content);
        if (!pending) turnEnded = false;
      } else if (pending) {
        // Another user record before the calls: not a hand-back alone.
        turnEnded = false;
        pending = undefined;
      }
    }
    if (model !== undefined && turnEnded !== undefined) break;
  }
  return {
    ...(model ? { model } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(turnEnded !== undefined ? { turnEnded } : {}),
    done: model !== undefined && turnEnded !== undefined,
  };
}

/** The calls of the successful results in `content`, when it has only results; else undefined. */
function handbackResults(content: { type?: unknown }[]): Set<string> | undefined {
  if (content.length === 0) return undefined;
  const ids = new Set<string>();
  for (const block of content as { type?: unknown; tool_use_id?: unknown; is_error?: unknown }[]) {
    if (block?.type !== "tool_result" || block.is_error === true) return undefined;
    if (typeof block.tool_use_id !== "string") return undefined;
    ids.add(block.tool_use_id);
  }
  return ids;
}

/**
 * The lines of one transcript that name Agent or Task launches, from earlier
 * status reads. Only their places are kept, so a later read scans only the
 * appended bytes, also when they hold a new launch.
 */
type LaunchScan = {
  /** The device and inode of the file. */
  identity: string;
  /** The ids of the launch calls found. */
  launchIds: Set<string>;
  /** Launches named by metadata that a scan from the start of this file did not find. */
  missing: Set<string>;
  /** The bytes scanned: up to the end of the last whole line. */
  scanned: number;
  /** The start and the end (the newline) of each line that names a launch, in file order. */
  lines: [start: number, end: number][];
};

/** The scans by transcript, the most recent last. */
const launchScans = new Map<string, LaunchScan>();
const MAX_LAUNCH_SCANS = 256;

/** The bytes that launch scans read as new, for tests. */
export const launchScanStats = { bytes: 0 };

/**
 * The launch calls `launchIds`, their results and their task notifications
 * in the transcript `file` (see {@link NestedLaunches}). The file is searched
 * as bytes for the lines that name any Agent or Task launch (see
 * `scanLaunches`); only those lines are parsed. A scan of an earlier read is
 * continued from where it ended, also when the appended bytes hold a new
 * launch, while the file has the same identity, did not shrink, and still has
 * line ends where the scan found them. Otherwise it is scanned from the start.
 * It is also scanned from the start, once, when the metadata names a launch
 * that the scan did not find.
 */
async function readLaunches(
  file: string,
  launchIds: string[],
  history: SubagentHistory,
): Promise<NestedLaunches> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch (error) {
    launchScans.delete(file);
    if (isMissing(error)) return NO_LAUNCHES;
    throw withPath(error, file);
  }
  let found: string[];
  try {
    found = await scanLaunches(handle, file, launchIds);
  } catch (error) {
    throw withPath(error, file);
  } finally {
    await handle.close();
  }
  const agentIds = new Set(launchIds.map((id) => history.agents.get(id)?.agentId));
  const messages: SessionMessage[] = [];
  const notifications: PersistedTaskNotification[] = [];
  for (const line of found) {
    const record = parse(line) as {
      type?: unknown;
      uuid?: unknown;
      message?: { content?: unknown };
      attachment?: { type?: unknown; prompt?: unknown };
    } | null;
    if (record?.type === "attachment" && record.attachment?.type === "queued_command") {
      // A notification queued while the child worked; the SDK turns it into a user message.
      notifications.push(...taskNotificationsOf(record.attachment.prompt));
      continue;
    }
    if (record?.type !== "assistant" && record?.type !== "user") continue;
    const content = record.message?.content;
    if (record.type === "user") notifications.push(...taskNotificationsOf(content));
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const launch =
        record.type === "assistant"
          ? block?.type === "tool_use" && launchIds.includes(block.id)
          : block?.type === "tool_result" && launchIds.includes(block.tool_use_id);
      if (!launch) continue;
      messages.push({
        type: record.type,
        uuid: typeof record.uuid === "string" ? record.uuid : "",
        session_id: "",
        parent_tool_use_id: null,
        message: { role: record.type, content: [block] },
      } as SessionMessage);
    }
  }
  return {
    messages,
    notifications: notifications.filter(
      (notification) =>
        launchIds.includes(notification.tool_use_id ?? "") || agentIds.has(notification.task_id),
    ),
  };
}

/**
 * The lines of the open transcript `file` that name an Agent or Task launch,
 * in file order: the launch calls, the results of those calls, and the task
 * notifications. The search for results relies on each result coming after
 * its call in the file, as Claude Code writes them.
 */
async function scanLaunches(
  handle: FileHandle,
  file: string,
  /** The launches that the metadata names. */
  named: string[],
): Promise<string[]> {
  const stats = await handle.stat({ bigint: true });
  const identity = `${stats.dev}:${stats.ino}`;
  const size = Number(stats.size);
  let scan = launchScans.get(file);
  if (!scan || scan.identity !== identity || scan.scanned > size) {
    scan = { identity, launchIds: new Set(), missing: new Set(), scanned: 0, lines: [] };
  }
  const rescan = () => {
    launchScans.delete(file);
    return scanLaunches(handle, file, named);
  };
  // The scanned bytes still end a line, else the file was rewritten.
  if (scan.scanned > 0) {
    const last = Buffer.alloc(1);
    const { bytesRead } = await handle.read(last, 0, 1, scan.scanned - 1);
    if (bytesRead !== 1 || last[0] !== 10) return rescan();
  }
  // The lines found before, each still a whole line, else the file was rewritten.
  const known: string[] = [];
  for (const [start, end] of scan.lines) {
    const from = Math.max(start - 1, 0);
    const buffer = Buffer.alloc(end + 1 - from);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, from);
    if (
      bytesRead !== buffer.length ||
      buffer[bytesRead - 1] !== 10 ||
      (start > 0 && buffer[0] !== 10)
    ) {
      return rescan();
    }
    known.push(buffer.toString("utf8", start - from, bytesRead - 1));
  }
  const read = Buffer.alloc(size - scan.scanned);
  const { bytesRead } = await handle.read(read, 0, read.length, scan.scanned);
  launchScanStats.bytes += bytesRead;
  // Only whole lines: a line still being written is scanned once it ends.
  const buffer = read.subarray(0, read.subarray(0, bytesRead).lastIndexOf(10) + 1);
  // By line start, so a line that names two launches is read once.
  const lines = new Map<number, number>();
  const collect = (needle: string) => {
    for (let at = buffer.indexOf(needle); at >= 0;) {
      const start = buffer.lastIndexOf(10, at) + 1;
      const end = buffer.indexOf(10, at);
      lines.set(start, end);
      at = buffer.indexOf(needle, end);
    }
  };
  // The launch calls first, so that the results of the new launches are found too.
  const launchIds = new Set(scan.launchIds);
  for (const name of ["Agent", "Task"]) collect(`"name":"${name}"`);
  for (const [start, end] of lines) {
    const record = parse(buffer.toString("utf8", start, end)) as {
      type?: unknown;
      message?: { content?: unknown };
    } | null;
    if (record?.type !== "assistant") continue;
    for (const id of subagentLaunchIds(record.message?.content)) launchIds.add(id);
  }
  for (const id of launchIds) collect(`"tool_use_id":"${id}"`);
  collect(`<task-notification>`);
  // A launch of the metadata that no scan found. Its call may not be written
  // yet, or a rewrite in place that kept every line end may have added it:
  // scan from the start, once for each such launch.
  const missing = named.filter((id) => !launchIds.has(id) && !scan.missing.has(id));
  if (missing.length > 0 && scan.scanned > 0) return rescan();
  const added = [...lines].sort(([a], [b]) => a - b);
  launchScans.delete(file);
  launchScans.set(file, {
    identity,
    launchIds,
    missing: new Set([...scan.missing, ...missing]),
    scanned: scan.scanned + buffer.length,
    lines: [
      ...scan.lines,
      ...added.map(([start, end]): [number, number] => [scan.scanned + start, scan.scanned + end]),
    ],
  });
  if (launchScans.size > MAX_LAUNCH_SCANS) launchScans.delete(launchScans.keys().next().value!);
  return [...known, ...added.map(([start, end]) => buffer.toString("utf8", start, end))];
}

function parse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    // A line cut by a concurrent write, or by the start of a window.
    return null;
  }
}
