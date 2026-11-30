import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RequestError,
  type ClientCapabilities,
  type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  getSessionMessages,
  getSubagentMessages,
  importSessionToStore,
  query,
} from "@anthropic-ai/claude-agent-sdk";
import type { AcpClient } from "../../acp-client.js";
import type { AcpSessionNotification } from "../../acp-subagents.js";
import { writeRewindPoint } from "../../session-rewind.js";
import { ClaudeAcpAgent } from "../../v1/acp-agent.js";
import {
  DEFAULT_HISTORY_TAIL_LIMIT,
  historyTailAnswer,
  parseHistoryTailRequest,
  SubagentTranscripts,
  type HistoryTailResponse,
  transcriptState,
  type ReplaySink,
} from "../../v1/history-tail.js";
import { initializeClient } from "../helpers.js";
import { mockSessionState } from "./session-doubles.js";

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return {
    ...actual,
    getSessionMessages: vi.fn(actual.getSessionMessages),
    getSubagentMessages: vi.fn(actual.getSubagentMessages),
    importSessionToStore: vi.fn(actual.importSessionToStore),
    query: vi.fn(() => {
      throw new Error("A history tail must not start Claude Code");
    }),
  };
});

const { fsFault, fsPaths, watchedFs } = vi.hoisted(() => {
  /** The first argument of each file system call of the agent: the paths it reads. */
  const fsPaths: string[] = [];
  /** An error for a call of `node:fs/promises` that must fail, by the function name and the path. */
  const fsFault: { at?: (name: string, file: string) => Error | undefined } = {};
  /** `module` with each function recording its first argument in `fsPaths`. */
  const watchedFs = <T extends object>(module: T, promises = false): T => {
    const watched: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(module)) {
      watched[name] =
        typeof value === "function" && /^[a-z]/.test(name)
          ? (...args: unknown[]) => {
              fsPaths.push(String(args[0]));
              const error = promises ? fsFault.at?.(name, String(args[0])) : undefined;
              if (error) return Promise.reject(error);
              return (value as (...args: unknown[]) => unknown)(...args);
            }
          : value;
    }
    return { ...watched, default: watched } as T;
  };
  return { fsFault, fsPaths, watchedFs };
});
vi.mock("node:fs/promises", async (importOriginal) =>
  watchedFs(await importOriginal<object>(), true),
);
vi.mock("node:fs", async (importOriginal) => watchedFs(await importOriginal<object>()));

const sessionId = "44444444-4444-4444-8444-444444444444";
const cwd = "/tmp/proj";
const child = `${sessionId}:replay-subagent:toolu_agent`;
const base = {
  sessionId,
  cwd,
  version: "2.0.0",
  userType: "external",
  isSidechain: false,
  timestamp: "2026-09-24T00:00:00.000Z",
};
const childBase = { ...base, isSidechain: true, agentId: "abc123" };
const lines = (records: object[]) => records.map((r) => JSON.stringify(r)).join("\n") + "\n";
const user = (uuid: string, parentUuid: string | null, content: unknown) => ({
  ...base,
  type: "user",
  uuid,
  parentUuid,
  message: { role: "user", content },
});
const assistant = (uuid: string, parentUuid: string, id: string, content: unknown[]) => ({
  ...base,
  type: "assistant",
  uuid,
  parentUuid,
  message: { id, role: "assistant", model: "claude-opus-5", content },
});
const read = (id: string) => ({
  type: "tool_use",
  id,
  name: "Read",
  input: { file_path: `${cwd}/${id}.txt` },
});
const result = (id: string, text: string) => [
  { type: "tool_result", tool_use_id: id, content: text },
];
const turnEnd = (uuid: string, parentUuid: string) => ({
  ...base,
  type: "system",
  subtype: "turn_duration",
  uuid,
  parentUuid,
  durationMs: 10,
});

/** A turn with an Agent launch whose child has its own transcript, then a turn with two parallel Read calls. */
const firstTurn = [
  user("u1", null, "Explore it"),
  assistant("a1", "u1", "m1", [
    { type: "tool_use", id: "toolu_agent", name: "Agent", input: { description: "Explore" } },
  ]),
  user("u2", "a1", result("toolu_agent", "Found it.")),
  assistant("a2", "u2", "m2", [{ type: "text", text: "Explored." }]),
  turnEnd("t1", "a2"),
];
const childRecords = [
  {
    ...childBase,
    type: "user",
    uuid: "c1",
    parentUuid: null,
    message: { role: "user", content: "Look around" },
  },
  {
    ...childBase,
    type: "assistant",
    uuid: "c2",
    parentUuid: "c1",
    message: {
      id: "m3",
      role: "assistant",
      model: "claude-haiku-4-5",
      content: [{ type: "text", text: "Child report." }],
    },
  },
];
/** Claude Code writes the two calls of one response as two records, and parents each result on its own call. */
const parallelCalls = [
  user("u3", "t1", "Read both"),
  assistant("a3", "u3", "m4", [read("toolu_A")]),
  assistant("a4", "a3", "m4", [read("toolu_B")]),
];
const parallelResults = [
  user("r1", "a3", result("toolu_A", "A text")),
  user("r2", "a4", result("toolu_B", "B text")),
  assistant("a5", "r2", "m5", [{ type: "text", text: "Read both." }]),
];

