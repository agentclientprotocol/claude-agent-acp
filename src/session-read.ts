import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { getSessionMessages, type SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import packageJson from "../package.json" with { type: "json" };
import { claudeConfigDir, isSessionId } from "./paths.js";
import {
  findTranscript,
  readHistoryAcrossCompactions,
  readTranscriptEntriesOf,
} from "./resumed-session.js";
import { LastReportedEntity } from "./session-cursors.js";
import {
  readHeadTailOf,
  readRecentCustomTitle,
  readSidecarTitle,
  type HeadTail,
} from "./session-index/transcript-scan.js";
import { sanitizeTitle } from "./session-titles.js";
import { activeSessionMessages, readRewindPoint } from "./session-rewind.js";
import { TranscriptCache, type TranscriptSnapshot } from "./transcript-cache.js";

export const SESSION_READ_METHOD = "_session/read";
export const SESSION_READ_CAPABILITY = { supported: true } as const;

export type SessionReadFrame = {
  sessionId: string;
  update: { sessionUpdate: string; [key: string]: unknown };
  [key: string]: unknown;
};

const request = z.object({
  sessionId: z.string().trim().min(1),
  _meta: z.record(z.string(), z.unknown()).nullish(),
  cwd: z.string().refine(path.isAbsolute, "cwd must be an absolute path").nullish(),
  replayFrom: z
    .discriminatedUnion("type", [
      z.object({ type: z.literal("start") }),
      z.object({ type: z.literal("cursor"), cursorId: z.unknown().optional() }),
    ])
    .nullish(),
});

type ReadOptions = {
  protocol: 1 | 2;
  capabilities: unknown;
  cursors: boolean;
  signal?: AbortSignal;
  isOpen(sessionId: string): boolean;
  assertRoot?(sessionId: string): void;
  replay(
    sessionId: string,
    cwd: string | undefined,
    observeStorage: boolean,
    cache: TranscriptCache,
  ): Promise<{
    frames: SessionReadFrame[];
    cwd: string;
    historyEnd?: number;
    title?: string;
    storage?: SessionReadStorage;
  }>;
  send(frame: SessionReadFrame): Promise<void> | void;
};

export type SessionReadStorage = {
  transcript: string;
  version: string;
  /** Undefined when replay skipped the sidecar, null when it had no title. */
  sidecarTitle?: string | null;
};

function fileVersion(stats: BigIntStats): string {
  const { dev, ino, mode, size, mtimeNs, ctimeNs } = stats;
  return [dev, ino, mode, size, mtimeNs, ctimeNs].join(":");
}

/** Checks the transcript's metadata and the sidecar inputs read by the replay. */
async function storageUnchanged(sessionId: string, storage: SessionReadStorage): Promise<boolean> {
  try {
    // A move or a different matching project must go through the ordinary lookup.
    const transcript = await findTranscript(sessionId, { strict: true });
    if (transcript !== storage.transcript) return false;
    const matchesTranscript = async () => {
      const root = await lstat(transcript, { bigint: true });
      return root.isFile() && fileVersion(root) === storage.version;
    };
    if (!(await matchesTranscript())) return false;
    if (storage.sidecarTitle !== undefined) {
      const title = await readSidecarTitle(transcript, { strict: true });
      if ((title ?? null) !== storage.sidecarTitle) return false;
    }
    if (await readRewindPoint(sessionId, undefined, { transcript })) return false;
    return await matchesTranscript();
  } catch {
    // An uncertain probe leaves validation and errors to the ordinary replay.
    return false;
  }
}

/** These tools render their stored input and result, with no child or workspace reads. */
const ROOT_ONLY_TOOLS = new Set(["Bash", "PowerShell", "Read", "Write", "Edit", "Glob", "Grep"]);

function hasIndependentHistory(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some(
      (block) =>
        ["tool_use", "server_tool_use", "mcp_tool_use"].includes(block?.type) &&
        !ROOT_ONLY_TOOLS.has(block.name),
    )
  );
}

function currentDirectory(): string | undefined {
  try {
    return process.cwd();
  } catch {
    // The working directory could be gone; a replay with a stored cwd may still work.
    return undefined;
  }
}

/**
 * The SDK follows parent links in these records, including the branch selected by rewind.json.
 *
 * With `cache`, the records come from the kept parse of the transcript, and
 * the messages of an unchanged transcript come from the last read (see
 * {@link TranscriptCache}). The result is the same as without it.
 */
