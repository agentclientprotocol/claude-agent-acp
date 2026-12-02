import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { client, methods, type InitializeResponse } from "@agentclientprotocol/sdk/unstable";
import { getSessionMessages, getSubagentMessages, query } from "@anthropic-ai/claude-agent-sdk";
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
import { TranscriptCache } from "../../transcript-cache.js";
import { ClaudeAcpAgent, v1AgentApp } from "../../v1/acp-agent.js";
import {
  initializeClient,
  transcriptAssistant,
  transcriptUser,
  writeTranscript,
} from "../helpers.js";

vi.mock("@anthropic-ai/claude-agent-sdk", async (load) => {
  const sdk = await load<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return {
    ...sdk,
    query: vi.fn(),
    getSessionMessages: vi.fn(sdk.getSessionMessages),
    getSubagentMessages: vi.fn(sdk.getSubagentMessages),
  };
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

  it("finds an append that arrives after the confirmation transcript was read", async () => {
    await store(history);
    const read = TranscriptCache.prototype.read;
    vi.spyOn(TranscriptCache.prototype, "read")
      .mockImplementationOnce(read)
      .mockImplementationOnce(async function (this: TranscriptCache, ...args) {
        const snapshot = await read.apply(this, args);
        await store([...history, transcriptUser("u2", "Second question")]);
        return snapshot;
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

  it.each([
    ["Read", false],
    ["Skill", true],
  ])("checks whether %s replay needs a full scan", async (name, needsReplay) => {
    const toolId = "toolu_saved";
    await store([
      history[0]!,
      {
        ...transcriptAssistant("use", ""),
        message: {
          role: "assistant",
          id: "msg_use",
          content: [
            {
              type: "tool_use",
              id: toolId,
              name,
              input:
                name === "Read" ? { file_path: path.join(cwd, "saved.txt") } : { skill: "example" },
            },
          ],
        },
      },
    ]);
    const { agent, updates } = captureUpdates();
    try {
      await initializeClient(agent, { session: { cursors: {} } });
      const { cursorId } = await agent.readSession({ sessionId, replayFrom: start });
      expect(updates.some(({ update }) => update.sessionUpdate === "tool_call")).toBe(true);

      updates.length = 0;
      const transcriptReads = vi.spyOn(TranscriptCache.prototype, "read");
      expect(
        await agent.readSession({ sessionId, replayFrom: { type: "cursor", cursorId } }),
      ).toEqual({ cursorId });
      expect(updates).toEqual([]);
      expect(transcriptReads).toHaveBeenCalledTimes(needsReplay ? 1 : 0);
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

  it("reuses the parse of each unchanged transcript and reads what a new connection reads", async () => {
    const children = ["a1111111111111111", "a2222222222222222"];
    const launch = (index: number) => ({
      ...transcriptAssistant(`launch${index}`, ""),
      message: {
        role: "assistant",
        model: "claude-opus-5",
        id: `msg_launch${index}`,
        content: [
          {
            type: "tool_use",
            id: `toolu_launch${index}`,
            name: "Agent",
            input: { prompt: `Check part ${index}`, description: `Part ${index}` },
          },
        ],
      },
    });
    const root = [...history, launch(0), launch(1)];
    await store(root);
    const directory = path.join(project, sessionId, "subagents");
    await mkdir(directory, { recursive: true });
    const childRecords = children.map((childId, index) => [
      transcriptUser(`c${index}u1`, `Check part ${index}`),
      transcriptAssistant(`c${index}a1`, `Part ${index} is fine`),
    ]);
    const writeChild = async (index: number) => {
      const childId = children[index]!;
      await writeFile(
        path.join(directory, `agent-${childId}.meta.json`),
        JSON.stringify({ toolUseId: `toolu_launch${index}`, description: `Part ${index}` }),
      );
      await writeTranscript(
        directory,
        `agent-${childId}`,
        childRecords[index]!.map((record) => ({
          sessionId,
          cwd,
          agentId: childId,
          isSidechain: true,
          ...record,
        })),
      );
    };
    await writeChild(0);
    await writeChild(1);
    const capabilities = {
      session: { cursors: {} },
      _meta: {
        jetbrains: { air: { version: 1, capabilities: [AIR_NATIVE_SUBAGENT_SESSIONS_CAPABILITY] } },
      },
    };
    const childReads = () =>
      vi.mocked(getSubagentMessages).mock.calls.map(([, agentId]) => agentId);
    const poll = async (cursorId: string | undefined) => {
      vi.mocked(getSessionMessages).mockClear();
      vi.mocked(getSubagentMessages).mockClear();
      updates.length = 0;
      return (await agent.readSession({ sessionId, replayFrom: { type: "cursor", cursorId } }))
        .cursorId;
    };
    const { agent, updates } = captureUpdates();
    try {
      await initializeClient(agent, capabilities);
      let cursorId = (await agent.readSession({ sessionId, replayFrom: start })).cursorId;
      expect(childReads().sort()).toEqual(children);

      // The Agent calls rule out the saved checkpoint, so the poll replays the kept messages.
      expect(await poll(cursorId)).toBe(cursorId);
      expect(updates).toEqual([]);
      expect(getSessionMessages).not.toHaveBeenCalled();
      expect(childReads()).toEqual([]);

      await store([...root, transcriptUser("u2", "Keep going")]);
      cursorId = await poll(cursorId);
      expect(updates).toContainEqual(
        expect.objectContaining({
          sessionId,
          update: expect.objectContaining({ content: { type: "text", text: "Keep going" } }),
        }),
      );
      // The check replay of the new cursor reads the same bytes: one SDK read.
      expect(getSessionMessages).toHaveBeenCalledTimes(1);
      expect(childReads()).toEqual([]);

      childRecords[1]!.push(transcriptAssistant("c1a2", "Part 1 has one more note"));
      await writeChild(1);
      cursorId = await poll(cursorId);
      expect(updates).toContainEqual(
        expect.objectContaining({
          update: expect.objectContaining({
            content: { type: "text", text: "Part 1 has one more note" },
          }),
        }),
      );
      expect(getSessionMessages).not.toHaveBeenCalled();
      expect(childReads()).toEqual([children[1]]);

      updates.length = 0;
      const warm = await agent.readSession({ sessionId, replayFrom: start });
      const warmUpdates = [...updates];
      const cold = captureUpdates();
      try {
        await initializeClient(cold.agent, capabilities);
        expect(await cold.agent.readSession({ sessionId, replayFrom: start })).toEqual(warm);
        expect(cold.updates).toEqual(warmUpdates);
      } finally {
        await cold.agent.dispose();
      }
    } finally {
      await agent.dispose();
    }
  });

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
