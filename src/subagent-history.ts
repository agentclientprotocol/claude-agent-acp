import {
  getSessionInfo,
  getSubagentMessages,
  type SessionMessage,
  type SessionStoreEntry,
} from "@anthropic-ai/claude-agent-sdk";
import { constants, createReadStream } from "node:fs";
import { access, lstat, open, readdir, readFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { isNativeSubagentControlTool, type HistoricalSubagent } from "./native-subagents.js";
import { findTranscript, readTranscriptEntries } from "./resumed-session.js";
import { withReplyBranches } from "./transcript-branches.js";

/** What the metadata file of a subagent says about it. */
export interface SubagentRecord {
  /** The SDK agent id, the name of its transcript. */
  agentId: string;
  /** The `name` that the Agent call gave it. */
  name?: string;
  parentAgentId?: string;
  /** Its role, the `subagent_type` of the Agent call. */
  agentType?: string;
  /** The short `description` of the Agent call. */
  description?: string;
  /** Whether the Agent call ran it in the background. */
  background: boolean;
  /** Whether the user stopped it. */
  stoppedByUser: boolean;
  /**
   * Its working directory, when Claude Code placed it outside its parent's:
   * in a worktree of its own or of an ancestor, or in a `cwd` of its own.
   */
  cwd?: string;
}

/** Where the subagent transcripts of a session are. */
export interface SubagentHistory {
  /** The subagent of each Agent or Task tool use that launched one. */
  agents: Map<string, SubagentRecord>;
  /**
   * The project directory of the session, as the SDK takes it in `dir`. With
   * it, the SDK reads a subagent transcript without a search of every project.
   */
  dir?: string;
  /**
   * The folder of the subagent transcripts, next to the session transcript.
   * With it, the SDK reads a subagent transcript without a search also when
   * the folder name is not that of `dir` (see {@link readSubagentMessages}).
   */
  directory?: string;
}

/**
 * Finds the subagent transcripts of a session.
 *
 * Claude keeps the history of a subagent in its own transcript,
 * `<session>/subagents/agent-<id>.jsonl`, next to the session transcript.
 * The `agent-<id>.meta.json` file beside it names the launching tool use.
 * For a child that Claude Code placed elsewhere, it has `worktreePath`,
 * `inheritedWorktreePath` or `cwd`; then the child's working directory is the
 * `cwd` of its transcript's records. The ids are empty for a session without a local transcript.
 *
 * With `strict`, a failed lookup of the session transcript, a session with
 * no transcript, and an I/O error of the folder or of a metadata file throw
 * a {@link TranscriptReadError}. Without it, `onFailure` gets such an I/O
 * error: a failed metadata file then leaves out only its subagent. A missing
 * folder or metadata file is no error, and a damaged metadata file still
 * leaves its subagent without history.
 *
 * With `cwdOf`, it reads the transcript of the subagent of that launch only.
 * Another placed subagent then gets the `cwd` of its metadata file.
 */
export async function subagentHistory(
  sessionId: string,
  options: {
    strict?: boolean;
    onFailure?: (error: TranscriptReadError) => void;
    cwdOf?: string;
    transcript?: string;
  } = {},
): Promise<SubagentHistory> {
  const agents = new Map<string, SubagentRecord>();
  const { strict = false, onFailure, cwdOf } = options;
  const fail = (error: TranscriptReadError) => {
    if (strict) throw error;
    onFailure?.(error);
  };
  let transcript = options.transcript;
  if (!transcript) {
    if (strict || onFailure) {
      try {
        transcript = await findTranscriptOrFail(sessionId);
      } catch (error) {
        fail(error as TranscriptReadError);
        return { agents };
      }
    } else {
      transcript = await findTranscript(sessionId);
    }
  }
  if (!transcript) {
    if (strict) throw new TranscriptReadError(`${sessionId}.jsonl`, new Error("no transcript"));
    return { agents };
  }
  const directory = subagentsDirectory(transcript, sessionId);
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (!isMissing(error)) fail(new TranscriptReadError(directory, error));
    return { agents, directory };
  }
  await Promise.all(
    names.map(async (name) => {
      const match = /^agent-(.+)\.meta\.json$/.exec(name);
      if (!match) return;
      const file = path.join(directory, name);
      let metaText: string;
      try {
        metaText = await readFile(file, "utf8");
      } catch (error) {
        if (!isMissing(error)) fail(new TranscriptReadError(file, error));
        return;
      }
      let meta: Record<string, unknown> | null;
      try {
        meta = JSON.parse(metaText) as Record<string, unknown> | null;
      } catch {
        // A damaged meta file leaves its subagent without history.
        return;
      }
      if (typeof meta?.toolUseId !== "string") return;
      const text = (value: unknown) => (typeof value === "string" ? value : undefined);
      const placement = [meta.cwd, meta.worktreePath, meta.inheritedWorktreePath]
        .map(text)
        .find((value) => value && path.isAbsolute(value));
      try {
        const cwd =
          placement && (cwdOf === undefined || cwdOf === meta.toolUseId)
            ? ((await recordedCwd(subagentTranscript(directory, match[1]!), strict)) ?? placement)
            : placement;
        agents.set(meta.toolUseId, {
          agentId: match[1]!,
          parentAgentId: text(meta.parentAgentId),
          name: text(meta.name),
          agentType: text(meta.agentType),
          description: text(meta.description),
          background: meta.requestShape === "background",
          stoppedByUser: meta.stoppedByUser === true,
          ...(cwd ? { cwd } : {}),
        });
      } catch (error) {
        if (strict) throw withPath(error, file);
        fail(new TranscriptReadError(file, error));
      }
    }),
  );
  if (strict || agents.size === 0) return { agents, directory };
  // The folder name encodes the project directory, and the encoding loses
  // characters. The session info reads it back from the transcript.
  const dir = (await getSessionInfo(sessionId).catch(() => undefined))?.cwd;
  return dir ? { agents, dir, directory } : { agents, directory };
}

