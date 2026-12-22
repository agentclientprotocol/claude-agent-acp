/**
 * Session cursors (the unstable session cursors RFD): the positions of a
 * session that a method can act at.
 *
 * The adapter announces two kinds, both with the `fork` capability:
 *
 * - The position before a user message that the session's history stores.
 *   `session/fork` with its `cursorId` copies the history before that message,
 *   so a client can edit the message or ask again from there. The first entry
 *   of a history has no cursor: nothing is before it, and Claude Code forks at
 *   an entry, not before the first one.
 * - The end of the conversation, each time a turn ends and at the end of a
 *   replay (see {@link endCursorUpdate}). `session/fork` with its `cursorId`
 *   copies the history up to that end, whatever the session stored since.
 *
 * A `cursorId` is derived from the uuid of an entry that Claude Code stores:
 * the user message, or the entry that ended the conversation. So it is the
 * same live, in every replay and after a restart, and the adapter keeps no
 * cursors of its own: a fork finds the position in the stored history.
 */
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { isCompactSummaryMessage } from "./context-compaction.js";
import { isReplayHiddenMetaMessage, stripLocalCommandMetadata } from "./message-filters.js";

/** What the id of a cursor before a user message starts with. The rest is the uuid of that message. */
const BEFORE_MESSAGE = "before:";
/** What the id of an end cursor starts with. The rest is the uuid of the stored entry it lies after. */
const AFTER_ENTRY = "after:";

/** The entity that a cursor is anchored to. */
export type CursorEntity =
  | { type: "user_message" | "agent_message" | "agent_thought"; messageId: string }
  | { type: "tool_call"; toolCallId: string }
  | { type: "compaction"; compactionId: string };

/** The side of its {@link CursorEntity} that a cursor lies on. */
export type CursorAnchor = CursorEntity & { position: "before" | "after" };

/** The `cursor_update` of the cursor before the user message `messageId`. */
export function forkCursorUpdate(messageId: string) {
  return {
    ...forkCursorBase(messageId),
    anchor: { type: "user_message" as const, messageId, position: "before" as const },
  };
}

/**
 * The cursor before the user message `messageId` for a client that holds no
 * such user message: `anchor` places it (see {@link LastReportedEntity}), and the
 * `cursorId` stays that of the message.
 */
export function anchoredForkCursorUpdate(messageId: string, anchor: CursorAnchor) {
  return { ...forkCursorBase(messageId), anchor };
}

/**
 * The `cursor_update` of the cursor after the stored entry `entryId`, which
 * was the end of the conversation when the adapter announced it. `anchor`
 * places it after the last entity that the client holds. A fork at it ends
 * with that entry (see {@link forkPointOf}).
 */
export function endCursorUpdate(entryId: string, anchor: CursorAnchor) {
  return {
    sessionUpdate: "cursor_update" as const,
    cursorId: `${AFTER_ENTRY}${entryId}`,
    capabilities: { fork: {} },
    anchor,
  };
}

/**
 * The uuid of the last entry of the session's own conversation in the stored
 * history `messages`, if it has one: what its end cursor lies after. A
 * subagent's entries are not on that conversation.
 */
export function lastEntryOf(messages: readonly SessionMessage[]): string | undefined {
  return messages.findLast((message) => message.uuid && message.parent_tool_use_id === null)?.uuid;
}

/**
 * The uuid of the newest entry of the session's own conversation that Claude
 * Code stored, as far as the stream shows it after `message`: the end cursor
 * lies after it. `current` is that uuid before `message`.
 *
 * - An assistant message, or the tool results that follow one, is that entry.
 * - A compaction leaves it unknown (undefined). Claude Code stores the
 *   boundary and the summary after it, and the stream carries the uuid of
 *   neither, so a fork at the entry before them would drop the compaction
 *   that the client holds. The next assistant message makes it known again.
 * - Any other message changes nothing: a subagent's output, and the echo of
 *   a prompt, which can come while the turn before it still runs.
 */
export function endEntryAfter(
  message: {
    type: string;
    subtype?: string;
    uuid?: string;
    parent_tool_use_id?: string | null;
    isReplay?: boolean;
  },
  current: string | undefined,
): string | undefined {
  if (message.type === "system" && message.subtype === "compact_boundary") return undefined;
  if (message.parent_tool_use_id !== null || !message.uuid) return current;
  if (message.type === "assistant") return message.uuid;
  return message.type === "user" && !message.isReplay ? message.uuid : current;
}