export async function readSessionTranscript(
  sessionId: string,
  cwd?: string,
  observeStorage = false,
  cache?: TranscriptCache,
) {
  if (!isSessionId(sessionId)) {
    throw RequestError.invalidParams({ sessionId }, "Read the root Claude session by its UUID.");
  }
  const transcript = await findTranscript(sessionId, { strict: true });
  if (!transcript) throw RequestError.sessionNotFound(sessionId);
  const handle = await open(transcript, "r");
  let headTail: HeadTail;
  let records: SessionStoreEntry[];
  let version: string | undefined;
  let snapshot: TranscriptSnapshot | undefined;
  try {
    const stat = await handle.stat({ bigint: true });
    if (observeStorage) version = fileVersion(stat);
    const size = Number(stat.size);
    headTail = await readHeadTailOf(handle, size);
    if (cache) {
      snapshot = await cache.read(transcript, { handle, size });
      records = snapshot.entries;
    } else {
      records = await readTranscriptEntriesOf(transcript, handle, size);
    }
  } finally {
    await handle.close();
  }
  let sidecarTitle: string | null | undefined;
  const readTitle = async (file: string) => {
    const title = await readSidecarTitle(file, { strict: true });
    sidecarTitle = title ?? null;
    return title;
  };
  const title =
    records[0]?.isSidechain === true
      ? undefined
      : ((await readRecentCustomTitle(transcript, headTail, readTitle)) ??
        lastRecordedTitle(records, "custom-title", "customTitle") ??
        lastRecordedTitle(records, "ai-title", "aiTitle"));
  const dir = cwd ?? records.find((r) => typeof r.cwd === "string" && path.isAbsolute(r.cwd))?.cwd;
  const effectiveCwd = typeof dir === "string" ? dir : process.cwd();
  const options = {
    dir: effectiveCwd,
    sessionStore: { append: async () => {}, load: async () => records },
  };
  const rewind = await readRewindPoint(sessionId, undefined, { transcript });
  const history = async () => {
    const chain = await getSessionMessages(sessionId, options);
    const retained = activeSessionMessages(chain, rewind);
    return readHistoryAcrossCompactions(sessionId, retained, undefined, effectiveCwd, records);
  };
  // The messages depend only on the records, the directory and the rewind point.
  const messages =
    cache && snapshot
      ? await cache.memo(
          transcript,
          snapshot.version,
          json(["root", effectiveCwd, rewind ?? null]),
          history,
        )
      : await history();
  return {
    messages,
    cwd: effectiveCwd,
    transcript,
    title: title && sanitizeTitle(title),
    storage:
      version &&
      !rewind &&
      !messages.some((message) =>
        hasIndependentHistory((message.message as { content?: unknown } | null)?.content),
      )
        ? { transcript, version, sidecarTitle }
        : undefined,
  };
}

/**
 * The `field` of the last `type` record of the snapshot, undefined when it is
 * empty. The SDK reads the head and tail 64 KB windows instead, so a large
 * tool result appended after the last `ai-title` would hide it from the read
 * and change the title of an unchanged session.
 */
function lastRecordedTitle(
  records: SessionStoreEntry[],
  type: string,
  field: string,
): string | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]!;
    const value = record.type === type ? (record as Record<string, unknown>)[field] : undefined;
    if (typeof value === "string") return value || undefined;
  }
  return undefined;
}

function invalidCursor(): RequestError {
  return RequestError.invalidParams(
    { reason: "invalid_cursor" },
    "This cursor cannot continue the replay. Read from start.",
  );
}

function alreadyOpen(sessionId: string): RequestError {
  return RequestError.invalidRequest(
    { reason: "session_already_open", sessionId },
    "The session is open or changing on this connection. Retry after it closes.",
  );
}

function json(value: unknown): string {
  return JSON.stringify(value, (_key, member: unknown) =>
    member && typeof member === "object" && !Array.isArray(member)
      ? Object.fromEntries(
          Object.keys(member)
            .sort()
            .map((key) => [key, (member as Record<string, unknown>)[key]]),
        )
      : member,
  );
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("base64url");
}

// A cursor carries the number of delivered updates per session. Its digest binds
// those counts to the rendering options, exact history prefixes and post-replay metadata.
const lengths = z.record(z.string(), z.int().nonnegative());
function decodeLengths(id: string): Map<string, number> {
  const match = /^read:v1:[\w-]{43}\.([\w-]+)$/.exec(id);
  if (match) {
    try {
      return new Map(
        Object.entries(
          lengths.parse(JSON.parse(Buffer.from(match[1]!, "base64url").toString("utf8"))),
        ),
      );
    } catch {
      /* Invalid and expired cursors have the same recovery. */
    }
  }
  throw invalidCursor();
}

