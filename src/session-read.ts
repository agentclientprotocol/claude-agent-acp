import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { getSessionMessages, type SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { type FileHandle, lstat, open, readFile } from "node:fs/promises";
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
import { activeSessionMessages, readRewindPoint, rewindPointReadError } from "./session-rewind.js";
import { withReplyBranches } from "./transcript-branches.js";
import { isNativeSubagentControlTool } from "./native-subagents.js";
import { resolveSkillPath, type SkillScanCache } from "./tool-calls/reporters/interaction.js";
import {
  isMissing,
  subagentHistory,
  subagentLaunchIds,
  subagentTranscript,
  type SubagentHistory,
} from "./subagent-history.js";
import { SubagentStatus } from "./subagent-status.js";

export const SESSION_READ_METHOD = "_session/read";
export const SESSION_READ_CAPABILITY = { supported: true } as const;
/** The capability of a connection that can read subagents lazily (see `docs/session-read.md`). */
export const SESSION_READ_SUBAGENTS_CAPABILITY = {
  supported: true,
  subagents: {},
  filters: { subagents: {} },
} as const;

/** The keys of `filters` this adapter applies. A read with another key is refused. */
const SUPPORTED_FILTERS = new Set(["subagents"]);

export type SessionReadFrame = {
  sessionId: string;
  update: { sessionUpdate: string; [key: string]: unknown };
  [key: string]: unknown;
};

const request = z.object({
  sessionId: z.string().trim().min(1),
  /** A child session of `sessionId`, as the client got it: reads that child's stream only. */
  subagentSessionId: z.string().trim().min(1).nullish(),
  /** What the read sends: `subagents` is `"full"` (the default) or `"status"`. */
  filters: z.record(z.string(), z.unknown()).nullish(),
  _meta: z.record(z.string(), z.unknown()).nullish(),
  cwd: z.string().refine(path.isAbsolute, "cwd must be an absolute path").nullish(),
  replayFrom: z
    .discriminatedUnion("type", [
      z.object({ type: z.literal("start") }),
      z.object({ type: z.literal("cursor"), cursorId: z.unknown().optional() }),
    ])
    .nullish(),
});

/**
 * What a read renders besides the root: every subagent transcript (the
 * default), only the status of each subagent (`filters.subagents: "status"`), or
 * only the stream of the child `subagentSessionId`.
 */
export type SessionReadScope = { subagents?: "status"; subagentSessionId?: string };

type ReadOptions = {
  protocol: 1 | 2;
  capabilities: unknown;
  cursors: boolean;
  /** Whether the client has native subagent sessions, which the status and child reads need. */
  subagents?: boolean;
  signal?: AbortSignal;
  isOpen(sessionId: string): boolean;
  assertRoot?(sessionId: string): void;
  replay(
    sessionId: string,
    cwd: string | undefined,
    observeStorage: boolean,
    scope: SessionReadScope,
  ): Promise<{
    frames: SessionReadFrame[];
    cwd: string;
    historyEnd?: number;
    title?: string;
    storage?: SessionReadStorage;
    /** For a status read: the status, whose update goes out outside the cursor. */
    status?: SubagentStatus;
    /** For a child read: the session id of the child's stream in `frames`. */
    stream?: string;
  }>;
  send(frame: SessionReadFrame): Promise<void> | void;
};

export type SessionReadStorage = {
  transcript: string;
  /** The root transcript's version; undefined for a child read, which checks `files`. */
  version?: string;
  /** Subagent transcripts that the replay depends on, with their version, `null` for a missing one. */
  files?: [path: string, version: string | null][];
  /** The metadata of the session's subagents, when the replay depends on it (see {@link subagentRecords}). */
  subagents?: string;
  /** Undefined when replay skipped the sidecar, null when it had no title. */
  sidecarTitle?: string | null;
  /** The SKILL.md of each skill of the root's Skill calls (see {@link skillPaths}). */
  skills?: { cwd: string; paths: [name: string, path: string | null][] };
  /** The bytes of the root that the replay read: their count and {@link prefixDigest}. */
  read?: { size: number; digest: string };
};

/** The bytes that {@link prefixDigest} reads at a time. */
const DIGEST_CHUNK = 4 * 1024 * 1024;

/** The digest of the first `size` bytes of the open file. */
async function prefixDigest(handle: FileHandle, size: number): Promise<string> {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(Math.min(size, DIGEST_CHUNK));
  let position = 0;
  while (position < size) {
    const length = Math.min(buffer.length, size - position);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest("base64url");
}

/**
 * Whether the root `transcript` is still the file of `version` and only grew:
 * it has more bytes than `read` names, and the first of them are unchanged.
 * A writer that appends to the root does this. Any other change of the file,
 * in place too, fails the check.
 */
async function rootGrew(
  transcript: string,
  version: string,
  read: SessionReadStorage["read"],
): Promise<boolean> {
  if (!read) return false;
  const handle = await open(transcript, "r");
  try {
    const stats = await handle.stat({ bigint: true });
    const [dev, ino] = version.split(":");
    return (
      stats.isFile() &&
      String(stats.dev) === dev &&
      String(stats.ino) === ino &&
      Number(stats.size) > read.size &&
      (await prefixDigest(handle, read.size)) === read.digest
    );
  } finally {
    await handle.close();
  }
}

export function fileVersion(stats: BigIntStats): string {
  const { dev, ino, mode, size, mtimeNs, ctimeNs } = stats;
  return [dev, ino, mode, size, mtimeNs, ctimeNs].join(":");
}

/**
 * The version of the file `name`, `null` when it is missing. Undefined when
 * it is not a regular file, such as a symbolic link, whose version does not
 * change when its target does: as for the root, no checkpoint can rely on it.
 */
async function fileVersionAt(name: string): Promise<string | null | undefined> {
  try {
    const stats = await lstat(name, { bigint: true });
    return stats.isFile() ? fileVersion(stats) : undefined;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** The versions of `names`, read in parallel; undefined when one is not a regular file. */
async function fileVersions(names: string[]): Promise<[string, string | null][] | undefined> {
  const versions = await Promise.all(names.map(async (name) => [name, await fileVersionAt(name)]));
  return versions.every(([, version]) => version !== undefined)
    ? (versions as [string, string | null][])
    : undefined;
}

/** The transcript of the child `agentId`. */
function childFile(history: SubagentHistory, agentId: string): string | undefined {
  return history.directory && subagentTranscript(history.directory, agentId);
}

/**
 * The metadata of the subagents of `history`, to compare. A checkpoint
 * compares the content, not file versions: the files are read before their
 * versions could be.
 */
function subagentRecords(history: SubagentHistory): string {
  return json([...history.agents].sort(([a], [b]) => a.localeCompare(b)));
}

/** What changed of the inputs that a replay read (see {@link storageChanges}). */
type StorageChanges = {
  /** The subagent transcripts of `files` that changed, with their current versions. */
  files: [path: string, version: string | null][];
  /** Whether the root only grew past the bytes that the replay read. */
  grew: boolean;
};

/**
 * Checks the transcript's metadata and the sidecar inputs read by the
 * replay. Undefined when an input other than the subagent transcripts of
 * `files` changed, or a file is not a regular file. With `growth`, a root
 * that only grew past the bytes that the replay read is no such change.
 */
async function storageChanges(
  sessionId: string,
  storage: SessionReadStorage,
  growth = false,
): Promise<StorageChanges | undefined> {
  try {
    // A move or a different matching project must go through the ordinary lookup.
    const transcript = await findTranscript(sessionId, { strict: true });
    if (transcript !== storage.transcript) return undefined;
    let grew = false;
    const transcriptChanges = async (last: boolean) => {
      if (storage.version !== undefined) {
        const root = await lstat(transcript, { bigint: true });
        if (!root.isFile()) return undefined;
        if (fileVersion(root) !== storage.version) {
          // The digest of the read bytes only in the last check, which decides.
          if (!growth || !storage.read || Number(root.size) <= storage.read.size) return undefined;
          if (last && !(await rootGrew(transcript, storage.version, storage.read)))
            return undefined;
          grew = true;
        }
      }
      const changed: [string, string | null][] = [];
      for (const [file, version] of storage.files ?? []) {
        const current = await fileVersionAt(file);
        if (current === undefined) return undefined;
        if (current !== version) changed.push([file, current]);
      }
      return changed;
    };
    if (!(await transcriptChanges(false))) return undefined;
    if (
      storage.subagents !== undefined &&
      subagentRecords(await subagentHistory(sessionId, { strict: true, transcript })) !==
        storage.subagents
    )
      return undefined;
    if (storage.sidecarTitle !== undefined) {
      const title = await readSidecarTitle(transcript, { strict: true });
      if ((title ?? null) !== storage.sidecarTitle) return undefined;
    }
    if (await readRewindPoint(sessionId, undefined, { transcript })) return undefined;
    if (
      storage.skills &&
      json(
        skillPaths(
          storage.skills.paths.map(([name]) => name),
          storage.skills.cwd,
        ),
      ) !== json(storage.skills.paths)
    )
      return undefined;
    // The versions of this second check: the caller reads the changed files after them.
    grew = false;
    const files = await transcriptChanges(true);
    return files && { files, grew };
  } catch {
    // An uncertain probe leaves validation and errors to the ordinary replay.
    return undefined;
  }
}

/**
 * The tools whose render reads files besides the transcript and the inputs
 * that a checkpoint compares. Every other tool, MCP and unknown tools
 * included, renders from its stored input and result. A renderer that starts
 * to read a file for a tool must add the tool here.
 *
 * - Agent and Task: the subagent metadata and transcripts. A status read
 *   compares them, so there they are no such tools.
 * - ExitPlanMode: whether the plan file exists, for AIR clients with `planFile`.
 *
 * Skill is not here: AIR's link to its SKILL.md depends on files in the
 * working directory and the home folder, and a root checkpoint of an AIR
 * client compares that link (see {@link skillPaths}). Other clients get no link.
 */
const ROOT_FILE_TOOLS = new Set(["Agent", "Task", "ExitPlanMode"]);

/**
 * A child checkpoint compares only the child's own transcript. A SendMessage
 * makes the read render every transcript (see {@link findChild}), and the
 * child's SKILL.md links are not compared.
 */
const CHILD_FILE_TOOLS = new Set([...ROOT_FILE_TOOLS, "SendMessage", "Skill"]);

const TOOL_USES = ["tool_use", "server_tool_use", "mcp_tool_use"];

/**
 * Whether `content` has a tool call of `tools`, which renders from files that
 * a checkpoint does not compare. With `launches`, the subagent files are
 * compared, so an Agent or Task call is no such call.
 */
function readsOtherFiles(content: unknown, tools: Set<string>, launches = false): boolean {
  return (
    Array.isArray(content) &&
    content.some(
      (block) =>
        TOOL_USES.includes(block?.type) &&
        tools.has(block.name) &&
        !(launches && isNativeSubagentControlTool(block.name)),
    )
  );
}

/** The skill names of the Skill calls in `messages`, sorted, each once. */
function skillNames(messages: readonly { message?: unknown }[]): string[] {
  const names = new Set<string>();
  for (const message of messages) {
    const content = contentOf(message);
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (TOOL_USES.includes(block?.type) && block.name === "Skill") {
        const skill = (block.input as { skill?: unknown } | null)?.skill;
        if (typeof skill === "string") names.add(skill);
      }
    }
  }
  return [...names].sort();
}

/**
 * The SKILL.md that AIR's `_meta` of a Skill call links for each skill in
 * `names`, null for none, as the renderer resolves it in `cwd`. It depends
 * on the skill folders of `cwd` and of the home folder, so a checkpoint
 * resolves it again.
 */
function skillPaths(names: string[], cwd: string): [string, string | null][] {
  // One listing of each skill folder for all names of this pass.
  const scans: SkillScanCache = new Map();
  return names.map((name) => [name, resolveSkillPath(name, cwd, scans) ?? null]);
}

function contentOf(message: { message?: unknown }): unknown {
  return (message.message as { content?: unknown } | null)?.content;
}

function currentDirectory(): string | undefined {
  try {
    return process.cwd();
  } catch {
    // The working directory could be gone; a replay with a stored cwd may still work.
    return undefined;
  }
}

/** The id that AIR's draft gives a replayed child (see `replaySessionHistory` in the v1 agent). */
const AIR_REPLAY_CHILD = ":replay-subagent:";

/** The child that a child read selects (see {@link findChild}). */
export class SessionReadChild {
  /** The messages of the child's transcript, once the replay read them. */
  private messages: readonly { message?: unknown }[] | undefined;

  constructor(
    readonly agentId: string,
    private readonly launchId: string,
    readonly history: SubagentHistory,
    private readonly rootSessionId: string,
    /** The agents whose transcripts the replay reads; undefined for every agent. */
    private readonly lineage: Set<string> | undefined,
    /** The version of the child's transcript, read before the replay. */
    private readonly files: [string, string | null][] | undefined,
  ) {}

  /** Whether the replay reads the transcript of the agent `agentId`. Others keep their association only. */
  expand(agentId: string): boolean {
    return !this.lineage || this.lineage.has(agentId);
  }

  /** Takes each child transcript that the replay read. */
  read(agentId: string, messages: readonly { message?: unknown }[]): void {
    if (agentId === this.agentId) this.messages = messages;
  }

  /** The session id of the child's stream: AIR's replay id, or the agent id. */
  streamId(form: "air" | "rfd"): string {
    return form === "air" ? this.rootSessionId + AIR_REPLAY_CHILD + this.launchId : this.agentId;
  }

  /** The storage of a checkpoint, when the child's stream renders from its own files alone. */
  storage(transcript: string, rewound: boolean): SessionReadStorage | undefined {
    if (!this.files || rewound || !this.messages) return undefined;
    if (this.messages.some((message) => readsOtherFiles(contentOf(message), CHILD_FILE_TOOLS)))
      return undefined;
    return { transcript, files: this.files, subagents: subagentRecords(this.history) };
  }
}

/**
 * Finds the child `subagent` of the session `sessionId`. It is a child
 * session id that the client got: AIR's `<root>:replay-subagent:<launch>`,
 * an agent id, or an agent id with a live generation suffix. Every
 * generation of an agent shares its transcript, so they are one stream.
 */
async function findChild(
  sessionId: string,
  transcript: string,
  subagent: string,
  rootLaunches: Set<string>,
  observeStorage: boolean,
): Promise<SessionReadChild> {
  const history = await subagentHistory(sessionId, { strict: true, transcript });
  const byAgent = new Map(
    [...history.agents].map(([launchId, record]) => [record.agentId, { launchId, record }]),
  );
  const prefix = sessionId + AIR_REPLAY_CHILD;
  const launchId = subagent.startsWith(prefix) ? subagent.slice(prefix.length) : undefined;
  const target =
    launchId !== undefined
      ? history.agents.has(launchId)
        ? { launchId, record: history.agents.get(launchId)! }
        : undefined
      : byAgent.get(subagent.replace(/:generation:\d+$/, ""));
  if (!target) {
    throw new RequestError(
      -32002,
      "The session has no recorded subagent with this id. Read its root again.",
      { reason: "subagent_not_found", sessionId, subagentSessionId: subagent },
    );
  }
  const { agentId } = target.record;
  // Read before the transcripts, so that a checkpoint never pairs them with a later append.
  const file = childFile(history, agentId);
  const files = observeStorage && file ? await fileVersions([file]) : undefined;
  // The child and its ancestors, by the parent that each metadata file names.
  // Without one, a launch outside the root history replays every child.
  let lineage: Set<string> | undefined = new Set();
  for (let current: typeof target | undefined = target; current && lineage;) {
    if (lineage.has(current.record.agentId)) break;
    lineage.add(current.record.agentId);
    const parent = current.record.parentAgentId;
    if (parent) {
      current = byAgent.get(parent);
      if (!current) lineage = undefined;
    } else {
      if (!rootLaunches.has(current.launchId)) lineage = undefined;
      current = undefined;
    }
  }
  if (lineage && file) {
    const text = await readFile(file, "utf8").catch(() => "");
    // A SendMessage between agents links both streams, and the replay links
    // them only with the other agent's transcript: such a child replays them all.
    if (text.includes('"name":"SendMessage"') || text.includes('"kind":"coordinator"')) {
      lineage = undefined;
    } else {
      // A child's hand-back is a message on this stream, so its direct children replay too.
      for (const [launch, record] of history.agents) {
        if (record.parentAgentId === agentId || text.includes(`"${launch}"`)) {
          lineage.add(record.agentId);
        }
      }
    }
  }
  return new SessionReadChild(agentId, target.launchId, history, sessionId, lineage, files);
}

/** The SDK follows parent links in these records, including the branch selected by rewind.json. */
export async function readSessionTranscript(
  sessionId: string,
  cwd?: string,
  observeStorage = false,
  scope: SessionReadScope = {},
  /** Whether the render links each Skill call to its SKILL.md, as for AIR clients (see `toolUseMeta`). */
  skillLinks = false,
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
  let bytes: SessionReadStorage["read"];
  try {
    const stat = await handle.stat({ bigint: true });
    if (observeStorage) version = fileVersion(stat);
    const size = Number(stat.size);
    headTail = await readHeadTailOf(handle, size);
    if (observeStorage) bytes = { size, digest: await prefixDigest(handle, size) };
    records = await readTranscriptEntriesOf(transcript, handle, size);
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
  const read = (entries: SessionStoreEntry[]) =>
    getSessionMessages(sessionId, {
      dir: effectiveCwd,
      sessionStore: { append: async () => {}, load: async () => entries },
    });
  // A poll must see the earlier history as a prefix (see `withReplyBranches`).
  const chain = await withReplyBranches(records, await read(records), read);
  const rewind = await readRewindPoint(sessionId, undefined, { transcript });
  const retained = activeSessionMessages(chain, rewind);
  const messages = await readHistoryAcrossCompactions(
    sessionId,
    retained,
    undefined,
    effectiveCwd,
    { records, strict: true },
  );
  const rootLaunches = new Set(
    messages.flatMap((message) => subagentLaunchIds(contentOf(message))),
  );
  const child =
    scope.subagentSessionId === undefined
      ? undefined
      : await findChild(
          sessionId,
          transcript,
          scope.subagentSessionId,
          rootLaunches,
          observeStorage,
        );
  const statusRead = scope.subagents === "status";
  const history =
    statusRead && rootLaunches.size > 0
      ? await subagentHistory(sessionId, { strict: true, transcript })
      : undefined;
  const quiet =
    version &&
    !rewind &&
    !messages.some((message) => readsOtherFiles(contentOf(message), ROOT_FILE_TOOLS, statusRead));
  // Before the transcript ends, so that a checkpoint never pairs them with a later append.
  const files = quiet && history ? await fileVersions(subagentFiles(history)) : undefined;
  // Before the render, so that a checkpoint never pairs the links with a later change.
  const skills = quiet && skillLinks ? skillNames(messages) : [];
  return {
    messages,
    cwd: effectiveCwd,
    transcript,
    child,
    rewound: rewind !== undefined && rewind !== null,
    subagentStatus: statusRead
      ? await SubagentStatus.read(history ?? { agents: new Map() })
      : undefined,
    title: title && sanitizeTitle(title),
    // A status read depends on the children's files: without their versions it keeps no checkpoint.
    storage:
      !child && quiet && (!history || files)
        ? {
            transcript,
            version,
            read: bytes,
            sidecarTitle,
            ...(files && history ? { files, subagents: subagentRecords(history) } : {}),
            ...(skills.length > 0
              ? { skills: { cwd: effectiveCwd, paths: skillPaths(skills, effectiveCwd) } }
              : {}),
          }
        : undefined,
  };
}

/** The child transcripts that a status read depends on, in a stable order: it reads their ends. */
function subagentFiles(history: SubagentHistory): string[] {
  return [...history.agents.values()]
    .flatMap(({ agentId }) => childFile(history, agentId) ?? [])
    .sort();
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
// Its read tag names the read that returned it (see `readTag`).
const lengths = z.record(z.string(), z.int().nonnegative());
const CURSOR = /^read:v1:[\w-]{43}\.([\w-]{16})\.([\w-]+)$/;
function decodeLengths(id: string): Map<string, number> {
  const match = CURSOR.exec(id);
  if (match) {
    try {
      return new Map(
        Object.entries(
          lengths.parse(JSON.parse(Buffer.from(match[2]!, "base64url").toString("utf8"))),
        ),
      );
    } catch {
      /* Invalid and expired cursors have the same recovery. */
    }
  }
  throw invalidCursor();
}

/**
 * The tag of the cursors of a read: the part of its scope that is known
 * before the render. Its session, the config folder, the protocol, the
 * client capabilities, the adapter version, its filters and whether it reads
 * a child. A cursor with another tag cannot continue the read, so it is
 * refused without a render. The rest of the scope (the working directory and
 * a child's stream) is checked after the render.
 */
function readTag(scope: unknown[]): string {
  return digest(json(scope)).slice(0, 16);
}

/** The read tag of `cursorId`, undefined when it is no cursor of this adapter. */
function tagOf(cursorId: string): string | undefined {
  return CURSOR.exec(cursorId)?.[1];
}

function snapshot(
  frames: SessionReadFrame[],
  root: string,
  protocol: 1 | 2,
  scope: string,
  tag: string,
  previous?: string,
  historyEnd = frames.length,
  /** `root` is a child's stream, whose entities name their launch. */
  child = false,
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
      entities.sending(frame, protocol, child);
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
    const hash = digest(json([scope, encoded, Object.fromEntries(hashes)]));
    return `read:v1:${hash}.${tag}.${encoded}`;
  }

  if (previous && cursor(true) !== previous) throw invalidCursor();
  const anchor = entities.after(root);
  if (previous && !anchor) throw invalidCursor();
  return { outgoing, anchor, cursorId: anchor ? cursor(false) : undefined };
}

type Checkpoint = {
  cursorId: string;
  scope: string;
  requestedCwd: string | undefined;
  cwd: string;
  processCwd: string;
  storage: SessionReadStorage;
  boundaries: SessionReadFrame[];
  title?: string;
  status?: SubagentStatus;
  /** The root session, for a child read too. */
  root: string;
  /** The child's stream, for a child read. */
  stream?: string;
};

/**
 * The checks of a new cursor in one read. A check that renders again and
 * differs starts the next check with that render. So a read renders at most
 * once more than this, and a writer that changes the history in each render
 * fails it.
 */
const READ_ATTEMPTS = 3;

/** A read owns only a replay on this connection. Closing it invalidates the pending delivery. */
export class SessionReads {
  /** Reads by root session, or by root, child and mode for the other scopes. */
  private readonly active = new Map<string, { root: string; invalidated: boolean }>();

  private readonly transitions = new Map<string, number>();

  private readonly checkpoints = new Map<string, Checkpoint>();

  /** Reserve a session before load, resume, close or delete can yield. */
  async transition<T>(
    sessionId: string | undefined,
    kind: "open" | "close",
    run: () => Promise<T>,
  ): Promise<T> {
    if (sessionId === undefined) return run();
    const reads = [...this.active.values()].filter((read) => read.root === sessionId);
    if (reads.length > 0) {
      if (kind === "open") throw alreadyOpen(sessionId);
      for (const read of reads) read.invalidated = true;
    }
    for (const [key, checkpoint] of this.checkpoints) {
      if (checkpoint.root === sessionId) this.checkpoints.delete(key);
    }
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
    const subagent = parsed.data.subagentSessionId ?? undefined;
    if (subagent !== undefined && !options.subagents) {
      throw RequestError.invalidParams(
        { reason: "subagent_read_unsupported", subagentSessionId: subagent },
        "Reading a subagent needs native subagent sessions. Read the root session instead.",
      );
    }
    const filters = parsed.data.filters ?? {};
    // An adapter that ignored an unknown filter would send more than the client asked for.
    const unsupported = Object.keys(filters).filter((name) => !SUPPORTED_FILTERS.has(name));
    if (unsupported.length > 0) {
      throw RequestError.invalidParams(
        { reason: "unsupported_filter", filters: unsupported },
        `This adapter does not support the read filters ${unsupported.join(", ")}. Check \`_meta.sessionRead.filters\` in the initialize response and remove them.`,
      );
    }
    if (
      filters.subagents != null &&
      filters.subagents !== "full" &&
      filters.subagents !== "status"
    ) {
      throw RequestError.invalidParams(
        { reason: "unsupported_filter", filters: ["subagents"] },
        '`filters.subagents` is "full" or "status".',
      );
    }
    // Without native subagent sessions there are no child transcripts to leave out.
    const status = options.subagents === true && filters.subagents === "status";
    if (subagent !== undefined && status) {
      throw RequestError.invalidParams(
        { reason: "subagent_read_with_status", subagentSessionId: subagent },
        'A subagent read has no `filters.subagents: "status"`. Remove one of them.',
      );
    }
    const readScope: SessionReadScope = {
      ...(status ? { subagents: "status" as const } : {}),
      ...(subagent !== undefined ? { subagentSessionId: subagent } : {}),
    };
    const key = subagent === undefined && !status ? sessionId : json([sessionId, readScope]);
    const cwd = parsed.data.cwd ?? undefined;
    const previous = replayFrom?.type === "cursor" ? replayFrom.cursorId : undefined;
    if (
      replayFrom?.type === "cursor" &&
      (typeof previous !== "string" || !previous || !options.cursors)
    )
      throw invalidCursor();
    const cursor = typeof previous === "string" ? previous : undefined;
    if (this.active.has(key)) throw alreadyOpen(sessionId);
    const read = { root: sessionId, invalidated: false };
    const check = () => {
      if (options.signal?.aborted) throw RequestError.requestCancelled();
      if (read.invalidated || this.transitions.has(sessionId) || options.isOpen(sessionId))
        throw alreadyOpen(sessionId);
    };
    check();
    options.assertRoot?.(sessionId);
    this.active.set(key, read);
    const useCursor = options.cursors && replayFrom != null;
    const processCwd = useCursor ? currentDirectory() : undefined;
    // A child's scope names its resolved stream, so each id of it shares a cursor.
    const scopeFor = (effectiveCwd: string, stream?: string) =>
      json([
        sessionId,
        effectiveCwd,
        claudeConfigDir(),
        options.protocol,
        options.capabilities,
        packageJson.version,
        // The cursor belongs to the read's filters: a read with other filters refuses it.
        ...(status ? [{ filters: { subagents: "status" } }] : []),
        ...(stream === undefined ? [] : [stream]),
      ]);
    // Root, status and child reads, and reads with other filters, refuse each other's cursors.
    const tag = readTag([
      sessionId,
      claudeConfigDir(),
      options.protocol,
      options.capabilities,
      packageJson.version,
      status ? "status" : subagent !== undefined ? "subagent" : "full",
    ]);
    const replay = async () => {
      try {
        const view = await options.replay(sessionId, cwd, useCursor, readScope);
        if (view.stream !== undefined) {
          // The child's stream only. Other streams belong to their own reads.
          const end = view.historyEnd ?? view.frames.length;
          const own = (frame: SessionReadFrame) => frame.sessionId === view.stream;
          return {
            ...view,
            frames: view.frames.filter(own),
            historyEnd: view.frames.slice(0, end).filter(own).length,
            title: undefined,
          };
        }
        // A status read sends the title outside the cursor, as on v2 (see `deliver`).
        if (options.protocol === 1 && view.title && view.status === undefined)
          view.frames.push({
            sessionId,
            update: { sessionUpdate: "session_info_update", title: view.title },
          });
        return view;
      } catch (error) {
        check();
        if (error instanceof RequestError) throw error;
        const rewindError = rewindPointReadError(sessionId, undefined, error);
        if (rewindError) throw rewindError;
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
      current: SubagentStatus | undefined,
    ) => {
      for (const frame of outgoing) {
        check();
        await options.send(frame);
      }
      // The subagent status is current, outside the replay cursor.
      if (current) {
        check();
        await options.send(current.frame(sessionId, options.protocol));
      }
      // On v2, and in a v1 status read, the title is current session info, outside the replay cursor.
      if (
        (options.protocol === 2 || current !== undefined) &&
        subagent === undefined &&
        (title || useCursor)
      ) {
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
      // Before the render, which can take seconds on a large session.
      if (cursor !== undefined && tagOf(cursor) !== tag) throw invalidCursor();
      const cached = cursor ? this.checkpoints.get(key) : undefined;
      const changes =
        cached &&
        cached.cursorId === cursor &&
        (cached.requestedCwd === cwd || cached.cwd === cwd) &&
        cached.processCwd === processCwd &&
        cached.scope === scopeFor(cached.cwd, cached.stream)
          ? await storageChanges(sessionId, cached.storage)
          : undefined;
      if (cached && changes && cached.processCwd === currentDirectory()) {
        if (changes.files.length === 0) {
          return await deliver(cached.boundaries, cached.cursorId, cached.title, cached.status);
        }
        // Only child transcripts changed. When the render does not depend on
        // them, only the status changes, and it is outside the cursor.
        const status = await cached.status?.afterAppend(changes.files.map(([file]) => file));
        if (status) {
          const result = await deliver(cached.boundaries, cached.cursorId, cached.title, status);
          const versions = new Map(changes.files);
          this.checkpoints.set(key, {
            ...cached,
            storage: {
              ...cached.storage,
              files: cached.storage.files!.map(([file, version]) => [
                file,
                versions.has(file) ? versions.get(file)! : version,
              ]),
            },
            status,
          });
          return result;
        }
      }
      check();
      if (useCursor) this.checkpoints.delete(key);
      let view = await replay();
      for (let attempt = 1; ; attempt++) {
        const { frames, cwd: effectiveCwd, historyEnd, title, storage, stream } = view;
        let current = view.status;
        const streamId = stream ?? sessionId;
        check();
        if (!useCursor) return await deliver(frames, undefined, title, current);
        const scope = scopeFor(effectiveCwd, stream);
        const { outgoing, cursorId, anchor } = snapshot(
          frames,
          streamId,
          options.protocol,
          scope,
          tag,
          cursor,
          historyEnd,
          stream !== undefined,
        );
        let verifiedStorage = storage;
        const isStreamBoundary = (frame: SessionReadFrame) =>
          frame.sessionId === streamId && frame.update.sessionUpdate === "replay_complete";
        if (cursorId && cursorId !== cursor) {
          // A terminal can append or rewind between the reads of the root and a child.
          // Inputs that did not change after the render read them give the same render again.
          const changes = storage ? await storageChanges(sessionId, storage, true) : undefined;
          check();
          if (changes?.files.length === 0 && changes.grew) {
            // The render holds the bytes of the root that it read. The next read renders the rest.
            verifiedStorage = undefined;
          } else if (changes?.files.length !== 0) {
            const again = await replay();
            check();
            if (
              again.cwd !== effectiveCwd ||
              again.historyEnd !== historyEnd ||
              frames.length !== again.frames.length ||
              frames.some((frame, i) => json(frame) !== json(again.frames[i]))
            ) {
              // The later render is the first one of the next attempt.
              if (attempt < READ_ATTEMPTS) {
                view = again;
                continue;
              }
              throw RequestError.internalError(
                { sessionId, retryable: true },
                "History changed during the read. Retry with the last successful cursor.",
              );
            }
            // The later status, which a child's append can change without changing the frames.
            current = again.status;
            if (json(again.storage ?? null) !== json(storage ?? null)) {
              verifiedStorage = undefined;
            }
          }
          const end = outgoing.findIndex(isStreamBoundary);
          outgoing.splice(end < 0 ? outgoing.length : end, 0, {
            sessionId: streamId,
            update: {
              sessionUpdate: "cursor_update",
              cursorId,
              anchor,
              capabilities: { read: {} },
            },
          });
        }
        // Pair the cursor only with the inputs read by its render, never a later append.
        const result = await deliver(outgoing, cursorId, title, current);
        check();
        if (cursorId && verifiedStorage && processCwd && processCwd === currentDirectory()) {
          this.checkpoints.set(key, {
            root: sessionId,
            ...(stream !== undefined ? { stream } : {}),
            cursorId,
            scope,
            requestedCwd: cwd,
            cwd: effectiveCwd,
            processCwd,
            storage: verifiedStorage,
            boundaries: frames.filter(isStreamBoundary),
            title,
            ...(current ? { status: current } : {}),
          });
          if (this.checkpoints.size > 32) {
            this.checkpoints.delete(this.checkpoints.keys().next().value!);
          }
        }
        return result;
      }
    } finally {
      this.active.delete(key);
    }
  }
}