/**
 * `update` with the `rewind` capability added: the cursor is also a position
 * that `session/rewind` and `_session/rewind` accept. For a client that
 * declared `session.rewind`, or AIR's `sessionRewind`.
 */
export function withRewindCapability<U extends { capabilities: { fork: object } }>(
  update: U,
): U & { capabilities: { fork: object; rewind: object } } {
  return { ...update, capabilities: { ...update.capabilities, rewind: {} } };
}

/** The uuid of the user message that `cursorId` lies before, or undefined for an id that is no cursor. */
export function cursorMessageId(cursorId: string): string | undefined {
  return cursorId.startsWith(BEFORE_MESSAGE) ? cursorId.slice(BEFORE_MESSAGE.length) : undefined;
}

function forkCursorBase(messageId: string) {
  return {
    sessionUpdate: "cursor_update" as const,
    cursorId: `${BEFORE_MESSAGE}${messageId}`,
    capabilities: { fork: {} },
  };
}

/**
 * The last entity per session that a client can anchor a cursor to: an agent
 * message or thought with a `messageId`, a tool call, a compaction or a user
 * message with a `messageId`. v1 does not report a prompt that the client
 * sent, so its cursor lies `after` the entity before it. Each session update
 * that goes to the client passes through {@link sending}, a replay too.
 * Output of a subagent (a `parentToolUseId` in its `_meta`) is not on the
 * session's own timeline and is left out.
 *
 * It also records, for each cursor that the agent announces, the entity that
 * the client held right before that position ({@link recordCursor}). A rewind
 * to the cursor leaves the client with exactly that entity.
 */
export class LastReportedEntity {
  private readonly bySession = new Map<string, CursorEntity>();
  /** Per session, in announcement order: the entity before each announced cursor. */
  private readonly beforeCursor = new Map<string, Map<string, CursorEntity | undefined>>();

  sending(
    notification: {
      sessionId: string;
      update: { sessionUpdate: string; _meta?: unknown } & Record<string, unknown>;
    },
    protocol: 1 | 2 = 1,
    /** The session is a child's own stream, whose entities name their launch. */
    child = false,
  ): void {
    const { sessionId, update } = notification;
    const meta = update._meta as { claudeCode?: { parentToolUseId?: unknown } } | null | undefined;
    if (!child && meta?.claudeCode?.parentToolUseId) return;
    const messageId = typeof update.messageId === "string" ? update.messageId : undefined;
    switch (update.sessionUpdate) {
      case "user_message":
      case "user_message_chunk":
        if (messageId) this.bySession.set(sessionId, { type: "user_message", messageId });
        break;
      case "agent_message":
      case "agent_message_chunk":
        if (messageId) this.bySession.set(sessionId, { type: "agent_message", messageId });
        break;
      case "agent_thought":
      case "agent_thought_chunk":
        if (messageId) this.bySession.set(sessionId, { type: "agent_thought", messageId });
        break;
      case "tool_call":
      case "tool_call_update":
        if (
          (update.sessionUpdate === "tool_call" ||
            (protocol === 2 && typeof update.name === "string")) &&
          typeof update.toolCallId === "string"
        ) {
          this.bySession.set(sessionId, { type: "tool_call", toolCallId: update.toolCallId });
        }
        break;
      case "compaction_update":
        if (typeof update.compactionId === "string") {
          this.bySession.set(sessionId, { type: "compaction", compactionId: update.compactionId });
        }
        break;
      default:
    }
  }

  /** The position after the last entity of the session, if the client holds one. */
  after(sessionId: string): CursorAnchor | undefined {
    const entity = this.bySession.get(sessionId);
    return entity && { ...entity, position: "after" };
  }

  /** The last entity of the session that the client holds, if any. */
  last(sessionId: string): CursorEntity | undefined {
    return this.bySession.get(sessionId);
  }

  /** The agent announces `cursorId`; `before` is the entity the client holds right before it. */
  recordCursor(sessionId: string, cursorId: string, before: CursorEntity | undefined): void {
    let records = this.beforeCursor.get(sessionId);
    if (!records) this.beforeCursor.set(sessionId, (records = new Map()));
    records.set(cursorId, before);
  }

  /** Whether the agent announced `cursorId` since the client last rebuilt the session's entities. */
  announced(sessionId: string, cursorId: string): boolean {
    return this.beforeCursor.get(sessionId)?.has(cursorId) ?? false;
  }

