import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { client, methods, type InitializeResponse } from "@agentclientprotocol/sdk/unstable";
import { getSessionMessages, query } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AIR_ASYNC_TASKS_CAPABILITY,
  AIR_LOAD_REPLAY_END_CAPABILITY,
  AIR_NATIVE_SUBAGENT_SESSIONS_CAPABILITY,
  AIR_SESSION_REWIND_CAPABILITY,
} from "../../air-extension.js";
import type { AcpClient } from "../../acp-client.js";
import { AuthStatusReporter } from "../../auth-status-reporter.js";
import { writeCustomTitleSidecar } from "../../session-index/service.js";
import { writeRewindPoint } from "../../session-rewind.js";
import { ClaudeAcpAgent, v1AgentApp } from "../../v1/acp-agent.js";
import {
  initializeClient,
  parallelToolCallRecords,
  transcriptAssistant,
  transcriptUser,
  writeTranscript,
} from "../helpers.js";

vi.mock("@anthropic-ai/claude-agent-sdk", async (load) => {
  const sdk = await load<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return { ...sdk, query: vi.fn(), getSessionMessages: vi.fn(sdk.getSessionMessages) };
});

const logger = { log() {}, error() {} };
const start = { type: "start" };
const openError = { code: -32600, data: { reason: "session_already_open" } };
const invalidCursor = { code: -32602, data: { reason: "invalid_cursor" } };
const history = [transcriptUser("u1", "First question"), transcriptAssistant("a1", "First answer")];

