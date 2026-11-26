import { RequestError, type SessionNotification } from "@agentclientprotocol/sdk/unstable";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { createHash, randomBytes } from "node:crypto";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { AcpSessionNotification } from "../acp-subagents.js";
import { isSessionId } from "../paths.js";
import { findTranscript } from "../resumed-session.js";
import type { HeldSession } from "./session-writers.js";
import { ChangedMetaFilter } from "./tool-calls/changed-meta-filter.js";

/**
 * `_session/history_tail`: the updates of the history of a stored session
 * after a record cursor. It reads the transcript files and starts no Claude
 * Code process and no session.
 */
export const HISTORY_TAIL_METHOD = "_session/history_tail";

/** The version of {@link HistoryCursor}. A cursor of another version matches nothing. */
const CURSOR_VERSION = 2;

/** How many bytes at the end of a transcript {@link rootTurnOpen} reads. */
const TURN_SCAN_BYTES = 512 * 1024;

/**
 * The `limit` of a request that sets none. A big session gives 80 MB of
 * updates, and one message of that size blocks the client while it parses.
 */
export const DEFAULT_HISTORY_TAIL_LIMIT = 2000;

/** How many paged reads {@link HistoryTails} keeps at one time. */
const PAGED_READS = 4;

/** How long {@link HistoryTails} keeps a paged read that gets no next page. */
const PAGED_READ_IDLE_MS = 5 * 60 * 1000;

/**
 * Where a client is in the history of one stored session.
 *
 * `s` holds, for each session of the replay (the root session and each child
 * session of a subagent), the count of its updates up to the last one the
 * client has, and the transcript record that update comes from: the `uuid`
 * of the record, or `#<n>` for the n-th record of the replay without one.
 * `sig` is the size and time of the transcript files when the history was
 * read whole. `turnOpen` is the {@link HistoryTailResponse.turnOpen} of that
 * read. `p` names the paged read of an answer with `more`, so the next page
 * comes from the same replay. A client keeps the cursor as it is and sends it
 * back.
 */
export type HistoryCursor = {
  v: typeof CURSOR_VERSION;
  sig?: string;
  turnOpen?: boolean;
  p?: string;
  s: Record<string, [count: number, record: string]>;
};

export type HistoryTailRequest = {
  sessionId: string;
  /** The working directory the tool calls of the history render against. */
  cwd: string;
  /** No cursor reads the whole history. */
  cursor?: unknown;
  /** The most updates one answer carries, rounded up to the end of a record.
   *  {@link DEFAULT_HISTORY_TAIL_LIMIT} when it is not set. */
  limit?: number;
  _meta?: Record<string, unknown> | null;
};

export type HistoryTailResponse =
  | {
      status: "unchanged";
      cursor: HistoryCursor;
      turnOpen: boolean;
      updates: [];
      /** Set when another live process holds the session. */
      held?: HeldSession;
    }
  | { status: "rewritten"; updates: [] }
  | {
      status: "ok";
      cursor: HistoryCursor;
      updates: AcpSessionNotification[];
      /** Set when more updates follow: ask again with `cursor`. */
      more?: true;
      /** Whether the last turn of the root session has no end record yet.
       *  Only in the last answer of a read. */
      turnOpen?: boolean;
      /** Set when another live process holds the session. Only in the last
       *  answer of a read. */
      held?: HeldSession;
    };

export function parseHistoryTailRequest(value: unknown): HistoryTailRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw RequestError.invalidParams(undefined, "history tail params must be an object");
  }
  const params = value as Record<string, unknown>;
  if (typeof params.sessionId !== "string" || params.sessionId.length === 0) {
    throw RequestError.invalidParams(
      undefined,
      "history tail params require a non-empty sessionId",
    );
  }
  if (typeof params.cwd !== "string" || !path.isAbsolute(params.cwd)) {
    throw RequestError.invalidParams(undefined, "history tail params require an absolute cwd");
  }
  if (
    params.limit !== undefined &&
    !(typeof params.limit === "number" && Number.isInteger(params.limit) && params.limit > 0)
  ) {
    throw RequestError.invalidParams(undefined, "history tail limit must be a positive integer");
  }
  return params as HistoryTailRequest;
}

/**
 * Receives the updates of one history replay (`replaySessionHistory`), each
 * tagged with the transcript record it comes from. The body is every update
 * before {@link bodyEnded}; the trailer is what comes after it (the subagent
 * states).
 */
export interface ReplaySink {
  /** Whether the replay serves a read with no session: the agent then keeps
   *  no replay state for the session and sends no load replay end. */
  readonly detached: boolean;
  beginRecord(message: SessionMessage): void;
  sessionUpdate(notification: AcpSessionNotification): Promise<void>;
  bodyEnded(): void;
  /** The cursor of the whole replay, for the load replay end. */
  cursor(): HistoryCursor;
}

