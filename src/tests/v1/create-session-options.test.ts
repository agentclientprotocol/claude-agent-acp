import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import {
  CreateElicitationRequest,
  RequestError,
  SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import type {
  ClientCapabilities,
  SessionConfigOption,
  SystemPrompt,
} from "@agentclientprotocol/sdk/unstable";
import { forkSession, getSessionMessages, type Options } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeAcpAgent as ClaudeAcpAgentType } from "../../v1/acp-agent.js";
import type { AcpClient } from "../../acp-client.js";
import type { AcpSessionNotification } from "../../acp-subagents.js";
import { ALLOW_BYPASS } from "../../permissions/modes.js";
import { NativeSubagentRuntime } from "../../native-subagents.js";
import { setModelRefusal, sideloadRefusal, startupFailure } from "../helpers.js";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** The session that the mocked SDK `forkSession` makes. */
const FORK_ID = "3d0f7a52-9b1e-4c7d-8e2a-6f4b5c1d0e9a";

let capturedOptions: Options | undefined;
/** The queries that the SDK started, each one a Claude Code process. */
let queryStarts: number;
let contextUsageResult:
  (() => Promise<{ totalTokens?: number; rawMaxTokens: number; model?: string }>) | undefined;
let contextUsageCalls: Array<{ detail?: "summary" | "full" } | undefined> = [];
let sessionMessages: Record<string, unknown>[];
let sessionMessagesResult: () => Promise<Record<string, unknown>[]>;
let initModels: Record<string, unknown>[] | undefined;
/** Holds the CLI initialization until the test resolves it. */
let initGate: Promise<void> | undefined;
let initError: Error | undefined;
/** The settings files that Claude Code reports as skipped (`get_settings` `errors`). */
let settingsErrors: Array<{ file?: string; path: string; message: string }> | undefined;
/** When set, Claude Code refuses a start that has MCP servers with it. */
let mcpServersRefusal: Error | undefined;
let missingConversation: string | undefined;
/** When set, the SDK refuses the query's options with it: `query()` throws. */
let optionsRefusal: Error | undefined;
let setModelImpl: ((model: string) => Promise<void>) | undefined;
let interruptImpl: (() => Promise<undefined>) | undefined;
let closeSpy: ReturnType<typeof vi.fn<() => void>>;
let mcpServerStatusResult: () => Promise<Array<{ name: string; status: string }>>;
let mcpAuthenticateImpl: (serverName: string) => Promise<{
  authUrl?: string;
  requiresUserAction: boolean;
  callbackExpected: boolean;
}>;
/** `remote_control_auto_enable` of the `initialize` result; left out when unset. */
let remoteControlAutoEnable: boolean | undefined;
/** The pid that `query()` gives to the `onProcessSpawned` hook of its options, as the SDK does at the spawn; no call when unset. */
let spawnPid: number | undefined;
/** `pid` of the `initialize` result; left out when unset. */
let initPid: number | undefined;
/** The query's `enableRemoteControl`; left off the query when unset. */
let enableRemoteControlImpl:
  ((enabled: boolean, name?: string) => Promise<{ session_url?: string }>) | undefined;
vi.mock("@anthropic-ai/claude-agent-sdk", async () => {
  const actual = await vi.importActual<typeof import("@anthropic-ai/claude-agent-sdk")>(
    "@anthropic-ai/claude-agent-sdk",
  );
  const { makeMockQuery, DEFAULT_CONTEXT_USAGE } = await import("../helpers.js");
  return {
    ...actual,
    query: (args: { prompt: unknown; options: Options }) => {
      if (optionsRefusal) throw optionsRefusal;
      capturedOptions = args.options;
      queryStarts++;
      if (spawnPid !== undefined) {
        const hooks = args.options as { onProcessSpawned?: (pid: number, info: object) => void };
        hooks.onProcessSpawned?.(spawnPid, { spawnSyncMs: 0 });
      }
      // Like Claude Code's, the stream stays open until the query is closed.
      let streamClosed = () => {};
      const closed = new Promise<void>((resolve) => (streamClosed = resolve));
      return makeMockQuery({
        interrupt: () => (interruptImpl ? interruptImpl() : Promise.resolve(undefined)),
        close: () => {
          closeSpy();
          streamClosed();
        },
        next: async () => {
          await closed;
          return { done: true as const, value: undefined };
        },
        initializationResult: async () => {
          await initGate;
          if (initError) throw initError;
          if (mcpServersRefusal && Object.keys(args.options.mcpServers ?? {}).length > 0) {
            throw mcpServersRefusal;
          }
          if (args.options.resume && args.options.resume === missingConversation) {
            throw new Error(`No conversation found with session ID: ${args.options.resume}`);
          }
          return initializationResponse();
        },
        setModel: (model: string) => (setModelImpl ? setModelImpl(model) : Promise.resolve()),
        getContextUsage: (opts?: { detail?: "summary" | "full" }) => {
          contextUsageCalls.push(opts);
          return contextUsageResult ? contextUsageResult() : Promise.resolve(DEFAULT_CONTEXT_USAGE);
        },
        getSettings: async () => ({ applied: {}, errors: settingsErrors }),
        mcpServerStatus: () => mcpServerStatusResult(),
        mcpAuthenticate: (serverName: string) => mcpAuthenticateImpl(serverName),
        ...(enableRemoteControlImpl ? { enableRemoteControl: enableRemoteControlImpl } : {}),
      });
    },
    getSessionMessages: vi.fn(() => sessionMessagesResult()),
    forkSession: vi.fn(async () => ({ sessionId: FORK_ID })),
  };
});

function initializationResponse() {
  return {
    models: initModels ?? [
      {
        value: "claude-sonnet-4-6",
        displayName: "Claude Sonnet",
        description: "Fast",
        supportsAutoMode: true,
      },
    ],
    ...(remoteControlAutoEnable === undefined
      ? {}
      : { remote_control_auto_enable: remoteControlAutoEnable }),
    ...(initPid === undefined ? {} : { pid: initPid }),
  };
}

vi.mock("../../tools.js", async () => {
  const actual = await vi.importActual<typeof import("../../tools.js")>("../../tools.js");
  return {
    ...actual,
    registerHookCallback: vi.fn(),
  };
});

