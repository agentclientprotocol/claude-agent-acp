import {
  getSessionMessages,
  importSessionToStore,
  type SessionMessage,
  type SessionStore,
  type SessionStoreEntry,
} from "@anthropic-ai/claude-agent-sdk";
import { open, readdir, stat, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { isCompactSummaryMessage } from "./context-compaction.js";
import { projectsRoot } from "./paths.js";
import { readPersistedSessionMode } from "./session-mode-persistence.js";
import { errorCode } from "./session-index/project-dirs.js";
import { SessionTiming } from "./session-timing.js";
import { withReplyBranches } from "./transcript-branches.js";

/** The size of one backward read of a transcript. */
const TAIL_CHUNK_BYTES = 64 * 1024;

type ResumeLogger = {
  log: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

export type ResumedSessionSnapshot = {
  messages?: SessionMessage[];
  model?: string;
};

/** Return the concrete model recorded by the last real assistant response.
 * Claude Code restores a resumed query from this same transcript field.
 * Synthetic assistant records use angle-bracket placeholders and do not
 * describe a model the resumed query can run. */
export function resumedModelFromTranscript(messages: SessionMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const entry = messages[index];
    if (
      entry?.type !== "assistant" ||
      entry.parent_tool_use_id != null ||
      entry.parent_agent_id != null ||
      !entry.message ||
      typeof entry.message !== "object"
    ) {
      continue;
    }
    const model = concreteModel((entry.message as { model?: unknown }).model);
    if (model) return model;
  }
  return undefined;
}

/** The model name, or undefined for a missing or a synthetic `<…>` model. */
function concreteModel(model: unknown): string | undefined {
  if (typeof model !== "string") return undefined;
  const name = model.trim();
  return name.length > 0 && !/^<[^>]+>$/.test(name) ? name : undefined;
}

/** Read the resume model from the local transcript without starting a Claude
 * control request. This is intentionally on the load critical path. */
export async function readResumedSession(
  sessionId: string,
  logger?: ResumeLogger,
): Promise<ResumedSessionSnapshot> {
  const timing = new SessionTiming(logger, "models", sessionId);
  try {
    // Deliberately search all project directories, matching replaySessionHistory.
    // A client may reopen a session from a worktree or normalized path that is
    // different from the directory under which Claude persisted the transcript.
    const messages = await getSessionMessages(sessionId);
    const model = resumedModelFromTranscript(messages);
    timing.phase("read-transcript", ` messages=${messages.length} model=${model ?? "unknown"}`);
    return { messages, model };
  } catch (error) {
    timing.phase("read-transcript", " outcome=error");
    logger?.error(`Failed to read transcript for resumed session ${sessionId}:`, error);
    return {};
  }
}

/**
 * Read the messages of a session from its first prompt on, given the
 * `getSessionMessages` chain of the session.
 *
 * `getSessionMessages` follows `parentUuid` links. Claude Code writes each
 * `compact_boundary` with `parentUuid: null`, so after a compaction the chain
 * starts at its summary. The boundary keeps the last message before it in
 * `logicalParentUuid`. For a chain that starts at a summary, this links each
 * boundary to that message and reads the transcript through
 * `getSessionMessages` again. For a session compacted twice, the result has
 * both summaries and the messages before, between and after them. The result
 * ends at the last message of `messages`. A chain not starting at a summary
 * is returned unchanged. In lenient mode a failed read or a result missing
 * that last message also returns the supplied chain.
 *
 * `dir` is the project directory of the first read: both reads then resolve
 * the same transcript file. Without it, all project directories are searched.
 *
 * `options.records` supplies already-read records; otherwise they are loaded
 * from `dir`. `strict` rethrows read/link failures and includes reply branches.
 * Without it, failures are logged and only the supplied post-compaction chain
 * is returned. `onIncomplete` explicitly signals missing history; a caught
 * read/link exception is passed to it, while an unavailable prefix has no error.
 *
 * The preserved-message metadata of each boundary is dropped. With it,
 * `getSessionMessages` moves the messages that a compaction kept to after the
 * summary, and the relinked boundary then leads from them back to the summary:
 * the chain loops and ends there. Without it, the kept messages stay where
 * they were said, before the boundary.
 */
export async function readHistoryAcrossCompactions(
  sessionId: string,
  messages: SessionMessage[],
  logger?: ResumeLogger,
  dir?: string,
  options: {
    records?: SessionStoreEntry[];
    strict?: boolean;
    onIncomplete?(error?: unknown): void;
  } = {},
): Promise<SessionMessage[]> {
  if (!isCompactSummaryMessage(messages[0])) return messages;
  try {
    const records = options.records ?? (await loadFullSessionHistory(sessionId, dir));
    const positions = recordPositions(records);
    const entries = records.map((entry) =>
      linkCompactBoundary(entry, positions, sessionId, logger, options.onIncomplete),
    );
    const read = (records: SessionStoreEntry[]) =>
      getSessionMessages(sessionId, {
        dir,
        sessionStore: { append: async () => {}, load: async () => records },
      });
    // `_session/read` gives `messages` with the branches of each model reply,
    // and passes its records: the history before it gets them too.
    const history = options.strict
      ? await withReplyBranches(entries, await read(entries), read)
      : await read(entries);
    const leaf = messages.at(-1)?.uuid;
    const end = history.findIndex((message) => message.uuid === leaf);
    if (end < 0) {
      if (options.strict) throw new Error("Compacted history does not reach the active branch");
      options.onIncomplete?.();
      logger?.error(
        `The history before the last compaction of session ${sessionId} does not reach message ${leaf}: replaying the messages after it`,
      );
      return messages;
    }
    return history.slice(0, end + 1);
  } catch (error) {
    if (options.strict) throw error;
    options.onIncomplete?.(error);
    logger?.error(
      `Failed to read the history before the last compaction of session ${sessionId}:`,
      error,
    );
    return messages;
  }
}

/** Every record of a session's transcript, including the inactive branches
 *  and the history before a compaction that `getSessionMessages` leaves out.
 *  Without `dir`, all project directories are searched. */
export async function loadFullSessionHistory(
  sessionId: string,
  dir?: string,
): Promise<SessionStoreEntry[]> {
  const entries: SessionStoreEntry[] = [];
  const store: SessionStore = {
    append: async (_key, batch) => {
      entries.push(...batch);
    },
    load: async () => null,
  };
  await importSessionToStore(sessionId, store, { dir, includeSubagents: false });
  return entries;
}

/** The position of each record of a transcript, by its uuid. */
export function recordPositions(entries: readonly SessionStoreEntry[]): Map<unknown, number> {
  return new Map(
    entries.flatMap((entry, index) =>
      typeof entry.uuid === "string" ? [[entry.uuid, index]] : [],
    ),
  );
}

/**
 * The uuid of the record that `entry` follows, given the `positions` of the
 * records of its transcript: its `parentUuid`, or for a compaction boundary,
 * the message before the compaction.
 *
 * Claude Code can write a boundary whose `logicalParentUuid` is not in the
 * transcript: it lists the message in `compactMetadata.preservedMessages`, but
 * does not write it. Such a boundary follows
 * `compactMetadata.preservedSegment.tailUuid`, the `logicalParentUuid` of the
 * other boundaries, when that message comes before the boundary in the file.
 * In a fork, the boundary is the first record and the preserved messages come
 * after it: the boundary then keeps its `logicalParentUuid`.
 */
export function recordParentUuid(
  entry: SessionStoreEntry,
  positions: ReadonlyMap<unknown, number>,
): string | undefined {
  if (typeof entry.parentUuid === "string" && entry.parentUuid) return entry.parentUuid;
  const logical = entry.logicalParentUuid;
  if (typeof logical !== "string") return undefined;
  if (positions.has(logical) || entry.type !== "system" || entry.subtype !== "compact_boundary") {
    return logical;
  }
  const tail = preservedTail(entry);
  const tailAt = tail === undefined ? undefined : positions.get(tail);
  const at = positions.get(entry.uuid);
  return tailAt !== undefined && at !== undefined && tailAt < at ? tail : logical;
}

function preservedTail(entry: SessionStoreEntry): string | undefined {
  const segment = (entry.compactMetadata as { preservedSegment?: unknown } | undefined)
    ?.preservedSegment;
  const tail = (segment as { tailUuid?: unknown } | null | undefined)?.tailUuid;
  return typeof tail === "string" ? tail : undefined;
}

/** The record unchanged, or a compaction boundary linked to the message
 *  before it (see {@link recordParentUuid}). */
function linkCompactBoundary(
  entry: SessionStoreEntry,
  positions: ReadonlyMap<unknown, number>,
  sessionId: string,
  logger?: ResumeLogger,
  onIncomplete?: () => void,
): SessionStoreEntry {
  if (
    entry.type !== "system" ||
    entry.subtype !== "compact_boundary" ||
    typeof entry.logicalParentUuid !== "string"
  ) {
    return entry;
  }
  const logical = entry.logicalParentUuid;
  const parentUuid = recordParentUuid({ ...entry, parentUuid: null }, positions) ?? logical;
  if (parentUuid !== logical) {
    logger?.log(
      `The compaction ${entry.uuid} of session ${sessionId} follows message ${logical}, which is not in the transcript: linking it to the last preserved message ${parentUuid}`,
    );
  } else if (!positions.has(logical) && !positions.has(preservedTail(entry))) {
    onIncomplete?.();
    logger?.error(
      `The compaction ${entry.uuid} of session ${sessionId} follows message ${logical}, which is not in the transcript: leaving out the history before it`,
    );
  }
  const compactMetadata: Record<string, unknown> =
    typeof entry.compactMetadata === "object" && entry.compactMetadata !== null
      ? { ...entry.compactMetadata }
      : {};
  delete compactMetadata.preservedSegment;
  delete compactMetadata.preservedMessages;
  return { ...entry, parentUuid, compactMetadata };
}

/** What a resume restores from the end of the local transcript. */
export type ResumedTail = {
  model?: string;
  /** The saved mode, subject to startup policy. */
  persistedMode?: string;
  /** The last permission mode of the main thread. See {@link TailScan}. */
  permissionMode?: string;
};

/**
 * Read the resume model and the permission mode of a session from the end
 * of its local transcript.
 *
 * A resume needs only these two values, not the messages. The transcript file
 * is read backwards until both are known, so the cost does not grow with the
 * length of the session. A session without a local transcript file falls back
 * to {@link readResumedSession} for the model.
 *
 * A caller that already has the model passes `withModel: false`. The read then
 * looks for the permission mode only and has no fallback.
 */
export async function readResumedTail(
  sessionId: string,
  logger?: ResumeLogger,
  withModel = true,
): Promise<ResumedTail> {
  const timing = new SessionTiming(logger, "models", sessionId);
  try {
    const filePath = await findTranscript(sessionId);
    if (filePath) {
      const { tail, anchor } = await lastTailRecords(filePath, withModel);
      const persisted = await readPersistedSessionMode(sessionId, logger, {
        transcript: filePath,
        anchor,
      });
      if (persisted !== undefined) tail.persistedMode = persisted;
      timing.phase(
        "read-transcript-tail",
        ` model=${tail.model ?? "unknown"} permissionMode=${tail.permissionMode ?? "unknown"}`,
      );
      return tail;
    }
  } catch (error) {
    timing.phase("read-transcript-tail", " outcome=error");
    logger?.error(`Failed to read the transcript tail of resumed session ${sessionId}:`, error);
  }
  return withModel ? { model: (await readResumedSession(sessionId, logger)).model } : {};
}

/** The first non-empty regular transcript file in project-directory order. */
export async function findTranscript(
  sessionId: string,
  options?: { strict: boolean },
): Promise<string | undefined> {
  // An id such as `../../x` names a file outside the project directories.
  if (path.basename(sessionId) !== sessionId) return undefined;
  const projects = projectsRoot();
  let directories: string[];
  try {
    directories = await readdir(projects);
  } catch (error) {
    if (options?.strict && errorCode(error) !== "ENOENT") throw error;
    return undefined;
  }
  let lookupError: unknown;
  for (const directory of directories) {
    const candidate = path.join(projects, directory, `${sessionId}.jsonl`);
    try {
      const info = await stat(candidate);
      if (isStoredTranscript(info)) return candidate;
    } catch (error) {
      if (options?.strict && errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTDIR")
        lookupError ??= error;
      // Not in this project directory.
    }
  }
  if (lookupError) throw lookupError;
  return undefined;
}

/** Whether a candidate can hold a stored conversation. */
export function isStoredTranscript(stats: { isFile(): boolean; size: number }): boolean {
  return stats.isFile() && stats.size > 0;
}

/** Read the records once so the SDK projects the active branch and its compactions
 * from the same bytes. An unfinished JSON line can be completed by the next poll. */
export async function readTranscriptEntries(file: string): Promise<SessionStoreEntry[]> {
  const handle = await open(file, "r");
  try {
    return await readTranscriptEntriesOf(file, handle, (await handle.stat()).size);
  } finally {
    await handle.close();
  }
}

export async function readTranscriptEntriesOf(
  file: string,
  handle: FileHandle,
  size: number,
  options: { signal?: AbortSignal; onMalformedLine?(): void } = {},
): Promise<SessionStoreEntry[]> {
  if (size === 0) return [];
  try {
    const records: SessionStoreEntry[] = [];
    const readLine = (line: string) => {
      if (!line.trim()) return;
      try {
        const record = JSON.parse(line);
        if (record && typeof record.type === "string") records.push(record);
      } catch {
        // Claude's transcript reader skips lines that do not parse.
        options.onMalformedLine?.();
      }
    };
    // An already-aborted stream can emit an error after its iterator detaches.
    options.signal?.throwIfAborted();
    let pending = "";
    for await (const chunk of handle.createReadStream({
      start: 0,
      end: size - 1,
      autoClose: false,
      signal: options.signal,
      encoding: "utf8",
    })) {
      // JSON strings may contain U+2028/U+2029; only LF separates JSONL records.
      const lines: string[] = chunk.split("\n");
      lines[0] = pending + lines[0];
      pending = lines.pop()!;
      for (const line of lines) readLine(line);
    }
    readLine(pending);
    return records;
  } catch (error) {
    options.signal?.throwIfAborted();
    throw Object.assign(new Error(`Could not read ${file}`, { cause: error }), { path: file });
  }
}

/** A later prompt or a plan exit can supersede a mode saved between prompts. */
export type ModeAnchor = {
  afterPromptUuid: string | null;
  afterPlanExit?: string | true;
};

export async function readModeAnchor(filePath: string): Promise<ModeAnchor> {
  return (await lastTailRecords(filePath, false)).anchor;
}

/** The model of the last real assistant record and the last permission mode
 * of the main thread in a JSONL transcript. */
async function lastTailRecords(
  filePath: string,
  withModel: boolean,
): Promise<{ tail: ResumedTail; anchor: ModeAnchor }> {
  const handle = await open(filePath, "r");
  const scan = new TailScan(withModel);
  try {
    let end = (await handle.stat()).size;
    // The bytes of the line whose start is not read yet, in file order.
    let pending: Buffer[] = [];
    while (end > 0) {
      const start = Math.max(0, end - TAIL_CHUNK_BYTES);
      let chunk = Buffer.alloc(end - start);
      await handle.read(chunk, 0, chunk.length, start);
      for (let at = chunk.lastIndexOf(0x0a); at >= 0; at = chunk.lastIndexOf(0x0a)) {
        if (scan.visit(Buffer.concat([chunk.subarray(at + 1), ...pending]))) {
          return { tail: scan.tail, anchor: scan.anchor };
        }
        pending = [];
        chunk = chunk.subarray(0, at);
      }
      pending.unshift(chunk);
      end = start;
    }
    scan.visit(Buffer.concat(pending));
    return { tail: scan.tail, anchor: scan.anchor };
  } finally {
    await handle.close();
  }
}

type TranscriptRecord = {
  type?: unknown;
  uuid?: unknown;
  isSidechain?: unknown;
  message?: { model?: unknown };
  permissionMode?: unknown;
  origin?: { kind?: unknown };
  attachment?: { type?: unknown };
};

/**
 * Reads the lines of a transcript from the end and keeps what a resume needs.
 *
 * Claude Code records the permission mode on each prompt record of type `user`.
 * The `permission-mode` records of the CLI metadata block are not used: they
 * can disagree with the prompts, and the SDK does not write them.
 * The SDK writes no record when it leaves plan mode through ExitPlanMode.
 * It writes a `plan_mode_exit` attachment only, without the new mode. Thus a
 * `plan` mode before a later plan exit is not the current mode, and the scan
 * gives no mode.
 *
 * The mode search stops at the first mode record or at the last human prompt.
 * Each human prompt of a current Claude Code has the mode, so a prompt without
 * it means that the transcript does not record modes. A compaction does not
 * stop the search: the mode of the prompt before it is still current.
 */
class TailScan {
  readonly tail: ResumedTail = {};
  readonly anchor: ModeAnchor = { afterPromptUuid: null };
  private modeDone = false;

  constructor(private readonly withModel: boolean) {}

  /** Visit the previous line. Return true when the scan has all it needs. */
  visit(line: Buffer): boolean {
    let parsed: TranscriptRecord | null | undefined;
    // Most lines have no marker of interest. The check skips their JSON parse.
    const record = (marker: string): TranscriptRecord | undefined => {
      if (line.indexOf(marker) < 0) return undefined;
      if (parsed === undefined) parsed = parseMainThreadRecord(line);
      return parsed ?? undefined;
    };
    if (this.withModel && this.tail.model === undefined) {
      const entry = record('"assistant"');
      if (entry?.type === "assistant") this.tail.model = concreteModel(entry.message?.model);
    }
    if (!this.modeDone) this.visitForMode(record);
    return (!this.withModel || this.tail.model !== undefined) && this.modeDone;
  }

  private visitForMode(record: (marker: string) => TranscriptRecord | undefined): void {
    const modeEntry = record('"permissionMode"');
    if (
      modeEntry?.type === "user" &&
      typeof modeEntry.permissionMode === "string" &&
      modeEntry.permissionMode.trim() !== ""
    ) {
      const mode = modeEntry.permissionMode.trim();
      this.modeDone = true;
      this.anchor.afterPromptUuid = typeof modeEntry.uuid === "string" ? modeEntry.uuid : null;
      if (!(this.anchor.afterPlanExit && mode === "plan")) this.tail.permissionMode = mode;
      return;
    }
    const exit = record('"plan_mode_exit"');
    if (exit?.attachment?.type === "plan_mode_exit") {
      this.anchor.afterPlanExit ??= typeof exit.uuid === "string" && exit.uuid ? exit.uuid : true;
      return;
    }
    const human = record('"human"');
    if (human?.type === "user" && human.origin?.kind === "human") {
      this.modeDone = true;
      this.anchor.afterPromptUuid = typeof human.uuid === "string" ? human.uuid : null;
    }
  }
}

/** The parsed record of one line, or null for a subagent record or a bad line. */
function parseMainThreadRecord(line: Buffer): TranscriptRecord | null {
  let entry: unknown;
  try {
    entry = JSON.parse(line.toString("utf8"));
  } catch {
    return null;
  }
  if (!entry || typeof entry !== "object") return null;
  const record = entry as TranscriptRecord;
  return record.isSidechain === true ? null : record;
}