type RecordedUpdate = {
  notification: AcpSessionNotification;
  record: string;
};

/** What one replay sent, as {@link HistoryRecorder} recorded it. */
type RecordedHistory = {
  /** The body updates of each session, in replay order of the sessions. */
  sessions: Map<string, RecordedUpdate[]>;
  /** Every body update, in replay order. */
  body: RecordedUpdate[];
  trailer: AcpSessionNotification[];
  signature?: string;
  turnOpen: boolean;
  /** What the client gets of each update, made by the first answer (see {@link sentUpdates}). */
  sent?: SentUpdates;
};

/** The updates of a {@link RecordedHistory} as a client gets them: null for an update that the `_meta` filter drops. */
type SentUpdates = {
  filterMeta: boolean;
  body: Map<RecordedUpdate, AcpSessionNotification | null>;
  trailer: AcpSessionNotification[];
};

/**
 * The updates of `history` after the `_meta` filter of the wire of a load,
 * when `filterMeta`. The filter runs one time for each recorded replay, not
 * one time for each page: each answer cuts from the same result.
 */
function sentUpdates(history: RecordedHistory, filterMeta: boolean): SentUpdates {
  if (history.sent?.filterMeta === filterMeta) return history.sent;
  const filter = filterMeta ? new ChangedMetaFilter() : undefined;
  const sent = (notification: AcpSessionNotification): AcpSessionNotification | null => {
    if (!filter) return notification;
    const update = filter.apply(notification.update as SessionNotification["update"]);
    return update ? ({ ...notification, update } as AcpSessionNotification) : null;
  };
  const body = new Map<RecordedUpdate, AcpSessionNotification | null>();
  for (const recorded of history.body) body.set(recorded, sent(recorded.notification));
  const trailer = history.trailer
    .map(sent)
    .filter((notification) => notification !== null) as AcpSessionNotification[];
  history.sent = { filterMeta, body, trailer };
  return history.sent;
}

/**
 * A {@link ReplaySink} that counts the updates of each session by record.
 * With `forward`, it sends each update on (a load); without it, it keeps them
 * (a tail).
 */
export class HistoryRecorder implements ReplaySink {
  readonly detached: boolean;
  private record = "#0";
  private anonymousRecords = 0;
  private inBody = true;
  private readonly positions = new Map<string, [number, string]>();
  private readonly history: RecordedHistory;

  constructor(
    state: TranscriptState,
    private readonly forward?: (notification: AcpSessionNotification) => Promise<void>,
  ) {
    this.detached = forward === undefined;
    this.history = {
      sessions: new Map(),
      body: [],
      trailer: [],
      signature: state.signature,
      turnOpen: state.turnOpen,
    };
  }

  beginRecord(message: SessionMessage): void {
    this.record =
      typeof message.uuid === "string" && message.uuid.length > 0
        ? message.uuid
        : `#${++this.anonymousRecords}`;
  }

  async sessionUpdate(notification: AcpSessionNotification): Promise<void> {
    if (this.inBody) {
      const sessionId = notification.sessionId;
      this.positions.set(sessionId, [(this.positions.get(sessionId)?.[0] ?? 0) + 1, this.record]);
      if (!this.forward) {
        const recorded = { notification, record: this.record };
        this.history.body.push(recorded);
        let updates = this.history.sessions.get(sessionId);
        if (!updates) this.history.sessions.set(sessionId, (updates = []));
        updates.push(recorded);
      }
    } else if (!this.forward) {
      this.history.trailer.push(notification);
    }
    if (this.forward) await this.forward(notification);
  }

  bodyEnded(): void {
    this.inBody = false;
  }

  cursor(): HistoryCursor {
    return {
      v: CURSOR_VERSION,
      ...(this.history.signature !== undefined ? { sig: this.history.signature } : {}),
      turnOpen: this.history.turnOpen,
      s: Object.fromEntries(this.positions),
    };
  }

  recorded(): RecordedHistory {
    return this.history;
  }
}

/**
 * One answer of `_session/history_tail` from the recorded replay of the whole
 * history.
 *
 * The cursor names one record for each session. The answer has the updates
 * of each session after the last update of that record, so the record cursor
 * survives a change of the client capabilities and a transcript that grew
 * while a load read it. A cursor whose record the new history lacks in its
 * session (a rewind, an edited record, a cursor of another version) answers
 * `rewritten`: the client reads again with no cursor.
 *
 * The root session comes first, then each child session in replay order,
 * then the trailer. With `limit`, an answer ends at the end of a record of
 * one session, and the trailer, `sig` and `turnOpen` come only with the last
 * answer. With `filterMeta`, the tool call updates pass a fresh
 * {@link ChangedMetaFilter} over the whole history, as on the wire of a load.
 */