/** A read of a transcript file, a metadata file or a folder of a session that failed with an I/O error. */
export class TranscriptReadError extends Error {
  readonly path: string;

  constructor(
    readonly file: string,
    cause: unknown,
  ) {
    super(`Failed to read ${file}: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
    this.path = file;
    this.name = "TranscriptReadError";
  }
}

/**
 * The transcript of `sessionId`, as {@link findTranscript} finds it, or
 * undefined when no project has one. A lookup that finds none after an I/O
 * error throws a {@link TranscriptReadError} with the path of that error.
 */
export async function findTranscriptOrFail(sessionId: string): Promise<string | undefined> {
  try {
    return await findTranscript(sessionId, { strict: true });
  } catch (error) {
    const file = (error as { path?: unknown } | null)?.path;
    throw new TranscriptReadError(typeof file === "string" ? file : `${sessionId}.jsonl`, error);
  }
}

/** Whether `error` tells that the file does not exist. */
export function isMissing(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ENOENT";
}

/**
 * Throws a {@link TranscriptReadError} when the subagent transcript `file`
 * exists but cannot be read: no read permission, or no regular file. A
 * missing file and a symbolic link pass, as the SDK reads neither. It opens
 * no file, so a tail can check each changed transcript before its replay.
 */
export async function assertTranscriptReadable(file: string): Promise<void> {
  try {
    const entry = await lstat(file);
    if (entry.isSymbolicLink()) return;
    if (!entry.isFile()) throw new Error("not a regular file");
    await access(file, constants.R_OK);
  } catch (error) {
    if (isMissing(error)) return;
    throw new TranscriptReadError(file, error);
  }
}

/**
 * The `cwd` of the first record of the transcript `file` that has one, or
 * undefined when the file cannot be read. Claude Code writes the working
 * directory of the session or subagent on each record.
 */
async function recordedCwd(file: string, strict = false): Promise<string | undefined> {
  const stream = createReadStream(file, { encoding: "utf8" });
  try {
    for await (const line of readline.createInterface({ input: stream, crlfDelay: Infinity })) {
      if (!line.includes('"cwd"')) continue;
      try {
        const cwd = (JSON.parse(line) as { cwd?: unknown } | null)?.cwd;
        if (typeof cwd === "string" && path.isAbsolute(cwd)) return cwd;
      } catch {
        // A damaged record; a later one can have the `cwd`.
      }
    }
  } catch (error) {
    if (strict && !isMissing(error)) throw withPath(error, file);
    // An unreadable transcript; the caller falls back to the metadata's path.
  } finally {
    stream.destroy();
  }
  return undefined;
}

/** The folder of the subagent transcripts, next to the session transcript `transcript`. */
function subagentsDirectory(transcript: string, sessionId: string): string {
  return path.join(path.dirname(transcript), sessionId, "subagents");
}

/** The transcript of the child `agentId` in the subagent folder `directory`. */
export function subagentTranscript(directory: string, agentId: string): string {
  return path.join(directory, `agent-${agentId}.jsonl`);
}

/**
 * The agent that the Agent or Task call `launchId` launched, from the subagent
 * history of the session `sessionId`.
 */
export async function subagentLaunchedBy(
  sessionId: string,
  launchId: string,
): Promise<string | undefined> {
  return (await subagentHistory(sessionId)).agents.get(launchId)?.agentId;
}

/**
 * The agent `agentId` and its ancestors, root first, from the subagent history
 * of the session `sessionId`. The runtime restores an agent from it when Claude
 * Code resumes one that ran before the session was loaded or resumed.
 *
 * The metadata file of an agent names the call that launched it, but not the
 * agent that made the call. So the parent of a launch is the session whose
 * transcript has the call, as in the replay: the session's own transcript, or
 * an agent's. The list is empty when the agent or one of its ancestors has no
 * metadata, or no transcript has its launch.
 */
export async function subagentLineage(
  sessionId: string,
  agentId: string,
  logger: { error(...args: unknown[]): void },
): Promise<HistoricalSubagent[]> {
  const history = await subagentHistory(sessionId);
  const launchOf = new Map<string, { launchId: string; record: SubagentRecord }>();
  for (const [launchId, record] of history.agents) {
    launchOf.set(record.agentId, { launchId, record });
  }
  if (!launchOf.has(agentId)) return [];

  // The SDK's readers return only the active chain, which starts after the
  // last compaction, so the launch calls come from the transcript files.
  const transcript = await findTranscript(sessionId);
  if (!transcript) return [];
  const rootLaunches = await readLaunchIdsFromTranscript(transcript, null, logger);
  const agentLaunches = new Map<string, Set<string>>();
  /** The agent whose transcript has the launch `launchId`, `null` for the root's. */
  const launcherOf = async (launchId: string): Promise<string | null | undefined> => {
    if (rootLaunches.has(launchId)) return null;
    for (const candidate of launchOf.keys()) {
      let launches = agentLaunches.get(candidate);
      if (!launches) {
        launches = await readLaunchIdsFromTranscript(
          subagentTranscript(subagentsDirectory(transcript, sessionId), candidate),
          candidate,
          logger,
        );
        agentLaunches.set(candidate, launches);
      }
      if (launches.has(launchId)) return candidate;
    }
    return undefined;
  };

  const lineage: HistoricalSubagent[] = [];
  let current: string | null = agentId;
  while (current !== null) {
    const launch = launchOf.get(current);
    // A cycle, or an ancestor without metadata.
    if (!launch || lineage.some((entry) => entry.agentId === current)) return [];
    const launcher = await launcherOf(launch.launchId);
    if (launcher === undefined) return [];
    lineage.unshift({
      agentId: current,
      launchId: launch.launchId,
      ...(launcher !== null ? { parentAgentId: launcher } : {}),
      ...(launch.record.cwd ? { cwd: launch.record.cwd } : {}),
      ...(launch.record.name ? { name: launch.record.name } : {}),
      ...(launch.record.agentType ? { agentType: launch.record.agentType } : {}),
      ...(launch.record.description ? { description: launch.record.description } : {}),
    });
    current = launcher;
  }
  return lineage;
}

/** The ids of the Agent and Task calls that launched subagents in `content`. */
export function subagentLaunchIds(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) =>
    typeof block === "object" &&
    block !== null &&
    block.type === "tool_use" &&
    typeof block.id === "string" &&
    isNativeSubagentControlTool(block.name)
      ? [block.id as string]
      : [],
  );
}

/**
 * The ids of the launch calls in the transcript `file`, every record of it,
 * including those before a compaction. `owner` is the agent the transcript
 * belongs to, null for the session's. The session's transcript can hold
 * sidechain records, which are an agent's, not the root's; an agent's
 * transcript keeps only the records of that agent. A file that cannot be read
 * has no launches, so the agent is not placed under the root.
 */
async function readLaunchIdsFromTranscript(
  file: string,
  owner: string | null,
  logger: { error(...args: unknown[]): void },
): Promise<Set<string>> {
  const launches = new Set<string>();
  const stream = createReadStream(file, { encoding: "utf8" });
  try {
    for await (const line of readline.createInterface({ input: stream, crlfDelay: Infinity })) {
      const forkDirective = owner !== null && line.includes(FORK_BOILERPLATE_OPEN);
      if (!line.includes('"tool_use"') && !forkDirective) continue;
      let record: {
        type?: unknown;
        isSidechain?: unknown;
        agentId?: unknown;
        message?: { content?: unknown };
      } | null;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      // Every record of a fork child's transcript before its directive message
      // is inherited context: a copy of the launching message, whose launch
      // calls are the parent's, not the fork's.
      if (forkDirective && record !== null && isForkDirectiveMessage(record)) {
        launches.clear();
        continue;
      }
      if (record?.type !== "assistant") continue;
      if (
        owner === null
          ? record.isSidechain === true
          : record.agentId !== undefined && record.agentId !== owner
      ) {
        continue;
      }
      for (const id of subagentLaunchIds(record.message?.content)) launches.add(id);
    }
  } catch (error) {
    logger.error(`Failed to read the transcript ${file}:`, error);
    return new Set();
  } finally {
    stream.destroy();
  }
  return launches;
}

/**
 * The transcript of the subagent `agentId` of a session, or an empty list
 * when it cannot be read. With the project directory, the SDK skips its
 * search of every project; a session opened from another directory falls
 * back to that search.
 *
 * The SDK finds the project folder by the name that Claude Code gives the
 * project directory. When the folder of the session has another name (a
 * moved or linked project), the SDK runs `git worktree list` and searches
 * every project, which can take seconds for each subagent. The read then
 * names a directory that has the name of the folder (see
 * {@link folderDirectory}), and the SDK reads the file in that folder.
 */
export async function readSubagentMessages(
  sessionId: string,
  agentId: string,
  history: SubagentHistory,
  logger: { error(...args: unknown[]): void },
): Promise<SessionMessage[]> {
  try {
    return await readSubagentMessagesOrFail(sessionId, agentId, history);
  } catch (error) {
    logger.error(`Failed to read the history of subagent ${agentId}:`, error);
    return [];
  }
}

/**
 * The chain of the subagent `agentId` in its transcript records `entries`,
 * with the branches of its model replies (see {@link withReplyBranches}).
 */
async function readSubagentChainEntries(
  sessionId: string,
  agentId: string,
  entries: SessionStoreEntry[],
): Promise<SessionMessage[]> {
  const read = (records: SessionStoreEntry[]) =>
    getSubagentMessages(sessionId, agentId, {
      sessionStore: { append: async () => {}, load: async () => records },
    });
  return withReplyBranches(entries, await read(entries), read);
}

/**
 * `messages`, the chain that the SDK read from the files of the subagent
 * `agentId`, with the branches of its model replies. It is `messages` when
 * the transcript in `history.directory` cannot be read.
 */
async function withSubagentBranches(
  sessionId: string,
  agentId: string,
  history: SubagentHistory,
  messages: SessionMessage[],
): Promise<SessionMessage[]> {
  if (messages.length === 0 || !history.directory) return messages;
  let entries: SessionStoreEntry[];
  try {
    entries = await readTranscriptEntries(subagentTranscript(history.directory, agentId));
  } catch {
    return messages;
  }
  const read = async (records: SessionStoreEntry[]) =>
    (
      await getSubagentMessages(sessionId, agentId, {
        sessionStore: { append: async () => {}, load: async () => records },
      })
    ).map((message) => ({
      ...message,
      // The SDK reads these fields from agent-*.meta.json only with its filesystem store.
      parent_tool_use_id: messages[0]!.parent_tool_use_id,
      parent_agent_id: messages[0]!.parent_agent_id,
    }));
  return withReplyBranches(entries, messages, read);
}

/** Retain the failed file for the caller's retryable error. */
export function withPath(error: unknown, file: string): Error & { path: string } {
  if (error instanceof Error && typeof (error as { path?: unknown }).path === "string") {
    return error as Error & { path: string };
  }
  return Object.assign(new Error(`Failed to read ${file}`, { cause: error }), { path: file });
}

export async function readSubagentMessagesOrFail(
  sessionId: string,
  agentId: string,
  history: SubagentHistory,
  launchId?: string,
): Promise<SessionMessage[]> {
  if (!history.directory) throw new Error("Subagent directory was not resolved");
  const file = subagentTranscript(history.directory, agentId);
  if (launchId !== undefined) {
    try {
      const entries = await readTranscriptEntries(file);
      const messages = await readSubagentChainEntries(sessionId, agentId, entries);
      const parent = history.agents.get(launchId)?.parentAgentId ?? null;
      return stripForkPrefix(
        messages.map((message) => ({
          ...message,
          parent_tool_use_id: launchId,
          parent_agent_id: parent,
        })),
      );
    } catch (error) {
      if (isMissing(error)) return [];
      throw withPath(error, file);
    }
  }
  try {
    const chain = await withSubagentBranches(
      sessionId,
      agentId,
      history,
      await readSubagentChain(sessionId, agentId, history),
    );
    if (chain.length === 0 && history.directory) await assertNoMessageRecord(file);
    return stripForkPrefix(chain);
  } catch (error) {
    throw error instanceof TranscriptReadError ? error : new TranscriptReadError(file, error);
  }
}

/** The size of one read of {@link assertNoMessageRecord}. */
const RECORD_SCAN_CHUNK_BYTES = 64 * 1024;

/**
 * Throws when `file` gives an I/O error, or has a user or assistant record
 * with a `uuid`. A missing file and a symbolic link have none. It reads the file in chunks and
 * stops at the first such record.
 */
async function assertNoMessageRecord(file: string): Promise<void> {
  let handle: FileHandle;
  try {
    // The SDK reads no symbolic link: its empty chain is what a load gives too, and no failure.
    // `O_NOFOLLOW` refuses a link in the open itself, so no check comes before the open.
    // A platform without it, such as Windows, checks the link first.
    if (constants.O_NOFOLLOW === undefined && (await lstat(file)).isSymbolicLink()) return;
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    // ELOOP, or EMLINK on FreeBSD, is the refusal of a symbolic link.
    if (code === "ENOENT" || code === "ELOOP" || code === "EMLINK") return;
    throw error;
  }
  try {
    // The parts of the line that the chunks so far did not end, joined once at its end.
    let pending: Buffer[] = [];
    for (;;) {
      const buffer = Buffer.alloc(RECORD_SCAN_CHUNK_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      const chunk = buffer.subarray(0, bytesRead);
      let start = 0;
      for (let end = chunk.indexOf(0x0a); end >= 0; end = chunk.indexOf(0x0a, start)) {
        const line = Buffer.concat([...pending, chunk.subarray(start, end)]).toString("utf8");
        pending = [];
        start = end + 1;
        if (isMessageRecord(line)) {
          throw new Error(`The SDK read no record of the transcript ${file}, which has records`);
        }
      }
      if (bytesRead === 0) {
        if (isMessageRecord(Buffer.concat(pending).toString("utf8"))) {
          throw new Error(`The SDK read no record of the transcript ${file}, which has records`);
        }
        return;
      }
      if (start < chunk.length) pending.push(chunk.subarray(start));
    }
  } finally {
    await handle.close();
  }
}

/** Whether `line` is a user or assistant record with a `uuid`. */
function isMessageRecord(line: string): boolean {
  if (!line.includes('"uuid"') || (!line.includes('"user"') && !line.includes('"assistant"'))) {
    return false;
  }
  try {
    const record = JSON.parse(line) as { type?: unknown; uuid?: unknown } | null;
    return (
      (record?.type === "user" || record?.type === "assistant") &&
      typeof record.uuid === "string" &&
      record.uuid.length > 0
    );
  } catch {
    return false;
  }
}

/** The chain of the transcript of the subagent `agentId`, as the SDK reads it, with its fork prefix. */
async function readSubagentChain(
  sessionId: string,
  agentId: string,
  history: SubagentHistory,
): Promise<SessionMessage[]> {
  const dirs = new Set<string>();
  const folder = history.directory ? folderDirectory(history.directory) : undefined;
  if (folder && !(history.dir && projectFolderName(history.dir) === projectFolderName(folder))) {
    dirs.add(folder);
  }
  if (history.dir) dirs.add(history.dir);
  for (const dir of dirs) {
    const messages = await getSubagentMessages(sessionId, agentId, { dir });
    if (messages.length > 0) return messages;
  }
  return getSubagentMessages(sessionId, agentId);
}

/** The name of the project folder that Claude Code gives the directory `dir`, for a short name. */
function projectFolderName(dir: string): string {
  return dir.replace(/[^a-zA-Z0-9]/g, "-");
}

/**
 * A directory whose project folder name is the name of the project folder of
 * the subagents folder `directory`, or undefined when no such absolute path
 * exists. The name `-a-b` gives `/a/b`. The directory need not exist.
 */
function folderDirectory(directory: string): string | undefined {
  const name = path.basename(path.dirname(path.dirname(directory)));
  if (!/^-[a-zA-Z0-9-]*$/.test(name) || name.length > 200 || path.sep !== "/") return undefined;
  return name.replace(/-/g, "/");
}

/** How Claude Code opens the directive message of a `subagent_type: "fork"` child. */
const FORK_BOILERPLATE_OPEN = "<fork-boilerplate>";
/** What follows the boilerplate, right before the prompt of the Agent call. */
const FORK_DIRECTIVE_MARKER = "</fork-boilerplate>\nYour directive: ";

/** Whether `block` is the text block of a fork child's directive message. */
function isForkDirectiveText(block: unknown): block is { type: "text"; text: string } {
  return (
    typeof block === "object" &&
    block !== null &&
    (block as { type?: unknown }).type === "text" &&
    typeof (block as { text?: unknown }).text === "string" &&
    (block as { text: string }).text.startsWith(FORK_BOILERPLATE_OPEN)
  );
}

/** Whether the transcript record `message` is the directive message of a fork child. */
function isForkDirectiveMessage(message: { type?: unknown; message?: unknown }): boolean {
  if (message.type !== "user") return false;
  const content = (message.message as { content?: unknown } | null | undefined)?.content;
  return Array.isArray(content) && content.some(isForkDirectiveText);
}

/**
 * The transcript of a `subagent_type: "fork"` child without the context it
 * inherited. A fork transcript starts with a copy of the parent's launching
 * assistant message (its text, thinking and every tool_use, including the
 * Agent call itself), then a user message with a placeholder tool_result for
 * each of those tool_uses and the text
 * `<fork-boilerplate>…</fork-boilerplate>\nYour directive: <prompt>`. Since
 * Claude Code 2.1.307 the fork's own Agent call gets "Fork started — that fork
 * is you." and the other tool_uses get "This is the parent's call, not
 * yours. …"; before that, every one got "Fork started — processing in
 * background". Only the directive text is matched here. A fork
 * launched from inside a subagent also gets a copy of that subagent's history
 * before them. None of it is the child's own work: replayed as is, the
 * parent's text and tool calls would show again in the child.
 *
 * This drops every record before the directive message, and reduces that
 * message to the prompt. Other transcripts are returned unchanged.
 */
export function stripForkPrefix(messages: SessionMessage[]): SessionMessage[] {
  const index = messages.findIndex(isForkDirectiveMessage);
  if (index === -1) return messages;
  const directive = messages[index];
  const content = (directive.message as { content: unknown[] }).content;
  const prompt = content.flatMap((block) => {
    if (!isForkDirectiveText(block)) return [];
    const start = block.text.indexOf(FORK_DIRECTIVE_MARKER);
    return start === -1
      ? []
      : [{ type: "text", text: block.text.slice(start + FORK_DIRECTIVE_MARKER.length) }];
  });
  const rest = messages.slice(index + 1);
  if (prompt.length === 0) return rest;
  return [
    { ...directive, message: { ...(directive.message as object), content: prompt } },
    ...rest,
  ];
}