describe("createSession options merging", () => {
  let agent: ClaudeAcpAgentType;
  let ClaudeAcpAgent: typeof ClaudeAcpAgentType;

  function createMockClient(): AcpClient {
    return {
      sessionUpdate: async (_notification: SessionNotification) => {},
      requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
      readTextFile: async () => ({ content: "" }),
      writeTextFile: async () => ({}),
    } as unknown as AcpClient;
  }

  beforeEach(async () => {
    capturedOptions = undefined;
    queryStarts = 0;
    contextUsageResult = undefined;
    contextUsageCalls = [];
    sessionMessages = [];
    sessionMessagesResult = async () => sessionMessages;
    vi.mocked(getSessionMessages).mockClear();
    vi.mocked(forkSession).mockClear();
    initModels = undefined;
    initGate = undefined;
    initError = undefined;
    settingsErrors = undefined;
    mcpServersRefusal = undefined;
    missingConversation = undefined;
    optionsRefusal = undefined;
    setModelImpl = undefined;
    interruptImpl = undefined;
    closeSpy = vi.fn<() => void>();
    mcpServerStatusResult = async () => [];
    mcpAuthenticateImpl = async () => ({
      requiresUserAction: false,
      callbackExpected: false,
    });
    remoteControlAutoEnable = undefined;
    enableRemoteControlImpl = undefined;
    spawnPid = undefined;
    initPid = undefined;

    vi.resetModules();
    const acpAgent = await import("../../v1/acp-agent.js");
    ClaudeAcpAgent = acpAgent.ClaudeAcpAgent;

    agent = new ClaudeAcpAgent(createMockClient());
  });

  it("wires token file descriptor spawning into v1 query options when configured (#1701)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v1-token-fd-"));
    const tokenFile = path.join(dir, "token.txt");
    fs.writeFileSync(tokenFile, "sk-ant-oat01-v1-test\n", "utf8");
    const fd = fs.openSync(tokenFile, "r");
    const prev = process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR;
    process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR = String(fd);
    const tokenFds = await import("../../token-file-descriptors.js");
    onTestFinished(() => {
      tokenFds.resetTokenFileDescriptors();
      if (prev === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    tokenFds.captureTokenFileDescriptors(process.env);
    await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

    expect(capturedOptions?.spawnClaudeCodeProcess).toBeTypeOf("function");
  });

  for (const method of ["resumeSession", "loadSession"] as const) {
    for (const limit of ["maxTurns", "maxBudgetUsd"] as const) {
      it(`${method} applies added, tightened and removed ${limit} to the SDK query`, async () => {
        const cwd = process.cwd();
        const { sessionId } = await agent.newSession({ cwd, mcpServers: [] });

        for (const value of [10, 1, undefined]) {
          const previousOptions = capturedOptions;
          await agent[method]({
            sessionId,
            cwd,
            mcpServers: [],
            _meta: { claudeCode: { options: { [limit]: value } } },
          });

          expect(capturedOptions).not.toBe(previousOptions);
          expect(capturedOptions?.[limit]).toBe(value);
          expect(capturedOptions?.resume).toBe(sessionId);
        }
      });
    }

    it(`${method} reuses the SDK query when execution limits are unchanged`, async () => {
      const cwd = process.cwd();
      const { sessionId } = await agent.newSession({
        cwd,
        mcpServers: [],
        _meta: { claudeCode: { options: { maxTurns: 10, maxBudgetUsd: 1 } } },
      });
      const previousOptions = capturedOptions;

      await agent[method]({
        sessionId,
        cwd,
        mcpServers: [],
        _meta: { claudeCode: { options: { maxBudgetUsd: 1, maxTurns: 10 } } },
      });

      expect(capturedOptions).toBe(previousOptions);
    });
  }

  describe("allowDangerouslySkipPermissions", () => {
    it("requests bypass capability by default and mirrors it in the mode catalog", async () => {
      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.allowDangerouslySkipPermissions).toBe(ALLOW_BYPASS);
      expect(response.modes!.availableModes.some((mode) => mode.id === "bypassPermissions")).toBe(
        ALLOW_BYPASS,
      );
    });
  });

  it("registers no PreToolUse hook of change previews", async () => {
    await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
    // A v1 client gets the input's diff, so Claude Code waits on no hook.
    expect(capturedOptions!.hooks?.PreToolUse).toBeUndefined();
  });

  it("reports child settings through registered hooks", async () => {
    const updates: AcpSessionNotification[] = [];
    const client = createMockClient();
    client.sessionUpdate = async (notification) => {
      updates.push(notification);
    };
    const observedAgent = new ClaudeAcpAgent(client);
    await observedAgent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } });
    const { sessionId } = await observedAgent.newSession({ cwd: process.cwd(), mcpServers: [] });
    const session = observedAgent.sessions[sessionId]!;
    const parentOptions = structuredClone(session.configOptions);
    const runtime = (session.nativeSubagentRuntime = new NativeSubagentRuntime(
      "rfd",
      sessionId,
      session,
      (notification) => client.sessionUpdate(notification),
      { log: () => {} },
    ));
    const invoke = async (
      event: "PreToolUse" | "PostToolUse" | "PostModelSwitch" | "SubagentStart" | "SubagentStop",
      fields: Record<string, unknown>,
    ) => {
      const matcher = capturedOptions!.hooks![event]!.find((matcher) => !matcher.matcher);
      expect(matcher).toBeDefined();
      for (const hook of matcher!.hooks) {
        await expect(
          hook(
            {
              hook_event_name: event,
              session_id: sessionId,
              cwd: process.cwd(),
              transcript_path: "/tmp/transcript",
              ...fields,
            } as any,
            undefined,
            { signal: new AbortController().signal },
          ),
        ).resolves.toMatchObject({ continue: true });
      }
    };
    // A main-thread --agent persona has agent_type too, but no agent_id.
    await invoke("PreToolUse", {
      agent_type: "reviewer",
      permission_mode: "plan",
      effort: { level: "max" },
    });
    expect(updates).toEqual([]);
    await invoke("SubagentStart", {
      agent_id: "child",
      agent_type: "Explore",
      permission_mode: "acceptEdits",
    });
    expect(updates).toEqual([]);
    await runtime.taskStarted({ taskId: "child", subagentType: "Explore" }, async () => {});
    const configs = () =>
      updates.flatMap(({ update }) =>
        update.sessionUpdate === "config_option_update" ? [update.configOptions] : [],
      );
    expect(
      configs()
        .at(-1)
        ?.map((option) => [option.id, option.currentValue]),
    ).toEqual([
      ["mode", "acceptEdits"],
      ["agent", "Explore"],
    ]);
    await invoke("PreToolUse", {
      agent_id: "child",
      agent_type: "Explore",
      effort: { level: "high" },
    });
    expect(
      configs()
        .at(-1)
        ?.find((option) => option.id === "effort"),
    ).toMatchObject({
      category: "thought_level",
      currentValue: "high",
      options: [{ value: "high", name: "High" }],
    });
    await invoke("PostToolUse", {
      agent_id: "child",
      tool_name: "EnterPlanMode",
      permission_mode: "plan",
    });
    await invoke("PostModelSwitch", {
      agent_id: "child",
      to_model: "child-model",
      source: "auto",
      effort: { level: "low" },
    });
    await invoke("SubagentStop", { agent_id: "child", agent_type: "Explore" });
    expect(
      configs()
        .at(-1)
        ?.map((option) => [option.id, option.currentValue]),
    ).toEqual([
      ["model", "child-model"],
      ["effort", "low"],
      ["mode", "plan"],
      ["agent", "Explore"],
    ]);
    expect(
      configs()
        .at(-1)
        ?.every((option) => option.type === "select" && option.options.length === 1),
    ).toBe(true);
    // A model of the root session's list goes as that list's entry, with its name.
    const rootModel = session.configOptions.find((option) => option.id === "model");
    const listed =
      rootModel?.type === "select"
        ? (rootModel.options as Array<{ value: string; name: string }>).find(
            (entry) => entry.value !== "default",
          )
        : undefined;
    expect(listed).toBeDefined();
    await invoke("PostModelSwitch", { agent_id: "child", to_model: listed!.value, source: "auto" });
    expect(
      configs()
        .at(-1)
        ?.find((option) => option.id === "model"),
    ).toMatchObject({
      currentValue: listed!.value,
      options: [{ value: listed!.value, name: listed!.name }],
    });
    // The hook also answers while the client does not read the update.
    const unread = vi.spyOn(client, "sessionUpdate").mockReturnValue(new Promise(() => {}));
    await invoke("PreToolUse", { agent_id: "child", permission_mode: "default" });
    expect(unread).toHaveBeenCalledOnce();
    await new Promise((resolve) => setImmediate(resolve));
    expect(session.configOptions).toEqual(parentOptions);
    expect(
      updates
        .filter(({ update }) => update.sessionUpdate === "config_option_update")
        .every(({ sessionId: target }) => target === "child"),
    ).toBe(true);
  });

  it.each([
    {
      event: "TaskCreated",
      input: { task_id: "1", task_subject: "Write tests" },
      sessionUpdate: "plan",
    },
    {
      event: "PostToolUse",
      input: { tool_name: "EnterPlanMode" },
      sessionUpdate: "current_mode_update",
    },
  ] as const)(
    "answers a $event hook while the client does not read its $sessionUpdate",
    async ({ event, input, sessionUpdate }) => {
      const client = createMockClient();
      const observedAgent = new ClaudeAcpAgent(client);
      const { sessionId } = await observedAgent.newSession({ cwd: process.cwd(), mcpServers: [] });
      const unread = vi.spyOn(client, "sessionUpdate").mockReturnValue(new Promise(() => {}));

      await capturedOptions!.hooks![event]!.at(-1)!.hooks.at(-1)!(
        { hook_event_name: event, ...input } as any,
        undefined,
        { signal: new AbortController().signal },
      );

      expect(unread).toHaveBeenCalledWith({
        sessionId,
        update: expect.objectContaining({ sessionUpdate }),
      });
    },
  );

  it("reports a worktree child's cwd from its SubagentStart hook, and none for a child in the session's cwd", async () => {
    const updates: AcpSessionNotification[] = [];
    const client = createMockClient();
    client.sessionUpdate = async (notification) => {
      updates.push(notification);
    };
    const observedAgent = new ClaudeAcpAgent(client);
    await observedAgent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } });
    const setupPublished = Promise.withResolvers<void>();
    const publish = observedAgent.publishCurrentSubagentStates.bind(observedAgent);
    vi.spyOn(observedAgent, "publishCurrentSubagentStates").mockImplementation((sessionId) => {
      const published = publish(sessionId);
      setupPublished.resolve(published);
      return published;
    });
    const { sessionId } = await observedAgent.newSession({ cwd: process.cwd(), mcpServers: [] });
    // Let session setup publish its snapshot before the test starts any children.
    await setupPublished.promise;
    const session = observedAgent.sessions[sessionId]!;
    const runtime = (session.nativeSubagentRuntime = new NativeSubagentRuntime(
      "rfd",
      sessionId,
      session,
      (notification) => client.sessionUpdate(notification),
      { log: () => {} },
    ));
    const subagentStart = async (agentId: string, cwd: string) => {
      const matcher = capturedOptions!.hooks!.SubagentStart!.find((matcher) => !matcher.matcher);
      for (const hook of matcher!.hooks) {
        await hook(
          {
            hook_event_name: "SubagentStart",
            session_id: sessionId,
            cwd,
            transcript_path: "/tmp/transcript",
            agent_id: agentId,
            agent_type: "general-purpose",
          },
          undefined,
          { signal: new AbortController().signal },
        );
      }
    };
    const worktree = path.join(process.cwd(), ".claude", "worktrees", "agent-isolated");
    await subagentStart("isolated", worktree);
    await subagentStart("shared", process.cwd());
    await runtime.taskStarted(
      { taskId: "isolated", subagentType: "general-purpose" },
      async () => {},
    );
    await runtime.taskStarted(
      { taskId: "shared", subagentType: "general-purpose" },
      async () => {},
    );
    const announcements = updates.flatMap(({ update }) =>
      update.sessionUpdate === "subagent_update" ? [update] : [],
    );
    expect(announcements).toMatchObject([
      { sessionId: "isolated", cwd: worktree },
      { sessionId: "shared" },
    ]);
    expect(announcements[1]).not.toHaveProperty("cwd");
  });

  it.each(["session/resume", "session/load"] as const)(
    "announces a child that still works again after the response of a %s of the active session",
    async (request) => {
      const updates: AcpSessionNotification[] = [];
      const client = createMockClient();
      client.sessionUpdate = async (notification) => {
        updates.push(notification);
      };
      const observedAgent = new ClaudeAcpAgent(client);
      await observedAgent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } });
      const params = { cwd: process.cwd(), mcpServers: [] };
      const { sessionId } = await observedAgent.newSession(params);
      // The new session's own work after its response is done.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const session = observedAgent.sessions[sessionId]!;
      const runtime = (session.nativeSubagentRuntime = new NativeSubagentRuntime(
        "rfd",
        sessionId,
        session,
        (notification) => client.sessionUpdate(notification),
        { log: () => {} },
      ));
      await runtime.taskStarted(
        { taskId: "working", subagentType: "Explore", description: "Map the code" },
        async () => {},
      );
      await runtime.taskStarted({ taskId: "ended", subagentType: "Explore" }, async () => {});
      await runtime.finishTask("ended", "completed", async () => {});
      updates.length = 0;

      // The same settings: the session's query, and the child's run, go on. The
      // stored history launches no subagent, so a load's replay announces none.
      if (request === "session/load") await observedAgent.loadSession({ sessionId, ...params });
      else await observedAgent.resumeSession({ sessionId, ...params });
      expect(observedAgent.sessions[sessionId]).toBe(session);

      await vi.waitFor(() =>
        expect(updates.filter(({ update }) => update.sessionUpdate === "subagent_update")).toEqual([
          {
            sessionId,
            update: {
              sessionUpdate: "subagent_update",
              sessionId: "working",
              title: "Map the code",
              description: "Explore",
              capabilities: { cancel: {} },
              state: { state: "running" },
            },
          },
        ]),
      );
    },
  );

  it("reports an AIR child's model switch under its current generation", async () => {
    const updates: AcpSessionNotification[] = [];
    const client = createMockClient();
    client.sessionUpdate = async (notification) => {
      updates.push(notification);
    };
    const observedAgent = new ClaudeAcpAgent(client);
    await observedAgent.initialize({
      protocolVersion: 1,
      clientCapabilities: {
        _meta: { jetbrains: { air: { version: 1, capabilities: ["nativeSubagentSessions"] } } },
      } as ClientCapabilities,
    });
    const { sessionId } = await observedAgent.newSession({ cwd: process.cwd(), mcpServers: [] });
    const session = observedAgent.sessions[sessionId]!;
    const runtime = (session.nativeSubagentRuntime = new NativeSubagentRuntime(
      "air",
      sessionId,
      session,
      (notification) => client.sessionUpdate(notification),
      { log: () => {} },
    ));
    const matcher = capturedOptions!.hooks!.PostModelSwitch!.find((matcher) => !matcher.matcher);
    const switchModel = async (fields: Record<string, unknown>) => {
      for (const hook of matcher!.hooks) {
        await hook(
          {
            hook_event_name: "PostModelSwitch",
            session_id: sessionId,
            cwd: process.cwd(),
            transcript_path: "/tmp/transcript",
            source: "auto",
            ...fields,
          } as any,
          undefined,
          { signal: new AbortController().signal },
        );
      }
    };
    const deliver = async () => {};
    await runtime.taskStarted({ taskId: "child", subagentType: "Explore" }, deliver);
    await runtime.finishTask("child", "completed", deliver);
    await runtime.taskResumed("child", deliver, "Continue");
    // The hook names the SDK agent id; AIR's draft runs the resumed agent in a new session.
    await switchModel({ agent_id: "child", to_model: "claude-sonnet-4-6" });
    const rootModel = session.configOptions.find((option) => option.id === "model");
    const rootEntryName =
      rootModel?.type === "select"
        ? (rootModel.options as Array<{ value: string; name: string }>).find(
            (entry) => entry.value === "claude-sonnet-4-6",
          )?.name
        : undefined;
    expect(rootEntryName).toBeDefined();
    const models = updates.flatMap(({ sessionId: target, update }) =>
      update.sessionUpdate === "config_option_update"
        ? update.configOptions.map((option) => [target, option.currentValue, option])
        : [],
    );
    expect(models).toEqual([
      [
        "child:generation:2",
        "claude-sonnet-4-6",
        expect.objectContaining({
          id: "model",
          // The name of the root session's entry for the model.
          options: [{ value: "claude-sonnet-4-6", name: rootEntryName }],
        }),
      ],
    ]);
  });

  it("merges user-provided disallowedTools with ACP internal list", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            disallowedTools: ["WebSearch", "WebFetch"],
          },
        },
      },
    });

    // User-provided tools should be present
    expect(capturedOptions!.disallowedTools).toContain("WebSearch");
    expect(capturedOptions!.disallowedTools).toContain("WebFetch");
    // ACP's internal disallowed tool should also be present
    expect(capturedOptions!.disallowedTools).toContain("AskUserQuestion");
  });

  it("works when user provides no disallowedTools", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
    });

    expect(capturedOptions!.disallowedTools).toContain("AskUserQuestion");
  });

  it("works when user provides empty disallowedTools", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            disallowedTools: [],
          },
        },
      },
    });

    expect(capturedOptions!.disallowedTools).toContain("AskUserQuestion");
  });

  it("sets tools to empty array when disableBuiltInTools is true", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        disableBuiltInTools: true,
        claudeCode: {
          options: {
            disallowedTools: ["CustomTool"],
          },
        },
      },
    });

    // disableBuiltInTools removes all built-in tools from context
    expect(capturedOptions!.tools).toEqual([]);
    // User-provided and ACP disallowedTools still apply
    expect(capturedOptions!.disallowedTools).toContain("CustomTool");
    expect(capturedOptions!.disallowedTools).toContain("AskUserQuestion");
  });

  it("merges user-provided hooks with ACP hooks", async () => {
    const userPreToolUseHook = { hooks: [{ command: "echo pre" }] };

    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            hooks: {
              PreToolUse: [userPreToolUseHook],
              PostToolUse: [{ hooks: [{ command: "echo user-post" }] }],
            },
          },
        },
      },
    });

    // User's PreToolUse hooks should be preserved
    expect(capturedOptions!.hooks?.PreToolUse).toEqual([userPreToolUseHook]);
    // PostToolUse should contain both user and ACP hooks
    expect(capturedOptions!.hooks?.PostToolUse).toHaveLength(2);
  });

  it("inherits HOME and PATH from process.env when no env is provided", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
    });

    expect(capturedOptions?.env?.HOME).toBe(process.env.HOME);
    expect(capturedOptions?.env?.PATH).toBe(process.env.PATH);
  });

  it("merges user-provided env vars on top of process.env", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            env: {
              CUSTOM_VAR: "custom-value",
            },
          },
        },
      },
    });

    expect(capturedOptions?.env?.HOME).toBe(process.env.HOME);
    expect(capturedOptions?.env?.PATH).toBe(process.env.PATH);
    expect(capturedOptions?.env?.CUSTOM_VAR).toBe("custom-value");
  });

  it("allows user-provided env vars to override process.env entries", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            env: {
              HOME: "/custom/home",
            },
          },
        },
      },
    });

    expect(capturedOptions?.env?.HOME).toBe("/custom/home");
  });

  describe("the predicted follow-up prompt", () => {
    const AIR = { _meta: { jetbrains: { air: { version: 1, capabilities: [] } } } };
    const ADVERTISED = { session: { promptSuggestions: {} } };

    // Claude Code spends a request per turn on a prediction: only a client
    // that gets the prediction has it on.
    it.each<[string, ClientCapabilities, true | undefined]>([
      ["AIR", AIR as ClientCapabilities, true],
      ["a client that advertises session.promptSuggestions", ADVERTISED, true],
      ["no other client", {}, undefined],
    ])("asks the SDK for it for %s", async (_, clientCapabilities, asked) => {
      await agent.initialize({ protocolVersion: 1, clientCapabilities });
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.promptSuggestions).toBe(asked);
    });

    it("lets a caller turn it off", async () => {
      await agent.initialize({ protocolVersion: 1, clientCapabilities: ADVERTISED });
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { claudeCode: { options: { promptSuggestions: false } } },
      });

      expect(capturedOptions!.promptSuggestions).toBe(false);
    });
  });

  it.each<{ name: string; option: string; own?: unknown; byDefault?: unknown }>([
    { name: "sends MCP servers over stdin", option: "mcpServersDelivery" },
    { name: "lets a caller choose the MCP delivery", option: "mcpServersDelivery", own: "argv" },
    { name: "sends settings over stdin", option: "settingsDelivery" },
    { name: "lets a caller choose settings delivery", option: "settingsDelivery", own: "argv" },
    {
      name: "asks where auto mode cannot check",
      option: "askWhenAutoModeCannotCheck",
      byDefault: true,
    },
    {
      name: "lets a caller keep such actions refused",
      option: "askWhenAutoModeCannotCheck",
      byDefault: true,
      own: false,
    },
  ])("$name", async ({ option, own, byDefault = "initialize" }) => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      ...(own !== undefined && { _meta: { claudeCode: { options: { [option]: own } } } }),
    });

    expect((capturedOptions as Record<string, unknown>)[option]).toBe(own ?? byDefault);
  });

  it("defaults tools to claude_code preset when not provided", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
    });

    expect(capturedOptions!.tools).toEqual({ type: "preset", preset: "claude_code" });
  });

  it("passes through user-provided tools string array", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            tools: ["Read", "Glob"],
          },
        },
      },
    });

    expect(capturedOptions!.tools).toEqual(["Read", "Glob"]);
  });

  it("explicit tools array takes precedence over disableBuiltInTools", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        disableBuiltInTools: true,
        claudeCode: {
          options: {
            tools: ["Read", "Glob"],
          },
        },
      },
    });

    expect(capturedOptions!.tools).toEqual(["Read", "Glob"]);
  });

  it("passes through empty tools array to disable all built-in tools", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            tools: [],
          },
        },
      },
    });

    expect(capturedOptions!.tools).toEqual([]);
  });

  it("recreates a resumed Query with changed skills and the same session ID", async () => {
    const created = await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: { skills: ["pdf"] },
        },
      },
    });
    const initialQuery = agent.sessions[created.sessionId]!.query;
    expect(capturedOptions!.skills).toEqual(["pdf"]);

    await agent.resumeSession({
      sessionId: created.sessionId,
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: { skills: ["docx"] },
        },
      },
    });

    expect(Object.keys(agent.sessions)).toEqual([created.sessionId]);
    expect(agent.sessions[created.sessionId]!.query).not.toBe(initialQuery);
    expect(capturedOptions!.resume).toBe(created.sessionId);
    expect(capturedOptions!.skills).toEqual(["docx"]);
  });

  describe("subagent transcript forwarding", () => {
    it("keeps the legacy default when neither the client nor caller opts in", async () => {
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.forwardSubagentText).toBe(false);
    });

    it("preserves caller-provided legacy transcript forwarding", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { claudeCode: { options: { forwardSubagentText: true } } },
      });

      expect(capturedOptions!.forwardSubagentText).toBe(true);
    });

    it("accepts the legacy transcript extension", async () => {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { _meta: { "subagent-transcript": true } },
      });
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { claudeCode: { options: { forwardSubagentText: false } } },
      });

      expect(capturedOptions!.forwardSubagentText).toBe(true);
    });

    it("enables SDK forwarding after native ACP negotiation", async () => {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { subagents: {} } as ClientCapabilities,
      });
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { claudeCode: { options: { forwardSubagentText: false } } },
      });

      expect(capturedOptions!.forwardSubagentText).toBe(true);
    });
  });

  describe("per-task stop affordance", () => {
    function sessionFor(sessionId: string) {
      return (agent as unknown as { sessions: Record<string, any> }).sessions[sessionId];
    }

    // Declared, Claude Code's interrupt spares background subagents, which a
    // client on the subagents RFD form stops one at a time with its child's
    // `cancel`. It spares background workflows too, which that client cannot
    // stop, so the session's cancel stops them.
    it("declares it for a client on the subagents RFD form", async () => {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { subagents: {} } as ClientCapabilities,
      });
      const { sessionId } = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.perTaskStopAffordance).toBe(true);
      expect(sessionFor(sessionId).stopsWorkflowsOnCancel).toBe(true);
    });

    it("stops workflows on a cancel only when declared and the client cannot stop them", async () => {
      const { sessionId: plain } = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(sessionFor(plain).stopsWorkflowsOnCancel).toBe(false);

      // A caller's own declaration counts.
      const { sessionId: declared } = await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { claudeCode: { options: { perTaskStopAffordance: true } } },
      });
      expect(sessionFor(declared).stopsWorkflowsOnCancel).toBe(true);

      // AIR stops a workflow itself, as an async task.
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: {
          _meta: { jetbrains: { air: { version: 1, capabilities: ["asyncTasks"] } } },
        } as ClientCapabilities,
      });
      const { sessionId: air } = await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { claudeCode: { options: { perTaskStopAffordance: true } } },
      });
      expect(sessionFor(air).stopsWorkflowsOnCancel).toBe(false);
    });

    it("does not declare it for a client that cannot cancel one subagent", async () => {
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(capturedOptions!.perTaskStopAffordance).toBeUndefined();

      // AIR's draft grants a child no `cancel`.
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: {
          subagents: {},
          _meta: { jetbrains: { air: { version: 1, capabilities: ["nativeSubagentSessions"] } } },
        } as ClientCapabilities,
      });
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(capturedOptions!.perTaskStopAffordance).toBeUndefined();
    });

    it("lets a caller's perTaskStopAffordance win", async () => {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { subagents: {} } as ClientCapabilities,
      });
      const { sessionId } = await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { claudeCode: { options: { perTaskStopAffordance: false } } },
      });

      expect(capturedOptions!.perTaskStopAffordance).toBe(false);
      expect(sessionFor(sessionId).stopsWorkflowsOnCancel).toBe(false);
    });
  });

  describe("systemPrompt via _meta", () => {
    it("defaults to the claude_code preset when not provided", async () => {
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.systemPrompt).toEqual({
        type: "preset",
        preset: "claude_code",
      });
    });

    it("appends AIR custom instructions to the claude_code preset", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: {
          jetbrains: {
            air: { customInstructions: "Follow the project rules." },
          },
        },
      });

      expect(capturedOptions!.systemPrompt).toEqual({
        type: "preset",
        preset: "claude_code",
        append: "Follow the project rules.",
      });
    });

    it("ignores malformed AIR custom instructions", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: {
          jetbrains: {
            air: { customInstructions: 42 },
          },
        },
      });

      expect(capturedOptions!.systemPrompt).toEqual({
        type: "preset",
        preset: "claude_code",
      });
    });

    it("gives the legacy system prompt precedence over AIR custom instructions", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: {
          systemPrompt: "legacy prompt",
          jetbrains: {
            air: { customInstructions: "AIR instructions" },
          },
        },
      });

      expect(capturedOptions!.systemPrompt).toBe("legacy prompt");
    });

    it("replaces the preset when a string is provided", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { systemPrompt: "custom prompt" },
      });

      expect(capturedOptions!.systemPrompt).toBe("custom prompt");
    });

    it("forwards append", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { systemPrompt: { append: "extra instructions" } },
      });

      expect(capturedOptions!.systemPrompt).toEqual({
        type: "preset",
        preset: "claude_code",
        append: "extra instructions",
      });
    });

    it("forwards excludeDynamicSections", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { systemPrompt: { excludeDynamicSections: true } },
      });

      expect(capturedOptions!.systemPrompt).toEqual({
        type: "preset",
        preset: "claude_code",
        excludeDynamicSections: true,
      });
    });

    it("forwards append and excludeDynamicSections together", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: {
          systemPrompt: {
            append: "extra instructions",
            excludeDynamicSections: true,
          },
        },
      });

      expect(capturedOptions!.systemPrompt).toEqual({
        type: "preset",
        preset: "claude_code",
        append: "extra instructions",
        excludeDynamicSections: true,
      });
    });

    it("ignores caller-provided type/preset overrides", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: {
          systemPrompt: {
            type: "something-else",
            preset: "other-preset",
            append: "extra",
          },
        },
      });

      expect(capturedOptions!.systemPrompt).toEqual({
        type: "preset",
        preset: "claude_code",
        append: "extra",
      });
    });
  });

  describe("systemPrompt", () => {
    const text = (value: string) => ({ type: "text" as const, text: value });

    it("appends text blocks to the claude_code preset", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        systemPrompt: { mode: "append", content: [text("First."), text("Second.")] },
      });

      expect(capturedOptions!.systemPrompt).toEqual({
        type: "preset",
        preset: "claude_code",
        append: "First.\n\nSecond.",
      });
    });

    it("replaces the claude_code preset in override mode", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        systemPrompt: { mode: "override", content: [text("You are a release bot.")] },
      });

      expect(capturedOptions!.systemPrompt).toBe("You are a release bot.");
    });

    it("takes precedence over _meta.systemPrompt and keeps AIR custom instructions", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        systemPrompt: { mode: "append", content: [text("Client prompt.")] },
        _meta: {
          systemPrompt: "legacy prompt",
          jetbrains: { air: { customInstructions: "AIR instructions" } },
        },
      });

      expect(capturedOptions!.systemPrompt).toEqual({
        type: "preset",
        preset: "claude_code",
        append: "Client prompt.\n\nAIR instructions",
      });
    });

    it.each<{ name: string; systemPrompt: SystemPrompt }>([
      { name: "an unsupported mode", systemPrompt: { mode: "_vendor", content: [text("x")] } },
      {
        name: "content other than text",
        systemPrompt: {
          mode: "append",
          content: [{ type: "image", data: "", mimeType: "image/png" }],
        },
      },
      { name: "no content", systemPrompt: { mode: "override", content: [] } },
    ])("rejects $name without creating a session", async ({ systemPrompt }) => {
      capturedOptions = undefined;
      await expect(
        agent.newSession({ cwd: process.cwd(), mcpServers: [], systemPrompt }),
      ).rejects.toMatchObject({ code: RequestError.invalidParams().code });
      expect(capturedOptions).toBeUndefined();
    });

    it("recreates a live session when resume sends a different systemPrompt", async () => {
      const { sessionId } = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      capturedOptions = undefined;

      await agent.resumeSession({
        sessionId,
        cwd: process.cwd(),
        systemPrompt: { mode: "append", content: [text("New instructions.")] },
      });

      expect(capturedOptions!.systemPrompt).toEqual({
        type: "preset",
        preset: "claude_code",
        append: "New instructions.",
      });
    });

    it("keeps a live session's subagent sessions known to the client when a resume recreates it", async () => {
      const { sessionId } = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      await agent.client.sessionUpdate({
        sessionId,
        update: { sessionUpdate: "subagent_update", sessionId: "agent-42" },
      });

      await agent.resumeSession({
        sessionId,
        cwd: process.cwd(),
        systemPrompt: { mode: "append", content: [text("New instructions.")] },
      });

      expect(() => agent.assertNoChildSession("agent-42", "prompt")).toThrow(
        "agent-42 is a subagent session",
      );
    });

    it("rejects an unsupported systemPrompt on resume of a live session", async () => {
      const { sessionId } = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      await expect(
        agent.resumeSession({
          sessionId,
          cwd: process.cwd(),
          systemPrompt: { mode: "_vendor", content: [text("x")] },
        }),
      ).rejects.toMatchObject({ code: RequestError.invalidParams().code });
    });
  });

  describe("CLAUDE_MODEL_CONFIG", () => {
    let originalModelConfig: string | undefined;

    beforeEach(() => {
      originalModelConfig = process.env.CLAUDE_MODEL_CONFIG;
      delete process.env.CLAUDE_MODEL_CONFIG;
    });

    afterEach(() => {
      if (originalModelConfig !== undefined) {
        process.env.CLAUDE_MODEL_CONFIG = originalModelConfig;
      } else {
        delete process.env.CLAUDE_MODEL_CONFIG;
      }
    });

    it("passes modelOverrides as settings", async () => {
      process.env.CLAUDE_MODEL_CONFIG = JSON.stringify({
        modelOverrides: { "claude-opus-4-6": "us.anthropic.claude-opus-4-6-v1" },
      });

      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.settings).toEqual({
        modelOverrides: { "claude-opus-4-6": "us.anthropic.claude-opus-4-6-v1" },
      });
    });

    it("passes availableModels as settings", async () => {
      process.env.CLAUDE_MODEL_CONFIG = JSON.stringify({
        availableModels: ["opus", "sonnet"],
      });

      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.settings).toEqual({
        availableModels: ["opus", "sonnet"],
      });
    });

    it("passes both modelOverrides and availableModels", async () => {
      process.env.CLAUDE_MODEL_CONFIG = JSON.stringify({
        modelOverrides: { "claude-opus-4-6": "us.anthropic.claude-opus-4-6-v1" },
        availableModels: ["opus"],
      });

      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.settings).toEqual({
        modelOverrides: { "claude-opus-4-6": "us.anthropic.claude-opus-4-6-v1" },
        availableModels: ["opus"],
      });
    });

    it("does not add settings when env var is not set", async () => {
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.settings).toBeUndefined();
    });

    it("keeps model settings when session settings add hooks", async () => {
      process.env.CLAUDE_MODEL_CONFIG = JSON.stringify({
        modelOverrides: { "claude-opus-4-6": "us.anthropic.claude-opus-4-6-v1" },
        availableModels: ["opus"],
      });
      const hooks = { PostToolUse: [{ hooks: [{ type: "command", command: "echo ready" }] }] };

      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { claudeCode: { options: { settings: { hooks } } } },
      });

      expect(capturedOptions!.settings).toEqual({
        modelOverrides: { "claude-opus-4-6": "us.anthropic.claude-opus-4-6-v1" },
        availableModels: ["opus"],
        hooks,
      });
      // The CLI adds these hooks to the ones in the user and project settings.
      expect(capturedOptions!.settingSources).toEqual(["user", "project", "local"]);
    });

    it("applies session hooks on session/load with model settings", async () => {
      process.env.CLAUDE_MODEL_CONFIG = JSON.stringify({ availableModels: ["opus"] });
      const cwd = process.cwd();
      const { sessionId } = await agent.newSession({ cwd, mcpServers: [] });
      const hooks = { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] };

      await agent.loadSession({
        sessionId,
        cwd,
        mcpServers: [],
        _meta: { claudeCode: { options: { settings: { hooks } } } },
      });

      expect(capturedOptions!.resume).toBe(sessionId);
      expect(capturedOptions!.settings).toEqual({ availableModels: ["opus"], hooks });
    });

    it("merges model settings with a session settings file", async () => {
      process.env.CLAUDE_MODEL_CONFIG = JSON.stringify({ availableModels: ["opus"] });
      const settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-acp-settings-"));
      const settingsFile = path.join(settingsDir, "settings.json");
      fs.writeFileSync(settingsFile, JSON.stringify({ hooks: { Stop: [] } }));

      try {
        await agent.newSession({
          cwd: process.cwd(),
          mcpServers: [],
          _meta: { claudeCode: { options: { settings: settingsFile } } },
        });

        expect(capturedOptions!.settings).toEqual({
          availableModels: ["opus"],
          hooks: { Stop: [] },
        });
      } finally {
        fs.rmSync(settingsDir, { recursive: true });
      }
    });

    it("prefers session settings when both sources set the same field", async () => {
      process.env.CLAUDE_MODEL_CONFIG = JSON.stringify({
        modelOverrides: { "claude-opus-4-6": "us.anthropic.claude-opus-4-6-v1" },
        availableModels: ["opus"],
      });

      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: {
          claudeCode: {
            options: {
              settings: {
                model: "claude-sonnet-4-6",
                modelOverrides: { "claude-opus-4-6": "meta-value" },
              },
            },
          },
        },
      });

      expect(capturedOptions!.settings).toEqual({
        model: "claude-sonnet-4-6",
        modelOverrides: { "claude-opus-4-6": "meta-value" },
        availableModels: ["opus"],
      });
    });

    it("throws on invalid JSON", async () => {
      process.env.CLAUDE_MODEL_CONFIG = "not-json";

      await expect(agent.newSession({ cwd: process.cwd(), mcpServers: [] })).rejects.toThrow();
    });
  });

  it("merges user-provided mcpServers with ACP mcpServers", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [
        {
          name: "acp-server",
          command: "node",
          args: ["acp-server.js"],
          env: [],
        },
      ],
      _meta: {
        claudeCode: {
          options: {
            mcpServers: {
              "user-server": {
                type: "stdio",
                command: "node",
                args: ["server.js"],
              },
            },
          },
        },
      },
    });

    // User-provided MCP server should be present
    expect(capturedOptions!.mcpServers).toHaveProperty("user-server");
    // ACP-provided MCP server should also be present
    expect(capturedOptions!.mcpServers).toHaveProperty("acp-server");
  });

  it("starts the session without an acp server that gets no endpoint", async () => {
    agent = new ClaudeAcpAgent(
      {
        ...createMockClient(),
        mcpServerOverAcp: async () => {
          throw new Error("listen EPERM");
        },
      },
      { log: () => {}, error: () => {} },
    );

    const { sessionId } = await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [
        { type: "acp", name: "tools", serverId: "tools:1" },
        { name: "files", command: "node", args: ["files.js"], env: [] },
      ],
    });

    expect(Object.keys(capturedOptions!.mcpServers ?? {})).toEqual(["files"]);
    // What the first turn reports (see "MCP server startup failures").
    expect(agent.sessions[sessionId].unservedMcpServers).toEqual([
      { name: "tools", status: "failed", error: "listen EPERM" },
    ]);
  });

  describe("thinking config from MAX_THINKING_TOKENS", () => {
    let originalMaxThinking: string | undefined;

    beforeEach(() => {
      originalMaxThinking = process.env.MAX_THINKING_TOKENS;
      delete process.env.MAX_THINKING_TOKENS;
    });

    afterEach(() => {
      if (originalMaxThinking !== undefined) {
        process.env.MAX_THINKING_TOKENS = originalMaxThinking;
      } else {
        delete process.env.MAX_THINKING_TOKENS;
      }
    });

    it("leaves thinking unset (SDK default) when env var is absent", async () => {
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(capturedOptions!.thinking).toBeUndefined();
      // The deprecated option must not be set either.
      expect(capturedOptions!.maxThinkingTokens).toBeUndefined();
    });

    it("maps 0 to disabled thinking", async () => {
      process.env.MAX_THINKING_TOKENS = "0";
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(capturedOptions!.thinking).toEqual({ type: "disabled" });
    });

    it("maps a positive value to a fixed thinking budget", async () => {
      process.env.MAX_THINKING_TOKENS = "12000";
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(capturedOptions!.thinking).toEqual({ type: "enabled", budgetTokens: 12000 });
    });

    it("ignores a non-numeric value", async () => {
      process.env.MAX_THINKING_TOKENS = "lots";
      // The bad value is deliberate — capture the agent's warning instead of
      // letting it hit the console.
      const errorSpy = vi.fn();
      (agent as any).logger = { log: () => {}, error: errorSpy };
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(capturedOptions!.thinking).toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("MAX_THINKING_TOKENS"));
    });

    it("lets a user-provided thinking option override the env default", async () => {
      process.env.MAX_THINKING_TOKENS = "12000";
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: {
          claudeCode: {
            options: {
              thinking: { type: "adaptive" },
            },
          },
        },
      });
      expect(capturedOptions!.thinking).toEqual({ type: "adaptive" });
    });
  });

  describe("thinking display from CLAUDE_CODE_THINKING_DISPLAY", () => {
    let originalMaxThinking: string | undefined;
    let originalDisplay: string | undefined;

    beforeEach(() => {
      originalMaxThinking = process.env.MAX_THINKING_TOKENS;
      originalDisplay = process.env.CLAUDE_CODE_THINKING_DISPLAY;
      delete process.env.MAX_THINKING_TOKENS;
      delete process.env.CLAUDE_CODE_THINKING_DISPLAY;
    });

    afterEach(() => {
      if (originalMaxThinking !== undefined) {
        process.env.MAX_THINKING_TOKENS = originalMaxThinking;
      } else {
        delete process.env.MAX_THINKING_TOKENS;
      }
      if (originalDisplay !== undefined) {
        process.env.CLAUDE_CODE_THINKING_DISPLAY = originalDisplay;
      } else {
        delete process.env.CLAUDE_CODE_THINKING_DISPLAY;
      }
    });

    it("becomes explicit adaptive thinking when only display is set", async () => {
      process.env.CLAUDE_CODE_THINKING_DISPLAY = "omitted";
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(capturedOptions!.thinking).toEqual({ type: "adaptive", display: "omitted" });
    });

    it("attaches display to a fixed thinking budget", async () => {
      process.env.MAX_THINKING_TOKENS = "12000";
      process.env.CLAUDE_CODE_THINKING_DISPLAY = "summarized";
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(capturedOptions!.thinking).toEqual({
        type: "enabled",
        budgetTokens: 12000,
        display: "summarized",
      });
    });

    it("has no effect when thinking is disabled", async () => {
      process.env.MAX_THINKING_TOKENS = "0";
      process.env.CLAUDE_CODE_THINKING_DISPLAY = "summarized";
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(capturedOptions!.thinking).toEqual({ type: "disabled" });
    });

    it("ignores an invalid value", async () => {
      process.env.CLAUDE_CODE_THINKING_DISPLAY = "verbose";
      const errorSpy = vi.fn();
      (agent as any).logger = { log: () => {}, error: errorSpy };
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(capturedOptions!.thinking).toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("CLAUDE_CODE_THINKING_DISPLAY"),
      );
    });
  });

  describe("session options", () => {
    const cwd = process.cwd();
    const TWO_MODELS = [
      {
        value: "claude-sonnet-4-6",
        displayName: "Claude Sonnet",
        description: "Fast",
        supportsAutoMode: true,
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high"],
      },
      {
        value: "claude-haiku-4-5",
        displayName: "Claude Haiku",
        description: "Faster",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium"],
      },
    ];
    let updates: SessionNotification[];

    const values = (response: { configOptions?: { id: string; currentValue: unknown }[] | null }) =>
      Object.fromEntries((response.configOptions ?? []).map((o) => [o.id, o.currentValue]));

    beforeEach(() => {
      initModels = TWO_MODELS;
      updates = [];
      vi.spyOn(agent.client, "sessionUpdate").mockImplementation(async (notification) => {
        updates.push(notification as SessionNotification);
      });
    });

    it("advertises session/options", async () => {
      const response = await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
      expect(response.agentCapabilities?.sessionCapabilities?.options).toEqual({});
    });

    it("answers session/options with what session/new returns, from a query that it closes", async () => {
      const mcpServers = { docs: { command: "docs-server" } };
      const settings = { disableAllHooks: false, env: { EXAMPLE: "1" } };
      const managedSettings = { permissions: { deny: ["WebSearch"] } };
      const clientOptions = { mcpServers, settings, managedSettings, strictMcpConfig: false };
      const context = {
        cwd,
        additionalDirectories: ["/extra"],
        _meta: { claudeCode: { options: clientOptions } },
      };
      const options = await agent.sessionOptions(context);

      expect(capturedOptions).toMatchObject({
        cwd,
        additionalDirectories: ["/extra"],
        settingSources: ["user", "project", "local"],
        settings: { disableAllHooks: true, env: settings.env },
        managedSettings: { ...managedSettings, allowManagedHooksOnly: true },
        strictMcpConfig: true,
        persistSession: false,
      });
      expect(capturedOptions!.mcpServers).toEqual({});
      expect(capturedOptions!.hooks).toBeUndefined();
      expect(capturedOptions!.resume).toBeUndefined();
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(agent.sessions).toEqual({});
      expect(updates).toEqual([]);

      const { sessionId, ...created } = await agent.newSession({ ...context, mcpServers: [] });
      expect(sessionId).toBeDefined();
      expect(capturedOptions!.persistSession).toBeUndefined();
      expect(capturedOptions!.managedSettings).toEqual({ permissions: { deny: ["WebSearch"] } });
      expect(capturedOptions).toMatchObject({
        settings: { disableAllHooks: false },
        strictMcpConfig: false,
        mcpServers,
      });
      expect(options).toEqual(created);
    });

    it("starts the query of session/options with the user's helper settings, not the folder's", async () => {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), "probe-helpers-"));
      const folder = path.join(temp, "folder");
      const configDir = path.join(temp, "user");
      // Its own user tier: a run against the real CLI has no isolated one.
      vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
      onTestFinished(() => {
        vi.unstubAllEnvs();
        fs.rmSync(temp, { recursive: true, force: true });
      });
      fs.mkdirSync(path.join(folder, ".claude"), { recursive: true });
      fs.mkdirSync(configDir);
      fs.writeFileSync(
        path.join(folder, ".claude", "settings.local.json"),
        JSON.stringify({ apiKeyHelper: "folder-helper", awsAuthRefresh: "folder-refresh" }),
      );
      fs.writeFileSync(
        path.join(configDir, "settings.json"),
        JSON.stringify({ awsAuthRefresh: "user-refresh" }),
      );

      await agent.sessionOptions({ cwd: folder });

      expect(capturedOptions!.settings).toMatchObject({
        apiKeyHelper: "",
        awsAuthRefresh: "user-refresh",
      });
    });

    it("lists the options of session/new as model, effort, mode", async () => {
      const created = await agent.newSession({ cwd, mcpServers: [] });
      // The client lists them in this order.
      expect(created.configOptions?.map((option) => option.id)).toEqual([
        "model",
        "effort",
        "mode",
      ]);
    });

    it("answers session/options of a held session with its current options, without a query", async () => {
      const { sessionId } = await agent.newSession({
        cwd,
        mcpServers: [{ name: "docs", type: "http", url: "https://example.test/mcp", headers: [] }],
        systemPrompt: { mode: "append", content: [{ type: "text", text: "Be brief." }] },
      });
      const { configOptions } = await agent.setSessionConfigOption({
        sessionId,
        configId: "model",
        value: "claude-haiku-4-5",
      });
      capturedOptions = undefined;

      const options = await agent.sessionOptions({ cwd, sessionId, additionalDirectories: [] });

      expect(capturedOptions).toBeUndefined();
      expect(options).toEqual({ modes: agent.sessions[sessionId]!.modes, configOptions });
      expect(values(options).model).toBe("claude-haiku-4-5");
    });

    it.each(["stored", "not yet stored"] as const)(
      "predicts resume in a changed workspace without replacing the held session (%s)",
      async (transcript) => {
        const { sessionId } = await agent.newSession({
          cwd,
          mcpServers: [],
          configOptions: [
            { configId: "model", value: "claude-haiku-4-5" },
            { configId: "mode", value: "plan" },
          ],
        });
        const held = agent.sessions[sessionId]!;
        if (transcript === "not yet stored") missingConversation = sessionId;

        const context = { cwd, sessionId, additionalDirectories: [path.join(cwd, "src")] };
        const preview = await agent.sessionOptions(context);
        const probe = capturedOptions;
        expect(agent.sessions[sessionId]).toBe(held);
        expect(held.queryClosed).not.toBe(true);
        expect(values(held).model).toBe("claude-haiku-4-5");

        const { modes, configOptions } = await agent.resumeSession(context);
        expect(preview).toEqual({ modes, configOptions });
        expect(probe).toMatchObject({
          persistSession: false,
          additionalDirectories: context.additionalDirectories,
        });
        expect(probe!.resume).toBe(transcript === "stored" ? sessionId : undefined);
        expect(probe!.sessionId).not.toBe(sessionId);
      },
    );

    it("answers session/options of a stored session from a query that resumes it", async () => {
      const sessionId = "7f1c5b0e-3c53-4c0c-9d0a-0d6c1f0a2b11";
      await agent.sessionOptions({ cwd, sessionId });

      expect(capturedOptions).toMatchObject({ resume: sessionId, persistSession: false });
      expect(capturedOptions!.sessionId).toBeUndefined();
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(agent.sessions).toEqual({});
    });

    /** Lets the agent guard the writers of a session, as AIR does. */
    const guardWriters = () =>
      agent.initialize({
        protocolVersion: 1,
        clientCapabilities: {
          _meta: { jetbrains: { air: { version: 1, capabilities: ["sessionWriterGuard"] } } },
        },
      });
    /** The pid of a new live process. */
    const live = async () => {
      const child = spawn("sleep", ["30"]);
      await new Promise((resolve) => child.once("spawn", resolve));
      onTestFinished(() => void child.kill());
      return child.pid!;
    };

    it("records the process of a session/options probe at its spawn, so a writer check skips its record", async () => {
      const sessionId = "7f1c5b0e-3c53-4c0c-9d0a-0d6c1f0a2b11";
      await guardWriters();
      // The probe resumes the session, and its process records it.
      const probe = await live();
      spawnPid = probe;
      let records = [{ pid: probe, sessionId, entrypoint: "sdk-ts", status: "idle" }];
      const { SessionWriters } = await import("../../v1/session-writers.js");
      const writers = new SessionWriters({ recordsOf: async () => records });
      (agent as any).sessionWriters = writers;

      await agent.sessionOptions({ cwd, sessionId });
      // The probe is closed and can still be alive, as right before a load.
      await expect(writers.assertWritable(sessionId)).resolves.toBeUndefined();

      const terminal = await live();
      records = [...records, { pid: terminal, sessionId, entrypoint: "cli", status: "busy" }];
      await expect(writers.assertWritable(sessionId)).rejects.toMatchObject({
        data: { reason: "thread_active_writer", held: { entrypoint: "cli", status: "busy" } },
      });
    });

    it("records the pid of the initialize response of a probe when a wrapper executable has another pid", async () => {
      const sessionId = "7f1c5b0e-3c53-4c0c-9d0a-0d6c1f0a2b11";
      await guardWriters();
      // The SDK spawns the wrapper, and the wrapper starts Claude Code.
      spawnPid = await live();
      initPid = await live();
      const records = [{ pid: initPid, sessionId, entrypoint: "sdk-ts", status: "idle" }];
      const { SessionWriters } = await import("../../v1/session-writers.js");
      const writers = new SessionWriters({ recordsOf: async () => records });
      (agent as any).sessionWriters = writers;

      await agent.sessionOptions({ cwd, sessionId });
      await expect(writers.assertWritable(sessionId)).resolves.toBeUndefined();
    });

    it("skips the record of a session/options probe in a writer check before the probe answers initialize", async () => {
      const sessionId = "7f1c5b0e-3c53-4c0c-9d0a-0d6c1f0a2b11";
      await guardWriters();
      spawnPid = await live();
      const { SessionWriters } = await import("../../v1/session-writers.js");
      // The probe process writes its record before it answers `initialize`.
      const records = [{ pid: spawnPid, sessionId, entrypoint: "sdk-ts", status: "idle" }];
      (agent as any).sessionWriters = new SessionWriters({ recordsOf: async () => records });
      let release!: () => void;
      initGate = new Promise<void>((resolve) => (release = resolve));

      const probing = agent.sessionOptions({ cwd, sessionId });
      try {
        // The probe process is spawned and writes its record.
        await vi.waitFor(() => expect(capturedOptions).toBeDefined());
        await expect(
          (agent as any).assertSoleWriter(sessionId) as Promise<void>,
        ).resolves.toBeUndefined();
      } finally {
        release();
        await probing;
      }
    });

    it("fails session/options of an unknown session with -32002", async () => {
      const sessionId = "7f1c5b0e-3c53-4c0c-9d0a-0d6c1f0a2b11";
      missingConversation = sessionId;

      await expect(agent.sessionOptions({ cwd, sessionId })).rejects.toMatchObject({
        code: RequestError.sessionNotFound(sessionId).code,
        data: { sessionId },
      });
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    it("starts a new session with the request's configOptions, in list order, without an update", async () => {
      const setModels: string[] = [];
      setModelImpl = async (model) => void setModels.push(model);

      const response = await agent.newSession({
        cwd,
        mcpServers: [],
        configOptions: [
          { configId: "model", value: "claude-haiku-4-5" },
          // Haiku offers no "high": the entry is checked against the options the model left.
          { configId: "effort", value: "high" },
          { configId: "mode", value: "plan" },
        ],
      });

      expect(setModels).toEqual(["claude-haiku-4-5"]);
      expect(values(response)).toMatchObject({ model: "claude-haiku-4-5", mode: "plan" });
      expect(values(response).effort).not.toBe("high");
      expect(response.modes?.currentModeId).toBe("plan");
      expect(response.configOptions).toEqual(agent.sessions[response.sessionId]!.configOptions);
      expect(updates.filter((u) => u.sessionId === response.sessionId)).toEqual([]);
      // A restart of the query restores the session's choices, not the request's.
      expect(agent.sessions[response.sessionId]!.creationParams).not.toHaveProperty(
        "configOptions",
      );
    });

    it.each([
      ["an unknown configId", { configId: "nope", value: "x" }],
      ["a boolean for a select", { configId: "model", type: "boolean" as const, value: true }],
      ["a model Claude Code does not know", { configId: "model", value: "gpt-4" }],
    ])("skips an entry with %s and sets the entries after it", async (_name, entry) => {
      const plain = await agent.newSession({ cwd, mcpServers: [] });
      // An id the option does not list goes to Claude Code, which refuses an unknown one.
      setModelImpl = async (model) => {
        throw setModelRefusal(`Model '${model}' not found`, "not_found");
      };

      const response = await agent.newSession({
        cwd,
        mcpServers: [],
        configOptions: [entry, { configId: "mode", value: "plan" }],
      });

      expect(values(response)).toEqual({ ...values(plain), mode: "plan" });
    });

    it("skips an entry that Claude Code refuses", async () => {
      setModelImpl = async () => {
        throw new Error("model refused");
      };
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await agent.newSession({
        cwd,
        mcpServers: [],
        configOptions: [
          { configId: "model", value: "claude-haiku-4-5" },
          { configId: "mode", value: "plan" },
        ],
      });

      expect(values(response)).toMatchObject({ model: "claude-sonnet-4-6", mode: "plan" });
      expect(errors).toHaveBeenCalledWith(
        "Could not set the initial value of config option model:",
        expect.any(Error),
      );
      errors.mockRestore();
    });

    it.each(["newSession", "loadSession", "resumeSession", "unstable_forkSession"] as const)(
      "%s rejects two entries of one configId before it starts a query",
      async (method) => {
        await expect(
          agent[method]({
            sessionId: "7f1c5b0e-3c53-4c0c-9d0a-0d6c1f0a2b11",
            cwd,
            mcpServers: [],
            configOptions: [
              { configId: "mode", value: "plan" },
              { configId: "mode", value: "default" },
            ],
          }),
        ).rejects.toMatchObject({
          code: RequestError.invalidParams().code,
          data: { configId: "mode" },
        });
        expect(capturedOptions).toBeUndefined();
        // A fork copies no transcript either.
        expect(forkSession).not.toHaveBeenCalled();
      },
    );

    it.each(["loadSession", "resumeSession"] as const)(
      "%s sets the request's configOptions on the session, a held one too",
      async (method) => {
        const sessionId = "7f1c5b0e-3c53-4c0c-9d0a-0d6c1f0a2b11";
        const started = await agent[method]({
          sessionId,
          cwd,
          mcpServers: [],
          configOptions: [{ configId: "mode", value: "plan" }],
        });
        expect(values(started).mode).toBe("plan");
        expect(started.modes?.currentModeId).toBe("plan");

        const held = await agent[method]({
          sessionId,
          cwd,
          mcpServers: [],
          configOptions: [{ configId: "model", value: "claude-haiku-4-5" }],
        });
        expect(values(held)).toMatchObject({ mode: "plan", model: "claude-haiku-4-5" });
        expect(updates.map((u) => u.update.sessionUpdate)).not.toContain("current_mode_update");
        expect(updates.map((u) => u.update.sessionUpdate)).not.toContain("config_option_update");
      },
    );

    describe("model reasoning efforts", () => {
      const AIR_CLIENT = {
        _meta: { jetbrains: { air: { version: 1, capabilities: [] } } },
      } as ClientCapabilities;
      const efforts = (values: string[], recommended: string) => ({
        jetbrains: { air: { version: 1, reasoningEfforts: { values, recommended } } },
      });
      const entryMetas = (response: { configOptions?: SessionConfigOption[] | null }) => {
        const model = response.configOptions?.find((option) => option.id === "model");
        return Object.fromEntries(
          (model?.type === "select" ? model.options : []).flatMap((entry) =>
            "value" in entry ? [[entry.value, entry._meta]] : [],
          ),
        );
      };
      const expected = {
        "claude-sonnet-4-6": efforts(["low", "medium", "high"], "medium"),
        "claude-haiku-4-5": efforts(["low", "medium"], "medium"),
      };

      it("names each model's efforts in every answer to an AIR client, without a capability", async () => {
        await agent.initialize({ protocolVersion: 1, clientCapabilities: AIR_CLIENT });
        const created = await agent.newSession({ cwd, mcpServers: [] });
        expect(entryMetas(created)).toEqual(expected);

        const set = await agent.setSessionConfigOption({
          sessionId: created.sessionId,
          configId: "model",
          value: "claude-haiku-4-5",
        });
        expect(entryMetas(set)).toEqual(expected);
        const effort = await agent.setSessionConfigOption({
          sessionId: created.sessionId,
          configId: "effort",
          value: "low",
        });
        expect(entryMetas(effort)).toEqual(expected);

        const sessionId = "7f1c5b0e-3c53-4c0c-9d0a-0d6c1f0a2b11";
        expect(entryMetas(await agent.loadSession({ sessionId, cwd, mcpServers: [] }))).toEqual(
          expected,
        );
        expect(
          entryMetas(await agent.resumeSession({ sessionId: "resumed", cwd, mcpServers: [] })),
        ).toEqual(expected);
        expect(
          entryMetas(await agent.unstable_forkSession({ sessionId, cwd, mcpServers: [] })),
        ).toEqual(expected);
        // The fork's command list goes out after the response. Wait for it, so
        // that it does not reach the updates of the next test.
        await vi.waitFor(() =>
          expect(
            updates.some(
              (u) =>
                u.sessionId === FORK_ID && u.update.sessionUpdate === "available_commands_update",
            ),
          ).toBe(true),
        );
      });

      it("names no efforts to a client that is not AIR", async () => {
        await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
        const created = await agent.newSession({ cwd, mcpServers: [] });
        expect(entryMetas(created)).toEqual({
          "claude-sonnet-4-6": undefined,
          "claude-haiku-4-5": undefined,
        });
      });
    });

    it("sets the configOptions of a session/fork on the fork, without an update", async () => {
      const response = await agent.unstable_forkSession({
        sessionId: "7f1c5b0e-3c53-4c0c-9d0a-0d6c1f0a2b11",
        cwd,
        mcpServers: [],
        configOptions: [
          { configId: "model", value: "claude-haiku-4-5" },
          { configId: "mode", value: "plan" },
        ],
      });

      expect(response.sessionId).toBe(FORK_ID);
      expect(capturedOptions).toMatchObject({ resume: FORK_ID });
      expect(values(response)).toMatchObject({ model: "claude-haiku-4-5", mode: "plan" });
      expect(response.modes?.currentModeId).toBe("plan");
      expect(updates.filter((u) => u.sessionId === FORK_ID)).toEqual([]);
    });

    it("leaves the warning of an Auto mode fallback for the first prompt", async () => {
      const response = await agent.newSession({
        cwd,
        mcpServers: [],
        configOptions: [
          { configId: "mode", value: "auto" },
          // Haiku cannot serve Auto.
          { configId: "model", value: "claude-haiku-4-5" },
        ],
      });

      expect(values(response)).toMatchObject({ mode: "acceptEdits", model: "claude-haiku-4-5" });
      expect(updates.filter((u) => u.sessionId === response.sessionId)).toEqual([]);
      expect(agent.sessions[response.sessionId]!.autoModeFallbackWarningPending).toBe(true);
    });
  });

  describe("cwd validation", () => {
    it("rejects a relative cwd with invalidParams", async () => {
      await expect(
        agent.newSession({ cwd: "relative/path", mcpServers: [] }),
      ).rejects.toMatchObject({ code: RequestError.invalidParams().code });
    });

    it("rejects a non-existent cwd with invalidParams", async () => {
      const missing = path.join(os.tmpdir(), "claude-acp-does-not-exist-xyz");
      await expect(agent.newSession({ cwd: missing, mcpServers: [] })).rejects.toMatchObject({
        code: RequestError.invalidParams().code,
      });
    });

    it("rejects a cwd that points at a file with invalidParams", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-acp-cwd-is-a-file-"));
      const file = path.join(dir, "not-a-directory.txt");
      fs.writeFileSync(file, "not a directory");
      try {
        await expect(agent.newSession({ cwd: file, mcpServers: [] })).rejects.toMatchObject({
          code: RequestError.invalidParams().code,
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("accepts an existing absolute directory", async () => {
      await expect(agent.newSession({ cwd: process.cwd(), mcpServers: [] })).resolves.toBeDefined();
    });
  });

  describe("startup failures", () => {
    it("asks Claude Code to report why it could not start", async () => {
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(capturedOptions?.env?.CLAUDE_CODE_STARTUP_FAILURE_RESULTS).toBe("1");
    });

    it.each([
      ["proxy_invalid", RequestError.internalError().code, "Internal error"],
      ["gateway_signin_required", RequestError.authRequired().code, "Authentication required"],
      ["org_pin_mismatch", RequestError.authRequired().code, "Authentication required"],
      ["org_config_refused", RequestError.authRequired().code, "Authentication required"],
      ["cwd_unavailable", RequestError.invalidParams().code, "Invalid params"],
    ])("rejects with %s as code %i", async (reason, code, prefix) => {
      initError = startupFailure(reason, "Fix the setting and restart Claude Code.");
      await expect(agent.newSession({ cwd: process.cwd(), mcpServers: [] })).rejects.toMatchObject({
        code,
        message: `${prefix}: Fix the setting and restart Claude Code.`,
        data: { startupFailureReason: reason },
      });
      expect(closeSpy).toHaveBeenCalled();
    });

    it.each([
      ["session/new", () => agent.newSession({ cwd: process.cwd(), mcpServers: [] })],
      ["session/options", () => agent.sessionOptions({ cwd: process.cwd() })],
    ])("refuses %s when Claude Code skipped a settings file", async (_method, request) => {
      settingsErrors = [
        { file: "/home/u/.claude/settings.json", path: "", message: "Invalid or malformed JSON" },
      ];
      await expect(request()).rejects.toMatchObject({
        code: RequestError.internalError().code,
        message:
          "Internal error: Claude Code skipped the invalid settings file /home/u/.claude/settings.json " +
          "(Invalid or malformed JSON), so its permission rules, sandbox settings and hooks would not apply. " +
          "Fix the file and start the session again.",
        data: { settingsErrors },
      });
      expect(closeSpy).toHaveBeenCalledOnce();
      expect(Object.keys(agent.sessions)).toEqual([]);
    });

    it("starts a session without the MCP servers that Claude Code refuses", async () => {
      mcpServersRefusal = sideloadRefusal();

      const { sessionId } = await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [{ name: "files", command: "/bin/files", args: [], env: [] }],
        _meta: {
          claudeCode: {
            options: {
              mcpServers: { linear: { type: "http", url: "https://mcp.linear.app/mcp" } },
            },
          },
        },
      });

      // The refused query is closed, and the session runs on the second one.
      expect(closeSpy).toHaveBeenCalledOnce();
      expect(capturedOptions!.mcpServers).toEqual({});
      expect(agent.sessions[sessionId]!.unservedMcpServers).toEqual(
        ["files", "linear"].map((name) => ({
          name,
          status: "failed",
          error: expect.stringContaining("disableSideloadFlags"),
        })),
      );
    });

    it("fails a session that Claude Code still refuses without its MCP servers", async () => {
      // As for a client's plugins.
      initError = startupFailure("sideload_flags_disabled", "--plugin-dir is disabled.");

      await expect(
        agent.newSession({
          cwd: process.cwd(),
          mcpServers: [{ name: "files", command: "/bin/files", args: [], env: [] }],
        }),
      ).rejects.toMatchObject({
        message: "Internal error: --plugin-dir is disabled.",
        data: { startupFailureReason: "sideload_flags_disabled" },
      });
      expect(closeSpy).toHaveBeenCalledTimes(2);
      expect(capturedOptions!.mcpServers).toEqual({});
    });

    it("passes on an exit error that names no reason", async () => {
      initError = new Error("Claude Code process exited with code 1. stderr: boom");
      await expect(agent.newSession({ cwd: process.cwd(), mcpServers: [] })).rejects.toBe(
        initError,
      );
    });

    it("names CLAUDE_CODE_EXECUTABLE when its Claude Code is too old for stdin", async () => {
      vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "/opt/claude");
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      // What Claude Code 2.1.326 exits with.
      initError = new Error(
        "Claude Code process exited with code 1. stderr: error: unknown option '--initialize-fields=settings'",
      );
      await expect(agent.newSession({ cwd: process.cwd(), mcpServers: [] })).rejects.toMatchObject({
        code: RequestError.internalError().code,
        message: expect.stringContaining(
          "The Claude Code that CLAUDE_CODE_EXECUTABLE names (/opt/claude) is too old",
        ),
        data: { details: initError.message },
      });
    });

    it("reports an unsupported Windows CLI before opening settings watchers", async () => {
      vi.stubGlobal("process", { ...process, platform: "win32" });
      vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "custom.bat");
      const { SettingsManager } = await import("../../settings.js");
      const initialized = vi.spyOn(SettingsManager.prototype, "initialize");
      onTestFinished(() => {
        initialized.mockRestore();
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
      });

      await expect(agent.newSession({ cwd: process.cwd(), mcpServers: [] })).rejects.toMatchObject({
        code: RequestError.internalError().code,
        message: expect.stringContaining("custom.bat"),
      });
      expect(initialized).not.toHaveBeenCalled();
    });

    it("disposes the settings of a session whose options the SDK refuses", async () => {
      // What SDK 0.3.328 throws from `query()` for a hook matcher without `hooks`.
      optionsRefusal = new Error(
        "The session was not started, because the hooks option can't be sent to Claude Code: " +
          "hooks.PreToolUse[0].hooks must be an array of callbacks. Fix that value and try again.",
      );
      // The module that the agent of this test loaded (see `beforeEach`).
      const { SettingsManager } = await import("../../settings.js");
      const initialized = vi.spyOn(SettingsManager.prototype, "initialize");
      const disposed = vi.spyOn(SettingsManager.prototype, "dispose");

      await expect(agent.newSession({ cwd: process.cwd(), mcpServers: [] })).rejects.toBe(
        optionsRefusal,
      );

      expect(initialized).toHaveBeenCalled();
      expect(disposed).toHaveBeenCalledTimes(initialized.mock.calls.length);
      initialized.mockRestore();
      disposed.mockRestore();
    });
  });

  describe("elicitation", () => {
    it("keeps AskUserQuestion disabled and omits callbacks without elicitation capability", async () => {
      await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.disallowedTools).toContain("AskUserQuestion");
      expect(capturedOptions!.onElicitation).toBeUndefined();
    });

    it("enables AskUserQuestion and wires the elicitation callback when form is supported", async () => {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
      });
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.disallowedTools).not.toContain("AskUserQuestion");
      expect(typeof capturedOptions!.onElicitation).toBe("function");
    });

    it("wires callbacks for url-only elicitation but keeps AskUserQuestion disabled", async () => {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { elicitation: { url: {} } },
      });
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.disallowedTools).toContain("AskUserQuestion");
      expect(typeof capturedOptions!.onElicitation).toBe("function");
    });

    it.each([
      ["needs authentication", ["needs-auth"]],
      // Claude Code still connects it when a warm `session/new` returns.
      ["is still connecting", ["pending", "needs-auth"]],
    ])(
      "starts MCP OAuth as an ACP URL elicitation for a server that %s and completes it after reconnect",
      async (_, before) => {
        let statusCall = 0;
        mcpServerStatusResult = async () => [
          { name: "linear", status: before[statusCall++] ?? "connected" },
        ];
        const authenticate = vi.fn(async () => ({
          authUrl: "https://example.com/oauth/authorize",
          requiresUserAction: true,
          callbackExpected: true,
        }));
        mcpAuthenticateImpl = authenticate;
        const createElicitation = vi.fn(async (_request: CreateElicitationRequest) => ({
          action: "accept" as const,
        }));
        const completeElicitation = vi.fn(async () => {});
        Object.assign((agent as unknown as { client: object }).client, {
          createElicitation,
          completeElicitation,
        });

        await agent.initialize({
          protocolVersion: 1,
          clientCapabilities: { elicitation: { url: {} } },
        });
        const { sessionId } = await agent.newSession({
          cwd: process.cwd(),
          mcpServers: [
            { name: "linear", type: "http", url: "https://mcp.linear.app/mcp", headers: [] },
          ],
        });
        // A `pending` read waits one status poll (1 s) before it reads again.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        onTestFinished(() => {
          vi.useRealTimers();
        });
        await vi.waitFor(() => expect(statusCall).toBeGreaterThan(0));
        await vi.advanceTimersByTimeAsync(1_000);

        await vi.waitFor(() => expect(completeElicitation).toHaveBeenCalledOnce());

        expect(authenticate).toHaveBeenCalledWith("linear");
        expect(createElicitation).toHaveBeenCalledOnce();
        const request = createElicitation.mock.calls[0]![0];
        expect(request.mode).toBe("url");
        if (request.mode !== "url") throw new Error("Expected a URL elicitation");
        expect(request).toMatchObject({
          mode: "url",
          sessionId,
          message: "Authenticate with MCP server linear",
          url: "https://example.com/oauth/authorize",
          elicitationId: expect.stringMatching(/^mcp-oauth-/),
        });
        expect(completeElicitation).toHaveBeenCalledWith({
          elicitationId: request.elicitationId,
        });
      },
    );

    it("still merges user-provided disallowedTools when AskUserQuestion is enabled", async () => {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
      });
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { claudeCode: { options: { disallowedTools: ["WebSearch"] } } },
      });

      expect(capturedOptions!.disallowedTools).toContain("WebSearch");
      expect(capturedOptions!.disallowedTools).not.toContain("AskUserQuestion");
    });
  });

  describe("session/close right after session/new", () => {
    it("answers at once and closes the query", async () => {
      const { sessionId } = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      await agent.closeSession({ sessionId });

      expect(closeSpy).toHaveBeenCalledOnce();
      expect((agent as unknown as { sessions: Record<string, unknown> }).sessions[sessionId]).toBe(
        undefined,
      );
    });

    it("does not wait for an interrupt queued behind the background getContextUsage", async () => {
      // SDK control requests are serialized. On a fresh session the background
      // getContextUsage is still in flight, so a real CLI answers an interrupt
      // only after it, which took ~3s and timed out the client's close.
      contextUsageResult = () => new Promise<never>(() => {});
      interruptImpl = () => new Promise<never>(() => {});
      const { sessionId } = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      const closed = await Promise.race([
        agent.closeSession({ sessionId }).then(() => "closed"),
        new Promise((resolve) => setTimeout(() => resolve("timed out"), 500)),
      ]);

      expect(closed).toBe("closed");
      expect(closeSpy).toHaveBeenCalledOnce();
    });
  });

  describe("requests of one session that overlap", () => {
    const params = { sessionId: "lifecycle-probe", cwd: process.cwd(), mcpServers: [] };

    it.each(["loadSession", "resumeSession"] as const)(
      "starts one Claude Code process for two %s calls in the same tick",
      async (open) => {
        await Promise.all([agent[open](params), agent[open](params)]);

        expect(queryStarts).toBe(1);
      },
    );

    it.each(["closeSession", "deleteSession"] as const)(
      "%s ends the session that a running load starts",
      async (end) => {
        const loading = agent.loadSession(params);

        await Promise.all([loading, agent[end]({ sessionId: params.sessionId })]);

        expect(closeSpy).toHaveBeenCalledOnce();
        expect((agent as unknown as { sessions: object }).sessions).toEqual({});
      },
    );

    it("reuses a live session that a session/new resumes", async () => {
      const cwd = process.cwd();
      const { sessionId } = await agent.newSession({ cwd, mcpServers: [] });

      await agent.newSession({
        cwd,
        mcpServers: [],
        _meta: { claudeCode: { options: { resume: sessionId } } },
      });

      expect(queryStarts).toBe(1);
    });
  });

  it("closes the query of a session start that ends after dispose, and registers no session", async () => {
    const starting = agent.newSession({ cwd: process.cwd(), mcpServers: [] });

    await agent.dispose();

    await expect(starting).rejects.toThrow("session has ended");
    expect(closeSpy).toHaveBeenCalledOnce();
    expect((agent as unknown as { sessions: object }).sessions).toEqual({});
  });

  describe("Remote Control at session start", () => {
    it("starts after the session/new response when Claude Code asks for it", async () => {
      remoteControlAutoEnable = true;
      const enableRemoteControl = vi.fn(async () => ({
        session_url: "https://claude.ai/code/session_123",
      }));
      enableRemoteControlImpl = enableRemoteControl;

      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      const startedAtResponse = enableRemoteControl.mock.calls.length;
      await vi.waitFor(() => expect(enableRemoteControl).toHaveBeenCalled());

      expect(startedAtResponse).toBe(0);
      expect(enableRemoteControl).toHaveBeenCalledExactlyOnceWith(true);
    });

    it("starts again on the new query of a provider switch, and not at a later resume", async () => {
      remoteControlAutoEnable = true;
      const enableRemoteControl = vi.fn(async () => ({
        session_url: "https://claude.ai/code/session_123",
      }));
      enableRemoteControlImpl = enableRemoteControl;
      const sessionUpdate = vi.spyOn(agent.client, "sessionUpdate");
      const notices = () =>
        sessionUpdate.mock.calls.filter(([{ update }]) =>
          JSON.stringify(update).includes("Remote Control connected"),
        );
      const params = { cwd: process.cwd(), mcpServers: [] };
      const { sessionId } = await agent.newSession(params);
      await vi.waitFor(() => expect(notices()).toHaveLength(1));

      // Closing the old query ends its Remote Control.
      await agent.unstable_setProvider({
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gw.example",
        headers: {},
      });
      await vi.waitFor(() => expect(notices()).toHaveLength(2));
      await agent.resumeSession({ sessionId, ...params });
      // Past the timer of the resume's setup response, which runs the connect.
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(enableRemoteControl).toHaveBeenCalledTimes(2);
      expect(enableRemoteControl).toHaveBeenLastCalledWith(true);
      expect(notices()).toHaveLength(2);
    });

    it.each<[string, (agent: ClaudeAcpAgentType, sessionId: string) => Promise<unknown>]>([
      [
        "a provider switch",
        (agent) =>
          agent.unstable_setProvider({
            providerId: "main",
            apiType: "anthropic",
            baseUrl: "https://gw.example",
            headers: {},
          }),
      ],
      [
        "a resume that changes its options",
        (agent, sessionId) =>
          agent.resumeSession({
            sessionId,
            cwd: process.cwd(),
            mcpServers: [],
            _meta: { claudeCode: { options: { maxTurns: 10 } } },
          }),
      ],
    ])(
      "keeps Remote Control off on the new query of %s after /remote-control off",
      async (_case, restart) => {
        remoteControlAutoEnable = true;
        const enableRemoteControl = vi.fn(async () => ({
          session_url: "https://claude.ai/code/session_123",
        }));
        enableRemoteControlImpl = enableRemoteControl;
        const { sessionId } = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
        await vi.waitFor(() => expect(enableRemoteControl).toHaveBeenCalledOnce());
        await agent.prompt({ sessionId, prompt: [{ type: "text", text: "/remote-control off" }] });
        const optionsBefore = capturedOptions;

        await restart(agent, sessionId);
        // Past the timer of a setup response, which connects a new query.
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(capturedOptions).not.toBe(optionsBefore);
        expect(enableRemoteControl.mock.calls).toEqual([[true], [false]]);
      },
    );

    it("keeps Remote Control off on the new query of a provider switch while /remote-control off is still out", async () => {
      remoteControlAutoEnable = true;
      let turnOff!: () => void;
      const enableRemoteControl = vi.fn(async (enabled: boolean) => {
        // The off request is still out when the provider switch restarts the query.
        if (!enabled) await new Promise<void>((resolve) => (turnOff = resolve));
        return { session_url: "https://claude.ai/code/session_123" };
      });
      enableRemoteControlImpl = enableRemoteControl;
      const { sessionId } = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      await vi.waitFor(() => expect(enableRemoteControl).toHaveBeenCalledOnce());
      const off = agent.prompt({
        sessionId,
        prompt: [{ type: "text", text: "/remote-control off" }],
      });
      await vi.waitFor(() => expect(enableRemoteControl).toHaveBeenCalledTimes(2));
      const optionsBefore = capturedOptions;

      await agent.unstable_setProvider({
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gw.example",
        headers: {},
      });
      turnOff();
      await off;
      // Past the timers of the restart's setup work.
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(capturedOptions).not.toBe(optionsBefore);
      expect(enableRemoteControl.mock.calls).toEqual([[true], [false]]);
    });
  });

  describe("context window seeding", () => {
    function sessionFor(sessionId: string) {
      return (agent as unknown as { sessions: Record<string, any> }).sessions[sessionId];
    }

    it("does not wait for getContextUsage during session creation", async () => {
      // SDK control requests are serialized and getContextUsage used to stall
      // until the first prompt turn, so session/new only kicks it off —
      // awaiting it inline is what regressed session/new latency in 0.59.0.
      const ctxSpy = vi.fn(() => new Promise<never>(() => {}));
      contextUsageResult = ctxSpy;

      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(ctxSpy).toHaveBeenCalledOnce();
      expect(sessionFor(response.sessionId).contextWindowSize).toBe(1_000_000);
      expect(sessionFor(response.sessionId).contextWindowAuthoritative).toBe(false);
    });

    it("replaces the default window with the one getContextUsage reports, in the background", async () => {
      contextUsageResult = async () => ({ rawMaxTokens: 967000 });

      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      await vi.waitFor(() => expect(sessionFor(response.sessionId).contextWindowSize).toBe(967000));
      expect(sessionFor(response.sessionId).contextWindowAuthoritative).toBe(true);
    });

    it("asks for the summary context usage so the CLI sends no count_tokens requests", async () => {
      // The default `full` detail counts each context category with its own
      // messages/count_tokens request — a burst that hit rate limits on every
      // model switch — while only `rawMaxTokens` is needed here.
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      await vi.waitFor(() => expect(contextUsageCalls).toEqual([{ detail: "summary" }]));
    });

    it("sends the usage after a load and after a resume, not for a new session or in an open turn", async () => {
      contextUsageResult = async () => ({ totalTokens: 75_000, rawMaxTokens: 967_000 });
      const sessionUpdate = vi.spyOn(agent.client, "sessionUpdate");
      const usageUpdates = () =>
        sessionUpdate.mock.calls
          .map(([{ update }]) => update)
          .filter((update) => update.sessionUpdate === "usage_update");
      const usage = { sessionUpdate: "usage_update", used: 75_000, size: 967_000 };
      const params = { sessionId: "usage-probe", cwd: process.cwd(), mcpServers: [] };

      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      await agent.loadSession(params);
      expect(usageUpdates()).toEqual([]);
      await vi.waitFor(() => expect(usageUpdates()).toEqual([usage]));

      // The session is live now, and its window is known.
      await agent.resumeSession(params);
      await vi.waitFor(() => expect(usageUpdates()).toEqual([usage, usage]));

      await agent.resumeSession(params);
      sessionFor(params.sessionId).turnQueue = [{ settled: false }];
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(usageUpdates()).toEqual([usage, usage]);
    });

    it("keeps the default window when getContextUsage reports a non-positive size", async () => {
      const ctxSpy = vi.fn(async () => ({ rawMaxTokens: 0 }));
      contextUsageResult = ctxSpy;

      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      await vi.waitFor(() => expect(ctxSpy).toHaveBeenCalled());
      await new Promise((resolve) => setImmediate(resolve));

      expect(sessionFor(response.sessionId).contextWindowSize).toBe(1_000_000);
      expect(sessionFor(response.sessionId).contextWindowAuthoritative).toBe(false);
    });

    it("session/load restores the transcript model without waiting for getContextUsage", async () => {
      // getContextUsage is a live CLI control request. On a real, large resumed
      // session it can take tens of seconds before returning, so it must stay
      // off the load critical path. Claude restores from this same last
      // assistant model field, which is available through a local transcript
      // read in milliseconds.
      const ctxSpy = vi.fn(() => new Promise<never>(() => {}));
      contextUsageResult = ctxSpy;
      initModels = [
        {
          value: "default",
          displayName: "Default",
          description: "Default model",
          resolvedModel: "claude-sonnet-4-6",
        },
        {
          value: "haiku",
          displayName: "Haiku",
          description: "Fast",
          resolvedModel: "claude-haiku-4-5",
        },
      ];
      sessionMessages = [
        {
          type: "assistant",
          uuid: "assistant-uuid",
          session_id: "resumed-model-probe",
          parent_tool_use_id: null,
          parent_agent_id: null,
          message: { model: "claude-haiku-4-5", role: "assistant", content: [] },
        },
      ];

      const response = await agent.loadSession({
        sessionId: "resumed-model-probe",
        cwd: process.cwd(),
        mcpServers: [],
      });

      expect(response.configOptions?.find((option) => option.id === "model")?.currentValue).toBe(
        "haiku",
      );
      // Kicked off in the background, never awaited: it never answers here.
      expect(sessionFor("resumed-model-probe").contextWindowAuthoritative).toBe(false);
      expect(getSessionMessages).toHaveBeenCalledTimes(1);
      expect(getSessionMessages).toHaveBeenCalledWith("resumed-model-probe");
    });

    it("resume remains best-effort when the transcript hint cannot be read", async () => {
      sessionMessagesResult = async () => {
        throw new Error("unreadable transcript");
      };

      await expect(
        agent.resumeSession({
          sessionId: "unreadable-resume-probe",
          cwd: process.cwd(),
          mcpServers: [],
        }),
      ).resolves.toMatchObject({ sessionId: "unreadable-resume-probe" });
    });

    it("restores the transcript model for direct session/new resume metadata", async () => {
      initModels = [
        {
          value: "default",
          displayName: "Default",
          description: "Default model",
          resolvedModel: "claude-sonnet-4-6",
        },
        {
          value: "haiku",
          displayName: "Haiku",
          description: "Fast",
          resolvedModel: "claude-haiku-4-5",
        },
      ];
      sessionMessages = [
        {
          type: "assistant",
          uuid: "assistant-uuid",
          session_id: "direct-resume-probe",
          parent_tool_use_id: null,
          parent_agent_id: null,
          message: { model: "claude-haiku-4-5", role: "assistant", content: [] },
        },
      ];

      const response = await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { claudeCode: { options: { resume: "direct-resume-probe" } } },
      });

      expect(response.sessionId).toBe("direct-resume-probe");
      expect(response.configOptions?.find((option) => option.id === "model")?.currentValue).toBe(
        "haiku",
      );
      expect(getSessionMessages).toHaveBeenCalledOnce();
      expect(getSessionMessages).toHaveBeenCalledWith("direct-resume-probe");
    });

    it("scopes providerCacheKey by per-session env routing", async () => {
      // The context-window cache key must distinguish backends exactly as the
      // CLI will see them: a session routed to a proxy via _meta env shares a
      // model id spelling with default-routed sessions but not a context lane,
      // so it must land in its own cache bucket (and two default-routed
      // sessions must share one).
      const r1 = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      const r2 = await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: {
          claudeCode: {
            options: { env: { ANTHROPIC_BASE_URL: "https://window-probe-proxy.example" } },
          },
        },
      });
      const r3 = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(sessionFor(r2.sessionId).providerCacheKey).not.toBe(
        sessionFor(r1.sessionId).providerCacheKey,
      );
      expect(sessionFor(r3.sessionId).providerCacheKey).toBe(
        sessionFor(r1.sessionId).providerCacheKey,
      );
    });

    it("scopes providerCacheKey by provider headers: same endpoint, different headers → different buckets", async () => {
      // Two providers/set configs sharing apiType+baseUrl but differing in
      // headers (e.g. an `anthropic-beta: context-1m-…` routing header) can
      // serve different context lanes for the same model id, so they must not
      // share a window-cache bucket.
      await agent.unstable_setProvider({
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gw.example",
        headers: {},
      });
      const plain = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      const plainProviderCacheKey = sessionFor(plain.sessionId).providerCacheKey;

      await agent.unstable_setProvider({
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gw.example",
        headers: { "anthropic-beta": "context-1m-2025-08-07" },
      });
      const beta = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(sessionFor(beta.sessionId).providerCacheKey).not.toBe(plainProviderCacheKey);
    });
  });

  describe("refusal fallback dialog", () => {
    it("declares the dialog kind and callback when the client supports form elicitation", async () => {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
      });
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.supportedDialogKinds).toEqual(["refusal_fallback_prompt"]);
      expect(typeof capturedOptions!.onUserDialog).toBe("function");
    });

    it("omits the dialog wiring without form elicitation support (url-only included)", async () => {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { elicitation: { url: {} } },
      });
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      // The CLI fails closed on the undeclared kind, so the flow degrades to
      // the classic refusal error instead of parking a dialog we can't render.
      expect(capturedOptions!.supportedDialogKinds).toBeUndefined();
      expect(capturedOptions!.onUserDialog).toBeUndefined();
    });

    /** Wire the session up with form support and return the captured dialog
     *  callback plus a mock the test can point the elicitation response at. */
    async function setupDialog() {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
      });
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      const createElicitation = vi.fn();
      (agent as unknown as { client: { createElicitation: unknown } }).client.createElicitation =
        createElicitation;
      return { onUserDialog: capturedOptions!.onUserDialog!, createElicitation };
    }

    const signal = () => ({ signal: new AbortController().signal, requestId: "1" });

    it("renders the prompt as a form elicitation and maps the retry choice", async () => {
      const { onUserDialog, createElicitation } = await setupDialog();
      createElicitation.mockResolvedValue({
        action: "accept",
        content: { choice: "retry_fallback" },
      });

      const result = await onUserDialog(
        {
          dialogKind: "refusal_fallback_prompt",
          payload: {
            originalModel: "claude-fable-5",
            fallbackModel: "claude-opus-4-8",
            apiRefusalCategory: "cyber",
          },
        },
        signal(),
      );

      expect(result).toEqual({ behavior: "completed", result: "retry_fallback" });
      const request = createElicitation.mock.calls[0][0];
      expect(request.mode).toBe("form");
      expect(request.message).toContain("claude-fable-5");
      expect(request.message).toContain("claude-opus-4-8");
    });

    it("completes with cancelled when the user keeps the refusal", async () => {
      const { onUserDialog, createElicitation } = await setupDialog();
      createElicitation.mockResolvedValue({ action: "cancel" });

      const result = await onUserDialog(
        {
          dialogKind: "refusal_fallback_prompt",
          payload: { originalModel: "a", fallbackModel: "b" },
        },
        signal(),
      );

      expect(result).toEqual({ behavior: "completed", result: "cancelled" });
    });

    it("cancels unrecognized dialog kinds without presenting anything", async () => {
      const { onUserDialog, createElicitation } = await setupDialog();

      const result = await onUserDialog(
        { dialogKind: "some_future_dialog", payload: {} },
        signal(),
      );

      expect(result).toEqual({ behavior: "cancelled" });
      expect(createElicitation).not.toHaveBeenCalled();
    });

    it("cancels on a malformed payload without presenting anything", async () => {
      const { onUserDialog, createElicitation } = await setupDialog();
      // The malformed payload is deliberate — capture the agent's warning
      // instead of letting it hit the console.
      const errorSpy = vi.fn();
      (agent as any).logger = { log: () => {}, error: errorSpy };

      const result = await onUserDialog(
        { dialogKind: "refusal_fallback_prompt", payload: { fallbackModel: 42 } },
        signal(),
      );

      expect(result).toEqual({ behavior: "cancelled" });
      expect(createElicitation).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("unexpected shape"));
    });

    it("cancels when the elicitation request fails", async () => {
      const { onUserDialog, createElicitation } = await setupDialog();
      createElicitation.mockRejectedValue(new Error("client exploded"));
      // The client failure is deliberate — capture the agent's warning
      // instead of letting it hit the console.
      const errorSpy = vi.fn();
      (agent as any).logger = { log: () => {}, error: errorSpy };

      const result = await onUserDialog(
        {
          dialogKind: "refusal_fallback_prompt",
          payload: { originalModel: "a", fallbackModel: "b" },
        },
        signal(),
      );

      expect(result).toEqual({ behavior: "cancelled" });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("client exploded"));
    });
  });

  describe("model switches and PreModelSwitch hooks", () => {
    const TWO_MODELS = [
      {
        value: "claude-sonnet-4-6",
        displayName: "Claude Sonnet",
        description: "Fast",
        supportsAutoMode: true,
      },
      {
        value: "claude-opus-4-8",
        displayName: "Claude Opus",
        description: "Capable",
        supportsAutoMode: true,
      },
    ];

    let originalAnthropicModel: string | undefined;
    let originalClaudeConfigDir: string | undefined;
    let configDir: string;
    beforeEach(() => {
      originalAnthropicModel = process.env.ANTHROPIC_MODEL;
      delete process.env.ANTHROPIC_MODEL;
      // These tests assert which model a fresh session lands on with no
      // override in play, so both override tiers above the SDK's default have
      // to be neutralized: ANTHROPIC_MODEL and `model` from the user
      // settings tier. Without the second one, a developer whose own
      // ~/.claude/settings.json pins a model (e.g. "opus[1m]") sees the
      // session start on that model instead of models[0]. resolveSettings
      // reads the user tier from CLAUDE_CONFIG_DIR at call time, so pointing
      // it at an empty directory is enough.
      originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
      configDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-acp-model-config-"));
      process.env.CLAUDE_CONFIG_DIR = configDir;
    });
    afterEach(() => {
      if (originalAnthropicModel !== undefined) {
        process.env.ANTHROPIC_MODEL = originalAnthropicModel;
      } else {
        delete process.env.ANTHROPIC_MODEL;
      }
      if (originalClaudeConfigDir !== undefined) {
        process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
      } else {
        delete process.env.CLAUDE_CONFIG_DIR;
      }
      fs.rmSync(configDir, { recursive: true, force: true });
    });

    it("tolerates a PreModelSwitch hook vetoing the fresh-session model pin", async () => {
      // CLI 2.1.251+: a user-configured PreModelSwitch hook can deny (or
      // 'ask', which headless sessions refuse) the pin's setModel. Terminal
      // Claude Code never lets a hook veto its startup model, so the same
      // config must not fail session/new over ACP — the session stays on the
      // SDK's default, and we report that.
      initModels = TWO_MODELS;
      process.env.ANTHROPIC_MODEL = "opus";
      setModelImpl = () =>
        Promise.reject(new Error("Model switch blocked by a PreModelSwitch hook: pinned by IT"));

      const errorSpy = vi.fn();
      (agent as any).logger = { log: () => {}, error: errorSpy };
      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect((agent as any).sessions[response.sessionId].models.currentModelId).toBe(
        "claude-sonnet-4-6",
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("vetoed by a PreModelSwitch hook"),
        expect.anything(),
      );
    });

    it("still fails session/new loudly on a non-hook setModel failure", async () => {
      initModels = TWO_MODELS;
      process.env.ANTHROPIC_MODEL = "opus";
      setModelImpl = () => Promise.reject(new Error("transport exploded"));

      await expect(agent.newSession({ cwd: process.cwd(), mcpServers: [] })).rejects.toThrow(
        "transport exploded",
      );
    });

    it("routes the PostCompact hook's summary into the session's compaction lifecycle", async () => {
      // The retained summary only reaches the SDK stream framed as the
      // model-facing continuation prompt; the hook is the adapter's source for
      // the ACP compaction_update summary.
      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      const sessionId = response.sessionId;

      const matchers = capturedOptions!.hooks?.PostCompact;
      expect(matchers).toBeDefined();
      const callback = (matchers!.at(-1) as any).hooks[0];
      // The lifecycle belongs to the stream consumer, which the first prompt
      // starts; a compaction can only ever fire while it is running.
      (agent as any).ensureConsumer((agent as any).sessions[sessionId], sessionId);
      const lifecycle = (agent as any).sessions[sessionId].contextCompaction;
      expect(lifecycle).toBeDefined();
      const recordSummary = vi.spyOn(lifecycle, "recordSummary");

      const base = {
        hook_event_name: "PostCompact",
        session_id: sessionId,
        transcript_path: "",
        cwd: process.cwd(),
        trigger: "manual",
      };
      // A subagent's compaction is not the root session's entity.
      await callback(
        { ...base, agent_id: "agent-1", compact_summary: "<summary>child</summary>" },
        undefined,
        { signal: new AbortController().signal },
      );
      expect(recordSummary).not.toHaveBeenCalled();

      const out = await callback(
        { ...base, compact_summary: "<analysis>x</analysis><summary>Retained.</summary>" },
        undefined,
        { signal: new AbortController().signal },
      );
      expect(out).toEqual({ continue: true });
      expect(recordSummary).toHaveBeenCalledWith(
        "<analysis>x</analysis><summary>Retained.</summary>",
      );
    });

    it("syncs adapter model state when a PostModelSwitch hook reports an external switch", async () => {
      // A `/model <name>` command typed as a prompt switches the session's
      // model with no refusal-fallback frame; the registered PostModelSwitch
      // hook is what keeps the ACP picker truthful.
      initModels = TWO_MODELS;
      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      const sessionId = response.sessionId;

      const matchers = capturedOptions!.hooks?.PostModelSwitch;
      expect(matchers).toBeDefined();
      const callback = (matchers!.at(-1) as any).hooks[0];

      const hookInput = {
        hook_event_name: "PostModelSwitch",
        session_id: sessionId,
        transcript_path: "",
        cwd: process.cwd(),
        from_model: "claude-sonnet-4-6",
        to_model: "claude-opus-4-8",
        requested_model: "opus",
        source: "command",
        context_tokens: 0,
        prompt_cache_warm: false,
        cache_ttl: "5m",
        estimated_cache_write_usd: 0,
        pricing: "catalog",
      };
      const out = await callback(hookInput, undefined, {
        signal: new AbortController().signal,
      });
      expect(out).toEqual({ continue: true });

      // The sync is detached from the hook response (control requests are
      // serialized); wait for it to land.
      await vi.waitFor(() => {
        expect((agent as any).sessions[sessionId].models.currentModelId).toBe("claude-opus-4-8");
      });
    });

    it("ignores PostModelSwitch reports for the adapter's own setModel calls", async () => {
      initModels = TWO_MODELS;
      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      const sessionId = response.sessionId;
      const callback = (capturedOptions!.hooks!.PostModelSwitch!.at(-1) as any).hooks[0];

      await callback(
        {
          hook_event_name: "PostModelSwitch",
          session_id: sessionId,
          transcript_path: "",
          cwd: process.cwd(),
          from_model: "claude-sonnet-4-6",
          to_model: "claude-opus-4-8",
          requested_model: "opus",
          source: "sdk",
          context_tokens: 0,
          prompt_cache_warm: false,
          cache_ttl: "5m",
          estimated_cache_write_usd: 0,
          pricing: "catalog",
        },
        undefined,
        { signal: new AbortController().signal },
      );

      // Detached-sync window: give a stray sync the chance to land, then
      // assert nothing moved.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect((agent as any).sessions[sessionId].models.currentModelId).toBe("claude-sonnet-4-6");
    });
  });

  describe("loadSession history replay", () => {
    const userMessage = (uuid: string, text: string) => ({
      type: "user",
      uuid,
      session_id: "replay-probe",
      parent_tool_use_id: null,
      parent_agent_id: null,
      message: { role: "user", content: [{ type: "text", text }] },
    });

    function capturingAgent(updates: SessionNotification[]) {
      return new ClaudeAcpAgent({
        ...createMockClient(),
        sessionUpdate: async (notification: SessionNotification) => {
          updates.push(notification);
        },
      } as AcpClient);
    }

    it("replays the history while the CLI starts", async () => {
      let releaseInit!: () => void;
      initGate = new Promise((resolve) => (releaseInit = resolve));
      sessionMessages = [userMessage("u1", "first"), userMessage("u2", "second")];
      const updates: SessionNotification[] = [];
      const loading = capturingAgent(updates).loadSession({
        sessionId: "replay-probe",
        cwd: process.cwd(),
        mcpServers: [],
      });
      let loaded = false;
      void loading.then(() => (loaded = true));

      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect(loaded).toBe(false);
      expect(updates.map((update) => update.update.sessionUpdate)).toEqual([
        "user_message_chunk",
        "user_message_chunk",
      ]);

      releaseInit();
      await expect(loading).resolves.toMatchObject({ sessionId: "replay-probe" });
    });

    it("keeps the not-found error when the CLI finds no conversation", async () => {
      initError = new Error("No conversation found with session ID: replay-probe");
      const updates: SessionNotification[] = [];
      const loadAgent = capturingAgent(updates);

      await expect(
        loadAgent.loadSession({ sessionId: "replay-probe", cwd: process.cwd(), mcpServers: [] }),
      ).rejects.toMatchObject({ code: -32002, data: { sessionId: "replay-probe" } });
      expect(updates).toEqual([]);
      expect((loadAgent as any).sessions["replay-probe"]).toBeUndefined();
    });

    it("stops the replay when the CLI start fails", async () => {
      let failInit!: () => void;
      initGate = new Promise((resolve) => (failInit = resolve));
      initError = new Error("No conversation found with session ID: replay-probe");
      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => (releaseRead = resolve));
      sessionMessagesResult = async () => {
        await readGate;
        return [userMessage("u1", "first")];
      };
      const updates: SessionNotification[] = [];
      const loading = capturingAgent(updates).loadSession({
        sessionId: "replay-probe",
        cwd: process.cwd(),
        mcpServers: [],
      });
      const failed = expect(loading).rejects.toMatchObject({
        code: -32002,
        data: { sessionId: "replay-probe" },
      });

      failInit();
      // The failed start closes its query, and the load then stops the replay.
      await vi.waitFor(() => expect(closeSpy).toHaveBeenCalled());
      await new Promise((resolve) => setImmediate(resolve));
      releaseRead();
      await failed;
      expect(updates).toEqual([]);
    });

    it("sends no update after a load that fails while the replay runs", async () => {
      let failInit!: () => void;
      initGate = new Promise((resolve) => (failInit = resolve));
      initError = new Error("Claude Code process exited with code 1");
      sessionMessages = [
        userMessage("u1", "first"),
        userMessage("u2", "second"),
        userMessage("u3", "third"),
      ];
      const updates: SessionNotification[] = [];
      let releaseClient!: () => void;
      const clientGate = new Promise<void>((resolve) => (releaseClient = resolve));
      const loading = new ClaudeAcpAgent({
        ...createMockClient(),
        sessionUpdate: async (notification: SessionNotification) => {
          updates.push(notification);
          await clientGate;
        },
      } as AcpClient).loadSession({
        sessionId: "replay-probe",
        cwd: process.cwd(),
        mcpServers: [],
      });
      let updatesAtError: number | undefined;
      const failed = loading.then(
        () => expect.unreachable("the load must fail"),
        () => (updatesAtError = updates.length),
      );

      // The client still handles the first replayed update when the CLI start fails.
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      failInit();
      await vi.waitFor(() => expect(closeSpy).toHaveBeenCalled());
      releaseClient();
      await failed;
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

      expect(updatesAtError).toBeGreaterThan(0);
      expect(updates).toHaveLength(updatesAtError!);
    });

    it("rejects an invalid cwd before it sends an update", async () => {
      sessionMessages = [userMessage("u1", "first")];
      const updates: SessionNotification[] = [];

      await expect(
        capturingAgent(updates).loadSession({
          sessionId: "replay-probe",
          cwd: path.join(os.tmpdir(), "no-such-directory-for-replay-probe"),
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: RequestError.invalidParams().code });
      expect(updates).toEqual([]);
      expect(getSessionMessages).not.toHaveBeenCalled();
    });

    describe("load replay end", () => {
      const LOAD_REPLAY_END_CLIENT: ClientCapabilities = {
        _meta: { jetbrains: { air: { version: 1, capabilities: ["loadReplayEnd"] } } },
      };

      async function endAgent(
        updates: SessionNotification[],
        sessionUpdate?: (notification: SessionNotification) => Promise<void>,
        clientCapabilities: ClientCapabilities = LOAD_REPLAY_END_CLIENT,
      ) {
        const endAgent = new ClaudeAcpAgent({
          ...createMockClient(),
          sessionUpdate:
            sessionUpdate ??
            (async (notification: SessionNotification) => {
              updates.push(notification);
            }),
        } as AcpClient);
        await endAgent.initialize({ protocolVersion: 1, clientCapabilities });
        return endAgent;
      }

      const isEnd = (notification: SessionNotification) =>
        (notification.update._meta as any)?.jetbrains?.air?.loadReplayEnd === true;

      /** The update kinds, with the end event as "end". */
      const kinds = (updates: SessionNotification[]) =>
        updates.map((update) => (isEnd(update) ? "end" : update.update.sessionUpdate));

      it("sends one end event after the replay and before the response", async () => {
        sessionMessages = [userMessage("u1", "first"), userMessage("u2", "second")];
        const updates: SessionNotification[] = [];
        const loadAgent = await endAgent(updates);
        let atResponse: string[] | undefined;
        await loadAgent
          .loadSession({ sessionId: "replay-probe", cwd: process.cwd(), mcpServers: [] })
          .then(() => (atResponse = kinds(updates)));
        // `afterSetupResponse` sends the commands after the response.
        await vi.waitFor(() => expect(kinds(updates)).toContain("available_commands_update"));

        expect(atResponse).toEqual(["user_message_chunk", "user_message_chunk", "end"]);
        expect(updates.filter(isEnd)).toHaveLength(1);
        const end = updates.find(isEnd)!;
        expect(end.sessionId).toBe("replay-probe");
        // No `title` and no `updatedAt` key: a `null` would clear them.
        expect(end.update).toEqual({
          sessionUpdate: "session_info_update",
          _meta: { jetbrains: { air: { version: 1, loadReplayEnd: true } } },
        });
      });

      it("sends the end event before the CLI start finishes", async () => {
        let releaseInit!: () => void;
        initGate = new Promise((resolve) => (releaseInit = resolve));
        sessionMessages = [userMessage("u1", "first")];
        const updates: SessionNotification[] = [];
        const loading = (await endAgent(updates)).loadSession({
          sessionId: "replay-probe",
          cwd: process.cwd(),
          mcpServers: [],
        });

        await vi.waitFor(() => expect(kinds(updates)).toEqual(["user_message_chunk", "end"]));

        releaseInit();
        await loading;
      });

      it.each([
        ["without subagents", [] as Record<string, unknown>[]],
        [
          "with a subagent",
          [
            {
              type: "assistant",
              uuid: "child-message",
              session_id: "replay-probe",
              parent_tool_use_id: "agent-call",
              message: {
                id: "api-child-message",
                model: "claude-sonnet-4-6",
                role: "assistant",
                content: [{ type: "text", text: "child report" }],
              },
            },
          ],
        ],
      ])(
        "sends the end event before the CLI start finishes for native subagent sessions (%s)",
        async (_label, history) => {
          let releaseInit!: () => void;
          initGate = new Promise((resolve) => (releaseInit = resolve));
          sessionMessages = [userMessage("u1", "first"), ...history];
          const updates: SessionNotification[] = [];
          const loading = (
            await endAgent(updates, undefined, {
              _meta: {
                jetbrains: {
                  air: {
                    version: 1,
                    capabilities: ["loadReplayEnd", "nativeSubagentSessions"],
                  },
                },
              },
            } as ClientCapabilities)
          ).loadSession({ sessionId: "replay-probe", cwd: process.cwd(), mcpServers: [] });

          // The child's model goes as the replay reaches it, with no model list yet.
          await vi.waitFor(() =>
            expect(kinds(updates)).toEqual(
              history.length === 0
                ? ["user_message_chunk", "end"]
                : [
                    "user_message_chunk",
                    "subagent_spawned",
                    "config_option_update",
                    "agent_message_chunk",
                    "subagent_state_update",
                    "end",
                  ],
            ),
          );

          releaseInit();
          await loading;
        },
      );

      it("sends the end event for an empty history", async () => {
        sessionMessages = [];
        const updates: SessionNotification[] = [];
        let atResponse: string[] | undefined;
        await (
          await endAgent(updates)
        )
          .loadSession({ sessionId: "replay-probe", cwd: process.cwd(), mcpServers: [] })
          .then(() => (atResponse = kinds(updates)));

        expect(atResponse).toEqual(["end"]);
      });

      it("sends the end event after the replay of a session that is already live", async () => {
        const updates: SessionNotification[] = [];
        const loadAgent = await endAgent(updates);
        const { sessionId } = await loadAgent.newSession({ cwd: process.cwd(), mcpServers: [] });
        sessionMessages = [userMessage("u1", "first"), userMessage("u2", "second")];
        await new Promise((resolve) => setTimeout(resolve, 0));
        updates.length = 0;

        let atResponse: string[] | undefined;
        await loadAgent
          .loadSession({ sessionId, cwd: process.cwd(), mcpServers: [] })
          .then(() => (atResponse = kinds(updates)));

        expect(atResponse).toEqual(["user_message_chunk", "user_message_chunk", "end"]);
      });

      it("sends no end event when the CLI start fails part way through the replay", async () => {
        let failInit!: () => void;
        initGate = new Promise((resolve) => (failInit = resolve));
        initError = new Error("Claude Code process exited with code 1");
        sessionMessages = [
          userMessage("u1", "first"),
          userMessage("u2", "second"),
          userMessage("u3", "third"),
        ];
        const updates: SessionNotification[] = [];
        let releaseClient!: () => void;
        const clientGate = new Promise<void>((resolve) => (releaseClient = resolve));
        const loading = (
          await endAgent(updates, async (notification) => {
            updates.push(notification);
            await clientGate;
          })
        ).loadSession({ sessionId: "replay-probe", cwd: process.cwd(), mcpServers: [] });
        const failed = expect(loading).rejects.toThrow("exited with code 1");

        // The client still handles the first replayed update when the CLI start fails.
        await vi.waitFor(() => expect(updates).toHaveLength(1));
        failInit();
        await vi.waitFor(() => expect(closeSpy).toHaveBeenCalled());
        releaseClient();
        await failed;
        for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

        expect(updates.length).toBeLessThan(3);
        expect(updates.some(isEnd)).toBe(false);
      });

      it("sends no end event when the replay fails", async () => {
        const updates: SessionNotification[] = [];
        const loadAgent = await endAgent(updates);
        const { sessionId } = await loadAgent.newSession({ cwd: process.cwd(), mcpServers: [] });
        await new Promise((resolve) => setTimeout(resolve, 0));
        updates.length = 0;
        sessionMessagesResult = async () => {
          throw new Error("history unreadable");
        };

        await expect(
          loadAgent.loadSession({ sessionId, cwd: process.cwd(), mcpServers: [] }),
        ).rejects.toThrow("history unreadable");
        expect(updates.some(isEnd)).toBe(false);
      });

      it("sends no end event to a client without the capability", async () => {
        sessionMessages = [userMessage("u1", "first")];
        for (const clientCapabilities of [
          {},
          { _meta: { jetbrains: { air: { version: 1, capabilities: [] } } } },
        ] as ClientCapabilities[]) {
          const updates: SessionNotification[] = [];
          await (
            await endAgent(updates, undefined, clientCapabilities)
          ).loadSession({ sessionId: "replay-probe", cwd: process.cwd(), mcpServers: [] });
          await vi.waitFor(() => expect(kinds(updates)).toContain("usage_update"));

          expect(kinds(updates)).toEqual([
            "user_message_chunk",
            "available_commands_update",
            "usage_update",
          ]);
        }
      });
    });
  });
});