describe("_session/history_tail", () => {
  let configDir: string;
  let projectDir: string;
  let originalConfigDir: string | undefined;
  let updates: AcpSessionNotification[];
  let agent: ClaudeAcpAgent;

  const transcript = () => path.join(projectDir, `${sessionId}.jsonl`);
  const childTranscript = () => path.join(projectDir, sessionId, "subagents", "agent-abc123.jsonl");
  const internals = () =>
    agent as unknown as {
      pendingReplay(cwd: string, meta: undefined): unknown;
      loadReplaySink(sessionId: string): Promise<ReplaySink | undefined>;
      replaySessionHistory(
        sessionId: string,
        messages: undefined,
        pending: unknown,
        sink?: ReplaySink,
      ): Promise<void>;
    };
  /** The updates and the replay end of the replay of a `session/load` while the CLI starts. */
  const loadReplay = async () => {
    updates.length = 0;
    const own = internals();
    const sink = await own.loadReplaySink(sessionId);
    await own.replaySessionHistory(sessionId, undefined, own.pendingReplay(cwd, undefined), sink);
    const end = updates.at(-1)!;
    expect(end.update.sessionUpdate).toBe("session_info_update");
    return { updates: updates.slice(0, -1), end };
  };
  const tail = (cursor?: unknown, limit?: number) =>
    agent.historyTail({ sessionId, cwd, cursor, limit }) as Promise<
      Extract<HistoryTailResponse, { status: "ok" }>
    >;
  const bySession = (list: AcpSessionNotification[]) => {
    const grouped = new Map<string, unknown[]>();
    for (const { sessionId: target, update } of list) {
      grouped.set(target, [...(grouped.get(target) ?? []), update]);
    }
    return grouped;
  };
  const summary = (list: AcpSessionNotification[]) =>
    list.map(({ sessionId: target, update }) => [
      target === sessionId ? "root" : target === child ? "child" : target,
      update.sessionUpdate,
      (update as any).toolCallId ?? (update as any).content?.text ?? (update as any).state,
    ]);

  /** The start time of `pid` as the CLI records it in the live registry. */
  const processStart = (pid: number) =>
    execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    })
      .toString()
      .trim();
  /** Writes the live registry record of `pid` for `target`, as Claude Code writes it. */
  const register = (pid: number, extra: Record<string, unknown> = {}, target = sessionId) =>
    writeFile(
      path.join(configDir, "sessions", `${pid}.json`),
      JSON.stringify({
        pid,
        sessionId: target,
        cwd,
        kind: "interactive",
        entrypoint: "cli",
        status: "busy",
        procStart: "procStart" in extra ? extra.procStart : processStart(pid),
        startedAt: Date.now(),
        updatedAt: Date.now(),
        ...extra,
      }),
    );
  /** A pid of a process that ended. */
  const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;
  const newAgent = async (capabilities: string[]) => {
    await agent.dispose();
    agent = new ClaudeAcpAgent(
      {
        sessionUpdate: async (update: SessionNotification) =>
          updates.push(update as AcpSessionNotification),
      } as unknown as AcpClient,
      { log: () => {}, error: () => {} },
    );
    await initializeClient(agent, {
      _meta: { jetbrains: { air: { version: 1, capabilities } } },
    } as ClientCapabilities);
  };
  /** Pages with `limit` from `cursor` until the last one. */
  const pagesFrom = async (cursor: unknown, limit: number, between?: () => Promise<void>) => {
    const pages: Extract<HistoryTailResponse, { status: "ok" }>[] = [];
    do {
      const page = await tail(cursor, limit);
      pages.push(page);
      cursor = page.cursor;
      if (page.more) await between?.();
    } while (pages.at(-1)!.more && pages.length < 50);
    return pages;
  };

  beforeEach(async () => {
    configDir = await mkdtemp(path.join(os.tmpdir(), "claude-acp-history-tail-"));
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    projectDir = path.join(configDir, "projects", "-tmp-proj");
    await mkdir(path.join(projectDir, sessionId, "subagents"), { recursive: true });
    await mkdir(path.join(configDir, "sessions"));
    await writeFile(transcript(), lines(firstTurn));
    await writeFile(childTranscript(), lines(childRecords));
    await writeFile(
      path.join(projectDir, sessionId, "subagents", "agent-abc123.meta.json"),
      JSON.stringify({
        agentType: "general-purpose",
        description: "Explore",
        toolUseId: "toolu_agent",
      }),
    );
    updates = [];
    agent = new ClaudeAcpAgent(
      {
        sessionUpdate: async (update: SessionNotification) =>
          updates.push(update as AcpSessionNotification),
      } as unknown as AcpClient,
      { log: () => {}, error: () => {} },
    );
    await initializeClient(agent, {
      _meta: {
        jetbrains: {
          air: {
            version: 1,
            capabilities: ["nativeSubagentSessions", "loadReplayEnd", "historyTail"],
          },
        },
      },
    } as ClientCapabilities);
  });

  afterEach(async () => {
    expect(vi.mocked(query)).not.toHaveBeenCalled();
    await agent.dispose();
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    await rm(configDir, { recursive: true, force: true });
  });

  it("with no cursor gives the updates of a load in its order, and the cursor of the load", async () => {
    await appendFile(transcript(), lines([...parallelCalls, ...parallelResults]));
    const load = await loadReplay();

    updates.length = 0;
    const answer = await tail();
    // The tail sends nothing to the client.
    expect(updates).toEqual([]);
    expect(answer.status).toBe("ok");
    expect(answer.more).toBeUndefined();

    // Each session gets the same updates in the same order as from the load, the
    // `_meta` filter of the wire included.
    expect(bySession(answer.updates)).toEqual(bySession(load.updates));
    // The load and the tail send the child history at its launch, then the subagent states.
    expect(answer.updates).toEqual(load.updates);
    expect(summary(answer.updates)).toEqual([
      ["root", "user_message_chunk", "Explore it"],
      ["root", "subagent_spawned", undefined],
      ["child", "user_message_chunk", "Look around"],
      ["child", "config_option_update", undefined],
      ["child", "agent_message_chunk", "Child report."],
      ["root", "agent_message_chunk", "Explored."],
      ["root", "user_message_chunk", "Read both"],
      ["root", "tool_call", "toolu_A"],
      ["root", "tool_call", "toolu_B"],
      ["root", "tool_call_update", "toolu_A"],
      ["root", "tool_call_update", "toolu_B"],
      ["root", "agent_message_chunk", "Read both."],
      ["root", "subagent_state_update", "completed"],
    ]);
    expect(
      summary(load.updates)
        .slice(0, 5)
        .map(([target]) => target),
    ).toEqual(["root", "root", "child", "child", "child"]);

    // The cursor of the load replay end is the cursor of the tail.
    expect((load.end.update._meta as any).jetbrains.air.historyCursor).toEqual(answer.cursor);
    expect(answer.cursor.s[sessionId]![1]).toBe("a5");
    expect(answer.cursor.s[child]![1]).toBe("c2");
    expect(answer.turnOpen).toBe(true);
  });

  it("keeps the results of parallel tool calls, also with a cursor between the calls and their results", async () => {
    await appendFile(transcript(), lines(parallelCalls));
    const before = await tail();
    expect(before.cursor.s[sessionId]![1]).toBe("a4");

    await appendFile(transcript(), lines(parallelResults));
    const delta = await tail(before.cursor);
    expect(summary(delta.updates)).toEqual([
      ["root", "tool_call_update", "toolu_A"],
      ["root", "tool_call_update", "toolu_B"],
      ["root", "agent_message_chunk", "Read both."],
    ]);
    expect(delta.updates.slice(0, 2).map((u) => (u.update as any).status)).toEqual([
      "completed",
      "completed",
    ]);
  });

  it("with a cursor gives only the updates after it, in each session", async () => {
    const before = await tail();
    expect(before.turnOpen).toBe(false);

    await appendFile(transcript(), lines([...parallelCalls, ...parallelResults]));
    await appendFile(
      childTranscript(),
      lines([
        {
          ...childBase,
          type: "assistant",
          uuid: "c3",
          parentUuid: "c2",
          message: {
            id: "m6",
            role: "assistant",
            model: "claude-haiku-4-5",
            content: [{ type: "text", text: "More." }],
          },
        },
      ]),
    );
    const whole = await tail();
    const delta = await tail(before.cursor);

    // Each session gets the updates of its new records, in the order of the replay: the child
    // history sits at its launch. The child got a new frame, so its state comes again.
    expect(summary(delta.updates)).toEqual([
      ["child", "agent_message_chunk", "More."],
      ["root", "user_message_chunk", "Read both"],
      ["root", "tool_call", "toolu_A"],
      ["root", "tool_call", "toolu_B"],
      ["root", "tool_call_update", "toolu_A"],
      ["root", "tool_call_update", "toolu_B"],
      ["root", "agent_message_chunk", "Read both."],
      ["root", "subagent_state_update", "completed"],
    ]);
    // The old answer and the delta give each session what a read of the whole history gives.
    const body = (list: AcpSessionNotification[]) =>
      bySession(list.filter((u) => u.update.sessionUpdate !== "subagent_state_update"));
    expect(body([...before.updates, ...delta.updates])).toEqual(body(whole.updates));
    expect(delta.cursor).toEqual(whole.cursor);
    expect(delta.turnOpen).toBe(true);

    // Nothing changed since: the cursor answers `unchanged`.
    expect(await agent.historyTail({ sessionId, cwd, cursor: delta.cursor })).toEqual({
      status: "unchanged",
      cursor: delta.cursor,
      turnOpen: true,
      updates: [],
    });
  });

  it.each([
    ["a record the history no longer has", { v: 2, s: { [sessionId]: [3, "gone"] } }],
    [
      "a session the history no longer has",
      { v: 2, s: { [`${sessionId}:replay-subagent:x`]: [1, "c1"] } },
    ],
    ["another cursor version", { v: 1, hash: "abc" }],
    ["no cursor object", "a5"],
  ])("answers rewritten for a cursor with %s", async (_name, cursor) => {
    expect(await agent.historyTail({ sessionId, cwd, cursor })).toEqual({
      status: "rewritten",
      updates: [],
    });
  });

  it("answers rewritten after a rewind removed the record of the cursor", async () => {
    await appendFile(transcript(), lines(parallelCalls));
    const before = await tail();
    await writeFile(transcript(), lines([...firstTurn, user("u4", "t1", "Something else")]));
    expect(await agent.historyTail({ sessionId, cwd, cursor: before.cursor })).toEqual({
      status: "rewritten",
      updates: [],
    });
  });

  it("reads again a transcript that was written again with the same record ids", async () => {
    const before = await tail();
    expect(summary(before.updates)).toContainEqual(["root", "agent_message_chunk", "Explored."]);

    const edited = firstTurn.map((record) =>
      record.uuid === "a2"
        ? assistant("a2", "u2", "m2", [{ type: "text", text: "Explored it all." }])
        : record,
    );
    await writeFile(transcript(), lines(edited));

    const after = await tail();
    expect(summary(after.updates)).toContainEqual([
      "root",
      "agent_message_chunk",
      "Explored it all.",
    ]);
    expect(after.updates).toEqual((await loadReplay()).updates);
  });

  it("fails a tail when the session folder cannot be read, also when the cursor had no rewind and no subagent", async () => {
    await rm(path.join(projectDir, sessionId), { recursive: true });
    await mkdir(path.join(projectDir, sessionId));
    const before = await tail();
    await chmod(path.join(projectDir, sessionId), 0o000);
    try {
      await expect(tail(before.cursor)).rejects.toMatchObject({
        code: -32603,
        data: { reason: "history_read_failed", retryable: true },
      });
    } finally {
      await chmod(path.join(projectDir, sessionId), 0o755);
    }
  });

  it("starts after the last update of the cursor record when the record now has more updates", () => {
    const recorded = (record: string, text: string) => ({
      record,
      notification: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      } as AcpSessionNotification,
    });
    // The cursor read gave r2 one update; this replay gives it two, as with `forwardSubagentText`.
    const body = [
      recorded("r1", "one"),
      recorded("r2", "two"),
      recorded("r2", "two more"),
      recorded("r3", "three"),
    ];
    const answer = historyTailAnswer(
      { sessions: new Map([[sessionId, body]]), body, trailer: [], turnOpen: false } as any,
      sessionId,
      { v: 2, s: { [sessionId]: [2, "r2"] } },
      undefined,
      false,
    );
    expect(answer.status).toBe("ok");
    expect(summary(answer.updates)).toEqual([["root", "agent_message_chunk", "three"]]);
  });

  it("keeps the subagent parses of a followed session when the replay of another session does not fit", async () => {
    // A second session with a subagent transcript of the same size.
    const other = "66666666-6666-4666-8666-666666666666";
    const retag = (records: object[]) => records.map((record) => ({ ...record, sessionId: other }));
    await mkdir(path.join(projectDir, other, "subagents"), { recursive: true });
    await writeFile(path.join(projectDir, `${other}.jsonl`), lines(retag(firstTurn)));
    await writeFile(
      path.join(projectDir, other, "subagents", "agent-abc123.jsonl"),
      lines(retag(childRecords)),
    );
    await writeFile(
      path.join(projectDir, other, "subagents", "agent-abc123.meta.json"),
      JSON.stringify({
        agentType: "general-purpose",
        description: "Explore",
        toolUseId: "toolu_agent",
      }),
    );
    const logger = { error: () => {} };
    const parse = async (kept: SubagentTranscripts, target: string) => {
      vi.mocked(getSubagentMessages).mockClear();
      const read = await kept.read(target, logger);
      const list = await read.messages("abc123");
      return {
        bytes: list.reduce((sum, m) => sum + JSON.stringify(m).length, 0),
        parsed: vi.mocked(getSubagentMessages).mock.calls.length,
      };
    };
    // The limit holds the records of one session, but not of two.
    const { bytes } = await parse(new SubagentTranscripts(), sessionId);
    const kept = new SubagentTranscripts(bytes + bytes / 2);

    expect((await parse(kept, sessionId)).parsed).toBe(1);
    expect((await parse(kept, other)).parsed).toBe(1);
    // The followed session keeps its parse; the other one stays unkept.
    expect((await parse(kept, sessionId)).parsed).toBe(0);
    expect((await parse(kept, other)).parsed).toBe(1);
    kept.clear();

    // A session that no read used for the active time gives its place to the other one.
    const idle = new SubagentTranscripts(bytes + bytes / 2, 0);
    await parse(idle, sessionId);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await parse(idle, other)).parsed).toBe(1);
    expect((await parse(idle, other)).parsed).toBe(0);
    expect((await parse(idle, sessionId)).parsed).toBe(1);
    idle.clear();
  });

  it("leaves out the turns that a pending rewind dropped, as a load does", async () => {
    await appendFile(transcript(), lines([...parallelCalls, ...parallelResults]));
    const before = await tail();
    expect(summary(before.updates)).toContainEqual(["root", "tool_call", "toolu_A"]);

    // The rewind records its cut in `rewind.json` and leaves the transcript as it is.
    await writeRewindPoint(sessionId, { resumeSessionAt: "t1", droppedPromptUuid: "u3" });

    expect(await agent.historyTail({ sessionId, cwd, cursor: before.cursor })).toEqual({
      status: "rewritten",
      updates: [],
    });
    const after = await tail();
    const dropped = summary(after.updates).filter(([, , value]) =>
      ["toolu_A", "toolu_B", "Read both", "Read both."].includes(value),
    );
    expect(dropped).toEqual([]);
    expect(summary(after.updates)).toContainEqual(["root", "agent_message_chunk", "Explored."]);
    // Each session gets the updates of a load of the cut history.
    expect(bySession(after.updates)).toEqual(bySession((await loadReplay()).updates));
    expect(await tail(after.cursor)).toEqual({ ...after, status: "unchanged", updates: [] });
  });

  it("with a limit gives pages that end at a record, root first, and the trailer in the last page", async () => {
    await appendFile(transcript(), lines([...parallelCalls, ...parallelResults]));
    const whole = await tail();

    const pages: Extract<HistoryTailResponse, { status: "ok" }>[] = [];
    let cursor: unknown;
    do {
      const page = await tail(cursor, 2);
      pages.push(page);
      cursor = page.cursor;
    } while (pages.at(-1)!.more && pages.length < 20);

    expect(pages.length).toBeGreaterThan(2);
    expect(pages.flatMap((page) => page.updates)).toEqual(whole.updates);
    expect(pages.at(-1)!.cursor).toEqual(whole.cursor);
    for (const page of pages.slice(0, -1)) {
      expect(page.more).toBe(true);
      expect(page.cursor.sig).toBeUndefined();
      expect(page.turnOpen).toBeUndefined();
      expect(page.updates.some((u) => u.update.sessionUpdate === "subagent_state_update")).toBe(
        false,
      );
    }
  });

  it("keeps the replay of a paged read until its last page, also when the transcript grows", async () => {
    await appendFile(transcript(), lines(parallelCalls));
    const replays = vi.spyOn(agent as any, "replaySessionHistory");
    // The pages of the same files come from the replay of this read.
    const whole = await tail();

    let grown = false;
    const pages = await pagesFrom(undefined, 2, async () => {
      if (grown) return;
      grown = true;
      await appendFile(transcript(), lines(parallelResults));
    });

    expect(grown).toBe(true);
    expect(replays).toHaveBeenCalledTimes(1);
    // The pages give the history of the files of the first page, and the
    // signature of those files.
    expect(pages.flatMap((page) => page.updates)).toEqual(whole.updates);
    expect(pages.at(-1)!.cursor).toEqual(whole.cursor);
    // So the next tail sees the change.
    const delta = await tail(pages.at(-1)!.cursor);
    expect(delta.status).toBe("ok");
    expect(summary(delta.updates).slice(0, 3)).toEqual([
      ["root", "tool_call_update", "toolu_A"],
      ["root", "tool_call_update", "toolu_B"],
      ["root", "agent_message_chunk", "Read both."],
    ]);
  });

  it("keeps one paged read for each session", async () => {
    const other = "66666666-6666-4666-8666-666666666666";
    await writeFile(
      path.join(projectDir, `${other}.jsonl`),
      lines([...firstTurn, ...parallelCalls].map((record) => ({ ...record, sessionId: other }))),
    );
    const replays = vi.spyOn(agent as any, "replaySessionHistory");
    const page = (target: string, cursor: unknown) =>
      agent.historyTail({ sessionId: target, cwd, cursor, limit: 1 }) as Promise<
        Extract<HistoryTailResponse, { status: "ok" }>
      >;

    let first = await page(sessionId, undefined);
    let second = await page(other, undefined);
    while (first.more || second.more) {
      if (first.more) first = await page(sessionId, first.cursor);
      if (second.more) second = await page(other, second.cursor);
    }

    expect(replays).toHaveBeenCalledTimes(2);
  });

  describe("kept transcripts and replays", () => {
    /** The answer of a new agent, which keeps no transcript and no replay. */
    const coldTail = async (cursor?: unknown) => {
      const cold = new ClaudeAcpAgent({ sessionUpdate: async () => {} } as unknown as AcpClient, {
        log: () => {},
        error: () => {},
      });
      await initializeClient(cold, {
        _meta: {
          jetbrains: {
            air: {
              version: 1,
              capabilities: ["nativeSubagentSessions", "loadReplayEnd", "historyTail"],
            },
          },
        },
      } as ClientCapabilities);
      try {
        return await cold.historyTail({ sessionId, cwd, cursor });
      } finally {
        await cold.dispose();
      }
    };
    /** The SDK reads of the root transcript file: a read from kept records has a session store. */
    const fileReads = () =>
      vi.mocked(getSessionMessages).mock.calls.filter(([, options]) => !options?.sessionStore)
        .length + vi.mocked(importSessionToStore).mock.calls.length;

    it("reads a grown transcript from its kept records, and answers as a new agent", async () => {
      const before = await tail();
      vi.mocked(getSessionMessages).mockClear();
      vi.mocked(importSessionToStore).mockClear();

      await appendFile(transcript(), lines([...parallelCalls, ...parallelResults]));
      const delta = await tail(before.cursor);

      expect(fileReads()).toBe(0);
      expect(delta).toEqual(await coldTail(before.cursor));
      expect(await tail()).toEqual(await coldTail());
    });

    it("gives the records before a line that the writer has not ended, and the line after its end", async () => {
      const before = await tail();
      const text = lines(parallelCalls);
      await appendFile(transcript(), text.slice(0, -40));
      const first = await tail(before.cursor);
      expect(summary(first.updates)).toEqual([
        ["root", "user_message_chunk", "Read both"],
        ["root", "tool_call", "toolu_A"],
      ]);

      await appendFile(transcript(), text.slice(-40));
      const second = await tail(first.cursor);
      expect(summary(second.updates)).toEqual([["root", "tool_call", "toolu_B"]]);
      expect(second).toEqual(await coldTail(first.cursor));
    });

    it("answers a read of the same files from the kept replay, until the session closes", async () => {
      const first = await tail();
      const replays = vi.spyOn(agent as any, "replaySessionHistory");
      expect(await tail()).toEqual(first);
      // A cursor of other files, such as one from another client of the session: the records are the same.
      expect((await tail({ ...first.cursor, sig: "other" })).status).toBe("unchanged");
      expect(replays).not.toHaveBeenCalled();

      await agent.closeSession({ sessionId });
      expect(await tail()).toEqual(first);
      expect(replays).toHaveBeenCalledTimes(1);
    });

    describe("the follow of a busy session", () => {
      /** A record that Claude Code writes while a subagent runs. No replay reads it. */
      const progress = (uuid: string, parentUuid: string) => ({
        ...base,
        type: "progress",
        uuid,
        parentUuid,
        data: { type: "agent_progress" },
      });
      const text = (uuid: string, parentUuid: string, words: string) =>
        assistant(uuid, parentUuid, `m-${uuid}`, [{ type: "text", text: words }]);
      const childText = (uuid: string, parentUuid: string, words: string) => ({
        ...childBase,
        type: "assistant",
        uuid,
        parentUuid,
        message: {
          id: `m-${uuid}`,
          role: "assistant",
          model: "claude-haiku-4-5",
          content: [{ type: "text", text: words }],
        },
      });
      /** Gives `file` a new time and keeps its content, as a writer of a record that no replay reads does. */
      const touch = async (file: string) => {
        const at = new Date(Date.now() + 60_000);
        await utimes(file, at, at);
      };
      /** The message texts of `list`, the root session first. */
      const texts = (list: AcpSessionNotification[]) =>
        [sessionId, child].flatMap((target) =>
          list
            .filter(
              (u) => u.sessionId === target && u.update.sessionUpdate.endsWith("_message_chunk"),
            )
            .map(
              (u) =>
                `${target === sessionId ? "root" : "child"}:${(u.update as any).content?.text}`,
            ),
        );
      const sameCursor = (cursor: unknown) => agent.historyTail({ sessionId, cwd, cursor });

      beforeEach(async () => {
        // An open turn: a prompt with no end record.
        await appendFile(transcript(), lines([user("u3", "t1", "prompt 3")]));
      });

      it("answers unchanged with no replay when the root file changes but no record that a replay reads", async () => {
        const before = await tail();
        expect(before.turnOpen).toBe(true);
        const replays = vi.spyOn(agent as any, "replaySessionHistory");
        vi.mocked(getSubagentMessages).mockClear();

        await appendFile(transcript(), lines([progress("p1", "u3")]));
        const rootChanged = await sameCursor(before.cursor);

        expect(rootChanged).toMatchObject({ status: "unchanged", turnOpen: true, updates: [] });
        expect(replays).not.toHaveBeenCalled();
        expect(getSubagentMessages).not.toHaveBeenCalled();

        // A subagent transcript with a new time is parsed again, and gives no update.
        await touch(childTranscript());
        const childTouched = await sameCursor(before.cursor);
        expect(childTouched).toMatchObject({ status: "unchanged", turnOpen: true, updates: [] });
        expect(getSubagentMessages).toHaveBeenCalledTimes(1);
      });

      it("sends the state of a child again with a new frame of the child, also when the state did not change", async () => {
        // A foreground launch with no result: the child stays `disconnected`.
        await writeFile(transcript(), lines(firstTurn.slice(0, 2)));
        const before = await tail();
        expect(summary(before.updates).at(-1)).toEqual([
          "root",
          "subagent_state_update",
          "disconnected",
        ]);

        await appendFile(childTranscript(), lines([childText("c3", "c2", "More.")]));
        const childGrew = await tail(before.cursor);
        await appendFile(transcript(), lines([user("u4", "a1", "Go on")]));
        const rootGrew = await tail(childGrew.cursor);

        expect(summary(childGrew.updates)).toEqual([
          ["child", "agent_message_chunk", "More."],
          ["root", "subagent_state_update", "disconnected"],
        ]);
        // A new frame of the root only leaves the known state out.
        expect(summary(rootGrew.updates)).toEqual([["root", "user_message_chunk", "Go on"]]);
      });

      it("sends the state of each child above a nested child that gets a new frame, each on its own parent session", async () => {
        const nested = `${sessionId}:replay-subagent:toolu_nested`;
        const subagents = path.join(projectDir, sessionId, "subagents");
        const grandchildBase = { ...childBase, agentId: "def456" };
        await writeFile(
          childTranscript(),
          lines([
            childRecords[0]!,
            {
              ...childBase,
              type: "assistant",
              uuid: "c2",
              parentUuid: "c1",
              message: {
                id: "m3",
                role: "assistant",
                model: "claude-haiku-4-5",
                content: [
                  {
                    type: "tool_use",
                    id: "toolu_nested",
                    name: "Agent",
                    input: { description: "Dig" },
                  },
                ],
              },
            },
            {
              ...childBase,
              type: "user",
              uuid: "c3",
              parentUuid: "c2",
              message: { role: "user", content: result("toolu_nested", "Dug.") },
            },
          ]),
        );
        const grandchild = path.join(subagents, "agent-def456.jsonl");
        await writeFile(
          grandchild,
          lines([
            {
              ...grandchildBase,
              type: "user",
              uuid: "n1",
              parentUuid: null,
              message: { role: "user", content: "Dig here" },
            },
          ]),
        );
        await writeFile(
          path.join(subagents, "agent-def456.meta.json"),
          JSON.stringify({
            agentType: "general-purpose",
            description: "Dig",
            toolUseId: "toolu_nested",
          }),
        );
        const before = await tail();

        await appendFile(
          grandchild,
          lines([{ ...childText("n2", "n1", "Deeper."), agentId: "def456" }]),
        );
        const grew = await tail(before.cursor);

        const states = (list: AcpSessionNotification[]) =>
          list
            .filter((u) => u.update.sessionUpdate === "subagent_state_update")
            .map((u) => [
              u.sessionId,
              (u.update as any).subagentSessionId,
              (u.update as any).state,
            ]);
        expect(grew.updates.filter((u) => u.sessionId === nested).length).toBeGreaterThan(0);
        expect(states(grew.updates).sort()).toEqual(
          [
            [child, nested, "completed"],
            [sessionId, child, "completed"],
          ].sort(),
        );
        expect(states(grew.updates).sort()).toEqual(states(before.updates).sort());
      });

      describe("a read of a file that the replay needs fails", () => {
        const subagents = () => path.join(projectDir, sessionId, "subagents");
        const meta = () => path.join(subagents(), "agent-abc123.meta.json");
        afterEach(async () => {
          fsFault.at = undefined;
          for (const file of [subagents(), childTranscript(), meta(), transcript()]) {
            await chmod(file, file === subagents() ? 0o755 : 0o644).catch(() => {});
          }
        });

        const failure = (failed: string) => ({
          code: -32603,
          data: { reason: "history_read_failed", retryable: true, sessionId, paths: [failed] },
        });

        it.each([
          ["the root transcript", () => transcript(), async () => chmod(transcript(), 0o000)],
          [
            "a subagent transcript",
            () => childTranscript(),
            async () => chmod(childTranscript(), 0o000),
          ],
          [
            "a subagent transcript replaced by a directory",
            () => childTranscript(),
            async () => {
              await rm(childTranscript());
              await mkdir(childTranscript());
            },
          ],
          ["a metadata file", () => meta(), async () => chmod(meta(), 0o000)],
          ["the subagents folder", () => subagents(), async () => chmod(subagents(), 0o000)],
          [
            "the rewind point",
            () => path.join(projectDir, sessionId, "rewind.json"),
            async () => {
              // A point whose dropped prompt the history does not have cuts nothing.
              await writeRewindPoint(sessionId, {
                resumeSessionAt: "a1",
                droppedPromptUuid: "gone",
              });
              await chmod(path.join(projectDir, sessionId, "rewind.json"), 0o000);
            },
          ],
        ])(
          "with %s gives a retryable error and no cursor, and the next good tail gives everything as a fresh read",
          async (_name, failed, breakIt) => {
            const before = await tail();
            await appendFile(childTranscript(), lines([childText("c3", "c2", "More.")]));
            await appendFile(transcript(), lines([text("a6", "u3", "part one")]));
            const fixed = await readFile(childTranscript(), "utf8");
            await breakIt();

            await expect(tail(before.cursor)).rejects.toMatchObject(failure(failed()));
            await expect(tail()).rejects.toMatchObject(failure(failed()));

            await chmod(failed(), failed() === subagents() ? 0o755 : 0o644).catch(() => {});
            const stat = await lstat(childTranscript());
            if (stat.isDirectory()) {
              await rm(childTranscript(), { recursive: true });
              await writeFile(childTranscript(), fixed);
            }
            const delta = await tail(before.cursor);
            const whole = await tail();
            expect(delta).toEqual(await coldTail(before.cursor));
            expect(whole).toEqual(await coldTail());
            // The whole read gives the updates of a load, in its order.
            expect(whole.updates).toEqual((await loadReplay()).updates);
            expect(summary(delta.updates)).toEqual([
              ["child", "agent_message_chunk", "More."],
              ["root", "agent_message_chunk", "part one"],
              ["root", "subagent_state_update", "completed"],
            ]);
          },
        );

        it("gives a retryable error for a read that throws, and the history at the next tail", async () => {
          const before = await tail();
          await appendFile(childTranscript(), lines([childText("c3", "c2", "More.")]));
          vi.mocked(getSubagentMessages).mockRejectedValueOnce(new Error("busy file"));

          await expect(tail(before.cursor)).rejects.toMatchObject(failure(childTranscript()));
          const delta = await tail(before.cursor);
          expect(delta).toEqual(await coldTail(before.cursor));
          expect(summary(delta.updates)).toEqual([
            ["child", "agent_message_chunk", "More."],
            ["root", "subagent_state_update", "completed"],
          ]);
        });

        it("fails an unreadable subagent transcript before any replay", async () => {
          const before = await tail();
          await appendFile(childTranscript(), lines([childText("c3", "c2", "More.")]));
          await chmod(childTranscript(), 0o000);
          const replays = vi.spyOn(agent as any, "replaySessionHistory");

          await expect(tail(before.cursor)).rejects.toMatchObject(failure(childTranscript()));
          await expect(tail(before.cursor)).rejects.toMatchObject(failure(childTranscript()));
          expect(replays).not.toHaveBeenCalled();
        });

        it("fails on a failed second lookup of the transcript, not with an empty child", async () => {
          const before = await tail();
          await appendFile(childTranscript(), lines([childText("c3", "c2", "More.")]));
          let lookups = 0;
          // The first lookup gives the state, the second the subagents folder.
          fsFault.at = (name, file) =>
            name === "access" && file === transcript() && ++lookups > 1
              ? Object.assign(new Error("EACCES: no access"), { code: "EACCES", path: file })
              : undefined;

          await expect(tail(before.cursor)).rejects.toMatchObject(failure(transcript()));
          fsFault.at = undefined;
          expect(await tail(before.cursor)).toEqual(await coldTail(before.cursor));
        });

        it("fails an RFD form tail on a failed subagent read too", async () => {
          await newAgent([]);
          await initializeClient(agent, { subagents: {} } as unknown as ClientCapabilities);
          const before = await tail();
          expect(before.updates.some((u) => u.sessionId !== sessionId)).toBe(true);
          await appendFile(childTranscript(), lines([childText("c3", "c2", "More.")]));
          vi.mocked(getSubagentMessages).mockRejectedValueOnce(new Error("busy file"));

          await expect(tail(before.cursor)).rejects.toMatchObject(failure(childTranscript()));
          const delta = await tail(before.cursor);
          expect(summary(delta.updates)).toContainEqual(["abc123", "agent_message_chunk", "More."]);
        });

        it("drops the replay of an earlier read at a failed read", async () => {
          await tail();
          // A new time: the kept replay no longer has the signature of the files.
          const later = new Date(Date.now() + 5000);
          await utimes(transcript(), later, later);
          await chmod(transcript(), 0o000);
          await expect(tail()).rejects.toMatchObject(failure(transcript()));
          await chmod(transcript(), 0o644);
          const replays = vi.spyOn(agent as any, "replaySessionHistory");
          await tail();
          expect(replays).toHaveBeenCalledTimes(1);
        });

        it("gives a load replay end with no cursor when the load left out a subagent", async () => {
          await chmod(childTranscript(), 0o000);
          const load = await loadReplay();
          expect(load.updates.filter((u) => u.sessionId === child)).toEqual([]);
          expect((load.end.update._meta as any).jetbrains.air).toEqual({
            version: 1,
            loadReplayEnd: true,
          });
        });

        it("fails the turn state of a root transcript that cannot be read, and the load sends no cursor", async () => {
          await chmod(transcript(), 0o000);
          await expect(transcriptState(sessionId)).rejects.toMatchObject({
            name: "TranscriptReadError",
            file: transcript(),
          });
          const load = await loadReplay();
          expect((load.end.update._meta as any).jetbrains.air).toEqual({
            version: 1,
            loadReplayEnd: true,
          });
        });

        const noAccess = (file: string) =>
          Object.assign(new Error(`EACCES: no access, ${file}`), { code: "EACCES", path: file });

        it("fails on a failed first lookup with the read error, not as an unknown session", async () => {
          fsFault.at = (name, file) =>
            name === "access" && file === transcript() ? noAccess(file) : undefined;
          await expect(tail()).rejects.toMatchObject(failure(transcript()));
          fsFault.at = undefined;
          expect((await tail()).status).toBe("ok");
        });

        it("drops the replay of an earlier read at a failed read of the state", async () => {
          await tail();
          fsFault.at = (name, file) =>
            name === "access" && file === transcript() ? noAccess(file) : undefined;
          await expect(tail()).rejects.toMatchObject(failure(transcript()));
          fsFault.at = undefined;
          const replays = vi.spyOn(agent as any, "replaySessionHistory");
          await tail();
          expect(replays).toHaveBeenCalledTimes(1);
        });

        it("gives the retryable error when only the turn state cannot be read", async () => {
          fsFault.at = (name, file) =>
            name === "open" && file === transcript() && new Error().stack?.includes("rootTurnOpen")
              ? noAccess(file)
              : undefined;
          await expect(tail()).rejects.toMatchObject(failure(transcript()));
        });

        it("fails a child read on a failed lookup of the transcript, not as an unknown session", async () => {
          await newAgent(["nativeSubagentSessions", "historyTail", "lazySubagentHistory"]);
          fsFault.at = (name, file) =>
            name === "access" && file === transcript() ? noAccess(file) : undefined;
          await expect(agent.historyTail({ sessionId, cwd, child })).rejects.toMatchObject(
            failure(transcript()),
          );
        });

        it("fails a child read whose metadata file cannot be read", async () => {
          await newAgent(["nativeSubagentSessions", "historyTail", "lazySubagentHistory"]);
          await chmod(meta(), 0o000);
          await expect(agent.historyTail({ sessionId, cwd, child })).rejects.toMatchObject(
            failure(meta()),
          );
          await chmod(meta(), 0o644);
          const answer = (await agent.historyTail({ sessionId, cwd, child })) as Extract<
            HistoryTailResponse,
            { status: "ok" }
          >;
          expect(answer.updates.length).toBeGreaterThan(0);
        });

        it("leaves out only the subagent of an unreadable metadata file in a load", async () => {
          const other = path.join(subagents(), "agent-zzz.meta.json");
          await writeFile(other, JSON.stringify({ toolUseId: "toolu_other" }));
          const good = await loadReplay();
          expect(good.updates.some((u) => u.sessionId === child)).toBe(true);
          await chmod(other, 0o000);
          const load = await loadReplay();
          expect(load.updates).toEqual(good.updates);
          expect((load.end.update._meta as any).jetbrains.air).toEqual({
            version: 1,
            loadReplayEnd: true,
          });
        });

        describe("a compacted session", () => {
          const compacted = [
            user("u1", null, "old prompt"),
            {
              ...assistant("a1", "u1", "m1", [{ type: "text", text: "Old answer." }]),
              message: {
                id: "m1",
                role: "assistant",
                model: "claude-opus-5",
                stop_reason: "end_turn",
                content: [{ type: "text", text: "Old answer." }],
              },
            },
            {
              ...base,
              type: "system",
              subtype: "compact_boundary",
              uuid: "b1",
              parentUuid: null,
              logicalParentUuid: "a1",
              compactMetadata: { trigger: "auto", preTokens: 100 },
            },
            { ...user("s1", "b1", "Summary of the old turn."), isCompactSummary: true },
            user("u2", "s1", "new prompt"),
          ];
          beforeEach(async () => {
            await writeFile(transcript(), lines(compacted));
          });
          const texts = (list: AcpSessionNotification[]) =>
            list.map((u) => (u.update as any).content?.text).filter(Boolean);

          it("gives a load replay end with no cursor when the history before the compaction cannot be read", async () => {
            const good = await loadReplay();
            expect(texts(good.updates)).toContain("old prompt");
            expect((good.end.update._meta as any).jetbrains.air.historyCursor).toBeDefined();

            vi.mocked(importSessionToStore).mockRejectedValueOnce(new Error("busy file"));
            const load = await loadReplay();
            expect(texts(load.updates)).not.toContain("old prompt");
            expect((load.end.update._meta as any).jetbrains.air).toEqual({
              version: 1,
              loadReplayEnd: true,
            });
          });

          /** The history before the compaction lacks the last message: the read with the full records gives none. */
          const shortHistory = () => {
            const real = vi.mocked(getSessionMessages).getMockImplementation()!;
            vi.mocked(getSessionMessages).mockImplementation(async (id, options) =>
              (options as any)?.sessionStore &&
              (await (options as any).sessionStore.load({ projectKey: "", sessionId: id }))?.some(
                (entry: any) => entry.subtype === "compact_boundary" && entry.parentUuid !== null,
              )
                ? []
                : real(id, options),
            );
            return () => vi.mocked(getSessionMessages).mockImplementation(real);
          };

          it("gives a load replay end with no cursor when the history before the compaction does not reach the last message", async () => {
            const restore = shortHistory();
            try {
              const load = await loadReplay();
              expect(texts(load.updates)).toContain("new prompt");
              expect((load.end.update._meta as any).jetbrains.air).toEqual({
                version: 1,
                loadReplayEnd: true,
              });
            } finally {
              restore();
            }
          });

          it("fails a tail when the history before the compaction does not reach the last message", async () => {
            const restore = shortHistory();
            try {
              await expect(tail()).rejects.toMatchObject(failure(transcript()));
            } finally {
              restore();
            }
            expect(texts((await tail()).updates)).toContain("old prompt");
          });

          it("fails a tail when the history before the compaction cannot be read", async () => {
            const real = vi.mocked(getSessionMessages).getMockImplementation()!;
            let reads = 0;
            // The first read gives the chain after the compaction, the second the history before it.
            vi.mocked(getSessionMessages).mockImplementation((...args) =>
              ++reads === 2 ? Promise.reject(new Error("busy file")) : real(...args),
            );
            try {
              await expect(tail()).rejects.toMatchObject(failure(transcript()));
            } finally {
              vi.mocked(getSessionMessages).mockImplementation(real);
            }
            const whole = await tail();
            expect(texts(whole.updates)).toContain("old prompt");
            expect(whole).toEqual(await coldTail());
          });
        });

        it("reads an old cursor of a failed read as a cursor with no signature", async () => {
          const before = await tail();
          const old = { ...before.cursor, sig: `${before.cursor.sig}~gap` };
          await appendFile(childTranscript(), lines([childText("c3", "c2", "More.")]));
          expect(await tail(old)).toEqual(await coldTail(before.cursor));
        });

        it("counts a subagent with no transcript yet as read", async () => {
          await rm(childTranscript());
          const answer = await tail();
          expect(answer.status).toBe("ok");
          expect(answer.updates.filter((u) => u.sessionId === child)).toEqual([]);
        });
      });

      it.each([
        [
          "a fork directive with no marker",
          [
            {
              ...childBase,
              type: "user",
              uuid: "c1",
              parentUuid: null,
              message: {
                role: "user",
                content: [{ type: "text", text: "<fork-boilerplate>inherited</fork-boilerplate>" }],
              },
            },
          ],
        ],
        [
          "records with no uuid",
          [
            {
              ...childBase,
              type: "user",
              parentUuid: null,
              message: { role: "user", content: "No id" },
            },
          ],
        ],
      ])("counts an empty child history of %s as read, not as failed", async (_name, records) => {
        await writeFile(childTranscript(), lines(records));
        const load = await loadReplay();
        const answer = await tail();
        expect(answer.updates).toEqual(load.updates);
      });

      it("counts a symlinked child transcript as read, not as failed, as a load does", async () => {
        const real = path.join(configDir, "elsewhere.jsonl");
        await writeFile(real, lines(childRecords));
        await rm(childTranscript());
        await symlink(real, childTranscript());
        const load = await loadReplay();
        const answer = await tail();
        expect(answer.updates.filter((u) => u.sessionId === child)).toEqual(
          load.updates.filter((u) => u.sessionId === child),
        );
      });

      it("gives each launch of one record a record of its own, so pages can end between two launches", async () => {
        await writeFile(
          transcript(),
          lines([
            user("u1", null, "Explore two"),
            assistant("a1", "u1", "m1", [
              {
                type: "tool_use",
                id: "toolu_agent",
                name: "Agent",
                input: { description: "Explore" },
              },
              { type: "tool_use", id: "toolu_two", name: "Agent", input: { description: "Two" } },
            ]),
          ]),
        );
        const whole = await tail();
        const pages = await pagesFrom(undefined, 1);

        expect(pages.flatMap((page) => page.updates)).toEqual(whole.updates);
        expect(pages.map((page) => page.cursor.s[sessionId]?.[1])).toContain("a1>toolu_two");
      });

      it("gives each new update of a growing open turn once, and no subagent state again", async () => {
        const before = await tail();

        await appendFile(transcript(), lines([text("a6", "u3", "part one")]));
        const first = await tail(before.cursor);
        await appendFile(transcript(), lines([progress("p1", "a6")]));
        const idle = await sameCursor(first.cursor);
        await appendFile(transcript(), lines([text("a7", "a6", "part two")]));
        const second = await tail(first.cursor);
        await appendFile(transcript(), lines([turnEnd("t3", "a7")]));
        const ended = await tail(second.cursor);

        expect(summary(first.updates)).toEqual([["root", "agent_message_chunk", "part one"]]);
        expect(first.turnOpen).toBe(true);
        expect(idle.status).toBe("unchanged");
        expect(summary(second.updates)).toEqual([["root", "agent_message_chunk", "part two"]]);
        // The end record brings no update, but the end of the turn.
        expect(ended).toMatchObject({ status: "ok", updates: [], turnOpen: false });
        // The follow gives the text of a read of the whole history, with no text twice.
        expect(texts([...before.updates, ...first.updates, ...second.updates])).toEqual(
          texts((await tail()).updates),
        );
      });

      it("parses again only a subagent transcript that changed, and answers as a new agent", async () => {
        const before = await tail();
        vi.mocked(getSubagentMessages).mockClear();

        await appendFile(transcript(), lines([text("a6", "u3", "part one")]));
        const rootGrew = await tail(before.cursor);
        expect(getSubagentMessages).not.toHaveBeenCalled();
        expect(rootGrew).toEqual(await coldTail(before.cursor));

        vi.mocked(getSubagentMessages).mockClear();
        await appendFile(childTranscript(), lines([childText("c3", "c2", "More.")]));
        const childGrew = await tail(rootGrew.cursor);
        expect(getSubagentMessages).toHaveBeenCalledTimes(1);
        expect(summary(childGrew.updates)).toEqual([
          ["child", "agent_message_chunk", "More."],
          ["root", "subagent_state_update", "completed"],
        ]);
        expect(childGrew).toEqual(await coldTail(rootGrew.cursor));
      });
    });

    describe("the splice of kept subagent histories", () => {
      const subagents = () => path.join(projectDir, sessionId, "subagents");
      const agentFile = (agentId: string) => path.join(subagents(), `agent-${agentId}.jsonl`);
      /** A record of the transcript of the subagent `agentId`. */
      const childRecord = (
        agentId: string,
        type: "user" | "assistant",
        uuid: string,
        parentUuid: string | null,
        content: unknown,
      ) => ({
        ...childBase,
        agentId,
        type,
        uuid,
        parentUuid,
        message:
          type === "user"
            ? { role: "user", content }
            : { id: `m-${uuid}`, role: "assistant", model: "claude-haiku-4-5", content },
      });
      const launch = (id: string, description: string) => ({
        type: "tool_use",
        id,
        name: "Agent",
        input: { description },
      });
      const addMeta = (agentId: string, toolUseId: string) =>
        writeFile(
          path.join(subagents(), `agent-${agentId}.meta.json`),
          JSON.stringify({ agentType: "general-purpose", description: toolUseId, toolUseId }),
        );
      /** The agent ids of the subagent transcripts that the SDK parsed. */
      const parsed = () => vi.mocked(getSubagentMessages).mock.calls.map(([, agentId]) => agentId);

      beforeEach(async () => {
        // The root launches abc123, then def456, which launches ghi789.
        await appendFile(
          transcript(),
          lines([
            user("u5", "t1", "Dig too"),
            assistant("a6", "u5", "m6", [launch("toolu_b", "Dig")]),
            user("u6", "a6", result("toolu_b", "Dug.")),
            assistant("a7", "u6", "m7", [{ type: "text", text: "Dug." }]),
          ]),
        );
        await writeFile(
          agentFile("def456"),
          lines([
            childRecord("def456", "user", "b1", null, "Dig"),
            childRecord("def456", "assistant", "b2", "b1", [launch("toolu_g", "Deeper")]),
            childRecord("def456", "user", "b3", "b2", result("toolu_g", "Deep.")),
            childRecord("def456", "assistant", "b4", "b3", [{ type: "text", text: "B done." }]),
          ]),
        );
        await writeFile(
          agentFile("ghi789"),
          lines([
            childRecord("ghi789", "user", "g1", null, "Deeper"),
            childRecord("ghi789", "assistant", "g2", "g1", [{ type: "text", text: "G one." }]),
          ]),
        );
        await addMeta("def456", "toolu_b");
        await addMeta("ghi789", "toolu_g");
        // No kept parse: each parse that a tail makes shows in `getSubagentMessages`.
        (agent as any).historyTails.subagentTranscripts = new SubagentTranscripts(0);
      });

      const asyncCapabilities = [
        "nativeSubagentSessions",
        "loadReplayEnd",
        "historyTail",
        "asyncTasks",
      ];
      /** The answer of a new agent with background tasks. */
      const coldWith = async (cursor?: unknown) => {
        const cold = new ClaudeAcpAgent({ sessionUpdate: async () => {} } as unknown as AcpClient, {
          log: () => {},
          error: () => {},
        });
        await initializeClient(cold, {
          _meta: { jetbrains: { air: { version: 1, capabilities: asyncCapabilities } } },
        } as ClientCapabilities);
        try {
          return await cold.historyTail({ sessionId, cwd, cursor });
        } finally {
          await cold.dispose();
        }
      };
      const taskNotification = (uuid: string, parentUuid: string, agentId?: string) => ({
        ...(agentId
          ? childRecord(agentId, "user", uuid, parentUuid, "")
          : user(uuid, parentUuid, "")),
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text:
                "<task-notification>\n<task-id>bg1</task-id>\n" +
                "<tool-use-id>toolu_bg</tool-use-id>\n" +
                "<output-file>/tmp/proj/tasks/bg1.output</output-file>\n" +
                "<status>completed</status>\n<summary>Done</summary>\n</task-notification>",
            },
          ],
        },
        origin: { kind: "task-notification" },
      });

      it("gives a sibling subagent the task of a Bash call in a kept subagent history", async () => {
        await newAgent(asyncCapabilities);
        (agent as any).historyTails.subagentTranscripts = new SubagentTranscripts(0);
        // abc123 starts a background Bash call; def456 gets its notification later.
        await appendFile(
          childTranscript(),
          lines([
            childRecord("abc123", "assistant", "c3", "c2", [
              {
                type: "tool_use",
                id: "toolu_bg",
                name: "Bash",
                input: { command: "make", run_in_background: true },
              },
            ]),
            childRecord("abc123", "user", "c4", "c3", result("toolu_bg", "Started.")),
          ]),
        );
        const before = await tail();
        vi.mocked(getSubagentMessages).mockClear();

        await appendFile(agentFile("def456"), lines([taskNotification("b5", "b4", "def456")]));
        const notified = await tail(before.cursor);

        expect(parsed()).not.toContain("abc123");
        expect(notified.status).toBe("ok");
        expect(notified.updates.map(({ update }) => update.sessionUpdate)).toContain(
          "async_task_spawned",
        );
        expect(notified).toEqual(await coldWith(before.cursor));
      });

      it("replays a kept subagent history again when the metadata of its nested subagent appears", async () => {
        await rm(path.join(subagents(), "agent-ghi789.meta.json"));
        const before = await tail();
        expect(
          before.updates.filter((u) => u.sessionId === `${sessionId}:replay-subagent:toolu_g`)
            .length,
        ).toBe(0);

        await addMeta("ghi789", "toolu_g");
        const found = await tail(before.cursor);

        expect(found.status).toBe("ok");
        expect(
          summary(found.updates).filter(([, kind]) => kind === "agent_message_chunk"),
        ).toContainEqual([`${sessionId}:replay-subagent:toolu_g`, "agent_message_chunk", "G one."]);
        expect(found).toEqual(await coldTail(before.cursor));
      });

      it("parses only a grown subagent, and answers as a new agent", async () => {
        const before = await tail();
        vi.mocked(getSubagentMessages).mockClear();

        await appendFile(
          childTranscript(),
          lines([
            childRecord("abc123", "assistant", "c3", "c2", [{ type: "text", text: "More." }]),
          ]),
        );
        const grew = await tail(before.cursor);

        expect(parsed()).toEqual(["abc123"]);
        expect(summary(grew.updates)).toEqual([
          ["child", "agent_message_chunk", "More."],
          ["root", "subagent_state_update", "completed"],
        ]);
        expect(grew).toEqual(await coldTail(before.cursor));
        expect(await tail()).toEqual(await coldTail());
      });

      it("parses a grown nested subagent and its parent only", async () => {
        const before = await tail();
        vi.mocked(getSubagentMessages).mockClear();

        await appendFile(
          agentFile("ghi789"),
          lines([
            childRecord("ghi789", "assistant", "g3", "g2", [{ type: "text", text: "G two." }]),
          ]),
        );
        const grew = await tail(before.cursor);

        expect(parsed().sort()).toEqual(["def456", "ghi789"]);
        expect(summary(grew.updates).filter(([, kind]) => kind === "agent_message_chunk")).toEqual([
          [`${sessionId}:replay-subagent:toolu_g`, "agent_message_chunk", "G two."],
        ]);
        expect(grew).toEqual(await coldTail(before.cursor));
        expect(await tail()).toEqual(await coldTail());
      });

      it("answers a rewritten subagent transcript as a new agent", async () => {
        const before = await tail();
        // A rewind of the child: the transcript loses its report and gets another one.
        await writeFile(
          childTranscript(),
          lines([
            childRecords[0]!,
            childRecord("abc123", "assistant", "c9", "c1", [{ type: "text", text: "Other." }]),
          ]),
        );
        const rewound = await tail(before.cursor);
        expect(rewound.status).toBe("rewritten");
        expect(rewound).toEqual(await coldTail(before.cursor));

        // A compaction of the nested child: a summary takes the place of its records.
        const whole = await tail();
        await writeFile(
          agentFile("ghi789"),
          lines([childRecord("ghi789", "user", "g7", null, "Summary of the work.")]),
        );
        const compacted = await tail(whole.cursor);
        expect(compacted).toEqual(await coldTail(whole.cursor));
        expect(await tail()).toEqual(await coldTail());
      });

      it("reuses a subagent history with a background task, and replays again when the root reads the task", async () => {
        await newAgent(asyncCapabilities);
        (agent as any).historyTails.subagentTranscripts = new SubagentTranscripts(0);
        await appendFile(
          childTranscript(),
          lines([
            childRecord("abc123", "assistant", "c3", "c2", [
              {
                type: "tool_use",
                id: "toolu_bg",
                name: "Bash",
                input: { command: "make", run_in_background: true },
              },
            ]),
            childRecord(
              "abc123",
              "user",
              "c4",
              "c3",
              result(
                "toolu_bg",
                "Command running in background with ID: bg1. Output is being written to: /tmp/proj/tasks/bg1.output",
              ),
            ),
            taskNotification("c5", "c4", "abc123"),
          ]),
        );
        const before = await tail();
        expect(before).toEqual(await coldWith());
        vi.mocked(getSubagentMessages).mockClear();

        const growNested = (uuid: string, parentUuid: string) =>
          appendFile(
            agentFile("ghi789"),
            lines([
              childRecord("ghi789", "assistant", uuid, parentUuid, [{ type: "text", text: uuid }]),
            ]),
          );
        await growNested("g3", "g2");
        const grew = await tail(before.cursor);
        expect(parsed().sort()).toEqual(["def456", "ghi789"]);
        expect(grew).toEqual(await coldWith(before.cursor));

        // The root reads the task of the kept child history: the tail replays all again.
        await appendFile(transcript(), lines([taskNotification("u9", "a7")]));
        const rootRead = await tail(grew.cursor);
        expect(rootRead).toEqual(await coldWith(grew.cursor));

        await growNested("g4", "g3");
        const after = await tail(rootRead.cursor);
        expect(after).toEqual(await coldWith(rootRead.cursor));
        expect(await tail()).toEqual(await coldWith());
      });

      it("answers as a new agent after random appends to the root and the subagents", async () => {
        // A small deterministic generator, so a failure repeats.
        let seed = 0x2f6b9a1;
        const random = (n: number) => {
          seed = (seed * 1103515245 + 12345) & 0x7fffffff;
          return (seed >>> 16) % n;
        };
        const last = new Map<string, string>([
          ["root", "a7"],
          ["abc123", "c2"],
          ["def456", "b4"],
          ["ghi789", "g2"],
        ]);
        const agents = ["abc123", "def456", "ghi789"];
        const launches = new Map([
          ["abc123", "toolu_agent"],
          ["def456", "toolu_b"],
          ["ghi789", "toolu_g"],
        ]);
        let next = 0;
        const appendTo = async (owner: string, records: object[]) =>
          appendFile(owner === "root" ? transcript() : agentFile(owner), lines(records));
        const steps: (() => Promise<void>)[] = [
          // A root text.
          async () => {
            const uuid = `r${next++}`;
            await appendTo("root", [
              assistant(uuid, last.get("root")!, `m-${uuid}`, [{ type: "text", text: uuid }]),
            ]);
            last.set("root", uuid);
          },
          // A text of a subagent.
          async () => {
            const owner = agents[random(agents.length)]!;
            const uuid = `x${next++}`;
            await appendTo(owner, [
              childRecord(owner, "assistant", uuid, last.get(owner)!, [
                { type: "text", text: uuid },
              ]),
            ]);
            last.set(owner, uuid);
          },
          // A tool call of a subagent and its result.
          async () => {
            const owner = agents[random(agents.length)]!;
            const call = `x${next++}`;
            const answer = `x${next++}`;
            await appendTo(owner, [
              childRecord(owner, "assistant", call, last.get(owner)!, [read(`toolu_${call}`)]),
              childRecord(owner, "user", answer, call, result(`toolu_${call}`, answer)),
            ]);
            last.set(owner, answer);
          },
          // A new subagent, launched by the root or by a subagent.
          async () => {
            const parent = random(2) === 0 ? "root" : agents[random(agents.length)]!;
            const agentId = `n${next++}a`;
            const toolUseId = `toolu_${agentId}`;
            const call = `x${next++}`;
            await writeFile(
              agentFile(agentId),
              lines([childRecord(agentId, "user", `${agentId}-1`, null, "Go")]),
            );
            await addMeta(agentId, toolUseId);
            await appendTo(parent, [
              parent === "root"
                ? assistant(call, last.get("root")!, `m-${call}`, [launch(toolUseId, agentId)])
                : childRecord(parent, "assistant", call, last.get(parent)!, [
                    launch(toolUseId, agentId),
                  ]),
            ]);
            last.set(parent, call);
            last.set(agentId, `${agentId}-1`);
            agents.push(agentId);
            launches.set(agentId, toolUseId);
          },
        ];
        let cursor = (await tail()).cursor;
        for (let step = 0; step < 30; step++) {
          for (let changes = 1 + random(3); changes > 0; changes--) {
            await steps[random(steps.length)]!();
          }
          const answer = await tail(cursor);
          expect(answer, `step ${step}`).toEqual(await coldTail(cursor));
          if (answer.status === "ok") cursor = answer.cursor;
        }
        expect(await tail()).toEqual(await coldTail());
        expect(launches.size).toBeGreaterThan(3);
      }, 30_000);

      describe("the replay again after a task conflict", () => {
        const taskCreate = (id: string, subject: string) => ({
          type: "tool_use",
          id,
          name: "TaskCreate",
          input: { subject, description: subject },
        });
        const created = (id: string, number: number, subject: string) =>
          result(id, `Task #${number} created successfully: ${subject}`);
        // A kept child block that creates the background task bg1 and ends it.
        const childWithBackgroundTask = () =>
          appendFile(
            childTranscript(),
            lines([
              childRecord("abc123", "assistant", "c3", "c2", [
                {
                  type: "tool_use",
                  id: "toolu_bg",
                  name: "Bash",
                  input: { command: "make", run_in_background: true },
                },
              ]),
              childRecord(
                "abc123",
                "user",
                "c4",
                "c3",
                result(
                  "toolu_bg",
                  "Command running in background with ID: bg1. Output is being written to: /tmp/proj/tasks/bg1.output",
                ),
              ),
              taskNotification("c5", "c4", "abc123"),
            ]),
          );
        const plans = (answer: { updates: { update: any }[] }) =>
          answer.updates
            .map(({ update }) => update)
            .filter((update) => String(update.sessionUpdate).startsWith("plan"));

        beforeEach(async () => {
          await newAgent(asyncCapabilities);
          (agent as any).historyTails.subagentTranscripts = new SubagentTranscripts(0);
        });

        it("sends the plans of the root task calls that come before the conflict", async () => {
          await childWithBackgroundTask();
          const before = await tail();
          expect(before).toEqual(await coldWith());
          // One tick: two task calls of the root, then the root reads bg1 of the kept child.
          await appendFile(
            transcript(),
            lines([
              assistant("k1", "a7", "mk1", [taskCreate("toolu_t1", "First")]),
              user("k2", "k1", created("toolu_t1", 1, "First")),
              assistant("k3", "k2", "mk3", [taskCreate("toolu_t2", "Second")]),
              user("k4", "k3", created("toolu_t2", 2, "Second")),
              taskNotification("k5", "k4"),
            ]),
          );
          const read = await tail(before.cursor);
          const cold = await coldWith(before.cursor);
          expect(plans(cold).length).toBeGreaterThan(0);
          expect(read).toEqual(cold);
        });

        it("answers unchanged positions for a cursor on the plan of an old task call", async () => {
          // Two task calls of the root before the first tail: the last root update is a plan.
          await appendFile(
            transcript(),
            lines([
              assistant("k1", "a7", "mk1", [taskCreate("toolu_t1", "First")]),
              user("k2", "k1", created("toolu_t1", 1, "First")),
              assistant("k3", "k2", "mk3", [taskCreate("toolu_t2", "Second")]),
              user("k4", "k3", created("toolu_t2", 2, "Second")),
            ]),
          );
          await childWithBackgroundTask();
          const before = await tail();
          expect(before).toEqual(await coldWith());
          // One tick: only the root reads bg1 of the kept child.
          await appendFile(transcript(), lines([taskNotification("k5", "k4")]));
          const read = await tail(before.cursor);
          const cold = await coldWith(before.cursor);
          expect(cold.status).not.toBe("rewritten");
          expect(read).toEqual(cold);
        });
      });
    });
  });

  it("cuts a read with no limit into pages of the default limit", async () => {
    const many = Array.from({ length: DEFAULT_HISTORY_TAIL_LIMIT + 5 }, (_, i) =>
      user(`p${i}`, i === 0 ? "t1" : `p${i - 1}`, `Prompt ${i}`),
    );
    await appendFile(transcript(), lines(many));

    const first = await tail();
    expect(first.more).toBe(true);
    expect(first.updates.length).toBe(DEFAULT_HISTORY_TAIL_LIMIT);
    const rest = await pagesFrom(first.cursor, DEFAULT_HISTORY_TAIL_LIMIT);
    expect(rest.at(-1)!.more).toBeUndefined();
  });

  describe("the end of a background subagent", () => {
    const backgroundTurn = [
      user("u1", null, "Explore it in the background"),
      assistant("a1", "u1", "m1", [
        {
          type: "tool_use",
          id: "toolu_agent",
          name: "Agent",
          input: { description: "Explore", run_in_background: true },
        },
      ]),
      user("u2", "a1", [
        {
          type: "tool_result",
          tool_use_id: "toolu_agent",
          content: [{ type: "text", text: "Async agent launched successfully.\nagentId: abc123" }],
        },
      ]),
      assistant("a2", "u2", "m2", [{ type: "text", text: "It runs." }]),
      turnEnd("t1", "a2"),
    ];
    const notification = (status: string) => ({
      ...user("n1", "t1", [
        {
          type: "text",
          text:
            "<task-notification>\n<task-id>abc123</task-id>\n" +
            "<tool-use-id>toolu_agent</tool-use-id>\n" +
            `<status>${status}</status>\n` +
            '<summary>Agent "Explore" finished</summary>\n' +
            "<result>Found it.</result>\n</task-notification>",
        },
      ]),
      origin: { kind: "task-notification" },
    });
    const states = (list: AcpSessionNotification[]) =>
      summary(list).filter(([, kind]) => kind.startsWith("subagent"));

    it.each([
      { status: "completed", state: "completed" },
      { status: "failed", state: "failed" },
      { status: "stopped", state: "cancelled" },
    ])(
      "gives no state while the child runs, then the $status end after the cursor",
      async ({ status, state }) => {
        await writeFile(transcript(), lines(backgroundTurn));
        const running = await tail();
        // Another process can still run the child, so the tail does not end it.
        expect(states(running.updates)).toEqual([["root", "subagent_spawned", undefined]]);

        await appendFile(transcript(), lines([notification(status)]));
        const ended = await tail(running.cursor);

        // The end comes at the notification record, then in the trailer.
        expect(summary(ended.updates)).toEqual([
          ["root", "subagent_state_update", state],
          ["root", "subagent_state_update", state],
        ]);
        expect(ended.updates[0]!.update).toEqual({
          sessionUpdate: "subagent_state_update",
          subagentSessionId: child,
          state,
        });
        expect(ended.cursor.s[sessionId]![1]).toBe("n1");
      },
    );

    const childMore = {
      ...childBase,
      type: "assistant",
      uuid: "c3",
      parentUuid: "c2",
      message: {
        id: "m-c3",
        role: "assistant",
        model: "claude-haiku-4-5",
        content: [{ type: "text", text: "More." }],
      },
    };
    /** Every update of the pages of `limit` from `cursor`. */
    const paged = async (cursor: unknown, limit: number) =>
      (await pagesFrom(cursor, limit)).flatMap((page) => page.updates);

    it("gives the last frames of a background child before its end, also in pages", async () => {
      await writeFile(transcript(), lines(backgroundTurn));
      const running = await tail();

      await appendFile(childTranscript(), lines([childMore]));
      await appendFile(transcript(), lines([notification("completed")]));
      const ended = await tail(running.cursor);

      // A client drops the frames of a child after its end, so the frames come first.
      expect(summary(ended.updates)).toEqual([
        ["child", "agent_message_chunk", "More."],
        ["root", "subagent_state_update", "completed"],
        ["root", "subagent_state_update", "completed"],
      ]);
      expect(await paged(running.cursor, 1)).toEqual(ended.updates);
    });

    it("gives the spawn, the frames and the end of a child that started and ended between two tails", async () => {
      await writeFile(transcript(), lines(backgroundTurn.slice(0, 1)));
      const before = await tail();

      await appendFile(
        transcript(),
        lines([...backgroundTurn.slice(1), notification("completed")]),
      );
      const ended = await tail(before.cursor);

      expect(summary(ended.updates)).toEqual([
        ["root", "subagent_spawned", undefined],
        ["child", "user_message_chunk", "Look around"],
        ["child", "config_option_update", undefined],
        ["child", "agent_message_chunk", "Child report."],
        ["root", "agent_message_chunk", "It runs."],
        ["root", "subagent_state_update", "completed"],
        ["root", "subagent_state_update", "completed"],
      ]);
      expect(await paged(before.cursor, 1)).toEqual(ended.updates);
    });

    it("gives the end to a lazy client at the notification record, and not again later", async () => {
      await newAgent(["nativeSubagentSessions", "historyTail", "lazySubagentHistory"]);
      await writeFile(transcript(), lines(backgroundTurn));
      const running = await tail();
      expect(states(running.updates)).toEqual([["root", "subagent_spawned", undefined]]);

      await appendFile(transcript(), lines([notification("completed")]));
      const ended = await tail(running.cursor);
      expect(states(ended.updates)).toEqual([
        ["root", "subagent_state_update", "completed"],
        ["root", "subagent_state_update", "completed"],
      ]);

      await appendFile(transcript(), lines([user("u3", "n1", "Go on")]));
      const after = await tail(ended.cursor);
      // The trailer state did not change, so the lazy tail does not send it again.
      expect(summary(after.updates)).toEqual([["root", "user_message_chunk", "Go on"]]);
    });
  });

  describe("lazy subagent history", () => {
    const lazyCapabilities = ["nativeSubagentSessions", "historyTail", "lazySubagentHistory"];
    const childTail = (cursor?: unknown, limit?: number) =>
      agent.historyTail({ sessionId, cwd, cursor, limit, child }) as Promise<
        Extract<HistoryTailResponse, { status: "ok" }>
      >;
    const childRecord = (uuid: string, parentUuid: string, text: string) => ({
      ...childBase,
      type: "assistant",
      uuid,
      parentUuid,
      message: {
        id: `m-${uuid}`,
        role: "assistant",
        model: "claude-haiku-4-5",
        content: [{ type: "text", text }],
      },
    });
    const only = (list: AcpSessionNotification[], target: string) =>
      list.filter((u) => u.sessionId === target);

    beforeEach(async () => {
      await appendFile(transcript(), lines([...parallelCalls, ...parallelResults]));
    });

    it("advertises lazySubagentHistory to an AIR client", async () => {
      const response = await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: {
          _meta: { jetbrains: { air: { version: 1, capabilities: lazyCapabilities } } },
        } as ClientCapabilities,
      });
      expect((response._meta as any).jetbrains.air.capabilities).toContain("lazySubagentHistory");
    });

    it("leaves out the turns that a pending rewind dropped in a lazy root read", async () => {
      await newAgent(lazyCapabilities);
      const before = await tail();
      expect(summary(before.updates)).toContainEqual(["root", "tool_call", "toolu_A"]);

      await writeRewindPoint(sessionId, { resumeSessionAt: "t1", droppedPromptUuid: "u3" });
      vi.mocked(getSubagentMessages).mockClear();

      expect(await agent.historyTail({ sessionId, cwd, cursor: before.cursor })).toEqual({
        status: "rewritten",
        updates: [],
      });
      const after = await tail();
      expect(getSubagentMessages).not.toHaveBeenCalled();
      const kept = summary(after.updates);
      expect(kept.filter(([, , value]) => ["toolu_A", "toolu_B"].includes(value))).toEqual([]);
      // The subagent of the kept turn keeps its row and its state.
      expect(kept.filter(([, kind]) => String(kind).startsWith("subagent"))).toEqual([
        ["root", "subagent_spawned", undefined],
        ["root", "subagent_state_update", "completed"],
      ]);
    });

    it("reads no subagent file for the root, and keeps the row of each subagent", async () => {
      fsPaths.length = 0;
      const inline = await tail();
      // The watch sees the subagent files that an inline read reads.
      expect(fsPaths.some((file) => file.includes(`${sessionId}${path.sep}subagents`))).toBe(true);
      await newAgent(lazyCapabilities);
      fsPaths.length = 0;
      vi.mocked(getSubagentMessages).mockClear();

      const lazy = await tail();

      expect(fsPaths.length).toBeGreaterThan(0);
      // The rewind point of the session is no subagent file: each read of the history cuts at it.
      expect(
        fsPaths.filter(
          (file) =>
            file.includes(`${sessionId}${path.sep}`) && path.basename(file) !== "rewind.json",
        ),
      ).toEqual([]);
      expect(getSubagentMessages).not.toHaveBeenCalled();
      // The root updates, the `subagent_spawned` row and the state are those of the inline read.
      expect(lazy.updates).toEqual(inline.updates.filter((u) => u.sessionId !== child));
      expect(summary(lazy.updates).filter(([, kind]) => kind.startsWith("subagent"))).toEqual([
        ["root", "subagent_spawned", undefined],
        ["root", "subagent_state_update", "completed"],
      ]);
      expect(Object.keys(lazy.cursor.s)).toEqual([sessionId]);
    });

    it("gives the history of one subagent on request, as the inline read gives it", async () => {
      const inline = await tail();
      await newAgent(lazyCapabilities);

      const body = await childTail();

      expect(body.status).toBe("ok");
      expect(body.updates).toEqual(only(inline.updates, child));
      expect(summary(body.updates)).toEqual([
        ["child", "user_message_chunk", "Look around"],
        ["child", "config_option_update", undefined],
        ["child", "agent_message_chunk", "Child report."],
      ]);
      expect(body.cursor.s).toEqual({ [child]: [3, "c2"] });
      expect(body.turnOpen).toBe(false);
    });

    it("reads no transcript of another subagent for a child read, also of one in a worktree", async () => {
      await newAgent(lazyCapabilities);
      const subagents = path.join(projectDir, sessionId, "subagents");
      await writeFile(
        path.join(subagents, "agent-sibling.meta.json"),
        JSON.stringify({ toolUseId: "toolu_sibling", worktreePath: "/tmp/proj-worktree" }),
      );
      await writeFile(
        path.join(subagents, "agent-sibling.jsonl"),
        lines([{ ...childBase, agentId: "sibling", cwd: "/tmp/proj-worktree", uuid: "s1" }]),
      );
      const first = await childTail();
      fsPaths.length = 0;

      expect((await childTail(first.cursor)).status).toBe("unchanged");
      await childTail();
      expect(fsPaths.length).toBeGreaterThan(0);
      expect(fsPaths.filter((file) => file.endsWith("agent-sibling.jsonl"))).toEqual([]);
    });

    it("follows a subagent with its own cursor: unchanged, ok after growth, rewritten after a rewrite", async () => {
      await newAgent(lazyCapabilities);
      const root = await tail();
      const body = await childTail();

      expect(await childTail(body.cursor)).toEqual({
        status: "unchanged",
        cursor: body.cursor,
        turnOpen: false,
        updates: [],
      });
      // A growth of the subagent leaves the root unchanged.
      await appendFile(childTranscript(), lines([childRecord("c3", "c2", "More.")]));
      expect((await tail(root.cursor)).status).toBe("unchanged");

      const delta = await childTail(body.cursor);
      expect(summary(delta.updates)).toEqual([["child", "agent_message_chunk", "More."]]);
      expect(delta.cursor.s).toEqual({ [child]: [4, "c3"] });

      await writeFile(
        childTranscript(),
        lines([childRecords[0]!, childRecord("c9", "c1", "Another report.")]),
      );
      expect(await childTail(delta.cursor)).toEqual({ status: "rewritten", updates: [] });
    });

    it("gives a retryable error for a child read of a transcript that it cannot read", async () => {
      await newAgent(lazyCapabilities);
      await chmod(childTranscript(), 0o000);
      try {
        await expect(childTail()).rejects.toMatchObject({
          code: -32603,
          data: {
            reason: "history_read_failed",
            retryable: true,
            sessionId,
            paths: [childTranscript()],
          },
        });
      } finally {
        await chmod(childTranscript(), 0o644);
      }
      expect((await childTail()).updates.length).toBeGreaterThan(0);
    });

    it("sends a subagent state again only when it changed", async () => {
      await writeFile(transcript(), lines(firstTurn.slice(0, 2)));
      await newAgent(lazyCapabilities);
      const running = await tail();
      expect(summary(running.updates).at(-1)).toEqual([
        "root",
        "subagent_state_update",
        "disconnected",
      ]);

      await appendFile(transcript(), lines([user("u3", "a1", "Go on")]));
      const same = await tail(running.cursor);
      expect(summary(same.updates)).toEqual([["root", "user_message_chunk", "Go on"]]);

      await appendFile(transcript(), lines([user("u2", "u3", result("toolu_agent", "Done."))]));
      const done = await tail(same.cursor);
      expect(summary(done.updates).at(-1)).toEqual(["root", "subagent_state_update", "completed"]);
    });

    it("drops the subagent sessions of a cursor of an inline read, and keeps the root position", async () => {
      const inline = await tail();
      expect(Object.keys(inline.cursor.s)).toContain(child);
      await newAgent(lazyCapabilities);
      await appendFile(transcript(), lines([user("u5", "a5", "Next")]));

      const delta = await tail(inline.cursor);

      expect(summary(only(delta.updates, sessionId)).slice(0, 1)).toEqual([
        ["root", "user_message_chunk", "Next"],
      ]);
      expect(Object.keys(delta.cursor.s)).toEqual([sessionId]);
    });

    it("gives an empty history for a subagent with no transcript, and refuses a child of another session", async () => {
      await newAgent(lazyCapabilities);
      const missing = await agent.historyTail({
        sessionId,
        cwd,
        child: `${sessionId}:replay-subagent:toolu_none`,
      });
      expect(missing).toMatchObject({ status: "ok", updates: [] });
      expect(() =>
        parseHistoryTailRequest({ sessionId, cwd, child: "other:replay-subagent:toolu_agent" }),
      ).toThrow(RequestError);
    });

    it("reads the subagent file in a project folder whose name is not that of the recorded cwd", async () => {
      const moved = path.join(configDir, "projects", "-moved-proj");
      await rm(moved, { recursive: true, force: true });
      execFileSync("/bin/mv", [projectDir, moved]);
      projectDir = moved;
      await newAgent(lazyCapabilities);
      vi.mocked(getSubagentMessages).mockClear();

      const body = await childTail();

      expect(summary(body.updates).map(([, kind]) => kind)).toEqual([
        "user_message_chunk",
        "config_option_update",
        "agent_message_chunk",
      ]);
      expect(vi.mocked(getSubagentMessages).mock.calls[0]?.[2]).toEqual({ dir: "/moved/proj" });
    });

    it("gives the row and the state of a subagent that the subagent launched, and its history on its own request", async () => {
      const nested = `${sessionId}:replay-subagent:toolu_nested`;
      await writeFile(
        childTranscript(),
        lines([
          childRecords[0]!,
          {
            ...childBase,
            type: "assistant",
            uuid: "c2",
            parentUuid: "c1",
            message: {
              id: "m3",
              role: "assistant",
              model: "claude-haiku-4-5",
              content: [
                {
                  type: "tool_use",
                  id: "toolu_nested",
                  name: "Agent",
                  input: { description: "Dig" },
                },
              ],
            },
          },
          {
            ...childBase,
            type: "user",
            uuid: "c3",
            parentUuid: "c2",
            message: { role: "user", content: result("toolu_nested", "Dug.") },
          },
          childRecord("c4", "c3", "Child report."),
        ]),
      );
      const subagents = path.join(projectDir, sessionId, "subagents");
      await writeFile(
        path.join(subagents, "agent-def456.jsonl"),
        lines([
          {
            ...childBase,
            agentId: "def456",
            type: "user",
            uuid: "n1",
            parentUuid: null,
            message: { role: "user", content: "Dig here" },
          },
        ]),
      );
      await writeFile(
        path.join(subagents, "agent-def456.meta.json"),
        JSON.stringify({
          agentType: "general-purpose",
          description: "Dig",
          toolUseId: "toolu_nested",
        }),
      );
      const inline = await tail();
      await newAgent(lazyCapabilities);

      const root = await tail();
      const body = await childTail();
      const nestedBody = await agent.historyTail({ sessionId, cwd, child: nested });

      expect(only(root.updates, child)).toEqual([]);
      expect(body.updates).toEqual(only(inline.updates, child));
      expect(
        body.updates
          .filter((u) => u.update.sessionUpdate.startsWith("subagent"))
          .map((u) => [u.update.sessionUpdate, (u.update as any).subagentSessionId]),
      ).toEqual([
        ["subagent_spawned", nested],
        ["subagent_state_update", nested],
      ]);
      expect(only(body.updates, nested)).toEqual([]);
      expect(nestedBody.updates).toEqual(only(inline.updates, nested));
      expect(nestedBody.updates.length).toBeGreaterThan(0);
    });

    it("refuses a child read for a client without native subagent sessions", async () => {
      await newAgent(["historyTail", "lazySubagentHistory"]);
      await expect(childTail()).rejects.toThrow(RequestError);
    });

    it("gives the subagent history inline to a client that did not declare it", async () => {
      await newAgent(["nativeSubagentSessions", "historyTail"]);
      const answer = await tail();
      expect(only(answer.updates, child).length).toBe(3);
    });
  });

  describe("the turn state", () => {
    const toolResult = (uuid: string, parentUuid: string, id: string, text: string) =>
      user(uuid, parentUuid, result(id, text));
    const progress = (uuid: string, parentUuid: string) => ({
      ...base,
      type: "progress",
      uuid,
      parentUuid,
      data: { type: "agent_progress", text: "x".repeat(1000) },
    });
    const ended = (uuid: string, parentUuid: string, text: string) => ({
      ...assistant(uuid, parentUuid, `m-${uuid}`, [{ type: "text", text }]),
      message: {
        id: `m-${uuid}`,
        role: "assistant",
        model: "claude-opus-5",
        stop_reason: "end_turn",
        content: [{ type: "text", text }],
      },
    });
    const open = [user("u1", null, "go"), assistant("a1", "u1", "m1", [read("toolu_X")])];

    it("stays open after a tool result bigger than one read window", async () => {
      await writeFile(
        transcript(),
        lines([...open, toolResult("u2", "a1", "toolu_X", "x".repeat(600 * 1024))]),
      );
      expect((await transcriptState(sessionId))?.turnOpen).toBe(true);
      expect((await tail()).turnOpen).toBe(true);
    });

    it("stays open after more progress records than one read window holds", async () => {
      const records: object[] = [...open];
      for (let i = 0; i < 700; i++) records.push(progress(`p${i}`, i === 0 ? "a1" : `p${i - 1}`));
      await writeFile(transcript(), lines(records));
      expect((await transcriptState(sessionId))?.turnOpen).toBe(true);
    });

    it.each([
      ["an assistant end_turn", [ended("a2", "a1", "Done.")]],
      ["a user interrupt", [user("u2", "a1", "[Request interrupted by user]")]],
      ["an API error", [{ ...assistant("a2", "a1", "m2", []), isApiErrorMessage: true }]],
      [
        "a stop hook summary",
        [{ ...base, type: "system", subtype: "stop_hook_summary", uuid: "h1", parentUuid: "a1" }],
      ],
      ["a turn duration", [turnEnd("t1", "a1")]],
    ])("ends the turn at %s, as the session index does", async (_name, records) => {
      await writeFile(transcript(), lines([...open, ...records]));
      expect((await transcriptState(sessionId))?.turnOpen).toBe(false);
    });

    it("opens the turn again at the feedback of a blocking Stop hook, and closes it after the continuation", async () => {
      const summary = (uuid: string, parentUuid: string, hasOutput: boolean) => ({
        ...base,
        type: "system",
        subtype: "stop_hook_summary",
        uuid,
        parentUuid,
        hookCount: 1,
        hookErrors: [],
        hookAdditionalContext: [],
        preventedContinuation: false,
        hasOutput,
      });
      const blocked = [
        ...open,
        toolResult("u2", "a1", "toolu_X", "x"),
        ended("a2", "u2", "Done."),
        {
          ...user("f1", "a2", "Stop hook feedback:\n[goal]: Not done yet."),
          isMeta: true,
        },
        summary("h1", "f1", true),
      ];
      await writeFile(transcript(), lines(blocked));
      expect((await transcriptState(sessionId))?.turnOpen).toBe(true);
      await writeFile(
        transcript(),
        lines([...blocked, ended("a3", "h1", "Now done."), summary("h2", "a3", false)]),
      );
      expect((await transcriptState(sessionId))?.turnOpen).toBe(false);
    });

    it("ends the turn at a summary with output when no Stop hook continues it", async () => {
      await writeFile(
        transcript(),
        lines([
          ...open,
          {
            ...base,
            type: "system",
            subtype: "stop_hook_summary",
            uuid: "h1",
            parentUuid: "a1",
            hookErrors: ["Exit code 1"],
            preventedContinuation: false,
            hasOutput: true,
          },
        ]),
      );
      expect((await transcriptState(sessionId))?.turnOpen).toBe(false);
    });

    it("keeps the turn open after the additional context of a Stop hook", async () => {
      await writeFile(
        transcript(),
        lines([
          ...open,
          ended("a2", "a1", "Done."),
          {
            ...base,
            type: "attachment",
            uuid: "c1",
            parentUuid: "a2",
            attachment: {
              type: "hook_additional_context",
              content: ["Check the tests."],
              hookName: "Stop",
              hookEvent: "Stop",
            },
          },
          {
            ...base,
            type: "system",
            subtype: "stop_hook_summary",
            uuid: "h1",
            parentUuid: "c1",
            hookAdditionalContext: ["Check the tests."],
            preventedContinuation: false,
            hasOutput: true,
          },
        ]),
      );
      expect((await transcriptState(sessionId))?.turnOpen).toBe(true);
    });

    it("skips the records of a subagent after the end of the main turn", async () => {
      await writeFile(
        transcript(),
        lines([
          ...open,
          ended("a2", "a1", "Done."),
          { ...assistant("s1", "a2", "m-s1", [read("toolu_S")]), isSidechain: true },
        ]),
      );
      expect((await transcriptState(sessionId))?.turnOpen).toBe(false);
    });

    it("has no open turn in a file with no record of the main thread", async () => {
      await writeFile(transcript(), lines([progress("p0", "x")]));
      expect((await transcriptState(sessionId))?.turnOpen).toBe(false);
    });
  });

  describe("held", () => {
    it("tells the live process of another client in the last page and in unchanged", async () => {
      await register(process.pid);
      const held = { entrypoint: "cli", status: "busy" };

      const pages = await pagesFrom(undefined, 2);
      expect(pages.length).toBeGreaterThan(1);
      for (const page of pages.slice(0, -1)) expect(page.held).toBeUndefined();
      expect(pages.at(-1)!.held).toEqual(held);
      expect(await agent.historyTail({ sessionId, cwd, cursor: pages.at(-1)!.cursor })).toEqual({
        status: "unchanged",
        cursor: pages.at(-1)!.cursor,
        turnOpen: false,
        updates: [],
        held,
      });
    });

    it.each([
      ["a dead pid", async () => register(deadPid(), { procStart: "Thu Jan  1 00:00:00 2026" })],
      [
        "a reused pid",
        async () => register(process.pid, { procStart: "Thu Jan  1 00:00:00 2026" }),
      ],
      ["a record of another session", async () => register(process.pid, {}, "other-session")],
      ["a record of another pid domain", async () => register(process.pid, { pidDomain: "x" })],
    ])("is absent for %s", async (_name, record) => {
      await record();
      const answer = await tail();
      expect(answer.status).toBe("ok");
      expect(answer.held).toBeUndefined();
    });

    it("is absent for a session that this agent runs: the record is of its own Claude Code process", async () => {
      await register(process.pid, { entrypoint: "sdk-ts" });
      (agent as any).sessions[sessionId] = mockSessionState({}, agent, sessionId);
      try {
        const answer = await tail();
        expect(answer.held).toBeUndefined();
      } finally {
        delete (agent as any).sessions[sessionId];
      }
    });
  });

  describe("the writer guard", () => {
    const load = () => agent.loadSession({ sessionId, cwd, mcpServers: [] });
    const resume = () => agent.resumeSession({ sessionId, cwd, mcpServers: [] });
    /** The session start of a load and a resume, which the guard comes before. */
    const stubStart = () => {
      const started = new Error("the session starts");
      return [
        vi.spyOn(agent as any, "createSessionWhileReplaying").mockRejectedValue(started),
        vi.spyOn(agent as any, "getOrCreateSession").mockRejectedValue(started),
      ];
    };
    const refusal = {
      code: -32600,
      data: {
        reason: "thread_active_writer",
        sessionId,
        held: { entrypoint: "cli", status: "busy" },
        details: `session ${sessionId} already has an active writer`,
      },
    };

    it("refuses a load and a resume of a held session for a client that declared it", async () => {
      await newAgent(["nativeSubagentSessions", "historyTail", "sessionWriterGuard"]);
      await register(process.pid);
      const starts = stubStart();

      await expect(load()).rejects.toMatchObject(refusal);
      await expect(resume()).rejects.toMatchObject(refusal);
      for (const start of starts) expect(start).not.toHaveBeenCalled();
    });

    it("starts a held session for a client that did not declare it", async () => {
      await newAgent(["nativeSubagentSessions", "historyTail"]);
      await register(process.pid);
      stubStart();

      await expect(load()).rejects.toThrow("the session starts");
      await expect(resume()).rejects.toThrow("the session starts");
    });

    it("starts a free session for a client that declared it", async () => {
      await newAgent(["nativeSubagentSessions", "historyTail", "sessionWriterGuard"]);
      await register(deadPid(), { procStart: "Thu Jan  1 00:00:00 2026" });
      stubStart();

      await expect(load()).rejects.toThrow("the session starts");
    });

    it("counts a session whose query closed as not run here: a live record holds it", async () => {
      await newAgent(["nativeSubagentSessions", "historyTail", "sessionWriterGuard"]);
      const sessions = (agent as any).sessions;
      sessions[sessionId] = mockSessionState({}, agent, sessionId);
      sessions[sessionId].queryClosed = true;
      // The process of the closed query ended, so this record is of a terminal.
      await register(process.pid);
      const starts = stubStart();
      try {
        expect((await tail()).held).toEqual({ entrypoint: "cli", status: "busy" });
        await expect(load()).rejects.toMatchObject(refusal);
        await expect(resume()).rejects.toMatchObject(refusal);
        for (const start of starts) expect(start).not.toHaveBeenCalled();
      } finally {
        delete sessions[sessionId];
      }
    });

    /**
     * A replacement of the query of the session, as a rewind or a sign-out
     * respawn runs it. The new query starts when `end` is called.
     */
    /** A session with a query that a replacement can close. */
    const openSession = () =>
      mockSessionState({ input: { end: vi.fn() }, query: { close: vi.fn() } }, agent, sessionId);
    const startReplacement = () => {
      const sessions = (agent as any).sessions;
      let end!: () => void;
      const started = new Promise<void>((resolve) => (end = resolve));
      vi.spyOn(agent as any, "recreateLiveSession").mockImplementation(async () => {
        await started;
        sessions[sessionId] = openSession();
      });
      vi.spyOn(agent as any, "restoreSessionChoices").mockResolvedValue(undefined);
      vi.spyOn(agent as any, "ensureConsumer").mockImplementation(() => {});
      vi.spyOn(agent as any, "connectRemoteControlAtStartup").mockResolvedValue(undefined);
      const session = sessions[sessionId];
      const running = (agent as any).replaceSessionQuery(
        sessionId,
        session,
        session.creationParams ?? { cwd, mcpServers: [] },
      ) as Promise<void>;
      return { end, running };
    };
    /** A live process with a registry record of the session, as a Claude Code process of this agent has. */
    const liveProcess = async (extra: Record<string, unknown> = {}) => {
      const folder = await mkdtemp(path.join(os.tmpdir(), "claude-acp-process-"));
      const child = (await import("node:child_process")).spawn("sleep", ["30"], { cwd: folder });
      await new Promise((resolve) => child.once("spawn", resolve));
      await register(child.pid!, { entrypoint: "sdk-ts", ...extra });
      const exited = new Promise((resolve) => child.once("exit", resolve));
      let stopped: Promise<void> | undefined;
      return {
        stop: () =>
          (stopped ??= (async () => {
            child.kill();
            await exited;
            await rm(folder, { recursive: true, force: true });
          })()),
      };
    };

    it("does not tell held while this agent replaces the query of the session", async () => {
      await newAgent(["nativeSubagentSessions", "historyTail", "sessionWriterGuard"]);
      const sessions = (agent as any).sessions;
      sessions[sessionId] = openSession();
      // The record of the new Claude Code process of this agent.
      await register(process.pid, { entrypoint: "sdk-ts" });
      const { end, running } = startReplacement();
      try {
        expect(sessions[sessionId].queryClosed).toBe(true);
        expect((await tail()).held).toBeUndefined();
      } finally {
        end();
        await running;
        delete sessions[sessionId];
      }
    });

    it("admits a prompt during a replacement of the query after the replacement ends", async () => {
      await newAgent(["nativeSubagentSessions", "historyTail", "sessionWriterGuard"]);
      const sessions = (agent as any).sessions;
      sessions[sessionId] = openSession();
      const teardown = vi.spyOn(agent as any, "teardownSession").mockResolvedValue(undefined);
      // The old process of this agent still ends, and the new one has started.
      const old = await liveProcess({ statusUpdatedAt: Date.now() - 1000 });
      const fresh = await liveProcess();
      const { end, running } = startReplacement();
      try {
        let admitted = false;
        const admission = ((agent as any).admitPromptWriter(sessionId) as Promise<void>).then(
          () => (admitted = true),
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(admitted).toBe(false);

        await old.stop();
        end();
        await running;
        await admission;
        expect(admitted).toBe(true);
        expect(teardown).not.toHaveBeenCalled();
      } finally {
        end();
        await old.stop();
        await fresh.stop();
        delete sessions[sessionId];
      }
    });

    it("does not tell held while a load starts the process of the session", async () => {
      await newAgent(["nativeSubagentSessions", "historyTail", "sessionWriterGuard"]);
      let fail!: (error: Error) => void;
      const starting = new Promise<never>((_resolve, reject) => (fail = reject));
      vi.spyOn(agent as any, "validateCwd").mockResolvedValue(undefined);
      const start = vi.spyOn(agent as any, "startSession").mockReturnValue(starting);
      const loading = load();
      try {
        await vi.waitFor(() => expect(start).toHaveBeenCalled());
        // The record of the Claude Code process that the load starts.
        await register(process.pid, { entrypoint: "sdk-ts" });
        expect((await tail()).held).toBeUndefined();
      } finally {
        fail(new Error("the start ends"));
        await expect(loading).rejects.toThrow("the start ends");
      }
      // After the load, the record of a process that this agent does not run holds the session.
      expect((await tail()).held).toEqual({ entrypoint: "sdk-ts", status: "busy" });
    });

    it("waits for a replacement of the query before the writer check of a resume", async () => {
      await newAgent(["nativeSubagentSessions", "historyTail", "sessionWriterGuard"]);
      const sessions = (agent as any).sessions;
      sessions[sessionId] = openSession();
      const old = await liveProcess({ statusUpdatedAt: Date.now() - 1000 });
      const fresh = await liveProcess();
      const { end, running } = startReplacement();
      const starts = stubStart();
      try {
        const resuming = resume();
        await new Promise((resolve) => setTimeout(resolve, 50));
        await old.stop();
        end();
        await running;
        // The check sees the new query of this agent and one live record: the resume goes on.
        await expect(resuming).rejects.toThrow("the session starts");
        expect(starts[1]).toHaveBeenCalled();
      } finally {
        end();
        await old.stop();
        await fresh.stop();
        delete sessions[sessionId];
      }
    });

    it("does not tell held right after a sign-out, and a prompt then does not wait", async () => {
      await newAgent(["nativeSubagentSessions", "historyTail", "sessionWriterGuard"]);
      const sessions = (agent as any).sessions;
      const session = openSession();
      session.creationParams = { cwd, mcpServers: [] };
      sessions[sessionId] = session;
      process.argv.push("--hide-claude-auth");
      try {
        (agent as any).markSessionForSignOutRespawn(sessionId, session);
        expect(session.queryClosed).toBe(true);

        // No live record: the writer check of the prompt answers at once.
        const admitted = (agent as any).admitPromptWriter(sessionId) as Promise<void>;
        const late = new Promise((resolve) => setTimeout(() => resolve("late"), 1000));
        expect(await Promise.race([admitted.then(() => "admitted"), late])).toBe("admitted");

        // The closed process of this agent can still have its record for a moment.
        await register(process.pid, { entrypoint: "sdk-ts" });
        expect((await tail()).held).toBeUndefined();
      } finally {
        process.argv.splice(process.argv.indexOf("--hide-claude-auth"), 1);
        clearTimeout((agent as any).signOutHandovers?.get(sessionId)?.timer);
        delete sessions[sessionId];
      }
    });

    /** A session of this agent whose query a sign-out closes. */
    const signOut = (session: any) => {
      process.argv.push("--hide-claude-auth");
      try {
        (agent as any).markSessionForSignOutRespawn(sessionId, session);
      } finally {
        process.argv.splice(process.argv.indexOf("--hide-claude-auth"), 1);
      }
    };

    it("lets a prompt after a sign-out wait for the closed process of this agent to end", async () => {
      await newAgent(["nativeSubagentSessions", "historyTail", "sessionWriterGuard"]);
      const sessions = (agent as any).sessions;
      const session = openSession();
      session.creationParams = { cwd, mcpServers: [] };
      sessions[sessionId] = session;
      const teardown = vi.spyOn(agent as any, "teardownSession").mockResolvedValue(undefined);
      // The process of this agent that the sign-out closes.
      const closed = await liveProcess();
      try {
        signOut(session);
        let admitted = false;
        const admission = ((agent as any).admitPromptWriter(sessionId) as Promise<void>).then(
          () => (admitted = true),
        );
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(admitted).toBe(false);

        await closed.stop();
        await admission;
        expect(teardown).not.toHaveBeenCalled();
      } finally {
        await closed.stop();
        clearTimeout((agent as any).signOutHandovers.get(sessionId)?.timer);
        delete sessions[sessionId];
      }
    });

    it("refuses a prompt after a sign-out at once when another process has the session", async () => {
      await newAgent(["nativeSubagentSessions", "historyTail", "sessionWriterGuard"]);
      const sessions = (agent as any).sessions;
      const session = openSession();
      session.creationParams = { cwd, mcpServers: [] };
      sessions[sessionId] = session;
      const teardown = vi.spyOn(agent as any, "teardownSession").mockResolvedValue(undefined);
      signOut(session);
      // A terminal resumed the session after the sign-out.
      const terminal = await liveProcess({ entrypoint: "cli" });
      try {
        const startedAt = performance.now();
        await expect(
          (agent as any).admitPromptWriter(sessionId) as Promise<void>,
        ).rejects.toMatchObject({ data: { reason: "thread_active_writer" } });
        expect(performance.now() - startedAt).toBeLessThan(1000);
        expect(teardown).toHaveBeenCalledWith(sessionId);
      } finally {
        await terminal.stop();
        clearTimeout((agent as any).signOutHandovers.get(sessionId)?.timer);
        delete sessions[sessionId];
      }
    });

    it("refuses an idle steer before it reports a new turn when a second process resumed the session", async () => {
      await newAgent(["nativeSubagentSessions", "historyTail", "sessionWriterGuard"]);
      const sessions = (agent as any).sessions;
      sessions[sessionId] = mockSessionState({}, agent, sessionId);
      const teardown = vi
        .spyOn(agent as any, "teardownSession")
        .mockImplementation(async (id: unknown) => {
          delete sessions[id as string];
        });
      const prompt = vi.spyOn(agent, "prompt");
      await register(process.pid, { entrypoint: "sdk-ts", status: "idle" });
      const terminal = await mkdtemp(path.join(os.tmpdir(), "claude-acp-terminal-"));
      const child = (await import("node:child_process")).spawn("sleep", ["30"], { cwd: terminal });
      try {
        await new Promise((resolve) => child.once("spawn", resolve));
        await register(child.pid!, { statusUpdatedAt: Date.now() + 1000 });
        await expect(
          agent.steer({ sessionId, prompt: [{ type: "text", text: "Hi" }] }),
        ).rejects.toMatchObject(refusal);
        expect(teardown).toHaveBeenCalledWith(sessionId);
        expect(prompt).not.toHaveBeenCalled();
      } finally {
        child.kill();
        await rm(terminal, { recursive: true, force: true });
      }
    });

    it("refuses a prompt and closes its own Claude Code process when a second process resumed the session", async () => {
      await newAgent(["nativeSubagentSessions", "historyTail", "sessionWriterGuard"]);
      const sessions = (agent as any).sessions;
      sessions[sessionId] = mockSessionState({}, agent, sessionId);
      const teardown = vi
        .spyOn(agent as any, "teardownSession")
        .mockImplementation(async (id: unknown) => {
          delete sessions[id as string];
        });
      // The record of its own Claude Code process: the session is not held.
      await register(process.pid, { entrypoint: "sdk-ts", status: "idle" });
      await expect(
        (agent as any).assertSoleWriter(sessionId) as Promise<void>,
      ).resolves.toBeUndefined();

      // A terminal resumed the session.
      const terminal = await mkdtemp(path.join(os.tmpdir(), "claude-acp-terminal-"));
      const child = (await import("node:child_process")).spawn("sleep", ["30"], { cwd: terminal });
      try {
        await new Promise((resolve) => child.once("spawn", resolve));
        await register(child.pid!, { statusUpdatedAt: Date.now() + 1000 });
        await expect(
          agent.prompt({ sessionId, prompt: [{ type: "text", text: "Hi" }] }),
        ).rejects.toMatchObject(refusal);
        expect(teardown).toHaveBeenCalledWith(sessionId);
        expect(sessions[sessionId]).toBeUndefined();
      } finally {
        child.kill();
        await rm(terminal, { recursive: true, force: true });
      }
    });
  });

  it.each([
    ["no cwd", { sessionId }],
    ["a relative cwd", { sessionId, cwd: "proj" }],
    ["a limit of 0", { sessionId, cwd, limit: 0 }],
    ["no session id", { cwd }],
  ])("refuses a request with %s", (_name, params) => {
    expect(() => parseHistoryTailRequest(params)).toThrow(RequestError);
  });

  it("fails for a session with no transcript", async () => {
    await expect(
      agent.historyTail({ sessionId: "55555555-5555-4555-8555-555555555555", cwd }),
    ).rejects.toMatchObject({ code: -32002 });
  });
});
