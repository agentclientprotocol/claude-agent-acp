/**
 * The status read of a session's subagents: `_session/read` with
 * `_meta.subagents: "status"`.
 *
 * The replay renders the root transcript and announces each child from its
 * metadata file, as the full replay does, but reads no child transcript. Of
 * each child it reads the file status and the last 64 KB of the transcript,
 * for the model, the time of the last record and whether the last turn ended.
 * A child whose metadata file names a parent (`parentAgentId`) is announced
 * under that parent. Its launch call, launch result and task notification are
 * in the parent's transcript, which is searched for the lines that name the
 * launch. Only those lines are parsed.
 *
 * The read reports each announced child once more, in one `session_info_update`
 * outside the cursor (see {@link SubagentStatus.frame}).
 */
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { open, readFile } from "node:fs/promises";
import path from "node:path";
import type { SubagentState } from "./acp-subagents.js";
import type { WorkState } from "./native-subagents.js";
import {
  isMissing,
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
  /** Whether the last user or assistant record is an `end_turn` answer. */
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

export class SubagentStatus {
  private readonly tails = new Map<string, ChildTail>();
  /** The launches of each child that launched children, by its agent id. */
  private readonly nested = new Map<string, NestedLaunches>();
  private reported: SubagentStatusEntry[] = [];

  private constructor(readonly history: SubagentHistory) {}

  /** Reads the transcript ends of the children of `history`, and the launches of nested children. */
  static async read(history: SubagentHistory): Promise<SubagentStatus> {
    const status = new SubagentStatus(history);
    const launchers = new Map<string, string[]>();
    for (const [launchId, record] of history.agents) {
      if (!record.parentAgentId) continue;
      launchers.set(record.parentAgentId, [
        ...(launchers.get(record.parentAgentId) ?? []),
        launchId,
      ]);
    }
    await Promise.all([
      ...[...history.agents.values()].map(async ({ agentId }) => {
        const file = status.file(agentId);
        const tail = file ? await readTail(file) : undefined;
        if (tail) status.tails.set(agentId, tail);
      }),
      ...[...launchers].map(async ([agentId, launchIds]) => {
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
   * result is no end: the launch answers at once.
   */
  airEntry(
    launchId: string,
    child: {
      sessionId: string;
      reconstructable: boolean;
      terminalState?: SubagentState;
      notifiedState?: SubagentState;
    },
    parentSessionId: string | undefined,
  ): SubagentStatusEntry {
    const record = this.history.agents.get(launchId);
    const end = child.reconstructable
      ? (child.notifiedState ??
        (record?.stoppedByUser ? "cancelled" : undefined) ??
        (record?.background ? undefined : child.terminalState))
      : "disconnected";
    return this.entry(child.sessionId, parentSessionId, record, end ?? this.activity(record));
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
        return this.entry(
          child.sessionId,
          child.parentSessionId === rootSessionId ? undefined : child.parentSessionId,
          child.record,
          ended ? replayEndState(child) : { state: this.activity(child.record) },
        );
      });
  }

  /** Takes the entries of the replay's announced children. */
  report(entries: SubagentStatusEntry[]): void {
    this.reported = entries;
  }

  /** The status update of the root session `sessionId`, with the {@link report}ed entries. */
  frame(sessionId: string) {
    return {
      sessionId,
      update: {
        sessionUpdate: "session_info_update",
        _meta: { claudeCode: { subagents: this.reported } },
      },
    };
  }

  /** `idle` when the child's last turn ended with an answer. A writer that died stays `running`. */
  private activity(record: SubagentRecord | undefined): "running" | "idle" {
    return record && this.tails.get(record.agentId)?.turnEnded ? "idle" : "running";
  }

  private entry(
    sessionId: string,
    parentSessionId: string | undefined,
    record: SubagentRecord | undefined,
    state: SubagentStatusEntry["state"],
  ): SubagentStatusEntry {
    const tail = record && this.tails.get(record.agentId);
    return {
      sessionId,
      ...(parentSessionId ? { parentSessionId } : {}),
      state,
      ...(record?.background ? { background: true } : {}),
      ...(record?.agentType ? { agentType: record.agentType } : {}),
      ...(record?.cwd ? { cwd: record.cwd } : {}),
      ...(tail?.model ? { model: tail.model } : {}),
      ...(tail?.updatedAt ? { updatedAt: tail.updatedAt } : {}),
      ...(tail ? { size: tail.size } : {}),
    };
  }

  private file(agentId: string): string | undefined {
    return this.history.directory && path.join(this.history.directory, `agent-${agentId}.jsonl`);
  }
}

/** The end of the transcript `file`, undefined when it is missing. */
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
    const length = Math.min(size, TAIL);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
    // The first line of a window that starts inside the file is cut.
    if (length < size) lines.shift();
    let model: string | undefined;
    let updatedAt: string | undefined;
    let turnEnded: boolean | undefined;
    for (
      let i = lines.length - 1;
      i >= 0 && (model === undefined || turnEnded === undefined);
      i--
    ) {
      const record = parse(lines[i]!) as {
        type?: unknown;
        timestamp?: unknown;
        message?: { model?: unknown; stop_reason?: unknown };
      } | null;
      if (!record) continue;
      if (typeof record.timestamp === "string") updatedAt ??= record.timestamp;
      if (record.type === "assistant") {
        if (typeof record.message?.model === "string") model ??= record.message.model;
        turnEnded ??= record.message?.stop_reason === "end_turn";
      } else if (record.type === "user") {
        turnEnded ??= false;
      }
    }
    return {
      size,
      ...(model ? { model } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      turnEnded: turnEnded ?? false,
    };
  } finally {
    await handle.close();
  }
}

/**
 * The launch calls `launchIds`, their results and their task notifications
 * in the transcript `file` (see {@link NestedLaunches}). The file is searched
 * as bytes; only the lines that name a launch are parsed.
 */
async function readLaunches(
  file: string,
  launchIds: string[],
  history: SubagentHistory,
): Promise<NestedLaunches> {
  let buffer: Buffer;
  try {
    buffer = await readFile(file);
  } catch (error) {
    if (isMissing(error)) return NO_LAUNCHES;
    throw withPath(error, file);
  }
  const agentIds = new Set(launchIds.map((id) => history.agents.get(id)?.agentId));
  // By line start, so a line that names two launches is read once, in file order.
  const lines = new Map<number, string>();
  const collect = (needle: string) => {
    for (let at = buffer.indexOf(needle); at >= 0;) {
      const start = buffer.lastIndexOf(10, at) + 1;
      const end = buffer.indexOf(10, at);
      lines.set(start, buffer.toString("utf8", start, end < 0 ? buffer.length : end));
      if (end < 0) break;
      at = buffer.indexOf(needle, end);
    }
  };
  for (const id of launchIds) {
    collect(`"id":"${id}"`);
    collect(`"tool_use_id":"${id}"`);
  }
  collect(`<task-notification>`);
  const messages: SessionMessage[] = [];
  const notifications: PersistedTaskNotification[] = [];
  for (const [, line] of [...lines].sort(([a], [b]) => a - b)) {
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

function parse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    // A line cut by a concurrent write, or by the start of a window.
    return null;
  }
}
