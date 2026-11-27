import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RequestError,
  type ClientCapabilities,
  type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  parseHistoryTailRequest,
  type HistoryTailResponse,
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

const { fsPaths, watchedFs } = vi.hoisted(() => {
  /** The first argument of each file system call of the agent: the paths it reads. */
  const fsPaths: string[] = [];
  /** `module` with each function recording its first argument in `fsPaths`. */
  const watchedFs = <T extends object>(module: T): T => {
    const watched: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(module)) {
      watched[name] =
        typeof value === "function" && /^[a-z]/.test(name)
          ? (...args: unknown[]) => {
              fsPaths.push(String(args[0]));
              return (value as (...args: unknown[]) => unknown)(...args);
            }
          : value;
    }
    return { ...watched, default: watched } as T;
  };
  return { fsPaths, watchedFs };
});
vi.mock("node:fs/promises", async (importOriginal) => watchedFs(await importOriginal<object>()));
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

  it("with no cursor gives the updates of a load, the root session first, and the cursor of the load", async () => {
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
    // The load sends the child history at its launch. The tail sends the root
    // session first, then the child, then the subagent states.
    expect(summary(answer.updates)).toEqual([
      ["root", "user_message_chunk", "Explore it"],
      ["root", "subagent_spawned", undefined],
      ["root", "agent_message_chunk", "Explored."],
      ["root", "user_message_chunk", "Read both"],
      ["root", "tool_call", "toolu_A"],
      ["root", "tool_call", "toolu_B"],
      ["root", "tool_call_update", "toolu_A"],
      ["root", "tool_call_update", "toolu_B"],
      ["root", "agent_message_chunk", "Read both."],
      ["child", "user_message_chunk", "Look around"],
      ["child", "config_option_update", undefined],
      ["child", "agent_message_chunk", "Child report."],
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
      ["root", "subagent_state_update", "completed"],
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

    // Each session gets the updates of its new records, then the trailer comes again.
    expect(summary(delta.updates)).toEqual([
      ["root", "user_message_chunk", "Read both"],
      ["root", "tool_call", "toolu_A"],
      ["root", "tool_call", "toolu_B"],
      ["root", "tool_call_update", "toolu_A"],
      ["root", "tool_call_update", "toolu_B"],
      ["root", "agent_message_chunk", "Read both."],
      ["child", "agent_message_chunk", "More."],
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
        ["root", "subagent_state_update", "completed"],
      ]);

      await appendFile(transcript(), text.slice(-40));
      const second = await tail(first.cursor);
      expect(summary(second.updates)).toEqual([
        ["root", "tool_call", "toolu_B"],
        ["root", "subagent_state_update", "completed"],
      ]);
      expect(second).toEqual(await coldTail(first.cursor));
    });

    it("answers a read of the same files from the kept replay, until the session closes", async () => {
      const first = await tail();
      const replays = vi.spyOn(agent as any, "replaySessionHistory");
      expect(await tail()).toEqual(first);
      // A cursor of other files, such as one from another client of the session.
      expect((await tail({ ...first.cursor, sig: "other" })).status).toBe("ok");
      expect(replays).not.toHaveBeenCalled();

      await agent.closeSession({ sessionId });
      expect(await tail()).toEqual(first);
      expect(replays).toHaveBeenCalledTimes(1);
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

    it("gives the end once to a lazy client, at the notification record", async () => {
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