function snapshot(
  frames: SessionReadFrame[],
  root: string,
  protocol: 1 | 2,
  scope: string,
  previous?: string,
  historyEnd = frames.length,
) {
  const saved = previous ? decodeLengths(previous) : new Map<string, number>();
  const streams = new Map<
    string,
    {
      count: number;
      history: ReturnType<typeof createHash>;
      prefix: string;
    }
  >();
  const entities = new LastReportedEntity();
  const outgoing: SessionReadFrame[] = [];
  for (const [index, frame] of frames.entries()) {
    const { sessionId, update } = frame;
    // The renderer emits each child's final state on its parent after all messages.
    // A later parent message precedes that same state in the next full replay.
    const boundary = update.sessionUpdate === "replay_complete";
    const key =
      index < historyEnd || boundary
        ? sessionId
        : json([sessionId, update.sessionUpdate, update.sessionId ?? update.subagentSessionId]);
    let stream = streams.get(key);
    if (!stream) {
      stream = {
        count: 0,
        history: createHash("sha256"),
        prefix: digest(""),
      };
      streams.set(key, stream);
    }
    const before = saved.get(key);
    if (boundary) {
      if (before === undefined || sessionId === root || stream.count > before) outgoing.push(frame);
    } else {
      stream.history.update(json(frame) + "\n");
      stream.count++;
      if (stream.count === before) stream.prefix = stream.history.copy().digest("base64url");
      if (before === undefined || stream.count > before) outgoing.push(frame);
      entities.sending(frame, protocol);
    }
  }

  function cursor(prefix: boolean) {
    const counts = new Map<string, number>();
    const hashes = new Map<string, string>();
    for (const [id, stream] of streams) {
      const count = prefix ? saved.get(id) : stream.count;
      if (count === undefined) continue;
      if (count > stream.count) throw invalidCursor();
      counts.set(id, count);
      hashes.set(id, prefix ? stream.prefix : stream.history.copy().digest("base64url"));
    }
    const encoded = Buffer.from(json(Object.fromEntries(counts))).toString("base64url");
    return "read:v1:" + digest(json([scope, encoded, Object.fromEntries(hashes)])) + "." + encoded;
  }

  if (previous && cursor(true) !== previous) throw invalidCursor();
  const anchor = entities.after(root);
  if (previous && !anchor) throw invalidCursor();
  return { outgoing, anchor, cursorId: anchor ? cursor(false) : undefined };
}

/** How many transcript files a connection keeps parsed: the root and the subagent transcripts. */
const KEPT_TRANSCRIPTS = 1024;

/** How many bytes of transcript lines a connection keeps parsed, all files together. */
const KEPT_TRANSCRIPT_BYTES = 256 * 1024 * 1024;

type Checkpoint = {
  cursorId: string;
  scope: string;
  requestedCwd: string | undefined;
  cwd: string;
  processCwd: string;
  storage: SessionReadStorage;
  boundaries: SessionReadFrame[];
  title?: string;
};

/** A read owns only a replay on this connection. Closing it invalidates the pending delivery. */
export class SessionReads {
  private readonly active = new Map<string, { invalidated: boolean }>();

  private readonly transitions = new Map<string, number>();

  private readonly checkpoints = new Map<string, Checkpoint>();

  /**
   * The parsed transcripts of the reads on this connection. A poll parses
   * only the lines that Claude Code appended since the last read, and reuses
   * the messages of each transcript that did not change.
   */
  private readonly cache = new TranscriptCache({
    files: KEPT_TRANSCRIPTS,
    bytes: KEPT_TRANSCRIPT_BYTES,
  });

  /** Drops the parsed transcripts of the connection. */
  dispose(): void {
    this.cache.clear();
  }