export function historyTailAnswer(
  history: RecordedHistory,
  rootSessionId: string,
  cursor: unknown,
  limit: number | undefined,
  filterMeta: boolean,
): HistoryTailResponse {
  const known = cursor === undefined ? {} : cursorPositions(cursor);
  if (!known) return { status: "rewritten", updates: [] };
  // The index of the first update of each session that the client lacks.
  const starts = new Map<string, number>();
  for (const [sessionId, [, record]] of Object.entries(known)) {
    const updates = history.sessions.get(sessionId);
    const last = updates?.findLastIndex((update) => update.record === record) ?? -1;
    if (last < 0) return { status: "rewritten", updates: [] };
    starts.set(sessionId, last + 1);
  }
  const sent = sentUpdates(history, filterMeta);
  const order = [
    ...(history.sessions.has(rootSessionId) ? [rootSessionId] : []),
    ...[...history.sessions.keys()].filter((sessionId) => sessionId !== rootSessionId),
  ];
  const positions: HistoryCursor["s"] = { ...known };
  const updates: AcpSessionNotification[] = [];
  let count = 0;
  for (const sessionId of order) {
    const recorded = history.sessions.get(sessionId)!;
    let index = starts.get(sessionId) ?? 0;
    for (; index < recorded.length; index++) {
      const item = recorded[index]!;
      const previous = recorded[index - 1];
      if (limit !== undefined && count >= limit && item.record !== previous?.record) {
        // A session that this answer did not reach keeps the position of the request.
        if (previous) positions[sessionId] = [index, previous.record];
        return { status: "ok", cursor: { v: CURSOR_VERSION, s: positions }, updates, more: true };
      }
      const notification = sent.body.get(item);
      if (notification) updates.push(notification);
      count++;
    }
    positions[sessionId] = [recorded.length, recorded.at(-1)!.record];
  }
  for (const notification of sent.trailer) updates.push(notification);
  return {
    status: "ok",
    cursor: {
      v: CURSOR_VERSION,
      ...(history.signature !== undefined ? { sig: history.signature } : {}),
      turnOpen: history.turnOpen,
      s: positions,
    },
    updates,
    turnOpen: history.turnOpen,
  };
}

/** The positions of a cursor that a client sent back, or undefined when it is not a cursor of this version. */
function cursorPositions(cursor: unknown): HistoryCursor["s"] | undefined {
  if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) return undefined;
  const { v, s } = cursor as Partial<HistoryCursor>;
  if (v !== CURSOR_VERSION || !s || typeof s !== "object" || Array.isArray(s)) return undefined;
  for (const position of Object.values(s)) {
    if (
      !Array.isArray(position) ||
      position.length !== 2 ||
      typeof position[0] !== "number" ||
      typeof position[1] !== "string"
    ) {
      return undefined;
    }
  }
  return s;
}

/** The transcript files of a session at one moment. */
export type TranscriptState = {
  /** The size and time of the transcript and of each subagent transcript;
   *  undefined when a file cannot be read. */
  signature?: string;
  /** Whether the last turn of the root transcript has no end record yet. */
  turnOpen: boolean;
};

/**
 * The state of the transcript of `sessionId`, or undefined when no project
 * has a transcript of that id.
 *
 * Read it before the history: a transcript that grows between the two reads
 * then has another signature than the one in the cursor, and the next tail
 * reads it again.
 */
export async function transcriptState(sessionId: string): Promise<TranscriptState | undefined> {
  if (!isSessionId(sessionId)) return undefined;
  const file = await findTranscript(sessionId);
  if (!file) return undefined;
  const [signature, turnOpen] = await Promise.all([
    transcriptSignature(file, sessionId),
    rootTurnOpen(file),
  ]);
  return { signature, turnOpen };
}

async function transcriptSignature(file: string, sessionId: string): Promise<string | undefined> {
  try {
    const main = await stat(file);
    const parts = [`${main.size}:${main.mtimeMs}`];
    const subagents = path.join(path.dirname(file), sessionId, "subagents");
    let names: string[] = [];
    try {
      names = (await readdir(subagents)).sort();
    } catch {
      // No subagent transcripts.
    }
    for (const name of names) {
      const entry = await stat(path.join(subagents, name));
      parts.push(`${name}:${entry.size}:${entry.mtimeMs}`);
    }
    // A hash keeps the cursor short for a session with many subagent transcripts.
    return createHash("sha256").update(parts.join("|")).digest("base64url").slice(0, 22);
  } catch {
    return undefined;
  }
}