  /**
   * The session is rewound to `cursorId`: the client drops the entities from
   * there on, so the entity recorded for the cursor is its last one (none for
   * a cursor that has no record: the next prompt then gets no cursor). The
   * records of the cursors at and after the cut go too.
   *
   * Returns the cursors announced after `cursorId` that the client keeps: each
   * lies after the same entity as `cursorId`, which the rewind leaves, such as
   * the cursor of a second prompt when the first one reported nothing. The
   * session no longer serves them.
   */
  rewind(sessionId: string, cursorId: string): string[] {
    const records = this.beforeCursor.get(sessionId);
    const before = records?.get(cursorId);
    if (before) this.bySession.set(sessionId, before);
    else this.bySession.delete(sessionId);
    if (!records?.has(cursorId)) return [];
    const kept: string[] = [];
    let cut = false;
    for (const [id, entity] of [...records]) {
      // `sending` stores a new object for each entity, so the same object means no entity between.
      if (cut && before !== undefined && entity === before) kept.push(id);
      cut ||= id === cursorId;
      if (cut) records.delete(id);
    }
    return kept;
  }

  /** The client no longer holds the session's entities: it closed, or a replay rebuilds them. */
  forget(sessionId: string): void {
    for (const map of [this.bySession, this.beforeCursor]) {
      for (const id of map.keys()) {
        if (id === sessionId || id.startsWith(`${sessionId}:`)) map.delete(id);
      }
    }
  }
}

/**
 * Whether a prompt with this content gets a cursor when it is inserted live.
 * A slash command does not: Claude Code stores a command as command metadata
 * or not at all, so a replay shows no user message for it and a fork finds no
 * cursor (see {@link hasForkCursor}). Text that only starts like a command
 * gets its cursor in the next replay.
 */
export function promptGetsCursor(prompt: ReadonlyArray<{ type: string; text?: unknown }>): boolean {
  const first = prompt.find((block) => block.type === "text");
  return !(typeof first?.text === "string" && first.text.trimStart().startsWith("/"));
}

/**
 * Whether the entry `index` of the stored history `messages` is a user
 * message with a cursor before it: one that a replay shows as a user message
 * under its uuid, and that follows an entry that a fork can end with. A
 * replay announces the cursor of each such message, and a fork accepts no
 * other.
 */
export function hasForkCursor(messages: readonly SessionMessage[], index: number): boolean {
  const message = messages[index];
  if (!message || !messages[index - 1]?.uuid) return false;
  return isShownUserMessage(message);
}

/** Whether a replay shows `message` as a user message of the session's own conversation. */
export function isShownUserMessage(message: SessionMessage): boolean {
  return shownUserMessageContent(message) !== undefined;
}

/** The visible user content of a replayed message, without local command metadata. */
// Changes transcript text search: bump PROJECTION_VERSION in session-index/transcript-text.ts.
export function shownUserMessageContent(message: SessionMessage): unknown {
  if (message.type !== "user" || !message.uuid) return undefined;
  if (message.parent_tool_use_id != null) return undefined;
  if (isReplayHiddenMetaMessage(message) || isCompactSummaryMessage(message)) return undefined;
  // `null`: the message was command metadata alone, which a replay does not show.
  const content = stripLocalCommandMetadata(
    (message.message as { content?: unknown } | undefined)?.content,
  );
  if (typeof content === "string") return content.length > 0 ? content : undefined;
  // A message of tool results alone is no user message.
  return Array.isArray(content) &&
    content.some((block) => (block as { type?: unknown } | null)?.type !== "tool_result")
    ? content
    : undefined;
}

/**
 * The uuid of the entry that a fork at `cursorId` ends with, in the stored
 * history `messages`: the entry before the user message of a cursor before a
 * message, or the entry of an end cursor. Undefined for an id that is no
 * cursor of that history (see {@link hasForkCursor}), such as an end cursor
 * of an entry that the history does not hold.
 */
export function forkPointOf(
  cursorId: string,
  messages: readonly SessionMessage[],
): string | undefined {
  if (cursorId.startsWith(AFTER_ENTRY)) {
    const entryId = cursorId.slice(AFTER_ENTRY.length);
    return messages.some((message) => message.uuid === entryId) ? entryId : undefined;
  }
  if (!cursorId.startsWith(BEFORE_MESSAGE)) return undefined;
  const messageId = cursorId.slice(BEFORE_MESSAGE.length);
  const index = messages.findIndex((message) => message.uuid === messageId);
  return hasForkCursor(messages, index) ? messages[index - 1]!.uuid : undefined;
}
