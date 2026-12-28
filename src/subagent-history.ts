import {
  getSessionInfo,
  getSubagentMessages,
  type SessionMessage,
  type SessionStoreEntry,
} from "@anthropic-ai/claude-agent-sdk";
import { createReadStream } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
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
  /** The subagent folder next to the resolved root transcript. */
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
 */
export async function subagentHistory(
  sessionId: string,
  options: { strict?: boolean; transcript?: string } = {},
): Promise<SubagentHistory> {
  const agents = new Map<string, SubagentRecord>();
  const transcript = options.transcript ?? (await findTranscript(sessionId));
  if (!transcript) return { agents };
  const directory = subagentsDirectory(transcript, sessionId);
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (options.strict && !isMissing(error)) throw error;
    return { agents, directory };
  }
  await Promise.all(
    names.map(async (name) => {
      const match = /^agent-(.+)\.meta\.json$/.exec(name);
      if (!match) return;
      const file = path.join(directory, name);
      try {
        const meta = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown> | null;
        if (typeof meta?.toolUseId !== "string") return;
        const text = (value: unknown) => (typeof value === "string" ? value : undefined);
        const placement = [meta.cwd, meta.worktreePath, meta.inheritedWorktreePath]
          .map(text)
          .find((value) => value && path.isAbsolute(value));
        const cwd = placement
          ? ((await recordedCwd(subagentTranscript(directory, match[1]!), options.strict)) ??
            placement)
          : undefined;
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
        if (options.strict) throw withPath(error, file);
        // A damaged meta file leaves its subagent without history.
      }
    }),
  );
  if (options.strict || agents.size === 0) return { agents, directory };
  // The folder name encodes the project directory, and the encoding loses
  // characters. The session info reads it back from the transcript.
  const dir = (await getSessionInfo(sessionId).catch(() => undefined))?.cwd;
  return dir ? { agents, dir, directory } : { agents, directory };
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
 */
export async function readSubagentMessages(
  sessionId: string,
  agentId: string,
  history: SubagentHistory,
  logger: { error(...args: unknown[]): void },
): Promise<SessionMessage[]> {
  try {
    if (history.dir) {
      const messages = await getSubagentMessages(sessionId, agentId, { dir: history.dir });
      if (messages.length > 0) {
        return stripForkPrefix(await withSubagentBranches(sessionId, agentId, history, messages));
      }
    }
    const messages = await getSubagentMessages(sessionId, agentId);
    return stripForkPrefix(await withSubagentBranches(sessionId, agentId, history, messages));
  } catch (error) {
    logger.error(`Failed to read the history of subagent ${agentId}:`, error);
    return [];
  }
}

/**
 * The chain of the subagent `agentId` in its transcript records `entries`,
 * with the branches of its model replies (see {@link withReplyBranches}).
 */
async function readSubagentChain(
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

/**
 * Every record of the transcript of the subagent `agentId` in file order,
 * without the context that a fork inherited. Empty when it has no transcript
 * yet, and undefined when the session stores none.
 */
export async function readSubagentRecords(
  sessionId: string,
  agentId: string,
): Promise<SessionStoreEntry[] | undefined> {
  const transcript = await findTranscript(sessionId);
  if (!transcript) return undefined;
  const directory = subagentsDirectory(transcript, sessionId);
  try {
    return stripForkPrefix(await readTranscriptEntries(subagentTranscript(directory, agentId)));
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** Whether a filesystem error means a file does not exist. */
export function isMissing(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ENOENT";
}

/** Retain the failed file for the caller's retryable error. */
export function withPath(error: unknown, file: string): Error & { path: string } {
  if (error instanceof Error && typeof (error as { path?: unknown }).path === "string") {
    return error as Error & { path: string };
  }
  return Object.assign(new Error(`Failed to read ${file}`, { cause: error }), { path: file });
}

/** Read a child from the resolved project without silently omitting read failures. */
export async function readSubagentMessagesOrFail(
  sessionId: string,
  agentId: string,
  history: SubagentHistory,
  launchId: string,
): Promise<SessionMessage[]> {
  if (!history.directory) throw new Error("Subagent directory was not resolved");
  const file = subagentTranscript(history.directory, agentId);
  try {
    const entries = await readTranscriptEntries(file);
    const messages = await readSubagentChain(sessionId, agentId, entries);
    // The SDK reads these fields from agent-*.meta.json only with its filesystem store.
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
export function stripForkPrefix<T extends { type: string; message?: unknown }>(messages: T[]): T[] {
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
