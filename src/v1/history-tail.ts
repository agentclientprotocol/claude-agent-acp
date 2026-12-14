import { RequestError, type SessionNotification } from "@agentclientprotocol/sdk/unstable";
import {
  getSessionMessages,
  type SessionMessage,
  type SessionStoreEntry,
} from "@anthropic-ai/claude-agent-sdk";
import { createHash, randomBytes } from "node:crypto";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { AcpSessionNotification } from "../acp-subagents.js";
import { isSessionId } from "../paths.js";
import { readHistoryAcrossCompactions } from "../resumed-session.js";
import { TurnReader } from "../session-index/transcript-scan.js";
import { cutAtRewindPoint } from "../session-rewind.js";
import { entriesStore, TranscriptEntries } from "../transcript-entries.js";
import {
  assertTranscriptReadable,
  findTranscriptOrFail,
  readSubagentMessagesOrFail,
  subagentHistory,
  TranscriptReadError,
  type SubagentHistory,
} from "../subagent-history.js";
import type { HeldSession } from "./session-writers.js";
import { ReusedTaskConflict } from "../async-tasks.js";
import { ReplayBlocks, type SplicedSink } from "./replay-blocks.js";
import { ChangedMetaFilter } from "./tool-calls/changed-meta-filter.js";

/**
 * `_session/history_tail`: the updates of the history of a stored session
 * after a record cursor. It reads the transcript files and starts no Claude
 * Code process and no session.
 */
export const HISTORY_TAIL_METHOD = "_session/history_tail";

/** The version of {@link HistoryCursor}. A cursor of another version matches nothing. */
const CURSOR_VERSION = 2;

/** How many bytes {@link rootTurnOpen} reads at one time, from the end of a transcript back. */
const TURN_SCAN_BYTES = 512 * 1024;

/**
 * The `limit` of a request that sets none. A big session gives 80 MB of
 * updates, and one message of that size blocks the client while it parses.
 */
export const DEFAULT_HISTORY_TAIL_LIMIT = 2000;

/** How many recorded replays {@link HistoryTails} keeps at one time. */
const KEPT_REPLAYS = 4;

/** How long {@link HistoryTails} keeps a recorded replay that no read uses. */
const KEPT_REPLAY_IDLE_MS = 5 * 60 * 1000;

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
 * comes from the same replay. `t` holds a short hash of each subagent state
 * that the read sent, so the next read sends only the states that changed.
 * A client keeps the cursor as it is and sends it back.
 */
export type HistoryCursor = {
  v: typeof CURSOR_VERSION;
  sig?: string;
  turnOpen?: boolean;
  p?: string;
  t?: string;
  s: Record<string, [count: number, record: string]>;
};

/** The length of one hash of a subagent state in {@link HistoryCursor.t}. */
const STATE_HASH_LENGTH = 8;

/** The part of the id of a child session of the replay before the launch tool use id. */
const REPLAY_CHILD_INFIX = ":replay-subagent:";

/**
 * A replay that reads no subagent transcript. The replay still announces each
 * subagent that a transcript it reads launched, and sends its state at the
 * end. With `child`, the replay reads only the transcript of the subagent
 * that the tool use `launchId` launched: `messages` are its records.
 */
export type LazySubagents = {
  child?: { launchId: string; messages: SessionMessage[] };
};

/** The launch tool use id of the replay child session `child` of `sessionId`, or undefined. */
export function replayChildLaunchId(sessionId: string, child: string): string | undefined {
  const prefix = `${sessionId}${REPLAY_CHILD_INFIX}`;
  return child.startsWith(prefix) && child.length > prefix.length
    ? child.slice(prefix.length)
    : undefined;
}

