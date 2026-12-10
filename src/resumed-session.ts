import {
  getSessionMessages,
  importSessionToStore,
  type SessionMessage,
  type SessionStore,
  type SessionStoreEntry,
} from "@anthropic-ai/claude-agent-sdk";
import { access, open, readdir, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isCompactSummaryMessage } from "./context-compaction.js";
import { projectsRoot } from "./paths.js";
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
 * ends at the last message of `messages`. Any other chain is returned as it
 * is, and so is the chain when the read fails or when its result does not
 * reach that last message (e.g. the transcript changed between the reads).
 *
 * `dir` is the project directory of the first read: both reads then resolve
 * the same transcript file. Without it, all project directories are searched.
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
  snapshot?: SessionStoreEntry[],
): Promise<SessionMessage[]> {
  if (!isCompactSummaryMessage(messages[0])) return messages;
  try {
    const records = snapshot ?? (await loadFullSessionHistory(sessionId, dir));
    const links = transcriptLinks(records);
    const entries = records.map((entry) => linkCompactBoundary(entry, links, sessionId, logger));
    const read = (records: SessionStoreEntry[]) =>
      getSessionMessages(sessionId, {
        dir,
        sessionStore: { append: async () => {}, load: async () => records },
      });
    // `_session/read` gives `messages` with the branches of each model reply,
    // and passes its records: the history before it gets them too.
    const history = snapshot
      ? await withReplyBranches(entries, await read(entries), read)
      : await read(entries);
    const leaf = messages.at(-1)?.uuid;
    const end = history.findIndex((message) => message.uuid === leaf);
    if (end < 0) {
      if (snapshot) throw new Error("Compacted history does not reach the active branch");
      logger?.error(
        `The history before the last compaction of session ${sessionId} does not reach message ${leaf}: replaying the messages after it`,
      );
      return messages;
    }
    return history.slice(0, end + 1);
  } catch (error) {
    if (snapshot) throw error;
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

type IndexedRecord = {
  entry: SessionStoreEntry;
  index: number;
  earliestMatch: number;
};

type TranscriptLinks = {
  records: ReadonlyMap<string, IndexedRecord>;
  recovered: ReadonlyMap<SessionStoreEntry, string>;
};

/** Index the last copy of each UUID for parent traversal, as the SDK does.
 * An identical copy before a compaction establishes that the preserved tail was already there. */
export function transcriptLinks(entries: readonly SessionStoreEntry[]): TranscriptLinks {
  const records = new Map<string, IndexedRecord>();
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (typeof entry.uuid !== "string") continue;
    const latest = records.get(entry.uuid);
    if (!latest) records.set(entry.uuid, { entry, index, earliestMatch: index });
    else if (isDeepStrictEqual(latest.entry, entry)) latest.earliestMatch = index;
  }
  const recovered = new Map<SessionStoreEntry, string>();
  const links = { records, recovered };
  for (const [uuid, { entry, index }] of records) {
    if (!isCompactBoundary(entry) || records.has(entry.logicalParentUuid)) continue;
    const tail = preservedTail(entry);
    if (tail === undefined) continue;
    const tailRecord = records.get(tail);
    if (tailRecord && tailRecord.earliestMatch < index && !reachesBoundary(tail, uuid, links)) {
      recovered.set(entry, tail);
    }
  }
  return links;
}

/** Follow the effective parents. Even an unchanged tail can lead back to the
 * boundary if a later record replaced one of its ancestors. */
function reachesBoundary(tail: string, boundary: string, links: TranscriptLinks): boolean {
  const ancestors = new Set([tail]);
  for (const uuid of ancestors) {
    if (uuid === boundary) return true;
    const entry = links.records.get(uuid)?.entry;
    if (!entry) continue;
    const parent = recordParentUuid(entry, links);
    if (parent) ancestors.add(parent);
    // Replay replaces the boundary's parent even if the record sets one.
    if (isCompactBoundary(entry))
      ancestors.add(links.recovered.get(entry) ?? entry.logicalParentUuid);
  }
  return false;
}

/** The uuid of the record that `entry` follows, including the message before a
 * compaction. When the logical parent is missing, a preserved tail can take its
 * place if it was present before the boundary and the link does not loop. A
 * fork can start at its boundary, with the preserved messages after it. */
export function recordParentUuid(
  entry: SessionStoreEntry,
  links: TranscriptLinks,
): string | undefined {
  if (typeof entry.parentUuid === "string" && entry.parentUuid) return entry.parentUuid;
  return (
    links.recovered.get(entry) ??
    (typeof entry.logicalParentUuid === "string" ? entry.logicalParentUuid : undefined)
  );
}

function isCompactBoundary(
  entry: SessionStoreEntry,
): entry is SessionStoreEntry & { logicalParentUuid: string } {
  return (
    entry.type === "system" &&
    entry.subtype === "compact_boundary" &&
    typeof entry.logicalParentUuid === "string"
  );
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
  links: TranscriptLinks,
  sessionId: string,
  logger?: ResumeLogger,
): SessionStoreEntry {
  if (!isCompactBoundary(entry)) return entry;
  const logical = entry.logicalParentUuid;
  const tail = preservedTail(entry);
  const parentUuid = links.recovered.get(entry) ?? logical;
  if (parentUuid !== logical) {
    logger?.log(
      `The compaction ${entry.uuid} of session ${sessionId} follows message ${logical}, which is not in the transcript: linking it to the last preserved message ${parentUuid}`,
    );
  } else if (!links.records.has(logical) && (tail === undefined || !links.records.has(tail))) {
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
      const tail = await lastTailRecords(filePath, withModel);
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

/** The local transcript of a session in any project directory, as the SDK looks it up. */
export async function findTranscript(
  sessionId: string,
  options?: { strict: boolean },
): Promise<string | undefined> {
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
      await access(candidate);
      return candidate;
    } catch (error) {
      if (options?.strict && errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTDIR")
        lookupError ??= error;
      // Not in this project directory.
    }
  }
  if (lookupError) throw lookupError;
  return undefined;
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
): Promise<SessionStoreEntry[]> {
  if (size === 0) return [];
  try {
    const records: SessionStoreEntry[] = [];
    for await (const line of handle.readLines({ start: 0, end: size - 1 })) {
      try {
        const record = JSON.parse(line);
        if (record && typeof record.type === "string") records.push(record);
      } catch {
        // Claude's transcript reader skips lines that do not parse.
      }
    }
    return records;
  } catch (error) {
    throw Object.assign(new Error(`Could not read ${file}`, { cause: error }), { path: file });
  }
}

/** The model of the last real assistant record and the last permission mode
 * of the main thread in a JSONL transcript. */
async function lastTailRecords(filePath: string, withModel: boolean): Promise<ResumedTail> {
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
        if (scan.visit(Buffer.concat([chunk.subarray(at + 1), ...pending]))) return scan.tail;
        pending = [];
        chunk = chunk.subarray(0, at);
      }
      pending.unshift(chunk);
      end = start;
    }
    scan.visit(Buffer.concat(pending));
    return scan.tail;
  } finally {
    await handle.close();
  }
}

type TranscriptRecord = {
  type?: unknown;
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
  private modeDone = false;
  private planExited = false;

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
      if (!(this.planExited && mode === "plan")) this.tail.permissionMode = mode;
      return;
    }
    if (record('"plan_mode_exit"')?.attachment?.type === "plan_mode_exit") {
      this.planExited = true;
      return;
    }
    const human = record('"human"');
    if (human?.type === "user" && human.origin?.kind === "human") this.modeDone = true;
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
