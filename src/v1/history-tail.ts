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
import { findTranscript, readHistoryAcrossCompactions } from "../resumed-session.js";
import { cutAtRewindPoint } from "../session-rewind.js";
import { entriesStore, TranscriptEntries } from "../transcript-entries.js";
import {
  readSubagentMessages,
  subagentHistory,
  type SubagentHistory,
} from "../subagent-history.js";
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
 * that a read with {@link LazySubagents} sent, so the next read sends only
 * the states that changed. A client keeps the cursor as it is and sends it
 * back.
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
 *
 * With `lazy`, the replay read no subagent transcript (see
 * {@link LazySubagents}). A session of the cursor that the replay does not
 * have is then a subagent whose history comes on request: the answer drops
 * it from the cursor. The root session of the cursor must still be there.
 * The last answer also leaves out each subagent state whose hash is in the
 * `t` of the cursor, and its cursor holds the hashes of all states in `t`.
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
    const last = updates?.findLastIndex((update) => update.record === position[1]) ?? -1;
    if (last < 0) return { status: "rewritten", updates: [] };
    known[sessionId] = position;
    starts.set(sessionId, last + 1);
  }
  const sentStates = lazy ? sentStateHashes(cursor) : undefined;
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
        return {
          status: "ok",
          // A page keeps the state hashes of the request for the last page.
          cursor: {
            v: CURSOR_VERSION,
            ...(sentStates !== undefined ? { t: sentStates.join("") } : {}),
            s: positions,
          },
          updates,
          more: true,
        };
      }
      const notification = sent.body.get(item);
      if (notification) updates.push(notification);
      count++;
    }
    positions[sessionId] = [recorded.length, recorded.at(-1)!.record];
  }
  const stateHashes: string[] = [];
  for (const notification of sent.trailer) {
    if (!lazy) {
      updates.push(notification);
      continue;
    }
    const hash = stateHash(notification);
    stateHashes.push(hash);
    if (!sentStates?.includes(hash)) updates.push(notification);
  }
  return {
    status: "ok",
    cursor: {
      v: CURSOR_VERSION,
      ...(history.signature !== undefined ? { sig: history.signature } : {}),
      turnOpen: history.turnOpen,
      ...(lazy ? { t: stateHashes.join("") } : {}),
      s: positions,
    },
    updates,
    turnOpen: history.turnOpen,
  };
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
  const file = await findTranscript(sessionId);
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

