import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RequestError,
  type ClientCapabilities,
  type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { AcpClient } from "../../acp-client.js";
import type { AcpSessionNotification } from "../../acp-subagents.js";
import { ClaudeAcpAgent } from "../../v1/acp-agent.js";
import {
  parseHistoryTailRequest,
  type HistoryTailResponse,
  type ReplaySink,
} from "../../v1/history-tail.js";
import { initializeClient } from "../helpers.js";

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return {
    ...actual,
    query: vi.fn(() => {
      throw new Error("A history tail must not start Claude Code");
    }),
  };
});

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

  beforeEach(async () => {
    configDir = await mkdtemp(path.join(os.tmpdir(), "claude-acp-history-tail-"));
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    projectDir = path.join(configDir, "projects", "-tmp-proj");
    await mkdir(path.join(projectDir, sessionId, "subagents"), { recursive: true });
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