  /** Reserve a session before load, resume, close or delete can yield. */
  async transition<T>(
    sessionId: string | undefined,
    kind: "open" | "close",
    run: () => Promise<T>,
  ): Promise<T> {
    if (sessionId === undefined) return run();
    const read = this.active.get(sessionId);
    if (read) {
      if (kind === "open") throw alreadyOpen(sessionId);
      read.invalidated = true;
    }
    this.checkpoints.delete(sessionId);
    // An open session refuses reads, and a closed one changes its files.
    this.cache.forgetSession(sessionId);
    this.transitions.set(sessionId, (this.transitions.get(sessionId) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const remaining = this.transitions.get(sessionId)! - 1;
      if (remaining === 0) this.transitions.delete(sessionId);
      else this.transitions.set(sessionId, remaining);
    }
  }

  async read(params: unknown, options: ReadOptions): Promise<{ cursorId?: string }> {
    const parsed = request.safeParse(params);
    if (!parsed.success)
      throw RequestError.invalidParams(undefined, parsed.error.issues[0]?.message);
    const { sessionId, replayFrom } = parsed.data;
    const cwd = parsed.data.cwd ?? undefined;
    const previous = replayFrom?.type === "cursor" ? replayFrom.cursorId : undefined;
    if (
      replayFrom?.type === "cursor" &&
      (typeof previous !== "string" || !previous || !options.cursors)
    )
      throw invalidCursor();
    const cursor = typeof previous === "string" ? previous : undefined;
    if (this.active.has(sessionId)) throw alreadyOpen(sessionId);
    const read = { invalidated: false };
    const check = () => {
      if (options.signal?.aborted) throw RequestError.requestCancelled();
      if (read.invalidated || this.transitions.has(sessionId) || options.isOpen(sessionId))
        throw alreadyOpen(sessionId);
    };
    check();
    options.assertRoot?.(sessionId);
    this.active.set(sessionId, read);
    const useCursor = options.cursors && replayFrom != null;
    const processCwd = useCursor ? currentDirectory() : undefined;
    const scopeFor = (effectiveCwd: string) =>
      json([
        sessionId,
        effectiveCwd,
        claudeConfigDir(),
        options.protocol,
        options.capabilities,
        packageJson.version,
      ]);
    const replay = async () => {
      try {
        const view = await options.replay(sessionId, cwd, useCursor, this.cache);
        if (options.protocol === 1 && view.title)
          view.frames.push({
            sessionId,
            update: { sessionUpdate: "session_info_update", title: view.title },
          });
        return view;
      } catch (error) {
        check();
        if (error instanceof RequestError) throw error;
        const file = (error as { path?: string } | null)?.path;
        throw RequestError.internalError(
          {
            sessionId,
            reason: "history_read_failed",
            retryable: true,
            ...(file && { paths: [file] }),
          },
          `Could not read the history of ${sessionId}. Retry the read. ${String(error)}`,
        );
      }
    };
    const deliver = async (
      outgoing: SessionReadFrame[],
      cursorId: string | undefined,
      title: string | undefined,
    ) => {
      for (const frame of outgoing) {
        check();
        await options.send(frame);
      }
      // On v2 the title is current session info, outside the replay cursor.
      if (options.protocol === 2 && (title || useCursor)) {
        check();
        await options.send({
          sessionId,
          update: { sessionUpdate: "session_info_update", title: title || null },
        });
      }
      check();
      return cursorId ? { cursorId } : {};
    };
    try {
      const cached = cursor ? this.checkpoints.get(sessionId) : undefined;
      if (
        cached &&
        cached.cursorId === cursor &&
        (cached.requestedCwd === cwd || cached.cwd === cwd) &&
        cached.processCwd === processCwd &&
        cached.scope === scopeFor(cached.cwd) &&
        (await storageUnchanged(sessionId, cached.storage)) &&
        cached.processCwd === currentDirectory()
      ) {
        return await deliver(cached.boundaries, cached.cursorId, cached.title);
      }
      check();
      if (useCursor) this.checkpoints.delete(sessionId);
      const { frames, cwd: effectiveCwd, historyEnd, title, storage } = await replay();
      check();
      if (!useCursor) return await deliver(frames, undefined, title);
      const scope = scopeFor(effectiveCwd);
      const { outgoing, cursorId, anchor } = snapshot(
        frames,
        sessionId,
        options.protocol,
        scope,
        cursor,
        historyEnd,
      );
      let verifiedStorage = storage;
      const isRootBoundary = (frame: SessionReadFrame) =>
        frame.sessionId === sessionId && frame.update.sessionUpdate === "replay_complete";
      if (cursorId && cursorId !== cursor) {
        // A terminal can append or rewind between the reads of the root and a child.
        const again = await replay();
        check();
        if (
          again.cwd !== effectiveCwd ||
          again.historyEnd !== historyEnd ||
          frames.length !== again.frames.length ||
          frames.some((frame, i) => json(frame) !== json(again.frames[i]))
        ) {
          throw RequestError.internalError(
            { sessionId, retryable: true },
            "History changed during the read. Retry with the last successful cursor.",
          );
        }
        if (
          again.storage?.transcript !== storage?.transcript ||
          again.storage?.version !== storage?.version ||
          again.storage?.sidecarTitle !== storage?.sidecarTitle
        ) {
          verifiedStorage = undefined;
        }
        const end = outgoing.findIndex(isRootBoundary);
        outgoing.splice(end < 0 ? outgoing.length : end, 0, {
          sessionId,
          update: {
            sessionUpdate: "cursor_update",
            cursorId,
            anchor,
            capabilities: { read: {} },
          },
        });
      }
      // Pair the cursor only with the inputs read by its render, never a later append.
      const result = await deliver(outgoing, cursorId, title);
      check();
      if (cursorId && verifiedStorage && processCwd && processCwd === currentDirectory()) {
        this.checkpoints.set(sessionId, {
          cursorId,
          scope,
          requestedCwd: cwd,
          cwd: effectiveCwd,
          processCwd,
          storage: verifiedStorage,
          boundaries: frames.filter(isRootBoundary),
          title,
        });
        if (this.checkpoints.size > 32) {
          this.checkpoints.delete(this.checkpoints.keys().next().value!);
        }
      }
      return result;
    } finally {
      this.active.delete(sessionId);
    }
  }
}