/**
 * Whether a user or assistant record of the main thread comes after the last
 * `system` record of subtype `turn_duration`, which Claude Code writes at the
 * end of each turn. It reads only the end of the file. A turn that the user
 * interrupted has no such record, so it stays open here.
 */
async function rootTurnOpen(file: string): Promise<boolean> {
  let text: string;
  try {
    const handle = await open(file, "r");
    try {
      const size = (await handle.stat()).size;
      const length = Math.min(size, TURN_SCAN_BYTES);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      text = buffer.toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
  let turnOpen = false;
  for (const line of text.split("\n")) {
    let record: Record<string, unknown> | null;
    try {
      record = JSON.parse(line) as Record<string, unknown> | null;
    } catch {
      continue;
    }
    if (!record || record.isSidechain) continue;
    if (record.type === "system" && record.subtype === "turn_duration") turnOpen = false;
    else if ((record.type === "user" && !record.isMeta) || record.type === "assistant") {
      turnOpen = true;
    }
  }
  return turnOpen;
}

/**
 * The `_session/history_tail` reads of one connection.
 *
 * A read whose answer has `more` keeps its recorded replay until its last
 * answer, so the next pages do not replay the whole history again. The
 * cursor of each page names the kept replay (`p`). The next page comes from
 * that replay also when the transcript changed since: the last answer then
 * holds the signature of the old files, and the next tail sees the change.
 * It keeps one replay for each session, {@link PAGED_READS} at most, and
 * drops one that gets no page for {@link PAGED_READ_IDLE_MS}.
 */
export class HistoryTails {
  private readonly paged = new Map<
    string,
    { id: string; history: RecordedHistory; timer: ReturnType<typeof setTimeout> }
  >();

  /**
   * @param replay runs the replay of a `session/load` of the session into `sink`.
   * @param filterMeta whether the client gets only the changed `_meta` keys of a tool call update.
   * @param held tells whether another live process holds the session, for the last answer.
   */
  async read(
    params: HistoryTailRequest,
    replay: (sink: ReplaySink) => Promise<void>,
    filterMeta: boolean,
    variant: string,
    held: () => Promise<HeldSession | undefined>,
  ): Promise<HistoryTailResponse> {
    const state = await transcriptState(params.sessionId);
    if (!state) {
      throw RequestError.resourceNotFound(params.sessionId);
    }
    const cursor = params.cursor as Partial<HistoryCursor> | undefined;
    if (
      state.signature !== undefined &&
      cursor?.v === CURSOR_VERSION &&
      cursor.sig === state.signature &&
      cursorPositions(cursor)
    ) {
      return withHeld(
        {
          status: "unchanged",
          cursor: cursor as HistoryCursor,
          turnOpen: cursor.turnOpen === true,
          updates: [],
        },
        await held(),
      );
    }
    const key = JSON.stringify([params.sessionId, params.cwd, variant]);
    const kept = this.paged.get(key);
    if (kept) {
      clearTimeout(kept.timer);
      this.paged.delete(key);
    }
    let history =
      kept && typeof cursor?.p === "string" && cursor.p === kept.id ? kept.history : undefined;
    if (!history) {
      const recorder = new HistoryRecorder(state);
      await replay(recorder);
      history = recorder.recorded();
    }
    const answer = historyTailAnswer(
      history,
      params.sessionId,
      params.cursor,
      params.limit ?? DEFAULT_HISTORY_TAIL_LIMIT,
      filterMeta,
    );
    if (answer.status !== "ok") return answer;
    if (!answer.more) return withHeld(answer, await held());
    const id = randomBytes(6).toString("base64url");
    this.keep(key, id, history);
    return { ...answer, cursor: { ...answer.cursor, p: id } };
  }

  private keep(key: string, id: string, history: RecordedHistory): void {
    for (const [oldKey, old] of this.paged) {
      if (this.paged.size < PAGED_READS) break;
      clearTimeout(old.timer);
      this.paged.delete(oldKey);
    }
    const timer = setTimeout(() => {
      if (this.paged.get(key)?.id === id) this.paged.delete(key);
    }, PAGED_READ_IDLE_MS);
    timer.unref?.();
    this.paged.set(key, { id, history, timer });
  }

  /** Drops every kept replay. */
  dispose(): void {
    for (const { timer } of this.paged.values()) clearTimeout(timer);
    this.paged.clear();
  }
}

function withHeld<T extends HistoryTailResponse>(answer: T, held: HeldSession | undefined): T {
  return held ? { ...answer, held } : answer;
}