export type HistoryTailRequest = {
  sessionId: string;
  /** The working directory the tool calls of the history render against. */
  cwd: string;
  /** No cursor reads the whole history. */
  cursor?: unknown;
  /** The most updates one answer carries, rounded up to the end of a record.
   *  {@link DEFAULT_HISTORY_TAIL_LIMIT} when it is not set. */
  limit?: number;
  /** The child session of a subagent, as `subagent_spawned` names it: the
   *  answer then holds the history of that subagent only. */
  child?: string;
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
  if (
    params.child !== undefined &&
    (typeof params.child !== "string" ||
      replayChildLaunchId(params.sessionId, params.child) === undefined)
  ) {
    throw RequestError.invalidParams(
      undefined,
      "history tail child must name a subagent session of the session",
    );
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
  /**
   * Starts the updates of the launch `launchId` in `message`: its spawn. Each
   * launch of one record is a record of its own, so a cursor between two
   * launches names the launch, not the last record of the child before it.
   */
  beginLaunch?(message: SessionMessage, launchId: string): void;
  sessionUpdate(notification: AcpSessionNotification): Promise<void>;
  bodyEnded(): void;
  /**
   * Tells that a load left out a history that it could not read, such as
   * that of a subagent. The load replay end then has no cursor.
   */
  dropped?(): void;
  /** Whether {@link dropped} was called. */
  readonly incomplete?: boolean;
  /** The cursor of the whole replay, for the load replay end. */
  cursor(): HistoryCursor;
}

export type RecordedUpdate = {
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
export class HistoryRecorder implements ReplaySink, SplicedSink {
  readonly detached: boolean;
  incomplete = false;
  private record = "#0";
  private anonymousRecords = 0;
  private inBody = true;
  private readonly positions = new Map<string, [number, string]>();
  /** The hash of each trailer update, for the `t` of the cursor of a load. */
  private readonly trailerHashes: string[] = [];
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

  beginLaunch(message: SessionMessage, launchId: string): void {
    const base =
      typeof message.uuid === "string" && message.uuid.length > 0
        ? message.uuid
        : `#${++this.anonymousRecords}`;
    this.record = `${base}>${launchId}`;
  }

  async sessionUpdate(notification: AcpSessionNotification): Promise<void> {
    if (this.inBody) {
      const sessionId = notification.sessionId;
      this.positions.set(sessionId, [(this.positions.get(sessionId)?.[0] ?? 0) + 1, this.record]);
      if (!this.forward) this.keep({ notification, record: this.record });
    } else {
      this.trailerHashes.push(stateHash(notification));
      if (!this.forward) this.history.trailer.push(notification);
    }
    if (this.forward) await this.forward(notification);
  }

  bodyEnded(): void {
    this.inBody = false;
  }

  spliceMark(): { body: number; anonymous: number } {
    return { body: this.history.body.length, anonymous: this.anonymousRecords };
  }

  recordedSince(body: number): RecordedUpdate[] {
    return this.history.body.slice(body);
  }

  appendRecorded(updates: readonly RecordedUpdate[]): void {
    for (const recorded of updates) {
      const sessionId = recorded.notification.sessionId;
      this.positions.set(sessionId, [
        (this.positions.get(sessionId)?.[0] ?? 0) + 1,
        recorded.record,
      ]);
      this.keep(recorded);
    }
  }

  /** Adds `recorded` to the body of a recorder without `forward`. */
  private keep(recorded: RecordedUpdate): void {
    this.history.body.push(recorded);
    let updates = this.history.sessions.get(recorded.notification.sessionId);
    if (!updates) this.history.sessions.set(recorded.notification.sessionId, (updates = []));
    updates.push(recorded);
  }

  dropped(): void {
    this.incomplete = true;
  }

  cursor(): HistoryCursor {
    return {
      v: CURSOR_VERSION,
      ...(this.history.signature !== undefined ? { sig: this.history.signature } : {}),
      turnOpen: this.history.turnOpen,
      t: this.trailerHashes.join(""),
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
 * The updates come in the order of the replay, as a load sends them, then
 * the trailer. So the last frames of a child come before the state that ends
 * it, and the spawn of a child comes before its frames. A client drops the
 * frames of a child after its end. With `limit`, an answer ends at the end of
 * a record, and the next answer goes on in the same order. The trailer,
 * `sig` and `turnOpen` come only with the last answer. With `filterMeta`, the tool call updates pass a fresh
 * {@link ChangedMetaFilter} over the whole history, as on the wire of a load.
 *
 * The last answer leaves out each subagent state whose hash is in the `t`
 * of the cursor, and its cursor holds the hashes of all states in `t`. So a
 * follow of a session with many subagents gets only the states that changed.
 * A read that gives a new update of a child sends the state of that child
 * again: the client reopens the child at its new frame.
 *
 * With `lazy`, the replay read no subagent transcript (see
 * {@link LazySubagents}). A session of the cursor that the replay does not
 * have is then a subagent whose history comes on request: the answer drops
 * it from the cursor. The root session of the cursor must still be there.
 */
export function historyTailAnswer(
  history: RecordedHistory,
  rootSessionId: string,
  cursor: unknown,
  limit: number | undefined,
  filterMeta: boolean,
  lazy = false,
): HistoryTailResponse {
  const requested = cursor === undefined ? {} : cursorPositions(cursor);
  if (!requested) return { status: "rewritten", updates: [] };
  const known: HistoryCursor["s"] = {};
  // The index of the first update of each session that the client lacks.
  const starts = new Map<string, number>();
  for (const [sessionId, position] of Object.entries(requested)) {
    const updates = history.sessions.get(sessionId);
    if (!updates && lazy && sessionId !== rootSessionId) continue;
    const [count, record] = position;
    // The count names the last update of the record; the record finds it
    // again when the count moved. The count holds only when the next update
    // is of another record: a replay can give a record more updates than the
    // read of the cursor gave, such as with `forwardSubagentText`.
    const last =
      updates?.[count - 1]?.record === record && updates[count]?.record !== record
        ? count - 1
        : (updates?.findLastIndex((update) => update.record === record) ?? -1);
    if (last < 0) return { status: "rewritten", updates: [] };
    known[sessionId] = position;
    starts.set(sessionId, last + 1);
  }
  let sentStates = sentStateHashes(cursor);
  const sent = sentUpdates(history, filterMeta);
  // The sessions that got an update in this answer.
  const touched = new Set<string>();
  // A session that this answer does not reach keeps the position of the request.
  const positions: HistoryCursor["s"] = { ...known };
  const updates: AcpSessionNotification[] = [];
  // How many updates of each session the walk passed.
  const passed = new Map<string, number>();
  let count = 0;
  let previous: RecordedUpdate | undefined;
  for (const item of history.body) {
    const sessionId = item.notification.sessionId;
    const index = passed.get(sessionId) ?? 0;
    passed.set(sessionId, index + 1);
    if (index < (starts.get(sessionId) ?? 0)) continue;
    if (limit !== undefined && count >= limit && item.record !== previous?.record) {
      return {
        status: "ok",
        // A page keeps the state hashes of the request for the last page, less those of the children it touched.
        cursor: {
          v: CURSOR_VERSION,
          t: unsentStates(sentStates, sent.trailer, touched).join(""),
          s: positions,
        },
        updates,
        more: true,
      };
    }
    const notification = sent.body.get(item);
    if (notification) {
      updates.push(notification);
      touched.add(sessionId);
    }
    positions[sessionId] = [index + 1, item.record];
    previous = item;
    count++;
  }
  for (const [sessionId, recorded] of history.sessions) {
    positions[sessionId] = [recorded.length, recorded.at(-1)!.record];
  }
  sentStates = unsentStates(sentStates, sent.trailer, touched);
  const stateHashes: string[] = [];
  for (const notification of sent.trailer) {
    const hash = stateHash(notification);
    stateHashes.push(hash);
    if (!sentStates.includes(hash)) updates.push(notification);
  }
  return {
    status: "ok",
    cursor: {
      v: CURSOR_VERSION,
      ...(history.signature !== undefined ? { sig: history.signature } : {}),
      turnOpen: history.turnOpen,
      t: stateHashes.join(""),
      s: positions,
    },
    updates,
    turnOpen: history.turnOpen,
  };
}

/**
 * The hashes of `sentStates` less the hashes of the states in `trailer` of
 * the children in `touched` and of each child above them. A client reopens a
 * child that gets a new frame, and each child above it. So the answer sends
 * the state of each of them again, on its own parent session, also when the
 * state did not change. A child whose state changed counts as touched too, so
 * the states of the children above it come again.
 */
function unsentStates(
  sentStates: string[],
  trailer: AcpSessionNotification[],
  touched: Set<string>,
): string[] {
  if (sentStates.length === 0) return sentStates;
  const childOf = (notification: AcpSessionNotification) => {
    const child = (notification.update as { subagentSessionId?: unknown }).subagentSessionId;
    return typeof child === "string" ? child : undefined;
  };
  // A state goes to the session of the parent of its child.
  const parentOf = new Map<string, string>();
  for (const notification of trailer) {
    const child = childOf(notification);
    if (child !== undefined) parentOf.set(child, notification.sessionId);
  }
  const starts = new Set(touched);
  for (const notification of trailer) {
    const child = childOf(notification);
    if (child !== undefined && !sentStates.includes(stateHash(notification))) starts.add(child);
  }
  if (starts.size === 0) return sentStates;
  const reopenedChildren = new Set<string>();
  for (const start of starts) {
    for (
      let child: string | undefined = start;
      child !== undefined && !reopenedChildren.has(child);
      child = parentOf.get(child)
    ) {
      reopenedChildren.add(child);
    }
  }
  const reopened = new Set<string>();
  for (const notification of trailer) {
    const child = childOf(notification);
    if (child !== undefined && reopenedChildren.has(child)) reopened.add(stateHash(notification));
  }
  return reopened.size === 0 ? sentStates : sentStates.filter((hash) => !reopened.has(hash));
}

/** The short hash of a subagent state update, for {@link HistoryCursor.t}. */
function stateHash(notification: AcpSessionNotification): string {
  return createHash("sha256")
    .update(JSON.stringify(notification))
    .digest("base64url")
    .slice(0, STATE_HASH_LENGTH);
}

/** The state hashes of the `t` of `cursor`; empty when it has none. */
function sentStateHashes(cursor: unknown): string[] {
  const hashes = (cursor as Partial<HistoryCursor> | undefined)?.t;
  if (typeof hashes !== "string") return [];
  const list: string[] = [];
  for (let start = 0; start + STATE_HASH_LENGTH <= hashes.length; start += STATE_HASH_LENGTH) {
    list.push(hashes.slice(start, start + STATE_HASH_LENGTH));
  }
  return list;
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
 * The {@link TranscriptState} of a history source, with `turnOpen` read
 * only on request: an answer `unchanged` needs the signature only, which
 * reads no file content.
 */
export type SourceState = {
  signature?: string;
  turnOpen(): Promise<boolean>;
};

/**
 * The state of the transcript of `sessionId`, or undefined when no project
 * has a transcript of that id.
 *
 * Read it before the history: a transcript that grows between the two reads
 * then has another signature than the one in the cursor, and the next tail
 * reads it again. Without `withSubagents`, the signature covers the root
 * transcript only, and the state reads nothing of the subagent transcripts.
 */
export async function transcriptState(
  sessionId: string,
  withSubagents = true,
): Promise<TranscriptState | undefined> {
  const state = await transcriptSourceState(sessionId, withSubagents);
  return state && { signature: state.signature, turnOpen: await state.turnOpen() };
}

/** The {@link transcriptState} of `sessionId` with `turnOpen` on request, and the root transcript file. */
async function transcriptSourceState(
  sessionId: string,
  withSubagents: boolean,
): Promise<(SourceState & { file: string }) | undefined> {
  if (!isSessionId(sessionId)) return undefined;
  const file = await findTranscriptOrFail(sessionId);
  if (!file) return undefined;
  return {
    file,
    signature: await transcriptSignature(file, sessionId, withSubagents),
    turnOpen: () => rootTurnOpen(file),
  };
}

/**
 * The state of the subagent transcript `file`, for a read of one subagent
 * (see {@link LazySubagents}). An undefined `file` is a subagent with no
 * transcript yet. `turnOpen` is always false: the state of the subagent in
 * the root answer tells whether it runs.
 */
export async function subagentTranscriptState(file: string | undefined): Promise<TranscriptState> {
  let part = "none";
  if (file) {
    try {
      const entry = await stat(file);
      part = `${path.basename(file)}:${entry.size}:${entry.mtimeMs}`;
    } catch {
      part = `${path.basename(file)}:none`;
    }
  }
  return {
    signature: createHash("sha256").update(part).digest("base64url").slice(0, 22),
    turnOpen: false,
  };
}

/** Whether `error` tells that the file or folder does not exist. */
function isMissingFile(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ENOENT";
}

async function transcriptSignature(
  file: string,
  sessionId: string,
  withSubagents: boolean,
): Promise<string | undefined> {
  try {
    const main = await stat(file);
    const parts = [`${main.size}:${main.mtimeMs}`];
    // A rewind cuts the history in `rewind.json` and leaves the transcript as it is.
    // Only a missing file or folder is absent. Another error gives no
    // signature, so the tail reads the history, and the read reports it.
    parts.push(
      await stat(path.join(path.dirname(file), sessionId, "rewind.json")).then(
        (entry) => `rewind:${entry.size}:${entry.mtimeMs}`,
        (error: unknown) => {
          if (isMissingFile(error)) return "rewind:none";
          throw error;
        },
      ),
    );
    const subagents = path.join(path.dirname(file), sessionId, "subagents");
    let names: string[] = [];
    try {
      if (withSubagents) names = (await readdir(subagents)).sort();
    } catch (error) {
      if (!isMissingFile(error)) throw error;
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
 * Whether the last turn of the main thread is still open, by the turn end
 * rules of the session index ({@link TurnReader}): an assistant `end_turn`,
 * an API error, a user interrupt and the turn end records of Claude Code end
 * a turn, and a Stop hook that continues the turn opens it again. It reads the file backwards in windows of
 * {@link TURN_SCAN_BYTES}, until a record of the main thread decides the
 * state or the file starts. So a big tool result or many progress records
 * after the last such record do not hide it. A file with no such record has
 * no open turn. A file that cannot be read throws a {@link TranscriptReadError}.
 */
async function rootTurnOpen(file: string): Promise<boolean> {
  try {
    const handle = await open(file, "r");
    try {
      let end = (await handle.stat()).size;
      // The bytes after `end` of the line that starts before `end`, in file order.
      let carry: Buffer[] = [];
      const turns = new TurnReader();
      while (end > 0) {
        const start = Math.max(0, end - TURN_SCAN_BYTES);
        const window = Buffer.alloc(end - start);
        const { bytesRead } = await handle.read(window, 0, window.length, start);
        const chunk = window.subarray(0, bytesRead);
        // Before the first line feed of a window that does not start the file, a line can start earlier.
        const first = start > 0 ? chunk.indexOf(0x0a) : -1;
        if (start > 0 && first < 0) {
          carry = [chunk, ...carry];
          end = start;
          continue;
        }
        const text = Buffer.concat([chunk.subarray(first + 1), ...carry]).toString("utf8");
        const lines = text.split("\n");
        for (let i = lines.length - 1; i >= 0; i--) {
          const entry = transcriptRecord(lines[i]!);
          const step = entry && turns.read(entry)[0];
          if (step) return step.effect === "unfinished";
        }
        carry = first >= 0 ? [chunk.subarray(0, first + 1)] : [];
        end = start;
      }
      return turns.end()[0]?.effect === "unfinished";
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw new TranscriptReadError(file, error);
  }
}

/** The record of the transcript line `line`, or undefined for a line that is no record. */
function transcriptRecord(line: string): Record<string, unknown> | undefined {
  if (!line) return undefined;
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return undefined;
  }
  return record && typeof record === "object" && !Array.isArray(record)
    ? (record as Record<string, unknown>)
    : undefined;
}

/** The `reason` of the error of a `_session/history_tail` read that a failed file read stopped. */
export const HISTORY_READ_FAILED_REASON = "history_read_failed";

/**
 * The error of a `_session/history_tail` read whose replay could not read a
 * file that it needs: the root transcript, a subagent transcript, a metadata
 * file or the `subagents` folder. It is `-32603` with `data.reason`
 * {@link HISTORY_READ_FAILED_REASON}, `retryable: true`, the session and the
 * paths that failed. The answer has no updates and no cursor, and the agent
 * keeps no replay of the read. The client keeps its cursor and asks again.
 */
export function historyReadFailed(sessionId: string, error: TranscriptReadError): RequestError {
  return RequestError.internalError(
    { reason: HISTORY_READ_FAILED_REASON, retryable: true, sessionId, paths: [error.file] },
    `Failed to read the history of session ${sessionId}: ${error.message}`,
  );
}

/** The history that one `_session/history_tail` request reads. */
export type HistorySource = {
  /** The session whose updates come first: the root session, or the child session of a read of one subagent. */
  rootSessionId: string;
  /** Whether the replay reads no subagent transcript (see {@link LazySubagents}). */
  lazy: boolean;
  /** The state of the files that the replay reads; undefined when the session has no transcript. */
  state(): Promise<SourceState | undefined>;
  /**
   * A short text that names the records that the replay reads, after
   * {@link state}. Two replays with one key give the same updates. So a file
   * that changed its time or got records that no replay reads (such as the
   * progress records of a running subagent) needs no new replay. Undefined
   * when the source cannot tell.
   */
  inputKey?(): Promise<string | undefined>;
  /**
   * Runs the replay into `sink`. With `blocks`, a replay of the subagent
   * transcripts sends the kept history of each child whose transcripts did
   * not change, and keeps the history of the others (see {@link ReplayBlocks}).
   */
  replay(sink: ReplaySink, blocks?: ReplayBlocks): Promise<void>;
};

/** The subagent transcripts of a session, read before the replay (see {@link SubagentTranscripts}). */
export type StoredSubagents = {
  history: SubagentHistory;
  /**
   * The identity, size and time of the transcript of each agent of `history`
   * at the read, or undefined for a transcript that the read cannot stat.
   */
  stamps: Map<string, string | undefined>;
  /**
   * The records of the subagent `agentId`: an empty list for an agent that
   * `history` does not name. A read that fails throws a {@link TranscriptReadError}.
   */
  messages(agentId: string): Promise<SessionMessage[]>;
};

/**
 * Runs the replay of a `session/load` of the session into `sink`, with
 * `lazy` when it is set. `history` is the root history across compactions,
 * when the caller read it already; without it, the replay reads it.
 * `subagents` are the subagent transcripts, when the caller read them
 * already; without them, the replay reads them. `blocks` are the subagent
 * histories of the last replay, which it reuses (see {@link ReplayBlocks}).
 */
export type HistoryReplay = (
  sink: ReplaySink,
  lazy?: LazySubagents,
  history?: SessionMessage[],
  subagents?: StoredSubagents,
  blocks?: ReplayBlocks,
) => Promise<void>;

/**
 * The history of the root session; with `lazy`, without the subagent
 * transcripts. The root transcript comes from `transcripts`, so a read of a
 * grown transcript parses only its new lines. Without `lazy`, the subagent
 * transcripts come from `subagentTranscripts`, when it is set, so a read
 * parses only the subagent transcripts that changed.
 */
export function rootHistorySource(
  sessionId: string,
  lazy: boolean,
  replay: HistoryReplay,
  transcripts: TranscriptEntries,
  logger: { log(...args: unknown[]): void; error(...args: unknown[]): void },
  subagentTranscripts?: SubagentTranscripts,
): HistorySource {
  let file: string | undefined;
  let loaded: Promise<{ history?: SessionMessage[]; subagents?: StoredSubagents }> | undefined;
  // One read for the key and the replay, so the replay reads the records of the key.
  const load = () =>
    (loaded ??= (async () => {
      const history = file ? await storedHistory(sessionId, file, transcripts, logger) : undefined;
      const subagents =
        history && !lazy && subagentTranscripts
          ? await subagentTranscripts.read(sessionId, logger)
          : undefined;
      return { history, subagents };
    })());
  return {
    rootSessionId: sessionId,
    lazy,
    state: async () => {
      const state = await transcriptSourceState(sessionId, !lazy);
      file = state?.file;
      loaded = undefined;
      return state;
    },
    inputKey: async () => {
      const { history, subagents } = await load();
      if (!history || (!lazy && !subagents)) return undefined;
      const generation = file ? transcripts.generationOf(file) : undefined;
      if (generation === undefined) return undefined;
      return await replayInputKey(history, generation, subagents);
    },
    replay: async (sink, blocks) => {
      const { history, subagents } = await load();
      return replay(sink, lazy ? {} : undefined, history, subagents, subagents && blocks);
    },
  };
}

/**
 * The {@link HistorySource.inputKey} of a replay of the root `history` and
 * the `subagents`. Claude Code appends records, and a record keeps its
 * `uuid` and its content. A last line with no line feed is in the records
 * only when it parses, so each record is whole. So the key holds the `uuid`
 * of each root record, and the `generation` of the root transcript in
 * {@link TranscriptEntries}: a transcript that Claude Code wrote again can
 * keep the `uuid` of a record and change its content. A subagent transcript gets a record only when the
 * subagent writes one, so the key holds the stamp of each subagent
 * transcript, and needs no parse of it. A transcript with no stamp gives the
 * `uuid` of each of its records.
 */
async function replayInputKey(
  history: SessionMessage[],
  generation: number,
  subagents?: StoredSubagents,
): Promise<string> {
  const hash = createHash("sha256");
  hash.update(`generation:${generation}\n`);
  const add = (messages: SessionMessage[]) => {
    hash.update(`${messages.length}\n`);
    for (const message of messages) hash.update(`${message.uuid}\n`);
  };
  add(history);
  if (subagents) {
    const { agents, dir, directory } = subagents.history;
    hash.update(JSON.stringify([dir, directory]));
    for (const [launchId, record] of [...agents].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      hash.update(JSON.stringify([launchId, record]));
      const stamp = subagents.stamps.get(record.agentId);
      if (stamp !== undefined) hash.update(`stamp:${stamp}\n`);
      else add(await subagents.messages(record.agentId));
    }
  }
  return hash.digest("base64url").slice(0, 22);
}

/** How many bytes of subagent records {@link SubagentTranscripts} keeps, all sessions together. */
const KEPT_SUBAGENT_BYTES = 128 * 1024 * 1024;

/** How long {@link SubagentTranscripts} keeps the records of a session that no read uses. */
const KEPT_SUBAGENT_IDLE_MS = KEPT_REPLAY_IDLE_MS;

/**
 * How long after its last read {@link SubagentTranscripts} keeps a session
 * safe from the parses of other sessions. A client that follows a session
 * reads it about every 10 seconds.
 */
const KEPT_SUBAGENT_ACTIVE_MS = 60 * 1000;

/** The parse of one subagent transcript at one stamp. */
type KeptSubagent = {
  stamp: string;
  messages: Promise<SessionMessage[]>;
  /** The JSON length of the records, when the parse ended and they are kept. */
  bytes: number;
};

/**
 * The records of the subagent transcripts of the sessions that the tails
 * read. A read parses a transcript only when the replay needs its records,
 * and parses it again only when its identity, size or time changed. A
 * session with hundreds of subagents then costs one parse of each
 * transcript, not one on each tail. Two reads at one time share each parse.
 *
 * It keeps `limitBytes` of records at most, all sessions together, measured
 * as their JSON length. A parse that does not fit drops the sessions that no
 * read used for `activeMs`, read least recently first. It drops no session
 * that a read used in that time, so the replay of one session does not drop
 * the kept parses of another session that a client follows. When the parse
 * still does not fit, its records stay unkept. So the kept part of a session
 * bigger than the limit stays the same from read to read. It drops a session
 * that no read uses for {@link KEPT_SUBAGENT_IDLE_MS}.
 */
export class SubagentTranscripts {
  /** The kept parses of each session by agent id, the session read least recently first. */
  private readonly sessions = new Map<
    string,
    {
      agents: Map<string, KeptSubagent>;
      timer: ReturnType<typeof setTimeout>;
      /** The time of the last read, from `performance.now()`. */
      readAt: number;
    }
  >();
  private bytes = 0;

  constructor(
    private readonly limitBytes = KEPT_SUBAGENT_BYTES,
    private readonly activeMs = KEPT_SUBAGENT_ACTIVE_MS,
  ) {}

  /** The subagent transcripts of `sessionId` now. */
  async read(
    sessionId: string,
    logger: { error(...args: unknown[]): void },
  ): Promise<StoredSubagents> {
    const history = await subagentHistory(sessionId, { strict: true });
    const agents = this.touch(sessionId);
    const stamps = new Map<string, string | undefined>();
    for (const { agentId } of history.agents.values()) {
      if (stamps.has(agentId)) continue;
      // The stat comes before the parse: a transcript that grows between them gets another stamp next time.
      stamps.set(
        agentId,
        history.directory
          ? await stat(path.join(history.directory, `agent-${agentId}.jsonl`)).then(
              (entry) => `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeMs}`,
              () => undefined,
            )
          : undefined,
      );
    }
    for (const [agentId, kept] of agents) {
      if (stamps.get(agentId) !== kept.stamp) this.drop(sessionId, agents, agentId);
    }
    // A transcript with no kept parse that cannot be read fails the read now, before a replay
    // reads up to its launch. So an unreadable transcript costs no replay on each tail.
    if (history.directory) {
      for (const [agentId, stamp] of stamps) {
        if (stamp === undefined || agents.has(agentId)) continue;
        try {
          await assertTranscriptReadable(path.join(history.directory, `agent-${agentId}.jsonl`));
        } catch (error) {
          logger.error(`Failed to read the history of subagent ${agentId}:`, error);
          throw error;
        }
      }
    }
    const messages = async (agentId: string): Promise<SessionMessage[]> => {
      if (!stamps.has(agentId)) return [];
      const stamp = stamps.get(agentId);
      const kept = stamp !== undefined ? agents.get(agentId) : undefined;
      const entry: KeptSubagent =
        kept?.stamp === stamp && kept
          ? kept
          : {
              stamp: stamp ?? "",
              messages: readSubagentMessagesOrFail(sessionId, agentId, history),
              bytes: 0,
            };
      if (entry !== kept && stamp !== undefined) agents.set(agentId, entry);
      try {
        const list = await entry.messages;
        if (entry !== kept && stamp !== undefined)
          this.fit(sessionId, agents, agentId, entry, list);
        return list;
      } catch (error) {
        // A failed read keeps nothing: the next read tries the file again.
        if (agents.get(agentId) === entry) this.drop(sessionId, agents, agentId);
        logger.error(`Failed to read the history of subagent ${agentId}:`, error);
        throw error;
      }
    };
    return { history, stamps, messages };
  }

  /** Drops the parse of `agentId` from `agents`, and counts its bytes no more when the session still counts them. */
  private drop(sessionId: string, agents: Map<string, KeptSubagent>, agentId: string): void {
    const entry = agents.get(agentId);
    if (!entry) return;
    agents.delete(agentId);
    if (this.sessions.get(sessionId)?.agents === agents) this.bytes -= entry.bytes;
  }

  /** The kept parses of `sessionId`, now the session read most recently, with a new idle timer. */
  private touch(sessionId: string): Map<string, KeptSubagent> {
    const old = this.sessions.get(sessionId);
    if (old) {
      clearTimeout(old.timer);
      this.sessions.delete(sessionId);
    }
    const timer = setTimeout(() => this.forget(sessionId), KEPT_SUBAGENT_IDLE_MS);
    timer.unref?.();
    const agents = old?.agents ?? new Map<string, KeptSubagent>();
    this.sessions.set(sessionId, { agents, timer, readAt: performance.now() });
    return agents;
  }

  /** Keeps the ended parse `entry` of `agentId` when its records fit, see {@link SubagentTranscripts}. */
  private fit(
    sessionId: string,
    agents: Map<string, KeptSubagent>,
    agentId: string,
    entry: KeptSubagent,
    list: SessionMessage[],
  ): void {
    // A session that was dropped meanwhile keeps nothing.
    if (this.sessions.get(sessionId)?.agents !== agents || agents.get(agentId) !== entry) return;
    let bytes = 0;
    for (const message of list) bytes += JSON.stringify(message).length;
    if (bytes > this.limitBytes) {
      // It never fits: no other session goes for it.
      agents.delete(agentId);
      return;
    }
    const now = performance.now();
    for (const [other, kept] of this.sessions) {
      if (this.bytes + bytes <= this.limitBytes) break;
      // A session that a client follows keeps its parses.
      if (other !== sessionId && now - kept.readAt > this.activeMs) this.forget(other);
    }
    if (this.bytes + bytes > this.limitBytes) {
      agents.delete(agentId);
      return;
    }
    entry.bytes = bytes;
    this.bytes += bytes;
  }

  /** Drops the kept transcripts of `sessionId`. */
  forget(sessionId: string): void {
    const kept = this.sessions.get(sessionId);
    if (!kept) return;
    clearTimeout(kept.timer);
    for (const entry of kept.agents.values()) this.bytes -= entry.bytes;
    this.sessions.delete(sessionId);
  }

  /** Drops every kept transcript. */
  clear(): void {
    for (const sessionId of [...this.sessions.keys()]) this.forget(sessionId);
  }
}

/**
 * The messages of the transcript `file` of `sessionId` across compactions,
 * as `readHistoryAcrossCompactions` gives them after `getSessionMessages`,
 * from the records that `transcripts` keeps. A file that cannot be read
 * throws a {@link TranscriptReadError}.
 */
async function storedHistory(
  sessionId: string,
  file: string,
  transcripts: TranscriptEntries,
  logger: { log(...args: unknown[]): void; error(...args: unknown[]): void },
): Promise<SessionMessage[]> {
  let entries: SessionStoreEntry[];
  try {
    entries = await transcripts.read(file);
  } catch (error) {
    logger.error(`Failed to read the transcript ${file}:`, error);
    throw new TranscriptReadError(file, error);
  }
  const stored = await getSessionMessages(sessionId, { sessionStore: entriesStore(entries) });
  // The rewind cut comes first, as in a load: the dropped turns get no replay.
  // A `rewind.json` that cannot be read fails the tail as a load fails.
  let messages: SessionMessage[];
  try {
    messages = await cutAtRewindPoint(sessionId, stored, logger);
  } catch (error) {
    throw new TranscriptReadError(path.join(path.dirname(file), sessionId, "rewind.json"), error);
  }
  let incomplete = false;
  let history: SessionMessage[];
  try {
    history = await readHistoryAcrossCompactions(sessionId, messages, logger, undefined, {
      records: entries,
      strict: true,
      onIncomplete: () => (incomplete = true),
    });
  } catch (error) {
    throw new TranscriptReadError(file, error);
  }
  // A load of such a history sends no cursor, so a tail gives none either.
  if (incomplete) {
    throw new TranscriptReadError(
      file,
      new Error("the history before the last compaction does not reach the last message"),
    );
  }
  return history;
}

/**
 * The history of the subagent of the replay child session `child`: the
 * records of its own transcript only, without the root transcript and
 * without the transcripts of the subagents that it launched. A subagent
 * with no metadata or no transcript has an empty history.
 */
export function subagentHistorySource(
  sessionId: string,
  child: string,
  replay: HistoryReplay,
  logger: { error(...args: unknown[]): void },
): HistorySource {
  const launchId = replayChildLaunchId(sessionId, child)!;
  let found: { history: SubagentHistory; agentId?: string } | undefined;
  return {
    rootSessionId: child,
    lazy: true,
    state: async () => {
      if (!isSessionId(sessionId) || !(await findTranscriptOrFail(sessionId))) return undefined;
      // The metadata of each subagent, and the transcript of this one only.
      const history = await subagentHistory(sessionId, { strict: true, cwdOf: launchId });
      const agentId = history.agents.get(launchId)?.agentId;
      found = { history, agentId };
      const { signature } = await subagentTranscriptState(
        agentId && history.directory
          ? path.join(history.directory, `agent-${agentId}.jsonl`)
          : undefined,
      );
      return { signature, turnOpen: async () => false };
    },
    replay: async (sink) => {
      const messages = found?.agentId
        ? await readSubagentMessagesOrFail(sessionId, found.agentId, found.history).catch(
            (error: unknown) => {
              logger.error(`Failed to read the history of subagent ${found!.agentId}:`, error);
              throw error;
            },
          )
        : [];
      await replay(sink, { child: { launchId, messages } });
    },
  };
}

/**
 * The `_session/history_tail` reads of one connection.
 *
 * Each read keeps its recorded replay. The cursor of a page with `more`
 * names the kept replay (`p`), so the next pages do not replay the whole
 * history again. The next page comes from that replay also when the
 * transcript changed since: the last answer then holds the signature of the
 * old files, and the next tail sees the change. A read with no `p` uses the
 * kept replay when the files have its signature, which a replay of the same
 * files gives again. It also uses the kept replay when the records that the
 * replay reads have its {@link HistorySource.inputKey}. A busy session
 * changes the time of its files on each tail, also when it adds no record
 * that a replay reads. It keeps one replay for each session, the history of
 * a subagent and each request form apart, {@link KEPT_REPLAYS} at most, and
 * drops one that no read uses for {@link KEPT_REPLAY_IDLE_MS}.
 *
 * A read with a cursor that gets no update and the same positions answers
 * `unchanged`, as a read of the same files does.
 *
 * A read that cannot read a file that the replay needs fails with
 * {@link historyReadFailed}. It keeps no replay, and drops the replay of an
 * earlier read of the session.
 *
 * The root transcripts come from one {@link TranscriptEntries}, and the
 * subagent transcripts from one {@link SubagentTranscripts}. So the replay
 * of a grown transcript parses only its new lines, and only the subagent
 * transcripts that changed. With each kept replay it keeps the subagent
 * histories of that replay (see {@link ReplayBlocks}). So the next replay
 * also converts only the subagent transcripts that changed, also when the
 * parses do not fit in {@link SubagentTranscripts}.
 */
export class HistoryTails {
  private readonly kept = new Map<
    string,
    {
      id: string;
      history: RecordedHistory;
      inputKey?: string;
      /** The subagent histories of the replay (see {@link ReplayBlocks}). */
      blocks: ReplayBlocks;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly transcripts = new TranscriptEntries();
  private readonly subagentTranscripts = new SubagentTranscripts();

  /** The history of the root session (see {@link rootHistorySource}), with the transcripts of this connection. */
  rootSource(
    sessionId: string,
    lazy: boolean,
    replay: HistoryReplay,
    logger: { log(...args: unknown[]): void; error(...args: unknown[]): void },
  ): HistorySource {
    return rootHistorySource(
      sessionId,
      lazy,
      replay,
      this.transcripts,
      logger,
      this.subagentTranscripts,
    );
  }

  /**
   * @param source the history that the request reads.
   * @param filterMeta whether the client gets only the changed `_meta` keys of a tool call update.
   * @param held tells whether another live process holds the session, for the last answer.
   */
  async read(
    params: HistoryTailRequest,
    source: HistorySource,
    filterMeta: boolean,
    variant: string,
    held: () => Promise<HeldSession | undefined>,
  ): Promise<HistoryTailResponse> {
    const key = JSON.stringify([
      params.sessionId,
      params.cwd,
      variant,
      source.lazy,
      source.rootSessionId,
    ]);
    const state = await readOrFail(params.sessionId, () => source.state()).catch(
      (error: unknown) => {
        // A failed read keeps no replay, also not the one of an earlier read.
        this.dropKept(key);
        throw error;
      },
    );
    if (!state) {
      throw RequestError.resourceNotFound(params.sessionId);
    }
    const cursor = params.cursor as Partial<HistoryCursor> | undefined;
    const kept = this.kept.get(key);
    // A cursor whose `sig` matches no file signature, such as one of an older build, reads again.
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
    // The replay goes back into `kept` only after a read that did not fail.
    this.dropKept(key);
    let id: string;
    let history: RecordedHistory;
    let inputKey: string | undefined;
    let blocks = kept?.blocks ?? new ReplayBlocks();
    const turnOpen = () => readOrFail(params.sessionId, () => state.turnOpen());
    if (
      kept &&
      ((typeof cursor?.p === "string" && cursor.p === kept.id) ||
        (state.signature !== undefined && kept.history.signature === state.signature))
    ) {
      ({ id, history, inputKey } = kept);
    } else {
      inputKey = await readOrFail(params.sessionId, async () => source.inputKey?.());
      if (kept && inputKey !== undefined && kept.inputKey === inputKey) {
        // The same records: the kept replay with the signature and the turn state of the files now.
        id = kept.id;
        history = { ...kept.history, signature: state.signature, turnOpen: await turnOpen() };
      } else {
        const recorded = { signature: state.signature, turnOpen: await turnOpen() };
        let recorder = new HistoryRecorder(recorded);
        blocks.beginReplay();
        try {
          await readOrFail(params.sessionId, () => source.replay(recorder, blocks));
        } catch (error) {
          if (!(error instanceof ReusedTaskConflict)) throw error;
          // A later record reads a task of a reused block: the replay goes again with no kept block.
          blocks = new ReplayBlocks(new Set([...blocks.sharedTasks, error.shared]));
          recorder = new HistoryRecorder(recorded);
          blocks.beginReplay();
          await readOrFail(params.sessionId, () => source.replay(recorder, blocks));
        }
        blocks.endReplay();
        id = randomBytes(6).toString("base64url");
        history = recorder.recorded();
      }
    }
    this.keep(key, id, history, blocks, inputKey);
    const answer = historyTailAnswer(
      history,
      source.rootSessionId,
      params.cursor,
      params.limit ?? DEFAULT_HISTORY_TAIL_LIMIT,
      filterMeta,
      source.lazy,
    );
    if (answer.status !== "ok") return answer;
    if (answer.more) return { ...answer, cursor: { ...answer.cursor, p: id } };
    if (
      typeof cursor?.p !== "string" &&
      answer.updates.length === 0 &&
      cursor?.v === CURSOR_VERSION
    ) {
      const requested = cursorPositions(cursor);
      if (requested && sameReadPoint(cursor, requested, answer.cursor)) {
        return withHeld(
          {
            status: "unchanged",
            cursor: answer.cursor,
            turnOpen: answer.turnOpen === true,
            updates: [],
          },
          await held(),
        );
      }
    }
    return withHeld(answer, await held());
  }

  private keep(
    key: string,
    id: string,
    history: RecordedHistory,
    blocks: ReplayBlocks,
    inputKey?: string,
  ): void {
    for (const [oldKey, old] of this.kept) {
      if (this.kept.size < KEPT_REPLAYS) break;
      clearTimeout(old.timer);
      this.kept.delete(oldKey);
    }
    const timer = setTimeout(() => {
      if (this.kept.get(key)?.id === id) this.kept.delete(key);
    }, KEPT_REPLAY_IDLE_MS);
    timer.unref?.();
    this.kept.set(key, { id, history, inputKey, blocks, timer });
  }

  /** Drops the kept replay of `key`. */
  private dropKept(key: string): void {
    const kept = this.kept.get(key);
    if (!kept) return;
    clearTimeout(kept.timer);
    this.kept.delete(key);
  }

  /** Drops the kept replays and the kept transcript of `sessionId`. */
  forget(sessionId: string): void {
    for (const [key, { timer }] of this.kept) {
      if ((JSON.parse(key) as unknown[])[0] !== sessionId) continue;
      clearTimeout(timer);
      this.kept.delete(key);
    }
    this.transcripts.forgetSession(sessionId);
    this.subagentTranscripts.forget(sessionId);
  }

  /** Drops every kept replay and transcript. */
  dispose(): void {
    for (const { timer } of this.kept.values()) clearTimeout(timer);
    this.kept.clear();
    this.transcripts.clear();
    this.subagentTranscripts.clear();
  }
}

/**
 * Whether the answer `next` leaves the client where the request `cursor`
 * was: the same position in each session, the same turn state and the same
 * sent subagent states. Only the signature can differ.
 */
function sameReadPoint(
  cursor: Partial<HistoryCursor>,
  requested: HistoryCursor["s"],
  next: HistoryCursor,
): boolean {
  const keys = Object.keys(requested);
  return (
    (cursor.turnOpen === true) === (next.turnOpen === true) &&
    (cursor.t ?? "") === (next.t ?? "") &&
    keys.length === Object.keys(next.s).length &&
    keys.every((sessionId) => {
      const [count, record] = requested[sessionId]!;
      const position = next.s[sessionId];
      return position !== undefined && position[0] === count && position[1] === record;
    })
  );
}

/** Runs `read`, and turns a {@link TranscriptReadError} into {@link historyReadFailed}. */
async function readOrFail<T>(sessionId: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof TranscriptReadError) throw historyReadFailed(sessionId, error);
    throw error;
  }
}

function withHeld<T extends HistoryTailResponse>(answer: T, held: HeldSession | undefined): T {
  return held ? { ...answer, held } : answer;
}