async function transcriptSignature(
  file: string,
  sessionId: string,
  withSubagents: boolean,
): Promise<string | undefined> {
  try {
    const main = await stat(file);
    const parts = [`${main.size}:${main.mtimeMs}`];
    // A rewind cuts the history in `rewind.json` and leaves the transcript as it is.
    parts.push(
      await stat(path.join(path.dirname(file), sessionId, "rewind.json")).then(
        (entry) => `rewind:${entry.size}:${entry.mtimeMs}`,
        () => "rewind:none",
      ),
    );
    const subagents = path.join(path.dirname(file), sessionId, "subagents");
    let names: string[] = [];
    try {
      if (withSubagents) names = (await readdir(subagents)).sort();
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

/** The history that one `_session/history_tail` request reads. */
export type HistorySource = {
  /** The session whose updates come first: the root session, or the child session of a read of one subagent. */
  rootSessionId: string;
  /** Whether the replay reads no subagent transcript (see {@link LazySubagents}). */
  lazy: boolean;
  /** The state of the files that the replay reads; undefined when the session has no transcript. */
  state(): Promise<SourceState | undefined>;
  /** Runs the replay into `sink`. */
  replay(sink: ReplaySink): Promise<void>;
};

/**
 * Runs the replay of a `session/load` of the session into `sink`, with
 * `lazy` when it is set. `history` is the root history across compactions,
 * when the caller read it already; without it, the replay reads it.
 */
export type HistoryReplay = (
  sink: ReplaySink,
  lazy?: LazySubagents,
  history?: SessionMessage[],
) => Promise<void>;

/**
 * The history of the root session; with `lazy`, without the subagent
 * transcripts. The root transcript comes from `transcripts`, so a read of a
 * grown transcript parses only its new lines.
 */
export function rootHistorySource(
  sessionId: string,
  lazy: boolean,
  replay: HistoryReplay,
  transcripts: TranscriptEntries,
  logger: { log(...args: unknown[]): void; error(...args: unknown[]): void },
): HistorySource {
  let file: string | undefined;
  return {
    rootSessionId: sessionId,
    lazy,
    state: async () => {
      const state = await transcriptSourceState(sessionId, !lazy);
      file = state?.file;
      return state;
    },
    replay: async (sink) =>
      replay(
        sink,
        lazy ? {} : undefined,
        file ? await storedHistory(sessionId, file, transcripts, logger) : undefined,
      ),
  };
}

/**
 * The messages of the transcript `file` of `sessionId` across compactions,
 * as `readHistoryAcrossCompactions` gives them after `getSessionMessages`,
 * from the records that `transcripts` keeps. Undefined when the file cannot
 * be read: the replay then reads the history itself.
 */
async function storedHistory(
  sessionId: string,
  file: string,
  transcripts: TranscriptEntries,
  logger: { log(...args: unknown[]): void; error(...args: unknown[]): void },
): Promise<SessionMessage[] | undefined> {
  let entries: SessionStoreEntry[];
  try {
    entries = await transcripts.read(file);
  } catch (error) {
    logger.error(`Failed to read the transcript ${file}:`, error);
    return undefined;
  }
  // The rewind cut comes first, as in a load: the dropped turns get no replay.
  const messages = await cutAtRewindPoint(
    sessionId,
    await getSessionMessages(sessionId, { sessionStore: entriesStore(entries) }),
    logger,
  );
  return readHistoryAcrossCompactions(sessionId, messages, logger, undefined, entries);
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
      if (!isSessionId(sessionId) || !(await findTranscript(sessionId))) return undefined;
      const history = await subagentHistory(sessionId);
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
        ? await readSubagentMessages(sessionId, found.agentId, found.history, logger)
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
 * files gives again. It keeps one replay for each session, the history of a
 * subagent and each request form apart, {@link KEPT_REPLAYS} at most, and
 * drops one that no read uses for {@link KEPT_REPLAY_IDLE_MS}.
 *
 * The root transcripts come from one {@link TranscriptEntries}, so the
 * replay of a grown transcript parses only its new lines.
 */
export class HistoryTails {
  private readonly kept = new Map<
    string,
    { id: string; history: RecordedHistory; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly transcripts = new TranscriptEntries();

  /** The history of the root session (see {@link rootHistorySource}), with the transcripts of this connection. */
  rootSource(
    sessionId: string,
    lazy: boolean,
    replay: HistoryReplay,
    logger: { log(...args: unknown[]): void; error(...args: unknown[]): void },
  ): HistorySource {
    return rootHistorySource(sessionId, lazy, replay, this.transcripts, logger);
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
    const state = await source.state();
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
    const key = JSON.stringify([
      params.sessionId,
      params.cwd,
      variant,
      source.lazy,
      source.rootSessionId,
    ]);
    const kept = this.kept.get(key);
    if (kept) {
      clearTimeout(kept.timer);
      this.kept.delete(key);
    }
    let id: string;
    let history: RecordedHistory;
    if (
      kept &&
      ((typeof cursor?.p === "string" && cursor.p === kept.id) ||
        (state.signature !== undefined && kept.history.signature === state.signature))
    ) {
      ({ id, history } = kept);
    } else {
      const recorder = new HistoryRecorder({
        signature: state.signature,
        turnOpen: await state.turnOpen(),
      });
      await source.replay(recorder);
      id = randomBytes(6).toString("base64url");
      history = recorder.recorded();
    }
    this.keep(key, id, history);
    const answer = historyTailAnswer(
      history,
      source.rootSessionId,
      params.cursor,
      params.limit ?? DEFAULT_HISTORY_TAIL_LIMIT,
      filterMeta,
      source.lazy,
    );
    if (answer.status !== "ok") return answer;
    if (!answer.more) return withHeld(answer, await held());
    return { ...answer, cursor: { ...answer.cursor, p: id } };
  }

  private keep(key: string, id: string, history: RecordedHistory): void {
    for (const [oldKey, old] of this.kept) {
      if (this.kept.size < KEPT_REPLAYS) break;
      clearTimeout(old.timer);
      this.kept.delete(oldKey);
    }
    const timer = setTimeout(() => {
      if (this.kept.get(key)?.id === id) this.kept.delete(key);
    }, KEPT_REPLAY_IDLE_MS);
    timer.unref?.();
    this.kept.set(key, { id, history, timer });
  }

  /** Drops the kept replays and the kept transcript of `sessionId`. */
  forget(sessionId: string): void {
    for (const [key, { timer }] of this.kept) {
      if ((JSON.parse(key) as unknown[])[0] !== sessionId) continue;
      clearTimeout(timer);
      this.kept.delete(key);
    }
    this.transcripts.forgetSession(sessionId);
  }

  /** Drops every kept replay and transcript. */
  dispose(): void {
    for (const { timer } of this.kept.values()) clearTimeout(timer);
    this.kept.clear();
    this.transcripts.clear();
  }
}

function withHeld<T extends HistoryTailResponse>(answer: T, held: HeldSession | undefined): T {
  return held ? { ...answer, held } : answer;
}