describe("_session/read on v1", () => {
  let configDir: string;
  let cwd: string;
  let project: string;
  let sessionId: string;

  beforeEach(async () => {
    configDir = await mkdtemp(path.join(tmpdir(), "claude-acp-read-"));
    cwd = path.join(configDir, "work");
    await mkdir(cwd);
    project = path.join(configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    sessionId = randomUUID();
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    vi.spyOn(AuthStatusReporter.prototype, "probe").mockResolvedValue(undefined);
    vi.mocked(query).mockClear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(configDir, { recursive: true, force: true });
  });

  function store(records: Record<string, unknown>[]) {
    return writeTranscript(
      project,
      sessionId,
      records.map((record) => ({ cwd, ...record })),
    );
  }

  function connect() {
    let agent!: ClaudeAcpAgent;
    type Update = { sessionId: string; update: Record<string, unknown> };
    const updates: Update[] = [];
    const connection = client({ name: "session-read-test" })
      .onNotification<Update>(
        methods.client.session.update,
        { parse: (params) => params as Update },
        ({ params }) => {
          updates.push(params);
        },
      )
      .connect(v1AgentApp(logger, (created) => (agent = created)));
    return { connection, agent: () => agent, updates };
  }

  function captureUpdates() {
    const updates: Parameters<AcpClient["sessionUpdate"]>[0][] = [];
    const agent = new ClaudeAcpAgent(
      {
        sessionUpdate: async (frame) => {
          updates.push(frame);
        },
      } as AcpClient,
      logger,
    );
    return { agent, updates };
  }

  it("streams a legacy read on the wire without opening a session or running a query", async () => {
    await store([...history, { type: "custom-title", customTitle: "Stored session title" }]);
    const { connection, agent, updates } = connect();
    try {
      const init = (await connection.agent.request("initialize", {
        protocolVersion: 1,
      })) as InitializeResponse;
      expect(init._meta?.sessionRead).toEqual({ supported: true });
      expect(await connection.agent.request("_session/read", { sessionId, cwd: null })).toEqual({});
      expect(updates).toMatchObject([
        {
          sessionId,
          update: { sessionUpdate: "user_message_chunk", content: { text: "First question" } },
        },
        {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { text: "First answer" } },
        },
        {
          sessionId,
          update: { sessionUpdate: "session_info_update", title: "Stored session title" },
        },
      ]);
      expect(agent().sessions).toEqual({});
      expect(query).not.toHaveBeenCalled();
    } finally {
      connection.close();
      await agent().dispose();
    }
  });

  it("emits only appended frames, leaves fork cursors read-only and refuses a rewound cursor", async () => {
    const first = [
      ...history,
      transcriptUser("u2", "Second question"),
      transcriptAssistant("a2", "Second answer"),
    ];
    await store(first);
    const transcript = path.join(project, `${sessionId}.jsonl`);
    const mtime = new Date("2026-10-11T00:00:00Z");
    await utimes(transcript, mtime, mtime);
    const { connection, agent, updates } = connect();
    try {
      const init = (await connection.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          session: { cursors: {} },
          _meta: {
            jetbrains: {
              air: {
                version: 1,
                capabilities: [AIR_LOAD_REPLAY_END_CAPABILITY, AIR_SESSION_REWIND_CAPABILITY],
              },
            },
          },
        },
      })) as InitializeResponse;
      expect(init._meta?.sessionRead).toEqual({ supported: true });
      const read = (replayFrom: unknown, dir?: string) =>
        connection.agent.request("_session/read", { sessionId, cwd: dir, replayFrom }) as Promise<{
          cursorId: string;
        }>;
      const initial = await read(start);
      expect(updates.map(({ update }) => update.sessionUpdate)).toEqual([
        "user_message_chunk",
        "agent_message_chunk",
        "user_message_chunk",
        "cursor_update",
        "agent_message_chunk",
        "cursor_update",
      ]);
      expect(updates[3]?.update.capabilities).toEqual({ fork: {} });
      expect(updates.at(-1)?.update).toMatchObject({
        cursorId: initial.cursorId,
        capabilities: { read: {} },
      });
      const poll = (cursorId: string, dir?: string) => read({ type: "cursor", cursorId }, dir);
      updates.length = 0;
      vi.mocked(getSessionMessages).mockClear();
      expect(await poll(initial.cursorId, cwd)).toEqual(initial);
      expect(updates).toEqual([]);
      expect(getSessionMessages).not.toHaveBeenCalled();

      // Rewriting the same number of bytes and restoring mtime still changes ctime.
      await store([...history, first[2]!, transcriptAssistant("a2", "Edited answer")]);
      await utimes(transcript, mtime, mtime);
      await expect(poll(initial.cursorId)).rejects.toMatchObject(invalidCursor);
      expect(updates).toEqual([]);

      await store([...first, transcriptUser("u3", "Third question")]);
      const appended = await poll(initial.cursorId);
      expect(appended.cursorId).not.toBe(initial.cursorId);
      expect(updates).toMatchObject([
        { update: { content: { text: "Third question" } } },
        { update: { sessionUpdate: "cursor_update", capabilities: { fork: {} } } },
        {
          update: {
            sessionUpdate: "cursor_update",
            cursorId: appended.cursorId,
            capabilities: { read: {} },
          },
        },
      ]);

      const previousContents = await readFile(transcript, "utf8");
      await writeRewindPoint(sessionId, { resumeSessionAt: "a1", droppedPromptUuid: "u2" });
      updates.length = 0;
      await expect(poll(appended.cursorId)).rejects.toMatchObject(invalidCursor);
      expect(updates).toEqual([]);
      await read(start);
      expect(updates.flatMap(({ update }) => (update.content ? [update.content] : []))).toEqual([
        { type: "text", text: "First question" },
        { type: "text", text: "First answer" },
      ]);
      expect(await readFile(transcript, "utf8")).toBe(previousContents);
    } finally {
      connection.close();
      await agent().dispose();
    }
  });

  it("renders a new cursor once when its inputs do not change after the render", async () => {
    await store(history);
    const { agent } = captureUpdates();
    try {
      await initializeClient(agent, { session: { cursors: {} } });
      vi.mocked(getSessionMessages).mockClear();
      const { cursorId } = await agent.readSession({ sessionId, replayFrom: start });
      expect(cursorId).toBeDefined();
      expect(vi.mocked(getSessionMessages)).toHaveBeenCalledTimes(1);
    } finally {
      await agent.dispose();
    }
  });

  it("finds an append that arrives after the transcript was read", async () => {
    await store(history);
    const actual = await vi.importActual<typeof import("@anthropic-ai/claude-agent-sdk")>(
      "@anthropic-ai/claude-agent-sdk",
    );
    vi.mocked(getSessionMessages).mockImplementationOnce(async (...args) => {
      const messages = await actual.getSessionMessages(...args);
      await store([...history, transcriptUser("u2", "Second question")]);
      return messages;
    });

    const { agent, updates } = captureUpdates();
    try {
      await initializeClient(agent, { session: { cursors: {} } });
      const { cursorId } = await agent.readSession({ sessionId, replayFrom: start });
      expect(
        updates.flatMap(({ update }) => ("content" in update ? [update.content] : [])),
      ).toEqual([
        { type: "text", text: "First question" },
        { type: "text", text: "First answer" },
      ]);

      updates.length = 0;
      const next = await agent.readSession({
        sessionId,
        replayFrom: { type: "cursor", cursorId },
      });
      expect(next.cursorId).not.toBe(cursorId);
      expect(
        updates.flatMap(({ update }) => ("content" in update ? [update.content] : [])),
      ).toEqual([{ type: "text", text: "Second question" }]);

      await rm(path.join(project, `${sessionId}.jsonl`));
      updates.length = 0;
      await expect(
        agent.readSession({ sessionId, replayFrom: { type: "cursor", cursorId: next.cursorId } }),
      ).rejects.toMatchObject({ code: -32002 });
      expect(updates).toEqual([]);
    } finally {
      await agent.dispose();
    }
  });

  /** A root history with one call of `name` and its result. */
  function storeToolCall(name: string, input: Record<string, unknown>) {
    return store([
      history[0]!,
      {
        ...transcriptAssistant("use", ""),
        message: {
          role: "assistant",
          id: "msg_use",
          content: [{ type: "tool_use", id: "toolu_saved", name, input }],
        },
      },
      {
        type: "user",
        uuid: "result",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_saved", content: "Done" }],
        },
      },
    ]);
  }

  it.each([
    ["Read", { file_path: "saved.txt" }, false],
    ["TodoWrite", { todos: [{ content: "Step", status: "pending", activeForm: "Step" }] }, false],
    ["mcp__docs__search", { query: "cursor" }, false],
    ["Skill", { skill: "example" }, false],
    ["ToolSearch", { query: "select:WebFetch" }, false],
    ["SendMessage", { to: "a1111111111111111", message: "Continue" }, false],
    ["ExitPlanMode", { plan: "Plan", planFilePath: "/plans/plan.md" }, true],
    ["Agent", { prompt: "Check", description: "Check" }, true],
  ])("checks whether %s replay needs a full scan", async (name, input, needsReplay) => {
    await storeToolCall(name, input);
    const { agent, updates } = captureUpdates();
    try {
      await initializeClient(agent, { session: { cursors: {} } });
      const { cursorId } = await agent.readSession({ sessionId, replayFrom: start });
      expect(cursorId).toBeTruthy();

      updates.length = 0;
      vi.mocked(getSessionMessages).mockClear();
      expect(
        await agent.readSession({ sessionId, replayFrom: { type: "cursor", cursorId } }),
      ).toEqual({ cursorId });
      expect(updates).toEqual([]);
      expect(getSessionMessages).toHaveBeenCalledTimes(needsReplay ? 1 : 0);
      if (!needsReplay) {
        await expect(
          agent.readSession({
            sessionId,
            cwd: path.join(cwd, "other"),
            replayFrom: { type: "cursor", cursorId },
          }),
        ).rejects.toMatchObject(invalidCursor);
        expect(updates).toEqual([]);
      }
    } finally {
      await agent.dispose();
    }
  });

  it.each([true, false])(
    "follows the SKILL.md that a Skill call links only for an AIR client (AIR: %s)",
    async (air) => {
      await storeToolCall("Skill", { skill: "example" });
      const { agent, updates } = captureUpdates();
      const skillOf = () =>
        updates
          .map(({ update }) => update._meta as { jetbrains?: { air?: Record<string, unknown> } })
          .find((meta) => meta?.jetbrains?.air?.skill)?.jetbrains?.air?.skill;
      try {
        await initializeClient(agent, {
          session: { cursors: {} },
          ...(air ? { _meta: { jetbrains: { air: { version: 1, capabilities: [] } } } } : {}),
        } as never);
        const { cursorId } = await agent.readSession({ sessionId, replayFrom: start });
        expect(skillOf()).toEqual(air ? { name: "example" } : undefined);
        updates.length = 0;
        vi.mocked(getSessionMessages).mockClear();
        expect(
          await agent.readSession({ sessionId, replayFrom: { type: "cursor", cursorId } }),
        ).toEqual({ cursorId });
        expect(getSessionMessages).not.toHaveBeenCalled();

        const skill = path.join(cwd, ".claude", "skills", "example", "SKILL.md");
        await mkdir(path.dirname(skill), { recursive: true });
        await writeFile(skill, "---\nname: example\n---\nExample skill\n");
        updates.length = 0;
        if (!air) {
          // No link depends on the file, so the poll stays quiet.
          expect(
            await agent.readSession({ sessionId, replayFrom: { type: "cursor", cursorId } }),
          ).toEqual({ cursorId });
          expect(getSessionMessages).not.toHaveBeenCalled();
          return;
        }
        // The link of an already sent call changed: the client reads from the start.
        await expect(
          agent.readSession({ sessionId, replayFrom: { type: "cursor", cursorId } }),
        ).rejects.toMatchObject(invalidCursor);
        expect(getSessionMessages).toHaveBeenCalledTimes(1);
        await agent.readSession({ sessionId, replayFrom: start });
        expect(skillOf()).toEqual({ name: "example", path: skill });
      } finally {
        await agent.dispose();
      }
    },
  );

  it("renders a quiet poll of a full read again after its child appends", async () => {
    const agentId = "a1111111111111111";
    await storeToolCall("Agent", { prompt: "Check", description: "Check" });
    const subagents = path.join(project, sessionId, "subagents");
    await mkdir(subagents, { recursive: true });
    await writeFile(
      path.join(subagents, `agent-${agentId}.meta.json`),
      JSON.stringify({ toolUseId: "toolu_saved", description: "Check" }),
    );
    const child = (records: Record<string, unknown>[]) =>
      writeTranscript(
        subagents,
        `agent-${agentId}`,
        records.map((record) => ({ cwd, sessionId, agentId, isSidechain: true, ...record })),
      );
    await child([transcriptUser("c1", "Check"), transcriptAssistant("c2", "First report")]);
    const { agent, updates } = captureUpdates();
    try {
      await initializeClient(agent, { session: { cursors: {} }, subagents: {} } as never);
      const { cursorId } = await agent.readSession({ sessionId, replayFrom: start });
      await child([
        transcriptUser("c1", "Check"),
        transcriptAssistant("c2", "First report"),
        transcriptAssistant("c3", "Second report"),
      ]);
      updates.length = 0;
      const next = await agent.readSession({ sessionId, replayFrom: { type: "cursor", cursorId } });
      expect(next.cursorId).not.toBe(cursorId);
      expect(updates).toContainEqual(
        expect.objectContaining({
          sessionId: agentId,
          update: expect.objectContaining({ content: { type: "text", text: "Second report" } }),
        }),
      );
    } finally {
      await agent.dispose();
    }
  });

  it("invalidates a saved cursor after a sidecar title in the replay changes", async () => {
    await store(history);
    const transcript = path.join(project, `${sessionId}.jsonl`);
    const storeTitle = (customTitle: string) => writeCustomTitleSidecar(transcript, customTitle);
    await storeTitle("Original");
    const { agent, updates } = captureUpdates();
    try {
      await initializeClient(agent, { session: { cursors: {} } });
      const { cursorId } = await agent.readSession({ sessionId, replayFrom: start });
      expect(cursorId).toEqual(expect.any(String));
      expect(updates).toContainEqual({
        sessionId,
        update: { sessionUpdate: "session_info_update", title: "Original" },
      });

      await storeTitle("Renamed");
      updates.length = 0;
      await expect(
        agent.readSession({ sessionId, replayFrom: { type: "cursor", cursorId } }),
      ).rejects.toMatchObject(invalidCursor);
      expect(updates).toEqual([]);
    } finally {
      await agent.dispose();
    }
  });

  it("keeps a saved cursor when an append moves the AI title out of the 64 KB windows", async () => {
    const large = "x".repeat(70_000);
    const records = [
      transcriptUser("u1", large),
      transcriptAssistant("a1", "First answer"),
      { type: "ai-title", aiTitle: "Generated" },
    ];
    await store(records);
    const { agent, updates } = captureUpdates();
    try {
      await initializeClient(agent, { session: { cursors: {} } });
      const { cursorId } = await agent.readSession({ sessionId, replayFrom: start });
      expect(updates).toContainEqual({
        sessionId,
        update: { sessionUpdate: "session_info_update", title: "Generated" },
      });

      await store([...records, { ...transcriptUser("u2", large), parentUuid: "a1" }]);
      updates.length = 0;
      const next = await agent.readSession({ sessionId, replayFrom: { type: "cursor", cursorId } });
      expect(next.cursorId).toEqual(expect.any(String));
      expect(updates.map(({ update }) => update.sessionUpdate)).toEqual([
        "user_message_chunk",
        "cursor_update",
        "cursor_update",
      ]);
    } finally {
      await agent.dispose();
    }
  });

  it("replays a saved background task without a stop control", async () => {
    const toolId = "toolu_bash";
    await store([
      history[0]!,
      {
        ...transcriptAssistant("launch", ""),
        message: {
          role: "assistant",
          model: "claude-opus-5",
          id: "msg_launch",
          content: [
            {
              type: "tool_use",
              id: toolId,
              name: "Bash",
              input: { command: "npm test", run_in_background: true },
            },
          ],
        },
      },
      transcriptUser(
        "done",
        `<task-notification><task-id>bg1</task-id><tool-use-id>${toolId}</tool-use-id><status>completed</status></task-notification>`,
        { origin: { kind: "task-notification" } },
      ),
    ]);
    const { agent, updates } = captureUpdates();
    try {
      await initializeClient(agent, {
        _meta: { jetbrains: { air: { version: 1, capabilities: [AIR_ASYNC_TASKS_CAPABILITY] } } },
      });
      await agent.readSession({ sessionId });
      expect(
        updates.filter(({ update }) => update.sessionUpdate.startsWith("async_task_")),
      ).toMatchObject([
        { update: { sessionUpdate: "async_task_spawned", asyncTaskId: "bg1", canStop: false } },
        {
          update: {
            sessionUpdate: "async_task_state_update",
            asyncTaskId: "bg1",
            state: "completed",
          },
        },
      ]);
    } finally {
      await agent.dispose();
    }
  });

  it.each(["rfd", "air"] as const)(
    "replays child and parent appends independently for %s",
    async (form) => {
      const childId = "a1122334455667788";
      const launchId = "toolu_review";
      const childSessionId = form === "rfd" ? childId : `${sessionId}:replay-subagent:${launchId}`;
      const launched = {
        ...transcriptAssistant("launch", ""),
        message: {
          role: "assistant",
          model: "claude-opus-5",
          id: "msg_launch",
          content: [
            {
              type: "tool_use",
              id: launchId,
              name: "Agent",
              input: { prompt: "Check the file", description: "Check file" },
            },
          ],
        },
      };
      await store([...history, launched]);
      const directory = path.join(project, sessionId, "subagents");
      await mkdir(directory, { recursive: true });
      await writeFile(
        path.join(directory, `agent-${childId}.meta.json`),
        JSON.stringify({ toolUseId: launchId, description: "Check file" }),
      );
      const writeChild = (items: Record<string, unknown>[]) =>
        writeTranscript(
          directory,
          `agent-${childId}`,
          items.map((record) => ({
            sessionId,
            cwd,
            agentId: childId,
            isSidechain: true,
            ...record,
          })),
        );
      const first = [
        transcriptUser("cu1", "Check the file"),
        transcriptAssistant("ca1", "Initial report"),
      ];
      await writeChild(first);
      const { agent, updates } = captureUpdates();
      try {
        await initializeClient(agent, {
          session: { cursors: {} },
          ...(form === "rfd"
            ? { subagents: {} }
            : {
                _meta: {
                  jetbrains: {
                    air: { version: 1, capabilities: [AIR_NATIVE_SUBAGENT_SESSIONS_CAPABILITY] },
                  },
                },
              }),
        });
        const initial = await agent.readSession({ sessionId, replayFrom: start });
        expect(updates).toContainEqual(
          expect.objectContaining({
            sessionId: childSessionId,
            update: expect.objectContaining({ content: { type: "text", text: "Initial report" } }),
          }),
        );
        expect(() => agent.assertNoChildSession(childSessionId, "prompt")).not.toThrow();
        expect(initial.cursorId).toBeTypeOf("string");

        updates.length = 0;
        await writeChild([...first, transcriptAssistant("ca2", "More details")]);
        const afterChild = await agent.readSession({
          sessionId,
          replayFrom: { type: "cursor", cursorId: initial.cursorId },
        });
        expect(updates).toMatchObject([
          {
            sessionId: childSessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { text: "More details" } },
          },
          { sessionId, update: { sessionUpdate: "cursor_update", capabilities: { read: {} } } },
        ]);

        updates.length = 0;
        await store([...history, launched, transcriptUser("u2", "Keep going")]);
        await agent.readSession({
          sessionId,
          replayFrom: { type: "cursor", cursorId: afterChild.cursorId },
        });
        expect(updates).toMatchObject([
          {
            sessionId,
            update: { sessionUpdate: "user_message_chunk", content: { text: "Keep going" } },
          },
          { sessionId, update: { sessionUpdate: "cursor_update", capabilities: { fork: {} } } },
          { sessionId, update: { sessionUpdate: "cursor_update", capabilities: { read: {} } } },
        ]);
      } finally {
        await agent.dispose();
      }
    },
  );

  it.each(["results", "third call", "streamed call"] as const)(
    "keeps a cursor valid while the results of parallel tool calls of a child arrive: %s",
    async (variant) => {
      const childId = "a1122334455667788";
      const launchId = "toolu_review";
      const launched = {
        ...transcriptAssistant("launch", ""),
        message: {
          role: "assistant",
          model: "claude-opus-5",
          id: "msg_launch",
          content: [
            {
              type: "tool_use",
              id: launchId,
              name: "Agent",
              input: { prompt: "Read the files", description: "Read files" },
            },
          ],
        },
      };
      await store([...history, launched]);
      const directory = path.join(project, sessionId, "subagents");
      await mkdir(directory, { recursive: true });
      await writeFile(
        path.join(directory, `agent-${childId}.meta.json`),
        JSON.stringify({ toolUseId: launchId, description: "Read files" }),
      );
      const records = parallelToolCallRecords(variant).map((record) => ({
        sessionId,
        cwd,
        agentId: childId,
        isSidechain: true,
        ...record,
      }));
      const writeChild = (count: number) =>
        writeTranscript(directory, `agent-${childId}`, records.slice(0, count));
      // The prompt and the two tool_use records: the cursor comes after `p134`.
      await writeChild(3);
      const { agent, updates } = captureUpdates();
      try {
        await initializeClient(agent, {
          session: { cursors: {} },
          _meta: {
            jetbrains: {
              air: { version: 1, capabilities: [AIR_NATIVE_SUBAGENT_SESSIONS_CAPABILITY] },
            },
          },
        });
        let { cursorId } = await agent.readSession({ sessionId, replayFrom: start });
        for (let count = 4; count <= records.length; count++) {
          await writeChild(count);
          ({ cursorId } = await agent.readSession({
            sessionId,
            replayFrom: { type: "cursor", cursorId },
          }));
        }
        const completed = updates.flatMap(({ update }) =>
          update.sessionUpdate === "tool_call_update" && update.status === "completed"
            ? [update.toolCallId]
            : [],
        );
        expect(completed).toEqual(expect.arrayContaining(["toolu_1", "toolu_2"]));
      } finally {
        await agent.dispose();
      }
    },
  );

  it.each(["close", "cancel"] as const)("releases a fenced read after %s", async (action) => {
    await store(history);
    const actual = await vi.importActual<typeof import("@anthropic-ai/claude-agent-sdk")>(
      "@anthropic-ai/claude-agent-sdk",
    );
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    vi.mocked(getSessionMessages).mockImplementationOnce(async (...args) => {
      entered.resolve();
      await finish.promise;
      return actual.getSessionMessages(...args);
    });
    const abort = new AbortController();
    const { connection, agent, updates } = connect();
    try {
      await connection.agent.request("initialize", { protocolVersion: 1 });
      const read = connection.agent.request(
        "_session/read",
        { sessionId },
        { cancellationSignal: abort.signal },
      );
      const failed = expect(read).rejects.toMatchObject(
        action === "cancel" ? { code: -32800 } : openError,
      );
      await entered.promise;
      const load = { sessionId, cwd, mcpServers: [] };
      await expect(agent().readSession({ sessionId })).rejects.toMatchObject(openError);
      await expect(agent().loadSession(load)).rejects.toMatchObject(openError);
      await expect(agent().resumeSession(load)).rejects.toMatchObject(openError);
      if (action === "cancel") abort.abort();
      else await connection.agent.request("session/close", { sessionId });
      finish.resolve();
      await failed;
      expect(updates).toEqual([]);
      await expect(connection.agent.request("_session/read", { sessionId })).resolves.toEqual({});
    } finally {
      finish.resolve();
      connection.close();
      await agent().dispose();
    }
  });

  it("refuses a read during load setup and releases the session if load fails", async () => {
    await store(history);
    const { connection, agent } = connect();
    try {
      await connection.agent.request("initialize", { protocolVersion: 1 });
      const pending = agent().loadSession({
        sessionId,
        cwd: path.join(cwd, "missing"),
        mcpServers: [],
      });
      const failed = expect(pending).rejects.toMatchObject({ code: -32602 });
      await expect(agent().readSession({ sessionId })).rejects.toMatchObject(openError);
      await failed;
      await expect(agent().readSession({ sessionId })).resolves.toEqual({});
    } finally {
      connection.close();
      await agent().dispose();
    }
  });
});
