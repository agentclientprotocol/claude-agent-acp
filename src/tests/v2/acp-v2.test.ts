/**
 * The experimental draft ACP v2 surface, driven through the protocol router
 * with the SDK's own v1 and v2 client apps. Raw v2 notifications are checked
 * against the v2 schema before the SDK handles them.
 */
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as v1 from "@agentclientprotocol/sdk/unstable";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
  deleteSession,
  forkSession,
  getSessionInfo,
  getSessionMessages,
  type McpHttpServerConfig,
  type ModelInfo,
  type Options,
  type SDKUserMessage,
  type Settings,
} from "@anthropic-ai/claude-agent-sdk";
import type { AuthStatusUpdateNotification } from "../../auth-status.js";
import { validateV2Notification } from "../acp-scenarios/schema.js";
import { clearContextWindowCache } from "../../context-window.js";
import { v2DiffContent } from "../../diff.js";
import { forgetKnownModels } from "../../known-models.js";
import { type AcpProtocols, acpProtocolRouter, acpProtocolsFromEnv } from "../../serve.js";
import { v1PermissionResponse, v2PermissionRequest } from "../../v2/permissions.js";
import { v1PromptRequest } from "../../v2/prompt.js";
import { SessionConfig } from "../../v2/config.js";
import { SessionReports } from "../../v2/reports.js";
import { V2Terminals } from "../../v2/terminal.js";
import { V2ToolCallMeta } from "../../v2/tool-call-meta.js";
import { v2RestartedToolCall } from "../../v2/tool-call.js";
import { v2SessionUpdate } from "../../v2/session-update.js";
import type { AgentHandle } from "../../v2/agent.js";
import {
  v1ForkSessionRequest,
  initialConfigRequests,
  v1NewSessionRequest,
  v1SetSessionConfigOptionRequest,
  v2ConfigOptions,
} from "../../v2/session-requests.js";
import { writeRewindPoint } from "../../session-rewind.js";
import { encodeProjectPath } from "../../session-index/project-dirs.js";
import { writeCustomTitleSidecar } from "../../session-index/service.js";
import { customTitleSidecarPath } from "../../session-index/transcript-scan.js";
import { LIST_CHANGES_METHOD, type ListChanges } from "../../session-index/list-subscriptions.js";
import type { BatchGetSessionsResponse } from "../../session-index/service.js";
import {
  catalogRows,
  claudeCodeMcpRequest,
  cliSettingsReport,
  parallelToolCallRecords,
  runMcpToolHooks,
  setModelRefusal,
  startupFailure,
  transcriptUser,
  transcriptAssistant,
  writeTranscript,
} from "../helpers.js";
import packageJson from "../../../package.json" with { type: "json" };

const execFileSpy = vi.hoisted(() => vi.fn());
const pluginRunner = vi.hoisted(() => ({ run: vi.fn() }));

vi.mock("../../plugin-command.js", async () => ({
  ...(await vi.importActual<typeof import("../../plugin-command.js")>("../../plugin-command.js")),
  runPluginCommand: pluginRunner.run,
}));

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return { ...actual, execFile: execFileSpy };
});

/** What the mocked Claude Agent SDK saw and answers. Reset before each test. */
const sdk = vi.hoisted(() => ({
  queryOptions: [] as Options[],
  /**
   * What Claude Code sends, given the prompts it receives (see `scriptTurns`).
   * By default it sends nothing and, like the real CLI, runs until its input
   * ends.
   */
  run: async function* (
    prompts: AsyncIterable<SDKUserMessage>,
    _options: Options,
  ): AsyncGenerator<Record<string, unknown>> {
    const input = prompts[Symbol.asyncIterator]();
    while (!(await input.next()).done);
    yield* [];
  },
  /** Claude Code receives an interrupt, as `cancel()` sends one. */
  interrupt: async (): Promise<void> => {},
  /** Claude Code stops one task, as `cancel()` does for a child session. */
  stopTask: async (_taskId: string): Promise<void> => {},
  /** Claude Code reads the end of a shell task's output (`get_task_output`). */
  getTaskOutput: async (
    _taskId: string,
  ): Promise<{ output: string; total_bytes: number; truncated: boolean }> => ({
    output: "",
    total_bytes: 0,
    truncated: false,
  }),
  /** The query is closed, as `session/close` closes it. */
  close: (): void => {},
  /** What Claude Code answers to `get_settings`. */
  getSettings: async (): Promise<Record<string, unknown>> => ({ applied: {} }),
  initializationResult: async (): Promise<Record<string, unknown>> => ({
    models: [
      {
        value: "claude-sonnet-4-6",
        displayName: "Claude Sonnet",
        description: "Fast",
        supportsAutoMode: true,
      },
    ],
  }),
  mcpServerStatus: async (): Promise<Array<{ name: string; status: string }>> => [],
  /** Claude Code's agents (`supportedAgents`), with its built-in subagents. */
  supportedAgents: async (): Promise<Array<{ name: string; description: string }>> => [
    { name: "general-purpose", description: "General-purpose agent" },
  ],
  /** The flag settings that the agent applied (`applyFlagSettings`), in order. */
  flagSettings: [] as Array<Record<string, unknown>>,
  /** When it returns true, the query of `options` refuses the flag settings: `applyFlagSettings` rejects. */
  refusesFlagSettings: undefined as
    ((settings: Record<string, unknown>, options: Options) => boolean) | undefined,
  /** `applyFlagSettings` waits for it, as for Claude Code's answer. */
  flagSettingsAnswer: undefined as
    ((settings: Record<string, unknown>) => Promise<void>) | undefined,
  /** What `getContextUsage({ detail: "summary" })` answers. */
  contextUsage: async (): Promise<{ totalTokens: number; rawMaxTokens: number }> => ({
    totalTokens: 0,
    rawMaxTokens: 200000,
  }),
  supportedCommands: async (): Promise<
    Array<{ name: string; description: string; argumentHint: string }>
  > => [{ name: "review", description: "Review a change", argumentHint: "<pull request>" }],
  mcpAuthenticate: async (
    _serverName: string,
  ): Promise<{ authUrl?: string; requiresUserAction: boolean; callbackExpected: boolean }> => ({
    requiresUserAction: false,
    callbackExpected: false,
  }),
  /** The query replaces its MCP servers, as a resume of the active session asks. */
  setMcpServers: async (_servers: Record<string, unknown>): Promise<Record<string, unknown>> => ({
    added: [],
    removed: [],
    errors: {},
  }),
  /** The account that the query cached at its start, which `accountInfo()` reads. */
  accountInfo: async (): Promise<Record<string, unknown>> => ({}),
  /** The query switches its model (`setModel`). */
  setModel: async (_model?: string): Promise<void> => {},
  /** Claude Code stores a session title (`rename_session`). */
  renameSession: async (_title: string, _sessionId?: string): Promise<void> => {},
  /** Set to generate session titles (`generate_session_title`). */
  generateSessionTitle: undefined as
    ((description: string, options?: { persist?: boolean }) => Promise<string | null>) | undefined,
  /** Set to serve Remote Control, as a query of a CLI that supports it does. */
  enableRemoteControl: undefined as
    ((enabled: boolean, name?: string) => Promise<{ session_url?: string }>) | undefined,
}));
const sdkDefaults = { ...sdk };

vi.mock("@anthropic-ai/claude-agent-sdk", async () => {
  const actual = await vi.importActual<typeof import("@anthropic-ai/claude-agent-sdk")>(
    "@anthropic-ai/claude-agent-sdk",
  );
  const { makeMockQuery } = await import("../helpers.js");
  return {
    ...actual,
    query: ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
      sdk.queryOptions.push(options);
      // The agent reads the query with `next()`, so it is the generator itself.
      const messages = sdk.run(prompt, options);
      const controls = makeMockQuery({
        [Symbol.asyncIterator]: () => messages,
        initializationResult: () => sdk.initializationResult(),
        supportedCommands: () => sdk.supportedCommands(),
        mcpServerStatus: () => sdk.mcpServerStatus(),
        supportedAgents: () => sdk.supportedAgents(),
        applyFlagSettings: async (settings: Record<string, unknown>) => {
          await sdk.flagSettingsAnswer?.(settings);
          if (sdk.refusesFlagSettings?.(settings, options)) {
            throw new Error("Claude Code refused the flag settings");
          }
          sdk.flagSettings.push(settings);
        },
        getContextUsage: () => sdk.contextUsage(),
        mcpAuthenticate: (serverName: string) => sdk.mcpAuthenticate(serverName),
        interrupt: () => sdk.interrupt(),
        stopTask: (taskId: string) => sdk.stopTask(taskId),
        getTaskOutput: (taskId: string) => sdk.getTaskOutput(taskId),
        close: () => sdk.close(),
        getSettings: () => sdk.getSettings(),
        accountInfo: () => sdk.accountInfo(),
        setMcpServers: (servers: Record<string, unknown>) => sdk.setMcpServers(servers),
        setModel: (model?: string) => sdk.setModel(model),
        renameSession: (title: string, sessionId?: string) => sdk.renameSession(title, sessionId),
        ...(sdk.enableRemoteControl ? { enableRemoteControl: sdk.enableRemoteControl } : {}),
        ...(sdk.generateSessionTitle ? { generateSessionTitle: sdk.generateSessionTitle } : {}),
      });
      return Object.assign(messages, controls);
    },
    listSessions: vi.fn(async () => [
      {
        sessionId: "11111111-2222-4333-8444-555555555555",
        cwd: "/workspace/project",
        summary: "Fix the build",
        lastModified: Date.UTC(2026, 9, 1),
      },
    ]),
    getSessionMessages: vi.fn(async () => []),
    getSessionInfo: vi.fn(async () => undefined),
    forkSession: vi.fn(async () => ({ sessionId: "99999999-8888-4777-8666-555555555555" })),
    deleteSession: vi.fn(async () => {}),
  };
});

vi.mock("../../tools.js", async () => ({
  ...(await vi.importActual<typeof import("../../tools.js")>("../../tools.js")),
  registerHookCallback: vi.fn(),
}));

const CLI_SUBSCRIPTION = JSON.stringify({
  loggedIn: true,
  authMethod: "claude.ai",
  apiProvider: "firstParty",
  email: "user@example.com",
  subscriptionType: "max",
});

const V2_CLIENT_INFO = { name: "v2-test-client", version: "1.0.0" };

const agents: AgentHandle[] = [];
const notificationErrors: string[] = [];
/** An empty Claude config directory and a session cwd, so no test reads the real ones. */
let tempDir: string;
let cwd: string;

beforeEach(async () => {
  notificationErrors.length = 0;
  // `claude auth status --json` reports a subscription, `claude auth logout` succeeds.
  execFileSpy.mockImplementation((...invocation: unknown[]) => {
    const args = invocation[1] as string[];
    const callback = invocation[invocation.length - 1] as (...a: unknown[]) => void;
    callback(null, { stdout: args[1] === "status" ? CLI_SUBSCRIPTION : "", stderr: "" });
  });
  tempDir = await mkdtemp(path.join(os.tmpdir(), "acp-v2-"));
  cwd = await mkdtemp(path.join(tempDir, "project-"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(tempDir, "claude"));
  Object.assign(sdk, sdkDefaults, { queryOptions: [], flagSettings: [] });
});

afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.dispose()));
  execFileSpy.mockReset();
  vi.mocked(getSessionInfo).mockReset();
  vi.unstubAllEnvs();
  await rm(tempDir, { recursive: true, force: true, maxRetries: 10 });
  expect(notificationErrors).toEqual([]);
});

/** Connects a fresh router to a client, and returns the client end of the stream. */
function connectRouter(
  protocols?: AcpProtocols,
  onAgentMessage?: (message: v2.AnyMessage) => void,
): v2.Stream {
  let v2Connection = false;
  const toAgent = new TransformStream<v2.AnyMessage, v2.AnyMessage>({
    transform(message, controller) {
      if ("method" in message && message.method === v2.methods.agent.initialize) {
        const params = message.params as { protocolVersion?: unknown } | undefined;
        v2Connection = params?.protocolVersion === v2.PROTOCOL_VERSION;
      }
      controller.enqueue(message);
    },
  });
  const toClient = new TransformStream<v2.AnyMessage, v2.AnyMessage>({
    transform(message, controller) {
      if (v2Connection) notificationErrors.push(...validateV2Notification(message));
      onAgentMessage?.(message);
      controller.enqueue(message);
    },
  });
  acpProtocolRouter(undefined, (agent) => agents.push(agent), protocols, {
    onV2Agent: (agent) => agents.push(agent),
  }).connect({
    readable: toAgent.readable,
    writable: toClient.writable,
  });
  return { readable: toClient.readable, writable: toAgent.writable };
}

/** The v2 core's session `sessionId` (a `V2Session`), for waits on its internals. */
function v2Session(sessionId: string): any {
  return (agents[0] as unknown as { sessions: Map<string, unknown> }).sessions.get(sessionId);
}

/**
 * Waits until Claude Code has the prompt queued behind the running turn: the
 * core has pushed the prompt and waits for its insertion.
 */
async function waitForQueuedPrompt(sessionId: string): Promise<void> {
  await vi.waitFor(() =>
    expect(
      [...v2Session(sessionId).pending.values()].filter(
        (prompt: { pushed: boolean }) => prompt.pushed,
      ),
    ).toHaveLength(1),
  );
}

/**
 * A v2 client app that collects every `_auth/status_update`, session update,
 * elicitation, and permission request it receives, answers elicitations with
 * `answerElicitation` (it accepts them), and answers permission requests with
 * `answerPermission`.
 */
function v2Client({
  answerPermission = () => ({ outcome: { outcome: "cancelled" } }),
  answerElicitation = () => ({ action: "accept" }),
}: {
  answerPermission?: (
    request: v2.RequestPermissionRequest,
  ) => v2.RequestPermissionResponse | Promise<v2.RequestPermissionResponse>;
  answerElicitation?: (
    request: v2.CreateElicitationRequest,
  ) => v2.CreateElicitationResponse | Promise<v2.CreateElicitationResponse>;
} = {}) {
  const authUpdates: AuthStatusUpdateNotification[] = [];
  /** The `auth/status_update` notifications. */
  const acpAuthUpdates: v2.AuthStatusUpdateNotification[] = [];
  const sessionUpdates: v2.UpdateSessionNotification[] = [];
  const listChanges: ListChanges[] = [];
  const elicitations: v2.CreateElicitationRequest[] = [];
  const completedElicitations: v2.CompleteElicitationNotification[] = [];
  const permissionRequests: v2.RequestPermissionRequest[] = [];
  /** The methods of the requests that the agent cancelled with `$/cancel_request`. */
  const cancelledRequests: string[] = [];
  // The request's signal also aborts when the connection closes, with another reason.
  const recordCancel = (method: string, signal: AbortSignal) =>
    signal.addEventListener(
      "abort",
      () => {
        if ((signal.reason as { code?: unknown } | undefined)?.code === -32800) {
          cancelledRequests.push(method);
        }
      },
      { once: true },
    );
  let notifyAuthUpdate = () => {};
  const app = v2
    .client({ name: V2_CLIENT_INFO.name })
    .onNotification(
      "_auth/status_update",
      (params) => params as AuthStatusUpdateNotification,
      ({ params }) => {
        authUpdates.push(params);
        notifyAuthUpdate();
      },
    )
    .onNotification(v2.methods.client.auth.statusUpdate, ({ params }) => {
      acpAuthUpdates.push(params);
    })
    .onNotification(v2.methods.client.session.update, ({ params }) => {
      sessionUpdates.push(params);
    })
    .onNotification(
      LIST_CHANGES_METHOD,
      (params) => params as ListChanges,
      ({ params }) => {
        listChanges.push(params);
      },
    )
    .onRequest(v2.methods.client.elicitation.create, ({ params, signal }) => {
      elicitations.push(params);
      recordCancel(v2.methods.client.elicitation.create, signal);
      return answerElicitation(params);
    })
    .onNotification(v2.methods.client.elicitation.complete, ({ params }) => {
      completedElicitations.push(params);
    })
    .onRequest(v2.methods.client.session.requestPermission, ({ params, signal }) => {
      permissionRequests.push(params);
      recordCancel(v2.methods.client.session.requestPermission, signal);
      return answerPermission(params);
    });
  /** Resolves once the client has received `count` auth status updates. */
  const authUpdate = (count: number) =>
    new Promise<AuthStatusUpdateNotification>((resolve) => {
      notifyAuthUpdate = () => {
        if (authUpdates.length >= count) {
          resolve(authUpdates[count - 1]);
        }
      };
      notifyAuthUpdate();
    });
  /** The session updates of one kind that the client has received. */
  const updates = <Kind extends string>(kind: Kind) =>
    sessionUpdates
      .map((notification) => notification.update)
      .filter(
        (update): update is Extract<v2.SessionUpdate, { sessionUpdate: Kind }> =>
          update.sessionUpdate === kind,
      );
  return {
    app,
    authUpdate,
    authUpdates,
    acpAuthUpdates,
    sessionUpdates,
    listChanges,
    updates,
    elicitations,
    completedElicitations,
    permissionRequests,
    cancelledRequests,
  };
}

async function initializeV2(agent: v2.ClientContext, capabilities: v2.ClientCapabilities = {}) {
  return agent.request(v2.methods.agent.initialize, {
    protocolVersion: v2.PROTOCOL_VERSION,
    info: V2_CLIENT_INFO,
    capabilities,
  });
}

describe("ACP protocol routing", () => {
  it("serves the unchanged v1 handshake to a v1 client", async () => {
    let authUpdated!: () => void;
    const authUpdate = new Promise<void>((resolve) => (authUpdated = resolve));
    const response = await v1
      .client({ name: "v1-test-client" })
      .onNotification(
        "_auth/status_update",
        (params) => params,
        () => authUpdated(),
      )
      .connectWith(connectRouter() as unknown as v1.Stream, async (agent) => {
        const response = await agent.request(v1.methods.agent.initialize, {
          protocolVersion: v1.PROTOCOL_VERSION,
          clientCapabilities: { auth: { terminal: true } },
        });
        await authUpdate;
        return response;
      });

    expect(response.protocolVersion).toBe(1);
    expect(response.agentCapabilities?.loadSession).toBe(true);
    expect(response.agentCapabilities?.sessionCapabilities?.resume).toEqual({});
    expect(response.authMethods?.length).toBeGreaterThan(0);
    for (const method of response.authMethods ?? []) {
      expect(method).toHaveProperty("id");
    }
  });

  it("serves the v2 handshake to a v2 client", async () => {
    const { app, authUpdate } = v2Client();
    const response = await app.connectWith(connectRouter(), async (agent) => {
      const response = await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: V2_CLIENT_INFO,
        capabilities: { auth: { terminal: {} } },
      });
      await authUpdate(1);
      return response;
    });

    expect(response.protocolVersion).toBe(2);
    expect(response.info).toEqual({
      name: packageJson.name,
      title: "Claude Agent",
      version: packageJson.version,
    });
    // The session baseline and the session extensions that the v2 surface serves,
    // and the providers methods.
    expect(response.capabilities?.session).toEqual({
      prompt: { image: {}, embeddedContext: {} },
      mcp: { stdio: {}, http: {}, acp: {} },
      delete: {},
      fork: {},
      additionalDirectories: {},
      systemPrompt: { mode: { override: {} } },
      status: {},
      options: {},
      title: {},
    });
    expect(response.capabilities?.providers).toEqual({});
    expect(response.capabilities?._meta ?? {}).not.toHaveProperty("claudeCode.promptQueueing");
    // Not `_session/steering`, which v1 advertises in the top-level `_meta`.
    expect(response._meta?.steering).toBeUndefined();
    expect(response.authMethods?.length).toBeGreaterThan(0);
    for (const method of response.authMethods ?? []) {
      expect(method).not.toHaveProperty("id");
      expect(method).toMatchObject({ methodId: expect.any(String), type: "terminal" });
      expect((method as v2.AuthMethodTerminal).args?.[0]).toBe("--cli");
    }
  });

  it("does not advertise the AIR async tasks and goal extensions to a v2 AIR client", async () => {
    const { app, authUpdate } = v2Client();
    const response = await app.connectWith(connectRouter(), async (agent) => {
      const response = await initializeV2(agent, {
        _meta: { jetbrains: { air: { version: 1, capabilities: [] } } },
      });
      await authUpdate(1);
      return response;
    });

    // The v2 app registers neither `_session/async_task/stop` nor `_session/goal`.
    // The core lists only the AIR extensions that v2 does not cover (see
    // "ACP v2" in docs/air-extensions.md).
    const air = (response._meta as any)?.jetbrains?.air;
    expect(air.capabilities).toEqual([
      "agentFileChangeReport",
      "recommendedValue",
      "modelList",
      "knownModels",
    ]);
    expect(air.capabilities).not.toContain("asyncTasks");
    expect(air).not.toHaveProperty("goal");
  });

  it("answers _providers/models without a session from a probe of Claude Code", async () => {
    sdk.initializationResult = async () => ({ models: catalogRows(sdk.queryOptions.at(-1)!) });
    const { app, authUpdate } = v2Client();
    const { answer, invalid } = await app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent, {
        _meta: { jetbrains: { air: { version: 1, capabilities: [] } } },
      });
      await authUpdate(1);
      const answer = await agent.request("_providers/models", {
        candidateModels: ["anthropic/claude-opus-5.5", "anthropic/claude-opus-4.8", "gpt-6"],
        apiType: "anthropic",
      });
      const invalid = await agent.request("_providers/models", { candidateModels: "gpt-6" }).then(
        () => undefined,
        (error: unknown) => error,
      );
      return { answer, invalid };
    });

    expect(answer).toEqual({
      knownModels: [
        { id: "claude-opus-5-5", name: "Opus 5.5" },
        { id: "claude-fable-5-2", name: "Fable 5.2" },
        { id: "claude-sonnet-5-5", name: "Sonnet 5.5" },
        { id: "claude-haiku-5-5", name: "Haiku 5.5" },
        // No built-in model has the name of Opus 4.8, so the candidate is a known model itself.
        { id: "anthropic/claude-opus-4.8", name: "Opus 4.8" },
      ],
      knownCandidates: [
        { id: "anthropic/claude-opus-5.5", knownId: "claude-opus-5-5" },
        { id: "anthropic/claude-opus-4.8", knownId: "anthropic/claude-opus-4.8" },
      ],
    });
    expect(invalid).toMatchObject({ code: -32602 });
    expect(sdk.queryOptions.at(-1)).toMatchObject({ settingSources: [], persistSession: false });
  });

  it("negotiates a v2 client down to v1 when limited to v1", async () => {
    // On the raw stream, since the v2 client app cannot read the v1 response
    // that a real client would switch to v1 on.
    const stream = connectRouter("v1");
    const writer = stream.writable.getWriter();
    await writer.write({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: v2.PROTOCOL_VERSION, info: V2_CLIENT_INFO, capabilities: {} },
    });
    const reader = stream.readable.getReader();
    let response: v2.AnyMessage | undefined;
    while (!response) {
      const { value, done } = await reader.read();
      if (done) break;
      if ("id" in value && value.id === 1) response = value;
    }
    await writer.close();

    expect(response).toMatchObject({ id: 1, result: { protocolVersion: 1 } });
  });

  it("serves a client that repeats initialize with v1 after v2 with the v1 core", async () => {
    // On the raw stream, since a client app sends `initialize` only once.
    const stream = connectRouter();
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const response = async (id: number) => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error("The router closed the connection");
        if ("id" in value && value.id === id && !("method" in value)) return value;
      }
    };
    const send = (id: number, method: string, params: unknown) =>
      writer.write({ jsonrpc: "2.0", id, method, params } as v2.AnyMessage);

    await send(1, "initialize", {
      protocolVersion: v2.PROTOCOL_VERSION,
      info: V2_CLIENT_INFO,
      capabilities: {},
    });
    expect(await response(1)).toMatchObject({ result: { protocolVersion: 2 } });
    await send(2, "initialize", { protocolVersion: 1, clientCapabilities: {} });
    expect(await response(2)).toMatchObject({
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    });
    await send(3, "session/new", { cwd, mcpServers: [] });
    const created = await response(3);
    await writer.close();

    // A v1 config option has an `id`; a v2 one has a `configId`.
    expect(created).toMatchObject({
      result: { configOptions: expect.arrayContaining([expect.objectContaining({ id: "model" })]) },
    });
    expect(agents).toHaveLength(2);
  });

  it("rejects a v1 client when limited to v2", async () => {
    const initialize = v1
      .client({ name: "v1-test-client" })
      .connectWith(connectRouter("v2") as unknown as v1.Stream, (agent) =>
        agent.request(v1.methods.agent.initialize, {
          protocolVersion: v1.PROTOCOL_VERSION,
          clientCapabilities: {},
        }),
      );

    await expect(initialize).rejects.toThrow(/Unsupported protocol version/);
    expect(agents).toHaveLength(0);
  });

  it("reads the protocols to serve from CLAUDE_AGENT_ACP_PROTOCOL", () => {
    expect(acpProtocolsFromEnv(undefined)).toBe("auto");
    expect(acpProtocolsFromEnv("")).toBe("auto");
    expect(acpProtocolsFromEnv("auto")).toBe("auto");
    expect(acpProtocolsFromEnv("v1")).toBe("v1");
    expect(acpProtocolsFromEnv("v2")).toBe("v2");
    expect(() => acpProtocolsFromEnv("1")).toThrow(/CLAUDE_AGENT_ACP_PROTOCOL/);
  });
});

/** The commands of every session of the mocked SDK, in v2 form. */
const SESSION_COMMANDS: v2.AvailableCommand[] = [
  {
    type: "command",
    name: "review",
    description: "Review a change",
    input: { type: "text", hint: "<pull request>" },
  },
  {
    type: "command",
    name: "mcp",
    description: "Show the MCP servers and their status, or reconnect, enable, or disable a server",
    input: { type: "text", hint: "[reconnect|enable|disable [<server>|all]]" },
  },
  expect.objectContaining({ type: "command", name: "plugin" }),
];

describe("ACP v2 sessions", () => {
  describe("sessionIndex", () => {
    describe("_session/batch_get", () => {
      it("returns the replayed messages after a rewind with a new revision", async () => {
        const sessionId = randomUUID();
        const sessionCwd = await realpath(cwd);
        const directory = path.join(tempDir, "claude", "projects", encodeProjectPath(sessionCwd));
        await writeTranscript(directory, sessionId, [
          { cwd: sessionCwd, ...transcriptUser("u1", "first question") },
          transcriptAssistant("a1", "first answer"),
          transcriptUser("u2", "dropped question"),
          transcriptAssistant("a2", "dropped answer"),
          transcriptUser("voice-meta", "private voice framing", {
            isMeta: true,
            origin: { kind: "voice-call" },
          }),
        ]);
        const actual = await vi.importActual<typeof import("@anthropic-ai/claude-agent-sdk")>(
          "@anthropic-ai/claude-agent-sdk",
        );
        vi.mocked(getSessionInfo).mockImplementation(actual.getSessionInfo);
        await vi
          .mocked(getSessionMessages)
          .withImplementation(actual.getSessionMessages, async () => {
            const client = v2Client();
            await client.app.connectWith(connectRouter(), async (agent) => {
              await initializeV2(agent, {
                _meta: {
                  jetbrains: {
                    air: { version: 1, capabilities: ["sessionIndex", "sessionTranscriptText"] },
                  },
                },
              });
              const read = async (include?: "transcriptRevision" | "transcriptTextSnapshot") => {
                const result = await agent.request<BatchGetSessionsResponse>("_session/batch_get", {
                  sessionIds: [sessionId],
                  ...(include && { _meta: { jetbrains: { air: { include, cwd: sessionCwd } } } }),
                });
                return (result.sessions[0]?._meta as any)?.jetbrains.air.transcriptTextSnapshot;
              };
              expect(await read()).toBeUndefined();
              const before = await read("transcriptTextSnapshot");
              expect(before.messages).toHaveLength(4);
              await writeRewindPoint(sessionId, { resumeSessionAt: "a1", droppedPromptUuid: "u2" });
              const afterRevision = await read("transcriptRevision");
              expect(afterRevision.revision).not.toBe(before.revision);
              const after = await read("transcriptTextSnapshot");
              expect(after).toEqual({
                revision: afterRevision.revision,
                messages: [
                  { role: "user", text: "first question" },
                  { role: "assistant", text: "first answer" },
                ],
                truncated: false,
              });
              await agent.request(v2.methods.agent.session.resume, {
                sessionId,
                cwd: sessionCwd,
                replayFrom: { type: "start" },
              });
              const replayed = client.sessionUpdates.flatMap(({ update }) =>
                update.sessionUpdate === "user_message_chunk" ||
                update.sessionUpdate === "agent_message_chunk"
                  ? [update.content]
                  : [],
              );
              expect(replayed).toEqual([
                { type: "text", text: "first question" },
                { type: "text", text: "first answer" },
              ]);
              expect(sdk.queryOptions).toHaveLength(1);
              await client.authUpdate(1);
            });
          });
      });
      it("returns negotiated transcript text without opening a session", async () => {
        const row = await stored("saved question");
        const client = v2Client();
        const actual = await vi.importActual<typeof import("@anthropic-ai/claude-agent-sdk")>(
          "@anthropic-ai/claude-agent-sdk",
        );
        await vi.mocked(getSessionMessages).withImplementation(actual.getSessionMessages, () =>
          client.app.connectWith(connectRouter(), async (agent) => {
            const response = await initializeV2(agent, {
              _meta: {
                jetbrains: {
                  air: { version: 1, capabilities: ["sessionIndex", "sessionTranscriptText"] },
                },
              },
            });
            expect((response._meta as any).jetbrains.air.capabilities).toEqual(
              expect.arrayContaining(["sessionIndex", "sessionBatchGet", "sessionTranscriptText"]),
            );
            const read = async (include?: "transcriptRevision" | "transcriptTextSnapshot") => {
              const result = await agent.request<BatchGetSessionsResponse>("_session/batch_get", {
                sessionIds: [row.sessionId],
                ...(include && { _meta: { jetbrains: { air: { include, cwd: row.cwd } } } }),
              });
              return (result.sessions[0]?._meta as any)?.jetbrains.air.transcriptTextSnapshot;
            };
            expect(await read()).toBeUndefined();
            const { revision } = await read("transcriptRevision");
            expect(await read("transcriptTextSnapshot")).toEqual({
              revision,
              messages: [
                { role: "user", text: "saved question" },
                { role: "assistant", text: "answer" },
              ],
              truncated: false,
            });
            expect(sdk.queryOptions).toEqual([]);
            await client.authUpdate(1);
          }),
        );
      });
      it.each([{ names: [] }, { names: ["sessionTranscriptText"] }, { names: ["sessionIndex"] }])(
        "requires the index for $names",
        async ({ names }) => {
          const client = v2Client();
          await client.app.connectWith(connectRouter(), async (agent) => {
            const response = await initializeV2(agent, {
              _meta: { jetbrains: { air: { version: 1, capabilities: names } } },
            });
            const capabilities = (response._meta as any).jetbrains.air.capabilities;
            if (names.includes("sessionIndex")) {
              expect(capabilities).toContain("sessionBatchGet");
              expect(capabilities).not.toContain("sessionTranscriptText");
              expect(await agent.request("_session/batch_get", { sessionIds: [] })).toEqual({
                sessions: [],
              });
              await expect(
                agent.request("_session/batch_get", {
                  sessionIds: [randomUUID()],
                  _meta: { jetbrains: { air: { include: "transcriptTextSnapshot", cwd } } },
                }),
              ).rejects.toMatchObject({ code: -32602 });
            } else {
              expect(capabilities).not.toContain("sessionBatchGet");
              await expect(
                agent.request("_session/batch_get", { sessionIds: [] }),
              ).rejects.toMatchObject({ code: -32601 });
            }
            await client.authUpdate(1);
          });
        },
      );

      it("returns the same metadata as the indexed list", async () => {
        const row = await stored("known");
        const client = v2Client();
        await client.app.connectWith(connectRouter(), async (agent) => {
          await initializeV2(agent, indexClient);
          const listed = await agent.request(v2.methods.agent.session.list, { cwd: row.cwd });
          const batch = await agent.request<BatchGetSessionsResponse>("_session/batch_get", {
            sessionIds: [row.sessionId, randomUUID()],
          });
          expect(batch.sessions).toEqual(listed.sessions);
          expect(
            (batch.sessions[0]._meta as any).jetbrains.air.transcriptTextSnapshot,
          ).toBeUndefined();
          await expect(
            agent.request("_session/batch_get", { sessionIds: [row.sessionId, row.sessionId] }),
          ).rejects.toMatchObject({ code: -32602 });
          expect(sdk.queryOptions).toEqual([]);
          await client.authUpdate(1);
        });
      });
    });
    const indexClient = {
      _meta: { jetbrains: { air: { version: 1, capabilities: ["sessionIndex"] } } },
    };
    const listMeta = (list: object) => ({ jetbrains: { air: { list } } });
    const fields = (row: v2.SessionInfo) => (row._meta as any).jetbrains.air;
    async function stored(
      prompt: string,
      at = Date.now(),
      sessionId: string = randomUUID(),
      workspace?: string,
    ) {
      const directory = workspace ?? (await realpath(cwd));
      const project = path.join(tempDir, "claude", "projects", encodeProjectPath(directory));
      await writeTranscript(project, sessionId, [
        {
          cwd: directory,
          timestamp: new Date(at).toISOString(),
          ...transcriptUser(randomUUID(), prompt),
        },
        {
          timestamp: new Date(at + 1).toISOString(),
          ...transcriptAssistant(randomUUID(), "answer"),
        },
      ]);
      return { sessionId, cwd: directory, file: path.join(project, `${sessionId}.jsonl`) };
    }

    it.each([false, true])(
      "negotiates the index and its methods for declared=%s",
      async (declared) => {
        const client = v2Client();
        await client.app.connectWith(connectRouter(), async (agent) => {
          const response = await initializeV2(agent, declared ? indexClient : {});
          const capabilities = (response._meta as any)?.jetbrains?.air?.capabilities ?? [];
          if (declared) {
            expect(capabilities).toEqual([
              "agentFileChangeReport",
              "recommendedValue",
              "modelList",
              "knownModels",
              "sessionIndex",
              "sessionBatchGet",
              "sessionArchive",
              "sessionRename",
              "sessionListSubscribe",
              "sessionWorktrees",
            ]);
          } else {
            for (const [method, params] of [
              ["_session/list/subscribe", { cwd }],
              ["_session/list/unsubscribe", { subscriptionId: "missing" }],
              ["_session/rename", { sessionId: randomUUID(), title: "Name" }],
              ["_session/archive", { sessionId: randomUUID() }],
              ["_session/unarchive", { sessionId: randomUUID() }],
            ] as const)
              await expect(agent.request(method, params)).rejects.toMatchObject({ code: -32601 });
            expect(capabilities).not.toContain("sessionIndex");
          }
          await client.authUpdate(1);
        });
      },
    );

    it("pages indexed rows by activity and binds the cursor to its filters", async () => {
      const first = await stored("older", Date.now() - 10_000);
      const second = await stored("newer");
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent, indexClient);
        const page = await agent.request(v2.methods.agent.session.list, {
          cwd: first.cwd,
          _meta: listMeta({ limit: 1 }),
        });
        expect(page.sessions.map((s) => s.sessionId)).toEqual([second.sessionId]);
        expect(fields(page.sessions[0])).toMatchObject({
          archived: false,
          state: "idle",
          model: "claude-opus-5",
        });
        const next = await agent.request(v2.methods.agent.session.list, {
          cwd: first.cwd,
          cursor: page.nextCursor,
          _meta: listMeta({ limit: 1 }),
        });
        expect(next.sessions.map((s) => s.sessionId)).toEqual([first.sessionId]);
        await expect(
          agent.request(v2.methods.agent.session.list, {
            cwd: first.cwd,
            cursor: page.nextCursor,
            _meta: listMeta({ archived: "all" }),
          }),
        ).rejects.toMatchObject({ code: -32602 });
        expect(sdk.queryOptions).toEqual([]);
        await client.authUpdate(1);
      });
    });

    it("pushes renames, filters archives, and deletes every transcript copy", async () => {
      const row = await stored("original");
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent, indexClient);
        const { subscriptionId } = await agent.request<{ subscriptionId: string }>(
          "_session/list/subscribe",
          { cwd: row.cwd },
        );
        await agent.request("_session/rename", { sessionId: row.sessionId, title: "Renamed" });
        await vi.waitFor(
          () =>
            expect(
              client.listChanges.some(
                (c) =>
                  c.subscriptionId === subscriptionId &&
                  c.sessions.some((s) => s.title === "Renamed"),
              ),
            ).toBe(true),
          { timeout: 4000 },
        );
        await agent.request("_session/archive", { sessionId: row.sessionId });
        expect(
          (await agent.request(v2.methods.agent.session.list, { cwd: row.cwd })).sessions,
        ).toEqual([]);
        const archived = await agent.request(v2.methods.agent.session.list, {
          cwd: row.cwd,
          _meta: listMeta({ archived: "archived" }),
        });
        expect(archived.sessions[0].title).toBe("Renamed");
        expect(fields(archived.sessions[0]).archived).toBe(true);
        await agent.request("_session/unarchive", { sessionId: row.sessionId });
        expect(
          (await agent.request(v2.methods.agent.session.list, { cwd: row.cwd })).sessions[0].title,
        ).toBe("Renamed");
        await agent.request("_session/list/unsubscribe", { subscriptionId });
        await agent.request("_session/list/unsubscribe", { subscriptionId });
        const copy = await stored("copy", Date.now(), row.sessionId, path.join(row.cwd, "copy"));
        const actual = await vi.importActual<typeof import("@anthropic-ai/claude-agent-sdk")>(
          "@anthropic-ai/claude-agent-sdk",
        );
        await vi.mocked(deleteSession).withImplementation(actual.deleteSession, async () => {
          await agent.request(v2.methods.agent.session.delete, { sessionId: row.sessionId });
        });
        for (const file of [row.file, copy.file])
          await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
        await client.authUpdate(1);
      });
    });

    it.each([false, true])("deletes missing session IDs with sessionIndex=%s", async (indexed) => {
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent, indexed ? indexClient : {});
        // The SDK client turns -32002 on delete into success; call the agent to observe errors.
        const core = agents[0] as AgentHandle & {
          deleteSession(params: v2.DeleteSessionRequest): Promise<v2.DeleteSessionResponse>;
        };
        const actual = await vi.importActual<typeof import("@anthropic-ai/claude-agent-sdk")>(
          "@anthropic-ai/claude-agent-sdk",
        );
        await vi.mocked(deleteSession).withImplementation(actual.deleteSession, async () => {
          for (const sessionId of [randomUUID(), "missing"]) {
            await expect(core.deleteSession({ sessionId })).resolves.toEqual({});
          }
        });
        await client.authUpdate(1);
      });
    });

    it("reports live index changes without transcript writes", async () => {
      const ask = Promise.withResolvers<void>();
      const permission = Promise.withResolvers<v2.RequestPermissionResponse>();
      const finish = Promise.withResolvers<void>();
      scriptTurns(async function* (options) {
        await ask.promise;
        await options.canUseTool!("Bash", { command: "ls" }, {
          signal: new AbortController().signal,
          suggestions: [],
          toolUseID: "toolu_ls",
          requestId: randomUUID(),
        } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
        await finish.promise;
        yield result(options, { total_cost_usd: 1.25 });
      });
      const client = v2Client({ answerPermission: () => permission.promise });
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent, indexClient);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        const row = await stored("state", Date.now(), sessionId);
        await agent.request("_session/list/subscribe", { cwd: row.cwd });
        const last = () => {
          const row = client.listChanges.flatMap((c) => c.sessions).at(-1);
          return row && fields(row);
        };
        const reports = (state: string) =>
          vi.waitFor(() => expect(last()?.state).toBe(state), { timeout: 4000 });
        try {
          await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("work") });
          await reports("running");
          ask.resolve();
          await reports("requires_action");
          permission.resolve({ outcome: { outcome: "selected", optionId: "allow-once" } });
          await reports("running");
          finish.resolve();
          await reports("idle");
          expect(last()).toMatchObject({
            lastTurnEndedAt: expect.any(String),
            cost: { amount: 1.25, currency: "USD" },
          });
        } finally {
          ask.resolve();
          permission.resolve({ outcome: { outcome: "cancelled" } });
          finish.resolve();
        }
        await client.authUpdate(1);
      });
    });

    it.each([false, true])(
      "reports live state and preserves turn observations across restart with autonomous work=%s",
      async (autonomous) => {
        const done = Promise.withResolvers<void>();
        scriptTurns(async function* (options) {
          await done.promise;
          yield result(options, {
            subtype: "error_during_execution",
            is_error: true,
            errors: ["failed"],
            total_cost_usd: 1.25,
          });
        });
        const client = v2Client();
        await client.app.connectWith(connectRouter(), async (agent) => {
          await initializeV2(agent, indexClient);
          const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
          const row = await stored("state", Date.now(), sessionId);
          const get = async () =>
            fields(
              (await agent.request(v2.methods.agent.session.list, { cwd: row.cwd })).sessions[0],
            );
          await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("work") });
          expect((await get()).state).toBe("running");
          done.resolve();
          await vi.waitFor(() =>
            expect(client.updates("state_update").some((u) => u.state === "idle")).toBe(true),
          );
          expect(await get()).toMatchObject({
            state: "error",
            lastTurnEndedAt: expect.any(String),
            cost: { amount: 1.25, currency: "USD" },
          });
          const beforeRestart = await get();
          if (autonomous) {
            sdk.run = async function* (prompts, options) {
              yield result(options, { total_cost_usd: 3.5 });
              const input = prompts[Symbol.asyncIterator]();
              while (!(await input.next()).done);
            };
          }
          await agent.request(v2.methods.agent.providers.set, {
            providerId: "main",
            apiType: "anthropic",
            baseUrl: "https://gateway.example.com",
          });
          expect(await get()).toMatchObject(
            autonomous
              ? {
                  state: "idle",
                  lastTurnEndedAt: expect.any(String),
                  cost: { amount: 3.5, currency: "USD" },
                }
              : {
                  state: beforeRestart.state,
                  lastTurnEndedAt: beforeRestart.lastTurnEndedAt,
                  cost: beforeRestart.cost,
                },
          );
          await client.authUpdate(1);
        });
      },
    );

    it.each(["prompt", "resume", "fork", "configuration"] as const)(
      "allows %s while an index rename waits for Claude Code",
      async (method) => {
        scriptTurns(async function* (options) {
          yield result(options);
        });
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        sdk.renameSession = async () => {
          entered.resolve();
          await release.promise;
        };
        const client = v2Client();
        await client.app.connectWith(connectRouter(), async (agent) => {
          await initializeV2(agent, indexClient);
          const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
          await stored("active", Date.now(), sessionId);
          const renamed = agent.request("_session/rename", {
            sessionId,
            title: "Name",
          });
          await entered.promise;
          const request = () => {
            switch (method) {
              case "prompt":
                return agent.request(v2.methods.agent.session.prompt, {
                  sessionId,
                  prompt: text("work"),
                });
              case "resume":
                return agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
              case "fork":
                return agent.request(v2.methods.agent.session.fork, { sessionId, cwd });
              case "configuration":
                return agent.request(v2.methods.agent.session.setConfigOption, {
                  sessionId,
                  configId: "model",
                  type: "id",
                  value: "claude-sonnet-4-6",
                });
              default:
                throw new Error(`Unexpected request: ${method}`);
            }
          };
          let answered = false;
          const requested = request()
            .then(
              (response) => ({ response }),
              (error: unknown) => ({ error }),
            )
            .finally(() => {
              answered = true;
            });
          try {
            await vi.waitFor(() => expect(answered).toBe(true));
          } finally {
            release.resolve();
          }
          const [, outcome] = await Promise.all([renamed, requested]);
          expect(outcome).toHaveProperty("response");
          await client.authUpdate(1);
        });
      },
    );

    it.each([
      ["_session/rename", "running"],
      ["_session/rename", "requires_action"],
      ["_session/unarchive", "running"],
      ["_session/unarchive", "requires_action"],
    ] as const)("allows %s while the session is %s", async (method, state) => {
      const finish = Promise.withResolvers<void>();
      const permission = Promise.withResolvers<v2.RequestPermissionResponse>();
      scriptTurns(async function* (options) {
        if (state === "requires_action") {
          await options.canUseTool!("Bash", { command: "ls" }, {
            signal: new AbortController().signal,
            suggestions: [],
            toolUseID: "toolu_ls",
            requestId: randomUUID(),
          } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
        } else {
          await finish.promise;
        }
        yield result(options);
      });
      const interrupt = vi.fn(sdkDefaults.interrupt);
      sdk.interrupt = interrupt;
      const client = v2Client({ answerPermission: () => permission.promise });
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent, indexClient);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await stored("active", Date.now(), sessionId);
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("work") });
        try {
          await vi.waitFor(() => expect(v2Session(sessionId).statusState().state).toBe(state));
          const response = await agent.request(
            method,
            method === "_session/unarchive" ? { sessionId } : { sessionId, title: "Name" },
          );
          expect(response).toEqual({});
          expect(v2Session(sessionId).statusState().state).toBe(state);
          expect(interrupt).not.toHaveBeenCalled();
        } finally {
          finish.resolve();
          permission.resolve({ outcome: { outcome: "selected", optionId: "allow-once" } });
        }
        await client.authUpdate(1);
      });
    });

    it("archives a running session without waiting for interrupt acknowledgement", async () => {
      const running = Promise.withResolvers<void>();
      const interrupt = Promise.withResolvers<void>();
      scriptTurns(async function* (options) {
        await running.promise;
        yield result(options);
      });
      sdk.interrupt = () => interrupt.promise;
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent, indexClient);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        const row = await stored("active", Date.now(), sessionId);
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("work") });
        try {
          await agent.request("_session/archive", { sessionId });
        } finally {
          running.resolve();
          interrupt.resolve();
        }
        expect(
          (await agent.request(v2.methods.agent.session.list, { cwd: row.cwd })).sessions,
        ).toEqual([]);
        expect((agents[0] as any).sessions.has(sessionId)).toBe(false);
        await client.authUpdate(1);
      });
    });

    it("keeps a follow-up suggestion arriving during a title write", async () => {
      const suggest = Promise.withResolvers<void>();
      scriptTurns(async function* (options) {
        yield result(options);
        await suggest.promise;
        yield {
          type: "prompt_suggestion",
          suggestion: "Run the tests",
          uuid: randomUUID(),
          session_id: options.sessionId,
        };
      });
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      sdk.renameSession = async () => {
        entered.resolve();
        await release.promise;
      };
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent, { ...indexClient, session: { promptSuggestions: {} } });
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("work") });
        await vi.waitFor(() =>
          expect(client.updates("state_update").some((u) => u.state === "idle")).toBe(true),
        );
        const renamed = agent.request(v2.methods.agent.session.setTitle, {
          sessionId,
          title: "Name",
        });
        await entered.promise;
        try {
          suggest.resolve();
          await vi.waitFor(() =>
            expect(client.updates("prompt_suggestions_update").at(-1)?.suggestions).toEqual([
              expect.objectContaining({ prompt: text("Run the tests") }),
            ]),
          );
        } finally {
          suggest.resolve();
          release.resolve();
        }
        await renamed;
        await client.authUpdate(1);
      });
    });

    it("holds a fork's list row until its response is delivered", async () => {
      const source = await stored("source");
      const forkId = randomUUID();
      const starting = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const initialize = sdk.initializationResult;
      sdk.initializationResult = async () => {
        starting.resolve();
        await release.promise;
        return initialize();
      };
      vi.mocked(forkSession).mockImplementationOnce(async () => {
        await stored("fork", Date.now(), forkId);
        return { sessionId: forkId };
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent, indexClient);
        await agent.request("_session/list/subscribe", { cwd: source.cwd });
        const forked = agent.request(v2.methods.agent.session.fork, {
          sessionId: source.sessionId,
          cwd: source.cwd,
        });
        await starting.promise;
        try {
          const other = await stored("unrelated");
          await vi.waitFor(
            () =>
              expect(
                client.listChanges
                  .flatMap((c) => c.sessions)
                  .some((s) => s.sessionId === other.sessionId),
              ).toBe(true),
            { timeout: 4000 },
          );
          expect(
            client.listChanges.flatMap((c) => c.sessions).some((s) => s.sessionId === forkId),
          ).toBe(false);
        } finally {
          release.resolve();
        }
        expect((await forked).sessionId).toBe(forkId);
        await vi.waitFor(
          () =>
            expect(
              client.listChanges.flatMap((c) => c.sessions).some((s) => s.sessionId === forkId),
            ).toBe(true),
          { timeout: 4000 },
        );
        await client.authUpdate(1);
      });
    });

    it("marks an exited query as failed until a new turn completes", async () => {
      const exit = Promise.withResolvers<void>();
      sdk.run = async function* () {
        yield* [];
        await exit.promise;
        throw new Error("query failed");
      };
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent, indexClient);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        const row = await stored("failure", Date.now(), sessionId);
        exit.resolve();
        await vi.waitFor(() => expect((agents[0] as any).sessions.has(sessionId)).toBe(false));
        const get = async () =>
          fields(
            (await agent.request(v2.methods.agent.session.list, { cwd: row.cwd })).sessions[0],
          );
        expect((await get()).state).toBe("error");
        scriptTurns(async function* (options) {
          yield result(options);
        });
        await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("retry") });
        await vi.waitFor(async () => expect((await get()).state).toBe("idle"));
        await client.authUpdate(1);
      });
    });

    it.each(["acknowledged", "rejected before query end", "rejected after query end"])(
      "keeps the index row idle when cancel is %s",
      async (interruptOutcome) => {
        const interrupted = Promise.withResolvers<void>();
        const interruptResponse = Promise.withResolvers<void>();
        const queryEnd = Promise.withResolvers<void>();
        const failure = Object.assign(
          new Error("Claude Code process terminated by signal SIGTERM"),
          { errorClass: "process_killed_by_signal", signal: "SIGTERM" },
        );
        sdk.interrupt = () => {
          interrupted.resolve();
          return interruptResponse.promise;
        };
        scriptTurns(async function* (options) {
          yield assistantText(options, "Working");
          await queryEnd.promise;
          throw failure;
        });
        const client = v2Client();
        await client.app.connectWith(connectRouter(), async (agent) => {
          await initializeV2(agent, indexClient);
          const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
          const row = await stored("cancelled", Date.now(), sessionId);
          await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("work") });
          const core = agents[0] as AgentHandle & {
            cancel(sessionId: string): Promise<void>;
            sessions: Map<string, unknown>;
          };
          const cancelled = core.cancel(sessionId);
          await interrupted.promise;
          if (interruptOutcome === "rejected after query end") {
            queryEnd.resolve();
            await vi.waitFor(() => expect(core.sessions.has(sessionId)).toBe(false));
          }
          if (interruptOutcome === "acknowledged") interruptResponse.resolve();
          else interruptResponse.reject(failure);
          await cancelled;
          queryEnd.resolve();
          await vi.waitFor(() => expect(core.sessions.has(sessionId)).toBe(false));
          expect(client.updates("state_update").at(-1)).toMatchObject({
            state: "idle",
            stopReason: "cancelled",
          });
          const listed = await agent.request(v2.methods.agent.session.list, { cwd: row.cwd });
          expect(fields(listed.sessions[0]).state).toBe("idle");
          await client.authUpdate(1);
        });
      },
    );

    it("publishes a resumed title without its archive prefix", async () => {
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent, indexClient);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        vi.mocked(getSessionInfo).mockResolvedValue({
          sessionId,
          summary: "[archived] Stored",
          customTitle: "[archived] Stored",
          cwd,
          lastModified: Date.now(),
        });
        await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
        expect(client.updates("session_info_update").some((u) => u.title === "Stored")).toBe(true);
        await client.authUpdate(1);
      });
    });

    it("preserves the turn an old query finishes while its replacement starts", async () => {
      const starts = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const initializing = Promise.withResolvers<void>();
      const initialized = Promise.withResolvers<void>();
      let queries = 0;
      sdk.run = async function* (prompts, options) {
        if (queries++ === 0) {
          await starts.promise;
          yield assistantText(options, "autonomous work");
          await finish.promise;
          yield result(options, {
            subtype: "error_during_execution",
            is_error: true,
            errors: ["failed"],
            total_cost_usd: 2.5,
          });
        }
        const input = prompts[Symbol.asyncIterator]();
        while (!(await input.next()).done);
      };
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent, indexClient);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        const row = await stored("waiting", Date.now(), sessionId);
        const initialize = sdk.initializationResult;
        sdk.initializationResult = async () => {
          initializing.resolve();
          await initialized.promise;
          return initialize();
        };
        const rerouted = agent.request(v2.methods.agent.providers.set, {
          providerId: "main",
          apiType: "anthropic",
          baseUrl: "https://gateway.example.com",
        });
        try {
          await initializing.promise;
          starts.resolve();
          await vi.waitFor(() =>
            expect(client.updates("state_update").at(-1)?.state).toBe("running"),
          );
          initialized.resolve();
          // The replacement is active, while the old query has not returned its result.
          await vi.waitFor(async () =>
            expect(
              await agent.request(v2.methods.agent.session.status, { sessionId }),
            ).toMatchObject({ status: "open", state: { state: "idle" } }),
          );
          const during = (await agent.request(v2.methods.agent.session.list, { cwd: row.cwd }))
            .sessions[0];
          expect(fields(during).state).toBe("running");
        } finally {
          initialized.resolve();
          starts.resolve();
          finish.resolve();
        }
        await rerouted;
        const listed = (await agent.request(v2.methods.agent.session.list, { cwd: row.cwd }))
          .sessions[0];
        expect(fields(listed)).toMatchObject({
          state: "error",
          lastTurnEndedAt: expect.any(String),
          cost: { amount: 2.5, currency: "USD" },
        });
        await client.authUpdate(1);
      });
    });

    it.each(
      (["new", "first turn", "finished", "resumed"] as const).flatMap((state) =>
        (["_session/archive", "_session/unarchive"] as const).map((method) => ({ state, method })),
      ),
    )("$method without a transcript for a $state session", async ({ state, method }) => {
      const finish = Promise.withResolvers<void>();
      scriptTurns(async function* (options) {
        if (state === "first turn") await finish.promise;
        yield result(options);
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent, indexClient);
        let sessionId: string;
        if (state === "resumed") {
          const row = await stored("stored");
          sessionId = row.sessionId;
          await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
          await rm(row.file);
        } else {
          ({ sessionId } = await agent.request(v2.methods.agent.session.new, { cwd }));
        }
        try {
          if (state === "first turn" || state === "finished") {
            await agent.request(v2.methods.agent.session.prompt, {
              sessionId,
              prompt: text("work"),
            });
          }
          if (state === "finished") {
            await vi.waitFor(() =>
              expect(client.updates("state_update").at(-1)?.state).toBe("idle"),
            );
          }
          if (state === "new" || state === "first turn") {
            expect(await agent.request(method, { sessionId })).toEqual({});
          } else {
            await expect(agent.request(method, { sessionId })).rejects.toMatchObject({
              code: -32002,
            });
            expect(
              await agent.request(v2.methods.agent.session.status, { sessionId }),
            ).toMatchObject({ status: "open" });
          }
        } finally {
          finish.resolve();
        }
        await client.authUpdate(1);
      });
    });

    it.each([
      { method: "_session/archive", archived: true },
      { method: "_session/unarchive", archived: false },
    ] as const)(
      "reports $method for a retained session whose query exited",
      async ({ method, archived }) => {
        const exit = Promise.withResolvers<void>();
        sdk.run = async function* () {
          yield* [];
          await exit.promise;
          throw new Error("query stopped");
        };
        const client = v2Client();
        await client.app.connectWith(connectRouter(), async (agent) => {
          await initializeV2(agent, indexClient);
          const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
          await stored("stored", Date.now(), sessionId);
          exit.resolve();
          await vi.waitFor(() => expect((agents[0] as any).stopped.has(sessionId)).toBe(true));
          await agent.request(method, { sessionId });
          expect((agents[0] as any).stopped.has(sessionId)).toBe(!archived);
          expect(
            client
              .updates("session_info_update")
              .map((update) => (update._meta as any)?.jetbrains?.air?.archived),
          ).toContain(archived);
          await client.authUpdate(1);
        });
      },
    );

    it.each(["repo", ""])("rejects a relative session/list cwd %j", async (relative) => {
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent, indexClient);
        await expect(
          agent.request(v2.methods.agent.session.list, { cwd: relative }),
        ).rejects.toMatchObject({ code: -32602 });
        await client.authUpdate(1);
      });
    });

    it("allows delete after close while a title write runs", async () => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      sdk.renameSession = async () => {
        entered.resolve();
        await release.promise;
      };
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent, indexClient);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        const renamed = agent.request(v2.methods.agent.session.setTitle, {
          sessionId,
          title: "Name",
        });
        await entered.promise;
        const closed = agent.request(v2.methods.agent.session.close, { sessionId });
        const deleted = agent.request(v2.methods.agent.session.delete, { sessionId });
        try {
          await agent.request(v2.methods.agent.session.list, { cwd });
        } finally {
          release.resolve();
        }
        await Promise.all([renamed, closed, deleted]);
        expect((agents[0] as any).sessions.has(sessionId)).toBe(false);
        await client.authUpdate(1);
      });
    });

    it("cancels a pending prompt when delete arrives during restart", async () => {
      const initializing = Promise.withResolvers<void>();
      const initialized = Promise.withResolvers<void>();
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent, indexClient);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        const initialize = sdk.initializationResult;
        sdk.initializationResult = async () => {
          initializing.resolve();
          await initialized.promise;
          return initialize();
        };
        const rerouted = agent.request(v2.methods.agent.providers.set, {
          providerId: "main",
          apiType: "anthropic",
          baseUrl: "https://gateway.example.com",
        });
        await initializing.promise;
        const prompt = agent.request(v2.methods.agent.session.prompt, {
          sessionId,
          prompt: text("wait"),
        });
        const rejected = expect(prompt).rejects.toMatchObject({ code: -32800 });
        const deleted = agent.request(v2.methods.agent.session.delete, { sessionId });
        // Native delete waits for session setup before closing what it started.
        initialized.resolve();
        await Promise.all([deleted, rerouted, rejected]);
        expect(client.updates("user_message")).toEqual([]);
        await client.authUpdate(1);
      });
    });

    it.each(["_session/rename", "_session/unarchive"])(
      "keeps a prompt waiting for restart when %s arrives",
      async (method) => {
        const initializing = Promise.withResolvers<void>();
        const initialized = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        scriptTurns(async function* (options) {
          await finish.promise;
          yield result(options);
        });
        const client = v2Client();
        await client.app.connectWith(connectRouter(), async (agent) => {
          await initializeV2(agent, indexClient);
          const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
          await stored("active", Date.now(), sessionId);
          const initialize = sdk.initializationResult;
          sdk.initializationResult = async () => {
            initializing.resolve();
            await initialized.promise;
            return initialize();
          };
          const rerouted = agent.request(v2.methods.agent.providers.set, {
            providerId: "main",
            apiType: "anthropic",
            baseUrl: "https://gateway.example.com",
          });
          await initializing.promise;
          const prompt = agent.request(v2.methods.agent.session.prompt, {
            sessionId,
            prompt: text("first"),
          });
          const renamed = agent.request(method, {
            sessionId,
            title: "Name",
          });
          let mutationFinished = false;
          void renamed.then(
            () => {
              mutationFinished = true;
            },
            () => {},
          );
          try {
            // The restart remains blocked while the mutation has time to reach its handler.
            await new Promise((resolve) => setTimeout(resolve, 30));
            expect(mutationFinished).toBe(false);
            initialized.resolve();
            await Promise.all([rerouted, prompt, renamed]);
            expect(client.updates("user_message").map((u) => u.content)).toEqual([text("first")]);
          } finally {
            initialized.resolve();
            finish.resolve();
            await Promise.allSettled([rerouted, prompt, renamed]);
          }
          await client.authUpdate(1);
        });
      },
    );

    it("keeps the query failure after a restart rejects a waiting prompt", async () => {
      const initializing = Promise.withResolvers<void>();
      const initialized = Promise.withResolvers<void>();
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent, indexClient);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        const row = await stored("active", Date.now() - 1000, sessionId);
        sdk.initializationResult = async () => {
          initializing.resolve();
          await initialized.promise;
          throw new Error("restart failed");
        };
        const rerouted = agent.request(v2.methods.agent.providers.set, {
          providerId: "main",
          apiType: "anthropic",
          baseUrl: "https://gateway.example.com",
        });
        await initializing.promise;
        const prompt = agent.request(v2.methods.agent.session.prompt, {
          sessionId,
          prompt: text("wait"),
        });
        const refused = expect(prompt).rejects.toMatchObject({ code: -32603 });
        initialized.resolve();
        await Promise.all([rerouted, refused]);
        const listed = (await agent.request(v2.methods.agent.session.list, { cwd: row.cwd }))
          .sessions[0];
        expect(fields(listed).state).toBe("error");
        await client.authUpdate(1);
      });
    });
  });

  it("creates a session with v2 MCP servers, config options, and commands", async () => {
    const client = v2Client();
    const response = await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const response = await agent.request(v2.methods.agent.session.new, {
        cwd,
        mcpServers: [
          { type: "stdio", name: "files", command: "/usr/local/bin/mcp-files" },
          { type: "http", name: "linear", url: "https://mcp.linear.app/mcp" },
        ],
      });
      await client.authUpdate(1);
      // The agent's post-setup work runs on a timer.
      await new Promise((resolve) => setTimeout(resolve, 20));
      return response;
    });

    // A v2 stdio server has a `type`, which v1 omits, and may omit its lists.
    expect(sdk.queryOptions[0].mcpServers).toMatchObject({
      files: { type: "stdio", command: "/usr/local/bin/mcp-files", args: [] },
      linear: { type: "http", url: "https://mcp.linear.app/mcp" },
    });
    expect(response).not.toHaveProperty("modes");
    expect(response.configOptions?.map((option) => option.configId)).toEqual(["model", "mode"]);
    for (const option of response.configOptions ?? []) {
      expect(option).not.toHaveProperty("id");
    }
    expect(response.configOptions?.[1]).toMatchObject({ category: "mode", type: "select" });
    // The commands come in the response, so no update repeats them.
    expect(response.availableCommands).toEqual(SESSION_COMMANDS);
    expect(client.updates("available_commands_update")).toEqual([]);
  });

  it("lists the commands in every setup response: resume, resume with replay, and fork", async () => {
    const client = v2Client();
    const responses = await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      const resumed = await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
      const replayed = await agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        replayFrom: { type: "start" },
      });
      const forked = await agent.request(v2.methods.agent.session.fork, { sessionId, cwd });
      await client.authUpdate(1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { resumed, replayed, forked };
    });

    expect(responses.resumed.availableCommands).toEqual(SESSION_COMMANDS);
    expect(responses.replayed.availableCommands).toEqual(SESSION_COMMANDS);
    expect(responses.forked.availableCommands).toEqual(SESSION_COMMANDS);
    expect(client.updates("available_commands_update")).toEqual([]);
  });

  it("sends the commands in an update after the response when reading them for it fails", async () => {
    let commandsRead = 0;
    const commands = sdkDefaults.supportedCommands;
    sdk.supportedCommands = async () => {
      // The first read is the response's; the second is the update's.
      if (++commandsRead === 1) throw new Error("control request failed");
      return commands();
    };
    const client = v2Client();
    const response = await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const response = await agent.request(v2.methods.agent.session.new, { cwd });
      await vi.waitFor(() => expect(client.updates("available_commands_update")).toHaveLength(1));
      return response;
    });

    expect(response).not.toHaveProperty("availableCommands");
    expect(client.updates("available_commands_update")).toEqual([
      { sessionUpdate: "available_commands_update", availableCommands: SESSION_COMMANDS },
    ]);
  });

  it("starts Remote Control after the response when Claude Code asks for it", async () => {
    const initialization = sdkDefaults.initializationResult;
    sdk.initializationResult = async () => ({
      ...(await initialization()),
      remote_control_auto_enable: true,
    });
    const enableRemoteControl = vi.fn(async () => ({
      session_url: "https://claude.ai/code/session_123",
    }));
    sdk.enableRemoteControl = enableRemoteControl;
    // The query stream stays open, as Claude Code's does.
    sdk.run = async function* () {
      await new Promise<never>(() => {});
      yield* [];
    };
    const client = v2Client();
    const noticesAtResponse = await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      await agent.request(v2.methods.agent.session.new, { cwd });
      const atResponse = client.updates("notice").length;
      await vi.waitFor(() => expect(client.updates("notice")).toHaveLength(1));
      await client.authUpdate(1);
      return atResponse;
    });

    expect(noticesAtResponse).toBe(0);
    expect(enableRemoteControl).toHaveBeenCalledExactlyOnceWith(true);
    expect(client.updates("notice")).toEqual([
      {
        sessionUpdate: "notice",
        severity: "info",
        title: "Remote Control connected",
        description:
          "Continue this session from claude.ai/code or the Claude mobile app: https://claude.ai/code/session_123\nRun /remote-control off to disconnect.",
      },
    ]);
  });

  it("holds a prompt back until the notice of Remote Control at session start is sent", async () => {
    const initialization = sdkDefaults.initializationResult;
    sdk.initializationResult = async () => ({
      ...(await initialization()),
      remote_control_auto_enable: true,
    });
    let connect!: () => void;
    const enableRemoteControl = vi.fn(
      () =>
        new Promise<{ session_url?: string }>((resolve) => {
          connect = () => resolve({ session_url: "https://claude.ai/code/session_123" });
        }),
    );
    sdk.enableRemoteControl = enableRemoteControl;
    const echoed = scriptTurns(async function* (options) {
      yield assistantText(options, "Done.");
      yield result(options);
      yield idleState(options);
    });
    const client = v2Client();
    const echoedWhileConnecting = await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await vi.waitFor(() => expect(enableRemoteControl).toHaveBeenCalled());
      const prompted = agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("hi"),
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const whileConnecting = echoed.length;
      connect();
      await prompted;
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      await client.authUpdate(1);
      return whileConnecting;
    });

    expect(echoedWhileConnecting).toBe(0);
    expect(echoed).toHaveLength(1);
    expect(client.updates("notice")).toHaveLength(1);
  });

  it("rejects session/new with the reason Claude Code gave for not starting", async () => {
    sdk.initializationResult = async () => {
      throw startupFailure("proxy_invalid", 'Invalid proxy URL in HTTPS_PROXY: "not a url".');
    };
    const { app, authUpdate } = v2Client();
    await app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      await expect(agent.request(v2.methods.agent.session.new, { cwd })).rejects.toMatchObject({
        code: -32603,
        message: 'Internal error: Invalid proxy URL in HTTPS_PROXY: "not a url".',
        data: { startupFailureReason: "proxy_invalid" },
      });
      await authUpdate(1);
    });
  });

  it("rejects session/new for a CLAUDE_CODE_EXECUTABLE whose Claude Code is too old for stdin", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "/opt/claude");
    // What Claude Code 2.1.326 exits with.
    const failure =
      "Claude Code process exited with code 1. stderr: error: unknown option '--initialize-fields=settings'";
    sdk.initializationResult = async () => {
      throw new Error(failure);
    };
    const { app, authUpdate } = v2Client();
    await app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      await expect(agent.request(v2.methods.agent.session.new, { cwd })).rejects.toMatchObject({
        code: -32603,
        message: expect.stringContaining(
          "The Claude Code that CLAUDE_CODE_EXECUTABLE names (/opt/claude) is too old",
        ),
        data: { details: failure },
      });
      await authUpdate(1);
    });
  });

  it.each([
    ["session/new", v2.methods.agent.session.new],
    ["session/options", v2.methods.agent.session.options],
  ])("rejects %s when Claude Code skipped a settings file", async (_name, method) => {
    const errors = [
      { file: "/home/u/.claude/settings.json", path: "", message: "Invalid or malformed JSON" },
    ];
    sdk.getSettings = async () => ({ applied: {}, errors });
    const close = vi.fn();
    sdk.close = close;
    const { app, authUpdate } = v2Client();
    await app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      await expect(agent.request(method, { cwd })).rejects.toMatchObject({
        code: -32603,
        message:
          "Internal error: Claude Code skipped the invalid settings file /home/u/.claude/settings.json " +
          "(Invalid or malformed JSON), so its permission rules, sandbox settings and hooks would not apply. " +
          "Fix the file and start the session again.",
        data: { settingsErrors: errors },
      });
      expect(close).toHaveBeenCalledOnce();
      expect((agents[0] as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0);
      await authUpdate(1);
    });
  });

  it("rejects an MCP transport that v1 cannot express", async () => {
    const { app, authUpdate } = v2Client();
    await app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      await expect(
        agent.request(v2.methods.agent.session.new, {
          cwd,
          mcpServers: [{ type: "_custom", name: "custom" }],
        }),
      ).rejects.toMatchObject({ code: -32602 });
      await authUpdate(1);
    });
    expect(sdk.queryOptions).toHaveLength(0);
  });

  it.each<{ name: string; mcpServers: v2.McpServer[]; data: Record<string, string> }>([
    {
      name: "two MCP servers with the same name",
      mcpServers: [
        { type: "stdio", name: "files", command: "/usr/local/bin/mcp-files" },
        { type: "http", name: "files", url: "https://mcp.example.com/mcp" },
      ],
      data: { name: "files" },
    },
    {
      name: "a stdio MCP server whose command is not an absolute path",
      mcpServers: [{ type: "stdio", name: "files", command: "npx", args: ["mcp-files"] }],
      data: { name: "files", command: "npx" },
    },
  ])("rejects $name in new, resume, and fork", async ({ mcpServers, data }) => {
    const { app, authUpdate } = v2Client();
    const invalid = { code: -32602, data };
    await app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      await expect(
        agent.request(v2.methods.agent.session.new, { cwd, mcpServers }),
      ).rejects.toMatchObject(invalid);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await expect(
        agent.request(v2.methods.agent.session.resume, { sessionId, cwd, mcpServers }),
      ).rejects.toMatchObject(invalid);
      await expect(
        agent.request(v2.methods.agent.session.resume, {
          sessionId,
          cwd,
          mcpServers,
          replayFrom: { type: "start" },
        }),
      ).rejects.toMatchObject(invalid);
      await expect(
        agent.request(v2.methods.agent.session.fork, { sessionId, cwd, mcpServers }),
      ).rejects.toMatchObject(invalid);
      await authUpdate(1);
    });
    // Only the session without MCP servers started.
    expect(sdk.queryOptions).toHaveLength(1);
  });

  it.each([
    ["a mode it does not support", { mode: "_custom", content: text("Be brief.") }],
    [
      "content other than text",
      { mode: "append", content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }] },
    ],
  ] as const)(
    "rejects a systemPrompt with %s on resume of the active session and on fork, and copies nothing",
    async (_case, systemPrompt) => {
      const { app, authUpdate } = v2Client();
      const invalid = { code: -32602, data: { systemPrompt: expect.anything() } };
      await app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        vi.mocked(forkSession).mockClear();
        await expect(
          agent.request(v2.methods.agent.session.resume, {
            sessionId,
            cwd,
            systemPrompt: systemPrompt as v2.SystemPrompt,
          }),
        ).rejects.toMatchObject(invalid);
        await expect(
          agent.request(v2.methods.agent.session.fork, {
            sessionId,
            cwd,
            systemPrompt: systemPrompt as v2.SystemPrompt,
          }),
        ).rejects.toMatchObject(invalid);
        await authUpdate(1);
      });
      expect(forkSession).not.toHaveBeenCalled();
      expect(sdk.queryOptions).toHaveLength(1);
    },
  );

  it("restarts the active session with the additional directories that a resume brings", async () => {
    const extra = await mkdtemp(path.join(tempDir, "extra-"));
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        additionalDirectories: [extra],
      });
      await vi.waitFor(() => expect(sdk.queryOptions).toHaveLength(2));
      await client.authUpdate(1);
    });

    expect(sdk.queryOptions[1]).toMatchObject({
      resume: sdk.queryOptions[0].sessionId,
      additionalDirectories: [extra],
    });
  });

  it("keeps the active session when its restart with other additional directories fails", async () => {
    const extra = await mkdtemp(path.join(tempDir, "extra-"));
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      sdk.initializationResult = async () => {
        throw new Error("restart failed");
      };
      await expect(
        agent.request(v2.methods.agent.session.resume, {
          sessionId,
          cwd,
          additionalDirectories: [extra],
        }),
      ).rejects.toMatchObject({ code: -32603 });
      // Still active: a request that needs an active session gets its answer.
      await agent.request(v2.methods.agent.session.setConfigOption, {
        sessionId,
        configId: "mode",
        type: "id",
        value: "plan",
      });
      await client.authUpdate(1);
    });
  });

  it("lists, resumes, closes, and deletes sessions", async () => {
    const { app, authUpdate } = v2Client();
    await app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      expect(await agent.request(v2.methods.agent.session.list, {})).toEqual({
        sessions: [
          {
            sessionId: "11111111-2222-4333-8444-555555555555",
            cwd: "/workspace/project",
            title: "Fix the build",
            updatedAt: "2026-10-01T00:00:00.000Z",
          },
        ],
      });
      // A list for a cwd reports that cwd, not the one the transcript recorded.
      const filtered = await agent.request(v2.methods.agent.session.list, { cwd });
      expect(filtered.sessions.map((session) => session.cwd)).toEqual([cwd]);

      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.close, { sessionId });
      // A closed session is resumed from its transcript.
      const resumed = await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
      expect(sdk.queryOptions.at(-1)?.resume).toBe(sessionId);
      expect(resumed).not.toHaveProperty("modes");
      expect(resumed.configOptions?.map((option) => option.configId)).toEqual(["model", "mode"]);

      // Both cores replay only from the start. Another cursor is rejected,
      // and the session is not resumed without its replay.
      const queries = sdk.queryOptions.length;
      await agent.request(v2.methods.agent.session.close, { sessionId });
      await expect(
        agent.request(v2.methods.agent.session.resume, {
          sessionId,
          cwd,
          replayFrom: { type: "_message", messageId: "m" },
        }),
      ).rejects.toMatchObject({
        code: -32602,
        message: expect.stringContaining("Replaying from a _message cursor is not supported"),
      });
      expect(sdk.queryOptions).toHaveLength(queries);

      await agent.request(v2.methods.agent.session.delete, { sessionId });
      await authUpdate(1);
    });
  });

  describe("session/status", () => {
    /** Stores a transcript of `sessionId`, as Claude Code does at the first prompt. */
    async function storeTranscript(sessionId: string, content = "{}\n") {
      const project = path.join(tempDir, "claude", "projects", "-project");
      await mkdir(project, { recursive: true });
      await writeFile(path.join(project, `${sessionId}.jsonl`), content);
    }
    const status = (agent: v2.ClientContext, sessionId: string) =>
      agent.request(v2.methods.agent.session.status, { sessionId });
    const unknown = (sessionId: string) => ({ code: -32002, data: { sessionId } });

    it("answers from memory and the stored transcript, and starts or sends nothing", async () => {
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const neverUsed = randomUUID();
        await expect(status(agent, neverUsed)).rejects.toMatchObject(unknown(neverUsed));
        // Not a UUID: no file is looked up under such a name.
        await expect(status(agent, "../settings")).rejects.toMatchObject(unknown("../settings"));

        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await client.authUpdate(1);
        // The agent's post-setup work runs on a timer.
        await new Promise((resolve) => setTimeout(resolve, 20));
        const sent = client.sessionUpdates.length;
        // The state as a `state_update` snapshot holds it, with the session's list.
        expect(await status(agent, sessionId)).toEqual({
          status: "open",
          state: { state: "idle", background: [] },
        });

        await agent.request(v2.methods.agent.session.close, { sessionId });
        // Claude Code writes the transcript at the first prompt: none is stored.
        await expect(status(agent, sessionId)).rejects.toMatchObject(unknown(sessionId));
        // An empty transcript holds no conversation to resume.
        await storeTranscript(sessionId, "");
        await expect(status(agent, sessionId)).rejects.toMatchObject(unknown(sessionId));
        await storeTranscript(sessionId);
        expect(await status(agent, sessionId)).toEqual({ status: "saved" });

        expect(sdk.queryOptions).toHaveLength(1);
        expect(client.sessionUpdates).toHaveLength(sent);
      });
    });

    it("answers a session whose query ended without session/close from its transcript", async () => {
      // Claude Code exits right after it started.
      sdk.run = async function* () {};
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await vi.waitFor(() => expect(v2Session(sessionId)).toBeUndefined());

        await expect(status(agent, sessionId)).rejects.toMatchObject(unknown(sessionId));
        await storeTranscript(sessionId);
        expect(await status(agent, sessionId)).toEqual({ status: "saved" });
        await client.authUpdate(1);
      });
    });

    it("answers saved while a resume still starts the session, without waiting for it", async () => {
      const sessionId = randomUUID();
      await storeTranscript(sessionId);
      let started!: () => void;
      const starting = new Promise<void>((resolve) => {
        started = resolve;
      });
      const initialization = sdk.initializationResult;
      sdk.initializationResult = async () => {
        await starting;
        return initialization();
      };
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const resumed = agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
        await vi.waitFor(() => expect(sdk.queryOptions).toHaveLength(1));

        expect(await status(agent, sessionId)).toEqual({ status: "saved" });

        started();
        await resumed;
        expect(await status(agent, sessionId)).toMatchObject({ status: "open" });
        await client.authUpdate(1);
      });
    });

    it("reports a session that waits for a permission as requires_action", async () => {
      let answer!: (response: v2.RequestPermissionResponse) => void;
      scriptTurns(async function* (options) {
        await options.canUseTool!("Bash", { command: "ls" }, {
          signal: new AbortController().signal,
          suggestions: [],
          toolUseID: "toolu_ls",
          requestId: randomUUID(),
        } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
        yield result(options);
        yield idleState(options);
      });
      const client = v2Client({
        answerPermission: (() =>
          new Promise<v2.RequestPermissionResponse>((resolve) => {
            answer = resolve;
          })) as unknown as () => v2.RequestPermissionResponse,
      });
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("go") });
        await vi.waitFor(() => expect(client.permissionRequests).toHaveLength(1));
        await vi.waitFor(() =>
          expect(turnTrace(client.sessionUpdates).at(-1)).toBe("requires_action"),
        );

        expect(await agent.request(v2.methods.agent.session.status, { sessionId })).toEqual({
          status: "open",
          state: { state: "requires_action", background: [] },
        });

        answer({ outcome: { outcome: "selected", optionId: "allow-once" } });
        await vi.waitFor(() => expect(turnTrace(client.sessionUpdates).at(-1)).toMatch(/^idle/));
        await client.authUpdate(1);
      });
      // The status request added no state to the turn's.
      expect(turnTrace(client.sessionUpdates)).toEqual([
        "user_message",
        "running",
        "requires_action",
        "running",
        "idle end_turn",
      ]);
    });
  });

  describe("_session/read", () => {
    const read = (
      agent: v2.ClientContext,
      sessionId: string,
      replayFrom?: { type: "start" } | { type: "cursor"; cursorId: string },
      cancellationSignal?: AbortSignal,
    ) =>
      agent.request<{ cursorId?: string }>(
        "_session/read",
        { sessionId, replayFrom },
        { cancellationSignal },
      );

    beforeEach(async () => {
      const actual = await vi.importActual<typeof import("@anthropic-ai/claude-agent-sdk")>(
        "@anthropic-ai/claude-agent-sdk",
      );
      vi.mocked(getSessionMessages).mockImplementation(actual.getSessionMessages);
    });

    afterEach(() => {
      vi.mocked(getSessionMessages).mockReset();
    });

    it("follows detached root and child history with v2 replay delimiters", async () => {
      const sessionId = randomUUID();
      const childId = "abc123";
      const rootPrompt = randomUUID();
      const launch = randomUUID();
      const childPrompt = randomUUID();
      const childReply = randomUUID();
      const pendingRead = (id: string) => ({
        type: "tool_use",
        id,
        name: "Read",
        input: { file_path: path.join(cwd, "readme.md") },
      });
      const root = [
        transcriptRecord(sessionId, rootPrompt, null, { role: "user", content: "Explore it" }),
        transcriptRecord(sessionId, launch, rootPrompt, {
          id: "msg_launch",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_agent",
              name: "Agent",
              input: { prompt: "Look around", description: "Explore" },
            },
          ],
        }),
        { type: "custom-title", sessionId, customTitle: "Stored history" },
      ];
      const child = [
        transcriptRecord(sessionId, childPrompt, null, { role: "user", content: "Look around" }),
        transcriptRecord(sessionId, childReply, childPrompt, {
          id: "msg_child",
          role: "assistant",
          content: text("Found the entry point"),
        }),
      ];
      const meta = { agentType: "Explore", name: "scout", toolUseId: "toolu_agent" };
      await writeSubagentHistory(sessionId, root, childId, meta, child);
      const client = v2Client();
      const wire: v2.AnyMessage[] = [];
      const stream = connectRouter(undefined, (message) => wire.push(message));

      await client.app.connectWith(stream, async (agent) => {
        const initialized = await initializeV2(agent);
        expect(initialized._meta?.sessionRead).toEqual({
          supported: true,
          subagents: {},
          filters: { subagents: {} },
        });
        const { cursorId } = await read(agent, sessionId, { type: "start" });
        expect(cursorId).toEqual(expect.any(String));
        expect(client.sessionUpdates.slice(-5)).toMatchObject([
          { sessionId, update: { sessionUpdate: "subagent_update", sessionId: childId } },
          { sessionId: childId, update: { sessionUpdate: "replay_complete" } },
          { sessionId, update: { sessionUpdate: "cursor_update", cursorId } },
          { sessionId, update: { sessionUpdate: "replay_complete" } },
          { sessionId, update: { sessionUpdate: "session_info_update", title: "Stored history" } },
        ]);
        // The v2 client decoder strips the experimental capability from the update.
        expect(wire).toContainEqual(
          expect.objectContaining({
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "cursor_update",
                cursorId,
                capabilities: { read: {} },
                anchor: { type: "user_message", messageId: rootPrompt, position: "after" },
              },
            },
          }),
        );
        expect(client.sessionUpdates).toContainEqual({
          sessionId: childId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "msg_child",
            content: text("Found the entry point")[0],
          },
        });
        expect(client.updates("state_update")).toEqual([]);
        expect(await agent.request(v2.methods.agent.session.status, { sessionId })).toEqual({
          status: "saved",
        });
        await expect(
          agent.request(v2.methods.agent.session.status, { sessionId: childId }),
        ).rejects.toMatchObject({ code: -32002 });

        // The custom `_subagent_status` variant reaches the client through the v2 SDK.
        client.sessionUpdates.length = 0;
        await agent.request("_session/read", {
          sessionId,
          replayFrom: { type: "start" },
          filters: { subagents: "status" },
        });
        expect(client.sessionUpdates).toContainEqual({
          sessionId,
          update: {
            sessionUpdate: "_subagent_status",
            subagents: [
              expect.objectContaining({
                sessionId: childId,
                agentType: "Explore",
                size: expect.any(Number),
              }),
            ],
          },
        });

        child.push(
          transcriptRecord(sessionId, randomUUID(), childReply, {
            id: "msg_append",
            role: "assistant",
            content: [...text("Found the test too"), pendingRead("toolu_child")],
          }),
        );
        await writeSubagentHistory(sessionId, root, childId, meta, child);
        client.sessionUpdates.length = 0;
        const next = await agent.request<{ cursorId?: string }>("_session/read", {
          sessionId,
          cwd,
          replayFrom: { type: "cursor", cursorId },
        });
        expect(next.cursorId).not.toBe(cursorId);
        expect(client.sessionUpdates).toMatchObject([
          {
            sessionId: childId,
            update: { sessionUpdate: "agent_message", messageId: "msg_append" },
          },
          {
            sessionId: childId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: text("Found the test too")[0],
            },
          },
          {
            sessionId: childId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "toolu_child",
              status: "pending",
            },
          },
          { sessionId: childId, update: { sessionUpdate: "replay_complete" } },
          { sessionId, update: { sessionUpdate: "cursor_update", cursorId: next.cursorId } },
          { sessionId, update: { sessionUpdate: "replay_complete" } },
          { sessionId, update: { sessionUpdate: "session_info_update", title: "Stored history" } },
        ]);

        const newPrompt = randomUUID();
        root.push(
          transcriptRecord(sessionId, newPrompt, launch, { role: "user", content: "Check it" }),
          transcriptRecord(sessionId, randomUUID(), newPrompt, {
            id: "msg_open",
            role: "assistant",
            content: [pendingRead("toolu_root")],
          }),
        );
        await writeSubagentHistory(sessionId, root, childId, meta, child);
        client.sessionUpdates.length = 0;
        const latest = await read(agent, sessionId, { type: "cursor", cursorId: next.cursorId! });
        expect(latest.cursorId).not.toBe(next.cursorId);
        expect(client.sessionUpdates).toMatchObject([
          { sessionId, update: { sessionUpdate: "user_message", messageId: newPrompt } },
          {
            sessionId,
            update: { sessionUpdate: "user_message_chunk", content: text("Check it")[0] },
          },
          {
            sessionId,
            update: { sessionUpdate: "cursor_update", cursorId: `before:${newPrompt}` },
          },
          {
            sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "toolu_root",
              status: "pending",
            },
          },
          { sessionId, update: { sessionUpdate: "cursor_update", cursorId: latest.cursorId } },
          { sessionId, update: { sessionUpdate: "replay_complete" } },
          { sessionId, update: { sessionUpdate: "session_info_update", title: "Stored history" } },
        ]);
        expect(sdk.queryOptions).toEqual([]);
      });
    });

    it.each(["results", "third call", "streamed call"] as const)(
      "keeps a cursor valid while the results of parallel tool calls of a child arrive: %s",
      async (variant) => {
        const sessionId = randomUUID();
        const childId = "abc123";
        const prompt = randomUUID();
        const root = [
          transcriptRecord(sessionId, prompt, null, { role: "user", content: "Explore it" }),
          transcriptRecord(sessionId, randomUUID(), prompt, {
            id: "msg_launch",
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "toolu_agent",
                name: "Agent",
                input: { prompt: "Read the files", description: "Explore" },
              },
            ],
          }),
        ];
        const records = parallelToolCallRecords(variant).map((record) => ({
          sessionId,
          cwd,
          ...record,
        }));
        const meta = { agentType: "Explore", toolUseId: "toolu_agent" };
        // The prompt and the two tool_use records: the cursor comes after `p134`.
        await writeSubagentHistory(sessionId, root, childId, meta, records.slice(0, 3));
        const client = v2Client();
        await client.app.connectWith(connectRouter(), async (agent) => {
          await initializeV2(agent);
          let { cursorId } = await read(agent, sessionId, { type: "start" });
          for (let count = 4; count <= records.length; count++) {
            await writeSubagentHistory(sessionId, root, childId, meta, records.slice(0, count));
            ({ cursorId } = await read(agent, sessionId, { type: "cursor", cursorId: cursorId! }));
          }
          const completed = client.sessionUpdates.flatMap(({ update }) =>
            update.sessionUpdate === "tool_call_update" && update.status === "completed"
              ? [update.toolCallId]
              : [],
          );
          expect(completed).toEqual(expect.arrayContaining(["toolu_1", "toolu_2"]));
        });
      },
    );

    it("delivers the current title after replay without changing the saved cursor", async () => {
      const sessionId = randomUUID();
      const project = path.join(tempDir, "claude", "projects", "-project");
      const transcript = path.join(project, `${sessionId}.jsonl`);
      await writeTranscript(project, sessionId, [
        transcriptRecord(sessionId, randomUUID(), null, { role: "user", content: "Build it" }),
      ]);
      await writeCustomTitleSidecar(transcript, "Original");
      const actual = await vi.importActual<typeof import("@anthropic-ai/claude-agent-sdk")>(
        "@anthropic-ai/claude-agent-sdk",
      );
      vi.mocked(getSessionMessages).mockImplementationOnce(async (...args) => {
        const messages = await actual.getSessionMessages(...args);
        // Rename between the first render and its confirmation.
        await writeCustomTitleSidecar(transcript, "Renamed");
        return messages;
      });

      const client = v2Client();
      let saved!: { type: "cursor"; cursorId: string };
      const titleUpdates = (title: string | null) => [
        { sessionId, update: { sessionUpdate: "replay_complete" } },
        { sessionId, update: { sessionUpdate: "session_info_update", title } },
      ];
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { cursorId } = await read(agent, sessionId, { type: "start" });
        expect(cursorId).toEqual(expect.any(String));
        expect(client.sessionUpdates.slice(-2)).toEqual(titleUpdates("Original"));
        saved = { type: "cursor", cursorId: cursorId! };
        const expectTitle = async (title: string | null) => {
          client.sessionUpdates.length = 0;
          expect(await read(agent, sessionId, saved)).toEqual({ cursorId });
          expect(client.sessionUpdates).toEqual(titleUpdates(title));
        };
        await expectTitle("Renamed");
        vi.mocked(getSessionMessages).mockClear();
        await expectTitle("Renamed");
        expect(getSessionMessages).not.toHaveBeenCalled();
        await rm(customTitleSidecarPath(transcript));
        await expectTitle(null);
      });

      const reconnect = v2Client();
      await reconnect.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        expect(await read(agent, sessionId, saved)).toEqual({ cursorId: saved.cursorId });
        expect(reconnect.sessionUpdates).toEqual(titleUpdates(null));
      });
    });

    it("keeps the AI title when an append moves it out of the 64 KB windows", async () => {
      const sessionId = randomUUID();
      const project = path.join(tempDir, "claude", "projects", "-project");
      const large = "x".repeat(70_000);
      const prompt = randomUUID();
      const records: Record<string, unknown>[] = [
        transcriptRecord(sessionId, prompt, null, { role: "user", content: large }),
        { type: "ai-title", sessionId, aiTitle: "Generated" },
      ];
      await writeTranscript(project, sessionId, records);
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { cursorId } = await read(agent, sessionId, { type: "start" });
        expect(client.sessionUpdates.at(-1)).toEqual({
          sessionId,
          update: { sessionUpdate: "session_info_update", title: "Generated" },
        });

        records.push(
          transcriptRecord(sessionId, randomUUID(), prompt, {
            id: "msg_large",
            role: "assistant",
            content: text(large),
          }),
        );
        await writeTranscript(project, sessionId, records);
        client.sessionUpdates.length = 0;
        await read(agent, sessionId, { type: "cursor", cursorId: cursorId! });
        expect(client.sessionUpdates.at(-1)).toEqual({
          sessionId,
          update: { sessionUpdate: "session_info_update", title: "Generated" },
        });
      });
    });

    it.each([
      ["a close", -32600],
      ["a delete", -32600],
      ["request cancellation", -32800],
    ])("discards a pending replay on %s", async (interruption, code) => {
      const sessionId = randomUUID();
      const project = path.join(tempDir, "claude", "projects", "-project");
      await mkdir(project, { recursive: true });
      await writeFile(
        path.join(project, `${sessionId}.jsonl`),
        JSON.stringify(
          transcriptRecord(sessionId, randomUUID(), null, { role: "user", content: "Build it" }),
        ) + "\n",
      );
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      vi.mocked(getSessionMessages).mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return [];
      });
      const controller = new AbortController();
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const pending = read(agent, sessionId, undefined, controller.signal);
        const deleting = Promise.withResolvers<void>();
        const deleted = Promise.withResolvers<void>();
        let deletion: Promise<v2.DeleteSessionResponse> | undefined;
        const open = { code: -32600, data: { reason: "session_already_open" } };
        await entered.promise;
        try {
          await expect(
            agent.request(v2.methods.agent.session.resume, { sessionId, cwd }),
          ).rejects.toMatchObject(open);
          if (interruption === "a close") {
            expect(await agent.request(v2.methods.agent.session.close, { sessionId })).toEqual({});
          } else if (interruption === "a delete") {
            vi.mocked(deleteSession).mockImplementationOnce(async () => {
              deleting.resolve();
              await deleted.promise;
            });
            deletion = agent.request(v2.methods.agent.session.delete, { sessionId });
            await deleting.promise;
          } else {
            controller.abort();
            await agent.request(v2.methods.agent.session.status, { sessionId });
          }
        } finally {
          release.resolve();
        }
        try {
          await expect(pending).rejects.toMatchObject({ code });
          if (deletion) await expect(read(agent, sessionId)).rejects.toMatchObject(open);
        } finally {
          deleted.resolve();
          await deletion;
        }
        expect(client.sessionUpdates).toEqual([]);
        await expect(read(agent, sessionId)).resolves.toEqual({});
        expect(client.sessionUpdates.at(-1)?.update).toEqual({ sessionUpdate: "replay_complete" });
        expect(sdk.queryOptions).toEqual([]);
      });
    });

    it("refuses an opening and open session", async () => {
      const sessionId = randomUUID();
      const release = Promise.withResolvers<void>();
      const initialize = sdk.initializationResult;
      sdk.initializationResult = async () => {
        await release.promise;
        return initialize();
      };
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const opened = agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
        const open = { code: -32600, data: { reason: "session_already_open" } };
        try {
          await vi.waitFor(() => expect(sdk.queryOptions).toHaveLength(1));
          await expect(read(agent, sessionId)).rejects.toMatchObject(open);
        } finally {
          release.resolve();
        }
        await opened;
        await expect(read(agent, sessionId)).rejects.toMatchObject(open);
        await client.authUpdate(1);
      });
    });
  });

  describe("session/set_title", () => {
    it("titles an active session through Claude Code and publishes the stored title", async () => {
      const renameSession = vi.fn(sdkDefaults.renameSession);
      sdk.renameSession = renameSession;
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        client.sessionUpdates.length = 0;
        const response = await agent.request(v2.methods.agent.session.setTitle, {
          sessionId,
          title: "  Investigate\n OAuth   timeout ",
        });
        expect(response).toEqual({ title: "Investigate OAuth timeout" });
        expect(renameSession).toHaveBeenCalledWith("Investigate OAuth timeout", sessionId);
        expect(client.sessionUpdates).toEqual([
          {
            sessionId,
            update: { sessionUpdate: "session_info_update", title: "Investigate OAuth timeout" },
          },
        ]);
        await client.authUpdate(1);
      });
    });

    it("titles the query that a resume started while the rename ran", async () => {
      let release!: () => void;
      const renameSession = vi.fn(async (_title: string, _sessionId?: string) => {
        if (renameSession.mock.calls.length === 1) {
          await new Promise<void>((resolve) => (release = resolve));
        }
      });
      sdk.renameSession = renameSession;
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        const renamed = agent.request(v2.methods.agent.session.setTitle, {
          sessionId,
          title: "Mine",
        });
        await vi.waitFor(() => expect(renameSession).toHaveBeenCalledTimes(1));
        await agent.request(v2.methods.agent.session.close, { sessionId });
        await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
        release();
        expect(await renamed).toEqual({ title: "Mine" });
        expect(renameSession.mock.calls).toEqual([
          ["Mine", sessionId],
          ["Mine", sessionId],
        ]);
        await client.authUpdate(1);
      });
    });

    it("titles a stored session that is not active in its transcript", async () => {
      const sessionId = randomUUID();
      const dir = path.join(tempDir, "claude", "projects", encodeProjectPath(cwd));
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, `${sessionId}.jsonl`);
      const prompt = { type: "user", sessionId, cwd, message: { role: "user", content: "hi" } };
      await writeFile(file, JSON.stringify(prompt) + "\n");
      const { app, authUpdate } = v2Client();
      await app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        expect(
          await agent.request(v2.methods.agent.session.setTitle, { sessionId, title: "Stored" }),
        ).toEqual({ title: "Stored" });
        await authUpdate(1);
      });
      const records = (await readFile(file, "utf8"))
        .trim()
        .split("\n")
        .slice(-2)
        .map((line) => JSON.parse(line));
      expect(records).toEqual([
        { type: "custom-title", customTitle: "Stored", sessionId },
        { type: "agent-name", agentName: "Stored", sessionId },
      ]);
    });

    it.each([
      ["an unknown session", { sessionId: randomUUID(), title: "Title" }, -32002],
      ["a title that is empty once normalized", { sessionId: randomUUID(), title: " \n " }, -32602],
    ])("refuses %s", async (_case, params, code) => {
      const { app, authUpdate } = v2Client();
      await app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await expect(
          agent.request(v2.methods.agent.session.setTitle, params),
        ).rejects.toMatchObject({ code });
        await authUpdate(1);
      });
    });
  });

  it("keeps the model that the client passes to a new session over `settings.model`", async () => {
    sdk.initializationResult = async () => ({ models: catalogRows({}) });
    sdk.getSettings = async () =>
      cliSettingsReport({ user: { model: "opus[1m]" }, model: "claude-sonnet-5-5" });
    const setModel = vi.fn(sdkDefaults.setModel);
    sdk.setModel = setModel;
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { configOptions } = await agent.request(v2.methods.agent.session.new, {
        cwd,
        _meta: { claudeCode: { options: { model: "sonnet" } } },
      });
      expect(configOptions?.find((option) => option.configId === "model")).toMatchObject({
        currentValue: "sonnet",
      });
      await client.authUpdate(1);
    });

    expect(setModel).not.toHaveBeenCalled();
  });

  it("offers a resumed Fable 5.2 session's model as `fable`, as a new session lists it, when `settings.model` names another model", async () => {
    // On resume, the CLI lists the transcript's Fable row under its id, with no `fable` row.
    const row = (value: string, resolvedModel: string, displayName: string) => ({
      value,
      resolvedModel,
      displayName,
      description: "",
    });
    sdk.initializationResult = async () => ({
      models: [
        row("default", "claude-opus-5-5", "Default (recommended)"),
        row("claude-fable-5-2", "claude-fable-5-2", "Fable 5.2"),
      ],
    });
    const setModel = vi.fn(sdkDefaults.setModel);
    sdk.setModel = setModel;
    scriptTurns();
    let model: unknown;
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.close, { sessionId });
      sdk.getSettings = async () =>
        cliSettingsReport({ user: { model: "claude-opus-5-5" }, model: "claude-fable-5-2" });
      vi.mocked(getSessionMessages).mockResolvedValueOnce([
        transcriptEntry("assistant", randomUUID(), {
          id: "msg_fable",
          role: "assistant",
          model: "claude-fable-5-2",
          content: [{ type: "text", text: "ok" }],
        }),
      ] as unknown as Awaited<ReturnType<typeof getSessionMessages>>);
      const resumed = await agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        replayFrom: { type: "start" },
      });
      model = resumed.configOptions?.find((option) => option.configId === "model");
      await client.authUpdate(1);
    });

    expect(model).toMatchObject({
      currentValue: "fable",
      options: [{ value: "default" }, { value: "fable", name: "Fable 5.2" }],
    });
    expect(setModel).not.toHaveBeenCalled();
  });

  it("preserves a pending request when changed-root resume is refused, and accepts an MCP update", async () => {
    const answer = Promise.withResolvers<v2.RequestPermissionResponse>();
    const client = v2Client({
      answerPermission: () => answer.promise as unknown as v2.RequestPermissionResponse,
    });
    scriptTurns(
      async function* (options) {
        yield toolUseMessage(options, "toolu_wait", "Bash", { command: "ls" });
        await options.canUseTool!(
          "Bash",
          { command: "ls" },
          {
            signal: new AbortController().signal,
            suggestions: [],
            toolUseID: "toolu_wait",
            requestId: randomUUID(),
          },
        );
        yield toolResultMessage(options, "toolu_wait", {});
        yield result(options);
      },
      async function* (options) {
        yield result(options);
      },
    );
    sdk.setMcpServers = vi.fn(sdkDefaults.setMcpServers);
    const extra = await mkdtemp(path.join(tempDir, "extra-"));
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("work") });
      await vi.waitFor(() => expect(client.permissionRequests).toHaveLength(1));
      const session = v2Session(sessionId);
      const request = client.permissionRequests[0];
      await expect(
        agent.request(v2.methods.agent.session.resume, {
          sessionId,
          cwd,
          additionalDirectories: [extra],
        }),
      ).rejects.toMatchObject({ code: -32602 });
      expect(v2Session(sessionId)).toBe(session);
      expect(sdk.queryOptions).toHaveLength(1);
      expect(client.cancelledRequests).toEqual([]);
      const before = client.sessionUpdates.length;
      await agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        replayFrom: { type: "start" },
        mcpServers: [{ type: "http", name: "github", url: "https://github.dev/mcp" }],
      });
      expect(client.sessionUpdates.slice(before).at(-1)).toMatchObject({
        sessionId,
        update: { sessionUpdate: "state_update", state: "requires_action", background: [] },
      });
      expect(sdk.setMcpServers).toHaveBeenCalledExactlyOnceWith({
        github: expect.objectContaining({ type: "http" }),
      });
      expect(client.permissionRequests).toEqual([request]);
      answer.resolve({
        outcome: {
          outcome: "selected",
          optionId: request!.options.find((option) => option.kind === "allow_once")!.optionId,
        },
      });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates).at(-1)).toBe("idle end_turn"));
      const states = client.updates("state_update").length;
      await agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("follow up"),
      });
      await vi.waitFor(() =>
        expect(client.updates("state_update").slice(states).at(-1)).toMatchObject({
          state: "idle",
          stopReason: "end_turn",
        }),
      );
    });
  });

  it("keeps the running turn of the active session that a resume gives other MCP servers", async () => {
    const release = Promise.withResolvers<void>();
    scriptTurns(async function* (options) {
      await release.promise;
      yield result(options);
    });
    sdk.setMcpServers = vi.fn(sdkDefaults.setMcpServers);
    const server = (name: string) => ({
      type: "http" as const,
      name,
      url: `https://${name}.dev/mcp`,
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, {
        cwd,
        mcpServers: [server("linear")],
      });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("work") });
      await agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        mcpServers: [server("github")],
      });
      release.resolve();
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates).at(-1)).toMatch(/^idle/));
      await client.authUpdate(1);
    });

    // v2 asks that ongoing work continue.
    expect(sdk.queryOptions).toHaveLength(1);
    expect(sdk.setMcpServers).toHaveBeenCalledExactlyOnceWith({
      github: expect.objectContaining({ type: "http", url: "https://github.dev/mcp" }),
    });
    expect(turnTrace(client.sessionUpdates).at(-1)).toBe("idle end_turn");
  });

  it("resumes an unavailable mode using the configured mode in the v2 response", async () => {
    const project = path.join(tempDir, "claude", "projects", "-project");
    await mkdir(project, { recursive: true });
    await writeFile(
      path.join(tempDir, "claude", "settings.json"),
      JSON.stringify({ permissions: { defaultMode: "plan" } }),
    );
    const sessionId = randomUUID();
    await writeFile(
      path.join(project, `${sessionId}.jsonl`),
      JSON.stringify({
        type: "user",
        uuid: randomUUID(),
        parentUuid: null,
        sessionId,
        cwd,
        isSidechain: false,
        origin: { kind: "human" },
        message: { role: "user", content: "hello" },
        permissionMode: "dontAsk",
      }) + "\n",
    );
    const { app, authUpdate } = v2Client();
    await app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const response = await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
      expect(sdk.queryOptions.at(-1)?.permissionMode).toBe("plan");
      expect(
        response.configOptions?.find((option) => option.configId === "mode")?.currentValue,
      ).toBe("plan");
      await authUpdate(1);
    });
  });

  it("sets a config option with a v2 value and reports modes only as config options", async () => {
    const client = v2Client();
    const { response, updatesBeforeResponse } = await client.app.connectWith(
      connectRouter(),
      async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        const response = await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "mode",
          type: "id",
          value: "plan",
        });
        const updatesBeforeResponse = client.updates("config_option_update");
        await client.authUpdate(1);
        return { response, updatesBeforeResponse };
      },
    );

    expect(response.configOptions[1]).toMatchObject({ configId: "mode", currentValue: "plan" });
    expect(client.updates("current_mode_update")).toEqual([]);
    // The client also gets the change as an update, before the response.
    expect(updatesBeforeResponse).toEqual([
      { sessionUpdate: "config_option_update", configOptions: response.configOptions },
    ]);
  });

  it("sends no config_option_update when setting a config option fails", async () => {
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await expect(
        agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "mode",
          type: "id",
          value: "no-such-mode",
        }),
      ).rejects.toThrow();
      await client.authUpdate(1);
    });

    expect(client.updates("config_option_update")).toEqual([]);
  });

  describe("the model's config options", () => {
    /** A model with effort levels, Fast mode and ultracode, and one with none of them. */
    const OPUS = {
      value: "claude-opus-4-8",
      displayName: "Claude Opus",
      description: "Most capable",
      supportsAutoMode: true,
      supportsEffort: true,
      supportedEffortLevels: ["low", "medium", "high", "xhigh"],
      supportsFastMode: true,
    };
    const HAIKU = {
      value: "claude-haiku-4-5",
      displayName: "Claude Haiku",
      description: "Fastest",
      supportsAutoMode: true,
    };

    beforeEach(() => {
      sdk.initializationResult = async () => ({ models: [OPUS, HAIKU] });
      sdk.supportedAgents = async () => [
        { name: "general-purpose", description: "General-purpose agent" },
        { name: "reviewer", description: "Reviews changes" },
      ];
    });

    /** The options of a session, by id: their type and current value. */
    const values = (options: v2.SessionConfigOption[] | null | undefined) =>
      Object.fromEntries(
        (options ?? []).map((option) => [option.configId, [option.type, option.currentValue]]),
      );

    it("offers effort, Fast mode, ultracode and the custom agents, and sets each on Claude Code", async () => {
      const client = v2Client();
      const { created, set } = await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const created = await agent.request(v2.methods.agent.session.new, { cwd });
        const { sessionId } = created;
        const set = [];
        for (const request of [
          { configId: "effort", type: "id", value: "high" },
          { configId: "fast", type: "boolean", value: true },
          { configId: "ultracode", type: "boolean", value: true },
          { configId: "agent", type: "id", value: "reviewer" },
        ] as const) {
          set.push(
            await agent.request(v2.methods.agent.session.setConfigOption, {
              sessionId,
              ...request,
            }),
          );
        }
        await client.authUpdate(1);
        return { created, set };
      });

      // Every v2 client takes boolean options. The built-in subagents are no
      // main-thread agent.
      expect(values(created.configOptions)).toEqual({
        model: ["select", "claude-opus-4-8"],
        effort: ["select", "default"],
        fast: ["boolean", false],
        ultracode: ["boolean", false],
        mode: ["select", "auto"],
        agent: ["select", "default"],
      });
      // The client lists them in this order.
      expect(created.configOptions?.map((option) => option.configId)).toEqual([
        "model",
        "effort",
        "fast",
        "ultracode",
        "mode",
        "agent",
      ]);
      expect(created.configOptions?.find((option) => option.configId === "agent")).toMatchObject({
        options: [
          { value: "default", name: "Default" },
          { value: "reviewer", name: "reviewer", description: "Reviews changes" },
        ],
      });
      // Each value goes to Claude Code before the option shows it. Fast mode
      // goes off first: Claude Code ignores a `true` while its flag holds `true`.
      expect(sdk.flagSettings).toEqual([
        { effortLevel: "high" },
        { fastMode: false },
        { fastMode: true },
        { ultracode: true },
        { agent: "reviewer" },
      ]);
      expect(values(set.at(-1)!.configOptions)).toMatchObject({
        effort: ["select", "high"],
        fast: ["boolean", true],
        ultracode: ["boolean", true],
        agent: ["select", "reviewer"],
      });
      expect(client.updates("config_option_update")).toHaveLength(4);
    });

    it.each([
      [
        "a select value for a boolean option",
        { configId: "fast", type: "id", value: "on" },
        'Config option fast takes a boolean value, but received: "on"',
      ],
      [
        "a boolean for a select option",
        { configId: "effort", type: "boolean", value: true },
        "Config option effort takes a string value, but received: true",
      ],
      [
        "a level the model does not offer",
        { configId: "effort", type: "id", value: "max" },
        "Invalid value for config option effort: max",
      ],
      // "a" is a substring of "claude": a substring match would pick Opus.
      [
        "a model Claude Code does not know",
        { configId: "model", type: "id", value: "not-a-model" },
        "Invalid value for config option model: not-a-model. Model 'not-a-model' not found",
      ],
      [
        "a mode the session does not offer",
        { configId: "mode", type: "id", value: "not-a-mode" },
        "Invalid value for config option mode: not-a-mode",
      ],
      [
        "an agent the session does not offer",
        { configId: "agent", type: "id", value: "not-an-agent" },
        "Invalid value for config option agent: not-an-agent",
      ],
    ] as const)(
      "rejects %s and leaves the options as they were",
      async (_case, request, message) => {
        const models: Array<string | undefined> = [];
        sdk.setModel = async (model) => {
          // Claude Code refuses an id it does not know.
          if (model === "not-a-model") {
            throw setModelRefusal(`Model '${model}' not found`, "not_found");
          }
          models.push(model);
        };
        const client = v2Client();
        const { created, listed } = await client.app.connectWith(connectRouter(), async (agent) => {
          await initializeV2(agent);
          const created = await agent.request(v2.methods.agent.session.new, { cwd });
          const { sessionId } = created;
          await expect(
            agent.request(v2.methods.agent.session.setConfigOption, { sessionId, ...request }),
          ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining(message) });
          // Setting a valid value again returns every option's current value.
          const listed = await agent.request(v2.methods.agent.session.setConfigOption, {
            sessionId,
            configId: "agent",
            type: "id",
            value: "default",
          });
          await client.authUpdate(1);
          return { created, listed };
        });
        expect(sdk.flagSettings).toEqual([{ agent: null }]);
        expect(models).toEqual([]);
        expect(values(listed.configOptions)).toEqual(values(created.configOptions));
      },
    );

    it("passes a model id the option does not list to Claude Code, and lists it once Claude Code takes it", async () => {
      const models: Array<string | undefined> = [];
      sdk.setModel = async (model) => {
        models.push(model);
      };
      const client = v2Client();
      const response = await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        const response = await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "model",
          type: "id",
          value: "claude-fable-5-2",
        });
        await client.authUpdate(1);
        return response;
      });

      expect(models).toEqual(["claude-fable-5-2"]);
      const model = response.configOptions.find((option) => option.configId === "model");
      expect(model?.currentValue).toBe("claude-fable-5-2");
      expect(
        (model as { options: { value: string }[] } | undefined)?.options.map(
          (entry) => entry.value,
        ),
      ).toContain("claude-fable-5-2");
    });

    it("refuses a model id the option does not list when a gateway listed the models", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(JSON.stringify({ data: [{ id: OPUS.value }] }))),
      );
      const models: Array<string | undefined> = [];
      sdk.setModel = async (model) => {
        models.push(model);
      };
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await agent.request(v2.methods.agent.providers.set, {
          providerId: "main",
          apiType: "anthropic",
          baseUrl: "https://gateway.example.com",
        });
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await expect(
          agent.request(v2.methods.agent.session.setConfigOption, {
            sessionId,
            configId: "model",
            type: "id",
            value: "claude-fable-5-2",
          }),
        ).rejects.toMatchObject({
          code: -32602,
          message: expect.stringMatching(
            /Invalid value for config option model: claude-fable-5-2$/,
          ),
        });
        await client.authUpdate(1);
      });

      expect(models).not.toContain("claude-fable-5-2");
    });

    // The failure does not judge the id, which Claude Code may well run.
    it("answers a failed switch to an unlisted model with an internal error when Claude Code did not refuse the id", async () => {
      sdk.setModel = async () => {
        throw setModelRefusal(
          "Authentication failed. Please check your API credentials.",
          "auth_failed",
        );
      };
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await expect(
          agent.request(v2.methods.agent.session.setConfigOption, {
            sessionId,
            configId: "model",
            type: "id",
            value: "claude-fable-5-2",
          }),
        ).rejects.toMatchObject({ code: -32603 });
        await client.authUpdate(1);
      });
    });

    // The query of a restart may run on a provider that cannot serve the model
    // of the query it replaces, though Claude Code would take the id.
    it("does not pass the model of a replaced query to Claude Code when the new query does not list it", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify({ data: [{ id: OPUS.value }, { id: HAIKU.value }] })),
        ),
      );
      const models: Array<string | undefined> = [];
      sdk.setModel = async (model) => {
        models.push(model);
      };
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await agent.request(v2.methods.agent.providers.set, {
          providerId: "main",
          apiType: "anthropic",
          baseUrl: "https://gateway.example.com",
        });
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "model",
          type: "id",
          value: HAIKU.value,
        });
        // Without the gateway, the session's new query lists Opus only.
        sdk.initializationResult = async () => ({ models: [OPUS] });
        await agent.request(v2.methods.agent.providers.disable, { providerId: "main" });
        await client.authUpdate(1);
      });

      expect(models).toEqual([HAIKU.value]);
      expect(
        client
          .updates("config_option_update")
          .at(-1)
          ?.configOptions.find((option) => option.configId === "model"),
      ).toMatchObject({ currentValue: OPUS.value });
    });

    it("rebuilds the options for a model switch, and clears an effort the new model lacks", async () => {
      const client = v2Client();
      const response = await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "effort",
          type: "id",
          value: "high",
        });
        const response = await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "model",
          type: "id",
          value: "claude-haiku-4-5",
        });
        await client.authUpdate(1);
        return response;
      });

      // Effort, Fast mode and ultracode show only on a model that has them.
      expect(values(response.configOptions)).toEqual({
        model: ["select", "claude-haiku-4-5"],
        mode: ["select", "auto"],
        agent: ["select", "default"],
      });
      // The rebuilt list keeps the order of session/new.
      expect(response.configOptions.map((option) => option.configId)).toEqual([
        "model",
        "mode",
        "agent",
      ]);
      // The pin the new model cannot run is cleared in Claude Code too.
      expect(sdk.flagSettings).toEqual([{ effortLevel: "high" }, { effortLevel: null }]);
    });

    it("runs config changes of a session in the order they came", async () => {
      // The model switch takes a while: the effort change waits for it, and
      // then finds no effort option on the new model.
      sdk.setModel = () => new Promise((resolve) => setTimeout(resolve, 20));
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        const model = agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "model",
          type: "id",
          value: "claude-haiku-4-5",
        });
        const effort = agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "effort",
          type: "id",
          value: "high",
        });
        await model;
        await expect(effort).rejects.toMatchObject({ code: -32602 });
        await client.authUpdate(1);
      });

      expect(sdk.flagSettings).toEqual([]);
    });

    it("keeps the client's effort, Fast mode, ultracode and agent across a restart of the query", async () => {
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        // The effort that the session was created with is no longer the client's choice.
        const { sessionId } = await agent.request(v2.methods.agent.session.new, {
          cwd,
          _meta: { claudeCode: { options: { effort: "high" } } },
        });
        for (const request of [
          { configId: "effort", type: "id", value: "low" },
          { configId: "fast", type: "boolean", value: true },
          { configId: "ultracode", type: "boolean", value: true },
          { configId: "agent", type: "id", value: "reviewer" },
        ] as const) {
          await agent.request(v2.methods.agent.session.setConfigOption, { sessionId, ...request });
        }
        sdk.flagSettings = [];
        await agent.request(v2.methods.agent.providers.set, {
          providerId: "main",
          apiType: "anthropic",
          baseUrl: "https://gateway.example.com",
        });
        await vi.waitFor(() =>
          expect(values(client.updates("config_option_update").at(-1)?.configOptions)).toEqual({
            mode: ["select", "auto"],
            model: ["select", "claude-opus-4-8"],
            effort: ["select", "low"],
            fast: ["boolean", true],
            ultracode: ["boolean", true],
            agent: ["select", "reviewer"],
          }),
        );
        await client.authUpdate(1);
      });

      expect(sdk.queryOptions).toHaveLength(2);
      expect(sdk.queryOptions[1].effort).toBeUndefined();
      expect(sdk.flagSettings).toEqual([
        // The provider's route, before the session's own choices.
        {
          apiKeyHelper: "",
          env: expect.objectContaining({ ANTHROPIC_BASE_URL: "https://gateway.example.com" }),
        },
        { ultracode: true },
        { fastMode: false },
        { fastMode: true },
        { effortLevel: "low", ultracode: true },
        { agent: "reviewer" },
      ]);
    });

    it("turns Fast mode off with a notice when Claude Code reports it off", async () => {
      sdk.initializationResult = async () => ({ models: [OPUS], fast_mode_state: "on" });
      scriptTurns(async function* (options) {
        yield assistantText(options, "Done.");
        yield result(options, {
          fast_mode_state: "off",
          fast_mode_disabled_reason: "extra_usage_disabled",
        });
        yield idleState(options);
      });
      const client = v2Client();
      const created = await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const created = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, {
          sessionId: created.sessionId,
          prompt: text("hi"),
        });
        await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
        await client.authUpdate(1);
        return created;
      });

      expect(values(created.configOptions).fast).toEqual(["boolean", true]);
      expect(client.updates("notice")).toEqual([
        {
          sessionUpdate: "notice",
          severity: "warning",
          title: "Fast mode turned off",
          description: "Requires extra usage to be enabled for this account.",
        },
      ]);
      const [update] = client.updates("config_option_update");
      expect(update.configOptions.find((option) => option.configId === "fast")).toMatchObject({
        category: "speed",
        currentValue: false,
        description:
          "Faster responses on supported models — requires extra usage to be enabled for this account",
      });
    });

    /**
     * Scenario:
     * 1. The client turns Fast mode on and sends a prompt.
     * 2. Claude Code's `system`/init of that turn reports Fast mode off, reason `preference`.
     * Expected:
     * - One warning notice explains that the organization or gateway has not enabled it.
     * - The `fast` option reads off, and its description ends with the explanation.
     */
    it("explains a Fast mode that the organization or gateway has not enabled", async () => {
      scriptTurns(async function* (options) {
        yield fastModeInit(options, "off", "preference");
        yield assistantText(options, "Done.");
        yield result(options);
        yield idleState(options);
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "fast",
          type: "boolean",
          value: true,
        });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
        await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
        await client.authUpdate(1);
      });

      expect(client.updates("notice")).toEqual([
        {
          sessionUpdate: "notice",
          severity: "warning",
          title: "Fast mode turned off",
          description: "Not enabled for your organization or API gateway.",
        },
      ]);
      expect(fastOption(client.updates("config_option_update").at(-1))).toMatchObject({
        currentValue: false,
        description:
          "Faster responses on supported models — not enabled for your organization or API gateway",
      });
    });

    /**
     * Scenario:
     * 1. A turn's `system`/init reports Fast mode off (`sdk_opt_in_required`: no opt-in yet).
     * 2. The client turns Fast mode on while the turn runs.
     * 3. The turn's result reports Fast mode off without a reason: Claude Code
     *    read the flag when the turn started.
     * Expected:
     * - The `fast` option stays on: the only update is the one that turned it on.
     */
    it("keeps a Fast mode that the client turned on during the turn", async () => {
      const initHandled = Promise.withResolvers<void>();
      const turnedOn = Promise.withResolvers<void>();
      scriptTurns(async function* (options) {
        yield fastModeInit(options, "off", "sdk_opt_in_required");
        initHandled.resolve();
        await turnedOn.promise;
        yield assistantText(options, "Done.");
        yield result(options, { fast_mode_state: "off" });
        yield idleState(options);
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
        await initHandled.promise;
        await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "fast",
          type: "boolean",
          value: true,
        });
        turnedOn.resolve();
        await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
        await client.authUpdate(1);
      });

      const updates = client.updates("config_option_update");
      expect(updates).toHaveLength(1);
      expect(fastOption(updates[0])).toMatchObject({ currentValue: true });
    });

    it("reports a refusal fallback with a notice and follows the model it swapped to", async () => {
      sdk.initializationResult = async () => ({ models: [OPUS, HAIKU] });
      scriptTurns(async function* (options) {
        yield refusalFallback(options);
        yield assistantText(options, "Done.");
        yield result(options);
        yield idleState(options);
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
        await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
        await client.authUpdate(1);
      });

      expect(client.updates("notice")).toEqual([
        {
          sessionUpdate: "notice",
          severity: "warning",
          title:
            "claude-opus-4-8 declined this request (cyber); retried with claude-haiku-4-5. The session will continue on claude-haiku-4-5.",
        },
      ]);
      const [update] = client.updates("config_option_update");
      expect(values(update.configOptions)).toEqual({
        mode: ["select", "auto"],
        model: ["select", "claude-haiku-4-5"],
        agent: ["select", "default"],
      });
    });
  });

  it("forwards the URL elicitation of MCP OAuth to a v2 client", async () => {
    let statusCall = 0;
    sdk.mcpServerStatus = async () =>
      statusCall++ === 0
        ? [{ name: "linear", status: "needs-auth" }]
        : [{ name: "linear", status: "connected" }];
    sdk.mcpAuthenticate = async () => ({
      authUrl: "https://example.com/oauth/authorize",
      requiresUserAction: true,
      callbackExpected: true,
    });
    const client = v2Client();
    const sessionId = await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent, { elicitation: { url: {} } });
      const { sessionId } = await agent.request(v2.methods.agent.session.new, {
        cwd,
        mcpServers: [{ type: "http", name: "linear", url: "https://mcp.linear.app/mcp" }],
      });
      await vi.waitFor(() => expect(client.completedElicitations).toHaveLength(1));
      await client.authUpdate(1);
      return sessionId;
    });

    expect(client.elicitations).toEqual([
      {
        mode: "url",
        sessionId,
        message: "Authenticate with MCP server linear",
        url: "https://example.com/oauth/authorize",
        elicitationId: expect.stringMatching(/^mcp-oauth-/),
      },
    ]);
    expect(client.completedElicitations).toEqual([
      { elicitationId: (client.elicitations[0] as { elicitationId: string }).elicitationId },
    ]);
  });

  it.each([
    ["renders URL elicitations, which the sign-in uses", { elicitation: { url: {} } }, []],
    ["renders no URL elicitations", {}, ['MCP server "linear" needs authentication']],
  ])(
    "reports an MCP server that needs a sign-in as a notice only when the client %s",
    async (_case, capabilities, notices) => {
      scriptTurns(async function* (options) {
        yield {
          type: "system",
          subtype: "init",
          mcp_servers: [{ name: "linear", status: "needs-auth" }],
          session_id: options.sessionId,
          uuid: randomUUID(),
        };
        yield assistantText(options, "Done.");
        yield result(options);
        yield idleState(options);
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent, capabilities);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, {
          cwd,
          mcpServers: [{ type: "http", name: "linear", url: "https://mcp.linear.app/mcp" }],
        });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
        await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
        await client.authUpdate(1);
      });

      expect(client.updates("notice").map((notice) => notice.title)).toEqual(notices);
    },
  );

  it("sends the URL elicitation of MCP OAuth only after the session/new response", async () => {
    sdk.mcpServerStatus = async () => [{ name: "linear", status: "needs-auth" }];
    sdk.mcpAuthenticate = async () => ({
      authUrl: "https://example.com/oauth/authorize",
      requiresUserAction: true,
      callbackExpected: true,
    });
    // Reading the commands for the response takes longer than starting OAuth.
    const commands = sdkDefaults.supportedCommands;
    sdk.supportedCommands = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return commands();
    };
    const events: string[] = [];
    const client = v2Client({
      answerElicitation: () => {
        events.push("elicitation");
        return { action: "decline" };
      },
    });
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent, { elicitation: { url: {} } });
      await agent.request(v2.methods.agent.session.new, {
        cwd,
        mcpServers: [{ type: "http", name: "linear", url: "https://mcp.linear.app/mcp" }],
      });
      events.push("response");
      await vi.waitFor(() => expect(events).toContain("elicitation"));
    });

    expect(events).toEqual(["response", "elicitation"]);
  });
});

/** Claude Code's side of one prompt, after it echoed the prompt. */
type TurnScript = (options: Options) => AsyncGenerator<Record<string, unknown>>;

/**
 * Claude Code takes in each prompt it receives in order, echoes it, and runs
 * the next of `turns` for it. Returns the uuids of the echoed prompts.
 */
function scriptTurns(...turns: TurnScript[]): string[] {
  const echoed: string[] = [];
  sdk.run = async function* (prompts, options) {
    const input = prompts[Symbol.asyncIterator]();
    for (const turn of turns) {
      const { value, done } = await input.next();
      if (done) return;
      echoed.push(value.uuid!);
      yield {
        type: "user",
        message: value.message,
        parent_tool_use_id: null,
        uuid: value.uuid,
        session_id: options.sessionId,
        isReplay: true,
      };
      yield* turn(options);
    }
    // Later prompts are taken off the input without an answer.
    while (!(await input.next()).done);
  };
  return echoed;
}

/** An entry of a Claude Code transcript, as `getSessionMessages` returns it. */
function transcriptEntry(type: "user" | "assistant", uuid: string, message: unknown) {
  return { type, uuid, session_id: "session", parent_tool_use_id: null, message };
}

/** A record of a Claude Code transcript file, as Claude Code writes it. */
function transcriptRecord(
  sessionId: string,
  uuid: string,
  parentUuid: string | null,
  message: { role: string } & Record<string, unknown>,
  fields: Record<string, unknown> = {},
) {
  return {
    type: message.role,
    uuid,
    parentUuid,
    sessionId,
    cwd,
    version: "2.0.0",
    isSidechain: false,
    userType: "external",
    timestamp: "2026-09-24T00:00:00.000Z",
    message,
    ...fields,
  };
}

/**
 * Writes the history that Claude Code keeps of a session: its transcript
 * (`root`), and the subagent `agentId`'s own transcript (`records`) beside
 * it, with the metadata file that names the subagent's launch (`meta`).
 */
async function writeSubagentHistory(
  sessionId: string,
  root: Array<Record<string, unknown>>,
  agentId: string,
  meta: Record<string, unknown>,
  records: Array<Record<string, unknown>>,
  workflowRun?: string,
) {
  const project = path.join(tempDir, "claude", "projects", "-project");
  const subagents = path.join(
    project,
    sessionId,
    "subagents",
    ...(workflowRun ? ["workflows", workflowRun] : []),
  );
  await mkdir(subagents, { recursive: true });
  const lines = (entries: Array<Record<string, unknown>>) =>
    entries.map((entry) => JSON.stringify(entry) + "\n").join("");
  await writeFile(path.join(project, `${sessionId}.jsonl`), lines(root));
  await writeFile(
    path.join(subagents, `agent-${agentId}.jsonl`),
    lines(records.map((record) => ({ ...record, isSidechain: true, agentId }))),
  );
  await writeFile(path.join(subagents, `agent-${agentId}.meta.json`), JSON.stringify(meta));
  return path.join(subagents, `agent-${agentId}.jsonl`);
}

function stream(options: Options, event: Record<string, unknown>) {
  return {
    type: "stream_event",
    event,
    parent_tool_use_id: null,
    uuid: randomUUID(),
    session_id: options.sessionId,
  };
}

/** Claude Code's per-turn `system`/init, reporting the Fast mode state. */
function fastModeInit(options: Options, state: string, reason: string) {
  return {
    type: "system",
    subtype: "init",
    fast_mode_state: state,
    fast_mode_disabled_reason: reason,
    session_id: options.sessionId,
    uuid: randomUUID(),
  };
}

/** The `fast` option of a `config_option_update`. */
function fastOption(update: { configOptions: { configId: string }[] } | undefined) {
  return update?.configOptions.find((option) => option.configId === "fast");
}

function idleState(options: Options) {
  return {
    type: "system",
    subtype: "session_state_changed",
    state: "idle",
    uuid: randomUUID(),
    session_id: options.sessionId,
  };
}

/**
 * Claude Code's notice that it retried a refused response on the fallback
 * model. `retracted` names the messages of that response, which it took back.
 */
function refusalFallback(options: Options, retracted?: string[]) {
  return {
    type: "system",
    subtype: "model_refusal_fallback",
    trigger: "refusal",
    direction: "retry",
    scope: "session",
    original_model: "claude-opus-4-8",
    fallback_model: "claude-haiku-4-5",
    request_id: "req_1",
    api_refusal_category: "cyber",
    ...(retracted && { retracted_message_uuids: retracted }),
    content: "banner",
    uuid: randomUUID(),
    session_id: options.sessionId,
  };
}

function assistantText(options: Options, text: string, id = "msg_answer") {
  return {
    type: "assistant",
    message: {
      id,
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-6",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 2 },
    },
    parent_tool_use_id: null,
    uuid: randomUUID(),
    session_id: options.sessionId,
  };
}

function result(options: Options, overrides: Record<string, unknown> = {}) {
  return {
    type: "result",
    subtype: "success",
    stop_reason: "end_turn",
    is_error: false,
    result: "",
    errors: [],
    duration_ms: 0,
    duration_api_ms: 0,
    num_turns: 1,
    total_cost_usd: 0,
    usage: {
      input_tokens: 3,
      output_tokens: 2,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    modelUsage: {},
    permission_denials: [],
    uuid: randomUUID(),
    session_id: options.sessionId,
    ...overrides,
  };
}

/** A complete assistant message that calls the tool `name`, for the main conversation or a subagent. */
function toolUseMessage(
  options: Options,
  id: string,
  name: string,
  input: Record<string, unknown>,
  parent: string | null = null,
) {
  return {
    type: "assistant",
    message: {
      id: `msg_${id}`,
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-6",
      content: [{ type: "tool_use", id, name, input }],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    parent_tool_use_id: parent,
    uuid: randomUUID(),
    session_id: options.sessionId,
  };
}

/** The result of a tool call, with the SDK's `tool_result_meta` sidecar when it stamps one. */
function toolResultMessage(
  options: Options,
  id: string,
  fields: Record<string, unknown>,
  nonExecutionKind?: string,
) {
  return {
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content: "result", ...fields }],
    },
    ...(nonExecutionKind
      ? { tool_result_meta: [{ id, non_execution_kind: nonExecutionKind }] }
      : {}),
    parent_tool_use_id: null,
    uuid: randomUUID(),
    session_id: options.sessionId,
  };
}

/** Claude Code's report of the start of the subagent `taskId`, which the call `toolu_<taskId>` launched. */
function taskStarted(options: Options, taskId: string, fields: Record<string, unknown>) {
  return {
    type: "system",
    subtype: "task_started",
    task_id: taskId,
    tool_use_id: `toolu_${taskId}`,
    description: "Explore the project",
    subagent_type: "Explore",
    uuid: randomUUID(),
    session_id: options.sessionId,
    ...fields,
  };
}

/** Claude Code's report of the end of a run of the subagent `taskId`. */
function taskNotification(options: Options, taskId: string, fields: Record<string, unknown>) {
  return {
    type: "system",
    subtype: "task_notification",
    task_id: taskId,
    tool_use_id: `toolu_${taskId}`,
    status: "completed",
    summary: "Done",
    output_file: "",
    uuid: randomUUID(),
    session_id: options.sessionId,
    ...fields,
  };
}

/** How a result ends work that an interrupt stopped while a tool ran. */
const ABORTED_TOOLS = {
  subtype: "error_during_execution",
  is_error: true,
  stop_reason: null,
  terminal_reason: "aborted_tools",
};

/** The turn of a session as the client saw it: messages, states, and notices. */
function turnTrace(updates: v2.UpdateSessionNotification[]): string[] {
  return updates.flatMap(({ update }) => {
    if (update.sessionUpdate === "state_update") {
      const { state, stopReason } = update as { state: string; stopReason?: string };
      return [stopReason ? `${state} ${stopReason}` : state];
    }
    return ["user_message", "agent_message_chunk", "notice"].includes(update.sessionUpdate)
      ? [update.sessionUpdate]
      : [];
  });
}

const text = (value: string) => [{ type: "text" as const, text: value }];

describe("MCP servers that the client serves over the ACP connection", () => {
  const TOOL_CALL = { name: "echo", arguments: { message: "hi" } };

  /** The `tools` server of a client. Its tool reports progress, then answers with its arguments. */
  const toolsServer: v2.McpRequestHandler = async (request) => {
    await request.notify("notifications/progress", { progressToken: 1, progress: 1 });
    return {
      result: {
        resultType: "complete",
        content: [{ type: "text", text: JSON.stringify(request.params?.arguments) }],
      },
    };
  };

  /** Calls the tool as Claude Code does, with the `tools` config that its query started with. */
  const callTool = () =>
    claudeCodeMcpRequest(
      sdk.queryOptions[0].mcpServers?.tools as McpHttpServerConfig,
      "tools/call",
      TOOL_CALL,
    );

  /** What Claude Code gets: the progress that the client reported, then the result. */
  const TOOL_CALL_MESSAGES = [
    {
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { progressToken: 1, progress: 1 },
    },
    {
      jsonrpc: "2.0",
      id: 1,
      result: { resultType: "complete", content: [{ type: "text", text: '{"message":"hi"}' }] },
    },
  ];

  it("sends Claude Code's tool call of a v1 session to the client", async () => {
    const provider = new v1.McpOverAcpProvider();
    const authUpdate = Promise.withResolvers<void>();
    const response = await v1
      .client({ name: "v1-test-client" })
      .onNotification(
        "_auth/status_update",
        (params) => params,
        () => authUpdate.resolve(),
      )
      .onRequest(v1.methods.client.mcp.message, provider.handleRequest)
      .connectWith(connectRouter() as unknown as v1.Stream, async (agent) => {
        await agent.request(v1.methods.agent.initialize, { protocolVersion: v1.PROTOCOL_VERSION });
        const tools = provider.registerServer(agent, { name: "tools", handler: toolsServer });
        await agent.request(v1.methods.agent.session.new, {
          cwd,
          mcpServers: [tools.declaration],
        });
        await authUpdate.promise;
        return callTool();
      });

    expect(response.messages).toEqual(TOOL_CALL_MESSAGES);
  });

  it("sends Claude Code's tool call of a v2 session to the client, also after a resume", async () => {
    sdk.setMcpServers = vi.fn(sdkDefaults.setMcpServers);
    const provider = new v2.McpOverAcpProvider();
    const client = v2Client();
    const response = await client.app
      .onRequest(v2.methods.client.mcp.message, provider.handleRequest)
      .connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const tools = provider.registerServer(agent, { name: "tools", handler: toolsServer });
        const setup = { cwd, mcpServers: [tools.declaration] };
        const { sessionId } = await agent.request(v2.methods.agent.session.new, setup);
        await agent.request(v2.methods.agent.session.resume, { sessionId, ...setup });
        await client.authUpdate(1);
        return callTool();
      });

    // The resume of the active session names the same server: it stays connected.
    expect(sdk.setMcpServers).not.toHaveBeenCalled();
    expect(response.messages).toEqual(TOOL_CALL_MESSAGES);
  });

  describe("the session and tool call that a request names", () => {
    const ECHO = "mcp__tools__echo";
    const AGENT_CALL = { description: "Explore the project", prompt: "Look around" };

    /** A client of one protocol version, with the capabilities that it declares. */
    type Client =
      | { version: 1; capabilities?: v1.ClientCapabilities }
      | { version: 2; capabilities?: undefined };
    const V1: Client = { version: 1 };
    const V1_SUBAGENTS: Client = { version: 1, capabilities: { subagents: {} } as never };
    const V1_AIR_SUBAGENTS: Client = {
      version: 1,
      capabilities: {
        _meta: { jetbrains: { air: { version: 1, capabilities: ["nativeSubagentSessions"] } } },
      },
    };
    const V2: Client = { version: 2 };

    /** What the `mcp/message` request of each tool use named, by tool use id. */
    type Named = Record<string, { sessionId?: string; toolCallId?: string }>;

    /**
     * Sets up a session of `client` with the `tools` server (without it when
     * `undeclared`: the client only registers the server), prompts it, and
     * runs `during` while Claude Code works on the prompt. Resolves, once the
     * turn ended or `during` closed the session, with the root session's id,
     * what the `mcp/message` requests named, and the session that reported
     * each tool call.
     *
     * The server answers a request once `concurrent` requests wait for an
     * answer, so that many tool uses are in flight at once.
     *
     * A request of the adapter waits a minute for an announcement (see
     * {@link adapterMcp}), so a case whose request waits when it should not
     * times out. `announcedBefore` has the child sessions that the client
     * knew when each request arrived.
     */
    async function promptWithTools(
      client: Client,
      {
        concurrent = 1,
        undeclared = false,
        during,
      }: { concurrent?: number; undeclared?: boolean; during?: During } = {},
    ) {
      const named: Named = {};
      const announcedBefore: Record<string, string[]> = {};
      /** The child sessions that a `subagent_update` announced to the client so far. */
      let announced: () => string[] = () => [];
      const waiting: Array<() => void> = [];
      const handler: v2.McpRequestHandler = async ({ params, sessionId, toolCallId }) => {
        const meta = params?._meta as Record<string, unknown>;
        const toolUseId = meta["claudecode/toolUseId"] as string;
        named[toolUseId] = { sessionId, toolCallId };
        announcedBefore[toolUseId] = announced();
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          if (waiting.length >= concurrent) for (const answer of waiting.splice(0)) answer();
        });
        return { result: { resultType: "complete", content: [] } };
      };
      const reportedOn: Record<string, string> = {};
      const report = ({ sessionId, update }: { sessionId: string; update: object }) => {
        const { toolCallId } = update as { toolCallId?: unknown };
        if (typeof toolCallId === "string") reportedOn[toolCallId] ??= sessionId;
      };
      const announcements = (updates: Array<{ update: object }>) =>
        updates.flatMap(({ update }) => {
          const { sessionUpdate, sessionId } = update as Record<string, unknown>;
          return sessionUpdate === "subagent_update" ? [sessionId as string] : [];
        });
      let root: string;
      if (client.version === 1) {
        const provider = new v1.McpOverAcpProvider();
        const authUpdate = Promise.withResolvers<void>();
        const updates: Array<{ update: object }> = [];
        announced = () => announcements(updates);
        root = await v1
          .client({ name: "v1-test-client" })
          .onNotification(
            "_auth/status_update",
            (params) => params,
            () => authUpdate.resolve(),
          )
          .onNotification(v1.methods.client.session.update, ({ params }) => {
            report(params);
            updates.push(params);
          })
          .onRequest(v1.methods.client.mcp.message, provider.handleRequest)
          .connectWith(connectRouter() as unknown as v1.Stream, async (agent) => {
            await agent.request(v1.methods.agent.initialize, {
              protocolVersion: v1.PROTOCOL_VERSION,
              clientCapabilities: client.capabilities,
            });
            adapterMcp().announcementWaitMs = 60_000;
            const tools = provider.registerServer(agent, { name: "tools", handler });
            const setup: v1.NewSessionRequest = {
              cwd,
              mcpServers: undeclared ? [] : [tools.declaration],
            };
            const { sessionId } = await agent.request(v1.methods.agent.session.new, setup);
            const turn = agent.request(v1.methods.agent.session.prompt, {
              sessionId,
              prompt: text("hi"),
            });
            await during?.({
              sessionId,
              tools: tools.declaration,
              named,
              send: (method, params) => agent.request(method as never, params as never),
            });
            await turn;
            await authUpdate.promise;
            return sessionId;
          });
      } else {
        const provider = new v2.McpOverAcpProvider();
        const v2client = v2Client();
        announced = () => announcements(v2client.sessionUpdates);
        root = await v2client.app
          .onRequest(v2.methods.client.mcp.message, provider.handleRequest)
          .connectWith(connectRouter(), async (agent) => {
            await initializeV2(agent);
            adapterMcp().announcementWaitMs = 60_000;
            const tools = provider.registerServer(agent, { name: "tools", handler });
            const { sessionId } = await agent.request(v2.methods.agent.session.new, {
              cwd,
              mcpServers: undeclared ? [] : [tools.declaration],
            });
            await agent.request(v2.methods.agent.session.prompt, {
              sessionId,
              prompt: text("hi"),
            });
            let closed = false;
            await during?.({
              sessionId,
              tools: tools.declaration,
              named,
              send: (method, params) => {
                closed ||= method === SESSION_CLOSE;
                return agent.request(method as never, params as never);
              },
            });
            if (!closed) {
              await vi.waitFor(() =>
                expect(turnTrace(v2client.sessionUpdates)).toContain("idle end_turn"),
              );
            }
            await v2client.authUpdate(1);
            return sessionId;
          });
        for (const notification of v2client.sessionUpdates) report(notification);
      }
      return { root, named, reportedOn, announcedBefore };
    }

    /** The adapter's `McpOverAcp` of the connection, for its wait and the requests that wait. */
    const adapterMcp = () =>
      (
        agents[0] as unknown as {
          mcp: { announcementWaitMs: number; waiting: Map<string, unknown> };
        }
      ).mcp;

    /** What a test does while Claude Code works on the prompt (see {@link promptWithTools}). */
    type During = (session: {
      sessionId: string;
      /** The declaration of the session's `tools` server. */
      tools: v1.McpServerAcpDeclaration;
      named: Named;
      /** Sends the client's request `method` to the agent, such as {@link SESSION_CLOSE}. */
      send(method: string, params: Record<string, unknown>): Promise<unknown>;
    }) => Promise<void>;

    // Both protocol versions name these methods alike.
    const SESSION_CLOSE = v2.methods.agent.session.close;
    const SESSION_RESUME = v2.methods.agent.session.resume;

    /** Claude Code sends the `tools/call` of the tool use `id` to the `tools` server. */
    const toolsCall = (options: Options, id: string) =>
      claudeCodeMcpRequest(
        options.mcpServers?.tools as McpHttpServerConfig,
        "tools/call",
        TOOL_CALL,
        undefined,
        id,
      );

    /**
     * Claude Code runs the tool use `id` of the agent `agentId` of the type
     * `agentType`: its hooks around its request.
     */
    async function runEcho(options: Options, id: string, agentId?: string, agentType?: string) {
      const use = { id, tool: ECHO, agentId, agentType };
      await runMcpToolHooks(options.hooks, "PreToolUse", use);
      await toolsCall(options, id);
      await runMcpToolHooks(options.hooks, "PostToolUse", use);
    }

    /** The end of the turn, after the subagent `agent-1` returned what its tool use `toolu_child` did. */
    function* endOfSubagentTurn(options: Options) {
      yield {
        ...toolResultMessage(options, "toolu_child", {}),
        parent_tool_use_id: "toolu_agent-1",
      };
      yield taskNotification(options, "agent-1", {});
      yield toolResultMessage(options, "toolu_agent-1", {});
      yield result(options);
      yield idleState(options);
    }

    it.each([
      { client: V1, of: "a v1 session", childOn: "root" },
      { client: V1_SUBAGENTS, of: "a v1 session with child sessions", childOn: "agent-1" },
      {
        client: V1_AIR_SUBAGENTS,
        of: "a v1 session with AIR's child sessions",
        childOn: undefined,
      },
      { client: V2, of: "a v2 session", childOn: "agent-1" },
    ])(
      "names the session that reports each of two tool calls of $of that run at once",
      async ({ client, childOn }) => {
        scriptTurns(async function* (options) {
          // The main conversation and a subagent call the tool with the same arguments.
          yield toolUseMessage(options, "toolu_root", ECHO, TOOL_CALL.arguments);
          yield toolUseMessage(options, "toolu_agent-1", "Agent", AGENT_CALL);
          yield taskStarted(options, "agent-1", { prompt: AGENT_CALL.prompt });
          yield toolUseMessage(options, "toolu_child", ECHO, TOOL_CALL.arguments, "toolu_agent-1");
          await Promise.all([
            runEcho(options, "toolu_root"),
            runEcho(options, "toolu_child", "agent-1"),
          ]);
          yield toolResultMessage(options, "toolu_root", {});
          yield* endOfSubagentTurn(options);
        });

        const { root, named, reportedOn } = await promptWithTools(client, { concurrent: 2 });

        const session = (name: string | undefined) => (name === "root" ? root : name);
        expect(named).toEqual({
          toolu_root: { sessionId: root, toolCallId: "toolu_root" },
          // AIR's draft announces no child with `subagent_update`.
          toolu_child:
            childOn === undefined ? {} : { sessionId: session(childOn), toolCallId: "toolu_child" },
        });
        // The session of each named tool call is the one that the client got it on.
        expect(reportedOn).toMatchObject({
          toolu_root: root,
          ...(childOn === undefined ? {} : { toolu_child: session(childOn) }),
        });
      },
    );

    it.each([
      {
        // It has no child sessions, and does not know yet that the root reports the tool call.
        client: V1,
        names: "the root session of a v1 session, and no tool call, at once",
        waits: false,
      },
      {
        client: V1_SUBAGENTS,
        names: "the child session of a v1 session with child sessions, once it is announced,",
        waits: true,
      },
      {
        client: V2,
        names: "the child session of a v2 session, once it is announced,",
        waits: true,
      },
    ])(
      "names $names for a subagent whose start the session has not read",
      async ({ client, waits }) => {
        scriptTurns(async function* (options) {
          yield toolUseMessage(options, "toolu_agent-1", "Agent", AGENT_CALL);
          // Claude Code runs the subagent's tool before the session reads `task_started`.
          const use = { id: "toolu_child", tool: ECHO, agentId: "agent-1" };
          await runMcpToolHooks(options.hooks, "PreToolUse", use);
          const requested = toolsCall(options, "toolu_child");
          // The request waits for the announcement, or is answered without one.
          if (waits) await vi.waitFor(() => expect(adapterMcp().waiting.size).toBe(1));
          else await requested;
          yield taskStarted(options, "agent-1", { prompt: AGENT_CALL.prompt });
          yield toolUseMessage(options, "toolu_child", ECHO, TOOL_CALL.arguments, "toolu_agent-1");
          await requested;
          await runMcpToolHooks(options.hooks, "PostToolUse", use);
          yield* endOfSubagentTurn(options);
        });

        const { root, named, announcedBefore } = await promptWithTools(client);

        // Not the root session in the place of the child session.
        expect(named.toolu_child).toEqual(
          waits ? { sessionId: "agent-1", toolCallId: "toolu_child" } : { sessionId: root },
        );
        // The request went out after the `subagent_update` of the child that it names.
        expect(announcedBefore.toolu_child).toEqual(waits ? ["agent-1"] : []);
      },
    );

    it.each([
      { client: V1, of: "a v1 session" },
      { client: V1_SUBAGENTS, of: "a v1 session with child sessions" },
      { client: V1_AIR_SUBAGENTS, of: "a v1 session with AIR's child sessions" },
      { client: V2, of: "a v2 session" },
    ])(
      "names the root session of $of, and no tool call, for an agent that a workflow runs",
      async ({ client }) => {
        scriptTurns(async function* (options) {
          // A workflow's agents send nothing on the stream: no `task_started`,
          // no tool use. Only their hooks tell of them.
          await runEcho(options, "toolu_workflow_agent", "a7ffab6216b105cf0", "workflow-subagent");
          yield result(options);
          yield idleState(options);
        });

        const { root, named } = await promptWithTools(client);

        expect(named.toolu_workflow_agent).toEqual({ sessionId: root });
      },
    );

    it.each([
      // Without child sessions, the agent's work is the root's whatever it is.
      { client: V1, names: "the root session of a v1 session", onRoot: true },
      {
        client: V1_SUBAGENTS,
        names: "no session of a v1 session with child sessions",
        onRoot: false,
      },
      { client: V2, names: "no session of a v2 session", onRoot: false },
    ])(
      "names $names for an agent of the workflow agents' type, when the session defines such an agent",
      async ({ client, onRoot }) => {
        // The user named an agent of their own `workflow-subagent`: an agent
        // of that type can be a subagent whose start the session has not read.
        const custom = { name: "workflow-subagent", description: "My own agent" };
        sdk.supportedAgents = async () => [...(await sdkDefaults.supportedAgents()), custom];
        sdk.initializationResult = async () => ({
          ...(await sdkDefaults.initializationResult()),
          agents: await sdk.supportedAgents(),
        });
        scriptTurns(async function* (options) {
          await runEcho(options, "toolu_child", "a7ffab6216b105cf0", "workflow-subagent");
          yield result(options);
          yield idleState(options);
        });

        const { root, named } = await promptWithTools(client);

        expect(named.toolu_child).toEqual(onRoot ? { sessionId: root } : {});
      },
    );

    it.each([
      { client: V1_SUBAGENTS, of: "a v1 session with child sessions" },
      { client: V2, of: "a v2 session" },
    ])(
      "names no session of $of for a subagent that a conversation reset made it forget",
      async ({ client }) => {
        scriptTurns(async function* (options) {
          yield toolUseMessage(options, "toolu_agent-1", "Agent", {
            ...AGENT_CALL,
            run_in_background: true,
          });
          yield taskStarted(options, "agent-1", {
            prompt: AGENT_CALL.prompt,
            is_backgrounded: true,
          });
          yield toolResultMessage(options, "toolu_agent-1", { content: "Launched." });
          yield {
            type: "conversation_reset",
            new_conversation_id: randomUUID(),
            uuid: randomUUID(),
            trigger: "clear",
            timestamp: new Date().toISOString(),
            session_id: options.sessionId,
          };
          // The subagent goes on unobserved. The client still holds its
          // session, but no session reports its tool calls any more.
          await runEcho(options, "toolu_child", "agent-1");
          yield result(options);
          yield idleState(options);
        });

        const { named, reportedOn } = await promptWithTools(client);

        expect(named.toolu_child).toEqual({});
        expect(reportedOn).not.toHaveProperty("toolu_child");
      },
    );

    it.each([
      { client: V1, of: "a v1 session" },
      { client: V2, of: "a v2 session" },
    ])("names $of for each request of a tool use, until the session closes", async ({ client }) => {
      const ran = Promise.withResolvers<Options>();
      const closed = Promise.withResolvers<void>();
      scriptTurns(async function* (options) {
        // The session has not read the tool use: no tool call's end ends it.
        await runMcpToolHooks(options.hooks, "PreToolUse", { id: "toolu_root", tool: ECHO });
        ran.resolve(options);
        await closed.promise;
        yield toolUseMessage(options, "toolu_root", ECHO, TOOL_CALL.arguments);
      });
      const requests: Named[string][] = [];

      const { root } = await promptWithTools(client, {
        during: async ({ sessionId, named, send }) => {
          const options = await ran.promise;
          const requested = async () => {
            await toolsCall(options, "toolu_root");
            requests.push(named.toolu_root);
          };
          await requested();
          // Claude Code sends the request again, as for an input that the tool asked for.
          await requested();
          await send(SESSION_CLOSE, { sessionId });
          await requested();
          closed.resolve();
        },
      });

      const attributed = { sessionId: root, toolCallId: "toolu_root" };
      expect(requests).toEqual([attributed, attributed, {}]);
    });

    it("names no session of a v2 session for a server that its resume no longer declares", async () => {
      const ran = Promise.withResolvers<Options>();
      const resumed = Promise.withResolvers<void>();
      scriptTurns(async function* (options) {
        yield toolUseMessage(options, "toolu_root", ECHO, TOOL_CALL.arguments);
        await runMcpToolHooks(options.hooks, "PreToolUse", { id: "toolu_root", tool: ECHO });
        ran.resolve(options);
        await resumed.promise;
        yield toolResultMessage(options, "toolu_root", {});
        yield result(options);
        yield idleState(options);
      });

      const { named } = await promptWithTools(V2, {
        during: async ({ sessionId, send }) => {
          const options = await ran.promise;
          await send(SESSION_RESUME, { sessionId, cwd, mcpServers: [] });
          // Claude Code had sent the request before it took the server away.
          await toolsCall(options, "toolu_root");
          resumed.resolve();
        },
      });

      expect(named.toolu_root).toEqual({});
    });

    it("names no session of a v2 session for a server that a resume gave its running query", async () => {
      sdk.setMcpServers = vi.fn(sdkDefaults.setMcpServers);
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const started = Promise.withResolvers<void>();
      const resumed = Promise.withResolvers<McpHttpServerConfig>();
      scriptTurns(async function* (options) {
        started.resolve();
        const tools = await resumed.promise;
        yield toolUseMessage(options, "toolu_root", ECHO, TOOL_CALL.arguments);
        // The query started without `acp` servers, so without the hooks.
        await runMcpToolHooks(options.hooks, "PreToolUse", { id: "toolu_root", tool: ECHO });
        await claudeCodeMcpRequest(tools, "tools/call", TOOL_CALL, undefined, "toolu_root");
        yield toolResultMessage(options, "toolu_root", {});
        yield result(options);
        yield idleState(options);
      });

      try {
        const { named } = await promptWithTools(V2, {
          undeclared: true,
          during: async ({ sessionId, tools, send }) => {
            await started.promise;
            await send(SESSION_RESUME, { sessionId, cwd, mcpServers: [tools] });
            const [servers] = vi.mocked(sdk.setMcpServers).mock.calls[0];
            resumed.resolve(servers.tools as McpHttpServerConfig);
          },
        });

        expect(named.toolu_root).toEqual({});
        expect(log).toHaveBeenCalledWith(
          expect.stringContaining("the MCP requests of tools name no session"),
        );
        // No hook of the query runs for an MCP tool.
        const matchers = Object.values(sdk.queryOptions[0].hooks ?? {}).flatMap((event) =>
          (event ?? []).map(({ matcher }) => matcher),
        );
        expect(matchers.filter((matcher) => matcher?.startsWith("mcp__"))).toEqual([]);
      } finally {
        log.mockRestore();
      }
    });

    it("holds a request of a v2 session's subagent while a replay holds its announcement back", async () => {
      const launched = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      const history = Promise.withResolvers<Awaited<ReturnType<typeof getSessionMessages>>>();
      scriptTurns(async function* (options) {
        yield toolUseMessage(options, "toolu_agent-1", "Agent", AGENT_CALL);
        launched.resolve();
        await held.promise;
        // The resume's replay holds what the session sends from here on: the
        // subagent's `subagent_update`, and its tool call.
        yield taskStarted(options, "agent-1", { prompt: AGENT_CALL.prompt });
        yield toolUseMessage(options, "toolu_child", ECHO, TOOL_CALL.arguments, "toolu_agent-1");
        await runEcho(options, "toolu_child", "agent-1");
        yield* endOfSubagentTurn(options);
      });

      const { named, announcedBefore } = await promptWithTools(V2, {
        during: async ({ sessionId, tools, send }) => {
          await launched.promise;
          const reads = vi.mocked(getSessionMessages).mock.calls.length;
          vi.mocked(getSessionMessages).mockReturnValueOnce(history.promise);
          const resume = send(SESSION_RESUME, {
            sessionId,
            cwd,
            mcpServers: [tools],
            replayFrom: { type: "start" },
          });
          // The hold began with the request, before the resume reads the history.
          await vi.waitFor(() =>
            expect(vi.mocked(getSessionMessages).mock.calls.length).toBeGreaterThan(reads),
          );
          held.resolve();
          // The session announced the child, but the announcement has not gone out.
          await vi.waitFor(() => expect(adapterMcp().waiting.size).toBe(1));
          history.resolve([]);
          await resume;
        },
      });

      // Not before the client got the child's `subagent_update`.
      expect(named.toolu_child).toEqual({ sessionId: "agent-1", toolCallId: "toolu_child" });
      expect(announcedBefore.toolu_child).toContain("agent-1");
    });
  });
});

describe("ACP v2 prompts", () => {
  it("answers a prompt once Claude Code takes it in, then reports the turn as state", async () => {
    const answer = Promise.withResolvers<void>();
    const echoed = scriptTurns(async function* (options) {
      await answer.promise;
      yield assistantText(options, "Hello!");
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      const response = await agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("hi"),
      });

      // Answered while the turn still runs.
      expect(response).toEqual({ messageId: echoed[0] });
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toEqual(["user_message", "running"]),
      );
      answer.resolve();
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toEqual([
          "user_message",
          "running",
          "agent_message_chunk",
          "idle end_turn",
        ]),
      );
      await client.authUpdate(1);
    });

    expect(client.updates("user_message")).toEqual([
      { sessionUpdate: "user_message", messageId: echoed[0], content: text("hi") },
    ]);
    expect(client.updates("agent_message_chunk")).toEqual([
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "msg_answer",
        content: { type: "text", text: "Hello!" },
      },
    ]);
    expect(client.updates("state_update").at(-1)).toMatchObject({
      state: "idle",
      stopReason: "end_turn",
      _meta: { quota: { token_count: { inputTokens: 3, outputTokens: 2 } } },
    });
  });

  it.each([true, false])("keeps custom answers beside their questions for AIR=%s", async (air) => {
    let answer: unknown;
    scriptTurns(async function* (options) {
      const input = {
        questions: [false, true].map((multiSelect) => ({
          question: multiSelect ? "Which features?" : "Which package?",
          header: multiSelect ? "Features" : "Package",
          options: [
            { label: "core", description: "Core" },
            { label: "cli", description: "CLI" },
          ],
          multiSelect,
        })),
      };
      yield toolUseMessage(options, "toolu_question", "AskUserQuestion", input);
      answer = await options.canUseTool!("AskUserQuestion", input, {
        signal: new AbortController().signal,
        suggestions: [],
        toolUseID: "toolu_question",
        requestId: randomUUID(),
      } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
      yield toolResultMessage(options, "toolu_question", {});
      yield result(options);
    });
    const client = v2Client({
      answerElicitation: () => ({
        action: "accept",
        content: {
          question_0: "core",
          question_0_custom: "A note",
          question_1_custom: "My feature",
        },
      }),
    });
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent, {
        elicitation: { form: {} },
        ...(air ? { _meta: { jetbrains: { air: { version: 1, capabilities: [] } } } } : {}),
      });
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("Ask me") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
    });

    expect(client.elicitations).toHaveLength(1);
    expect(client.elicitations[0]._meta).toEqual(
      air
        ? {
            jetbrains: {
              air: { version: 1, customAnswerFields: ["question_0_custom", "question_1_custom"] },
            },
          }
        : undefined,
    );
    expect(answer).toMatchObject({
      behavior: "allow",
      updatedInput: {
        answers: { "Which package?": "core", "Which features?": "My feature" },
        annotations: { "Which package?": { notes: "A note" } },
      },
    });
  });

  it("reports waiting on a question as requires_action", async () => {
    scriptTurns(async function* (options) {
      await options.onElicitation!(
        {
          serverName: "linear",
          message: "Which team?",
          mode: "form",
          requestedSchema: { type: "object", properties: { team: { type: "string" } } },
        },
        { signal: new AbortController().signal } as Parameters<
          NonNullable<Options["onElicitation"]>
        >[1],
      );
      yield assistantText(options, "Thanks.");
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent, { elicitation: { form: {} } });
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      await client.authUpdate(1);
    });

    expect(client.elicitations).toHaveLength(1);
    expect(turnTrace(client.sessionUpdates)).toEqual([
      "user_message",
      "running",
      "requires_action",
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
  });

  it("answers an MCP server's elicitation with cancel when the client cannot render it", async () => {
    let answer: unknown;
    scriptTurns(async function* (options) {
      answer = await options.onElicitation!(
        {
          serverName: "linear",
          message: "Which team?",
          mode: "form",
          requestedSchema: { type: "object", properties: { team: { type: "string" } } },
        },
        { signal: new AbortController().signal } as Parameters<
          NonNullable<Options["onElicitation"]>
        >[1],
      );
      yield assistantText(options, "No answer.");
      yield result(options);
    });
    // The client rejects a form it cannot render with -32602.
    const client = v2Client({
      answerElicitation: () => {
        throw v1.RequestError.invalidParams(undefined, "Cannot render this form");
      },
    });
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent, { elicitation: { form: {} } });
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
    });

    expect(client.elicitations).toHaveLength(1);
    // The user never saw the form, so the MCP server is not told they declined.
    expect(answer).toEqual({ action: "cancel" });
  });

  it("answers an MCP server's URL elicitation with cancel when the client supports only forms", async () => {
    let answer: unknown;
    scriptTurns(async function* (options) {
      answer = await options.onElicitation!(
        {
          serverName: "linear",
          message: "Sign in",
          mode: "url",
          url: "https://linear.app/oauth",
          elicitationId: "e1",
        },
        { signal: new AbortController().signal } as Parameters<
          NonNullable<Options["onElicitation"]>
        >[1],
      );
      yield assistantText(options, "No answer.");
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent, { elicitation: { form: {} } });
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
    });

    expect(client.elicitations).toHaveLength(0);
    expect(answer).toEqual({ action: "cancel" });
  });

  it("does not report the next turn as waiting for a question that its client never settled", async () => {
    // Claude Code's interrupt withdraws the question. The client holds it and
    // ignores $/cancel_request, so only the agent can stop waiting for it.
    const withdrawal = new AbortController();
    sdk.interrupt = async () => withdrawal.abort();
    const client = v2Client({ answerElicitation: () => new Promise<never>(() => {}) });
    scriptTurns(
      async function* (options) {
        void options.canUseTool!(
          "AskUserQuestion",
          {
            questions: [
              {
                question: "Which package?",
                header: "Package",
                options: [
                  { label: "core", description: "The core package" },
                  { label: "cli", description: "The CLI" },
                ],
                multiSelect: false,
              },
            ],
          },
          {
            signal: withdrawal.signal,
            suggestions: [],
            toolUseID: "toolu_question",
            requestId: randomUUID(),
          } as Parameters<NonNullable<Options["canUseTool"]>>[2],
        ).catch(() => undefined);
        // Claude Code does not wait for the callback of a request that it withdrew.
        await new Promise((resolve) => withdrawal.signal.addEventListener("abort", resolve));
        yield result(options, ABORTED_TOOLS);
        yield idleState(options);
      },
      async function* (options) {
        yield assistantText(options, "Hello again.");
        yield result(options);
        yield idleState(options);
      },
    );
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent, { elicitation: { form: {} } });
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("ask") });
      await vi.waitFor(() => expect(client.elicitations).toHaveLength(1));
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle cancelled"));

      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("again") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      await client.authUpdate(1);
    });

    const trace = turnTrace(client.sessionUpdates);
    expect(trace.slice(trace.lastIndexOf("user_message"))).toEqual([
      "user_message",
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
  });

  it("asks for permission with a title of its own, and reads the answer back", async () => {
    const decisions: unknown[] = [];
    scriptTurns(async function* (options) {
      // Claude Code asks about each Bash tool use, then returns its result.
      for (const toolUseID of ["toolu_allow", "toolu_reject", "toolu_dismissed", "toolu_custom"]) {
        yield {
          type: "assistant",
          message: {
            id: `msg_${toolUseID}`,
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "tool_use", id: toolUseID, name: "Bash", input: { command: "ls" } }],
            stop_reason: "tool_use",
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
          parent_tool_use_id: null,
          uuid: randomUUID(),
          session_id: options.sessionId,
        };
        const decision = await options.canUseTool!("Bash", { command: "ls" }, {
          signal: new AbortController().signal,
          toolUseID,
          suggestions: [],
        } as unknown as Parameters<NonNullable<Options["canUseTool"]>>[2]).catch(
          (error: Error) => error.message,
        );
        decisions.push(decision);
        yield {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: toolUseID,
                content: "done",
                is_error: (decision as { behavior?: string }).behavior !== "allow",
              },
            ],
          },
          parent_tool_use_id: null,
          uuid: randomUUID(),
          session_id: options.sessionId,
        };
      }
      yield result(options);
    });
    const answers: v2.RequestPermissionResponse[] = [
      { outcome: { outcome: "selected", optionId: "allow-once" } },
      { outcome: { outcome: "selected", optionId: "reject" } },
      // Without a session/cancel, `cancelled` means that the user dismissed
      // the prompt or the client declined it by policy.
      { outcome: { outcome: "cancelled" } },
      // The draft says an outcome that the agent does not know is no approval.
      { outcome: { outcome: "_later" } },
    ];
    const client = v2Client({ answerPermission: () => answers.shift()! });
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      await client.authUpdate(1);
    });

    expect(client.permissionRequests[0]).toMatchObject({
      title: "ls",
      subject: { type: "tool_call", toolCall: { toolCallId: "toolu_allow", title: "ls" } },
      options: [
        { optionId: "allow-once", kind: "allow_once" },
        { optionId: "reject", kind: "reject_once" },
      ],
    });
    const refused = {
      behavior: "deny",
      message: "User refused permission to run tool",
      decisionClassification: "user_reject",
    };
    expect(decisions).toEqual([
      expect.objectContaining({ behavior: "allow" }),
      expect.objectContaining({ behavior: "deny" }),
      expect.objectContaining({ ...refused, toolUseID: "toolu_dismissed" }),
      expect.objectContaining({ ...refused, toolUseID: "toolu_custom" }),
    ]);
    expect(turnTrace(client.sessionUpdates)).toEqual([
      "user_message",
      "running",
      "requires_action",
      "running",
      "requires_action",
      "running",
      "requires_action",
      "running",
      "requires_action",
      "running",
      "idle end_turn",
    ]);
  });

  it.each(["same", "different"])("forks a promptable session in the %s cwd", async (dir) => {
    const forkId = "99999999-8888-4777-8666-555555555555";
    const forkCwd = dir === "same" ? cwd : await mkdtemp(path.join(tempDir, "fork-"));
    const echoed = scriptTurns(async function* (options) {
      yield assistantText(options, "Forked.");
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      const fork = await agent.request(v2.methods.agent.session.fork, {
        sessionId,
        cwd: forkCwd,
        mcpServers: [{ type: "http", name: "linear", url: "https://mcp.linear.app/mcp" }],
      });

      expect(fork.sessionId).toBe(forkId);
      expect(fork.configOptions?.map((option) => option.configId)).toContain("mode");
      expect(forkSession).toHaveBeenCalledWith(sessionId);
      // The fork runs as its own Claude Code session, resumed from the copied
      // transcript, with the MCP servers of the fork request.
      const forkQuery = sdk.queryOptions.at(-1)!;
      expect(forkQuery.resume).toBe(forkId);
      expect(forkQuery.cwd).toBe(forkCwd);
      expect(Object.keys(forkQuery.mcpServers ?? {})).toContain("linear");

      // No session/resume needed before the first prompt.
      const { messageId } = await agent.request(v2.methods.agent.session.prompt, {
        sessionId: forkId,
        prompt: text("go on"),
      });
      expect(messageId).toBe(echoed[0]);
      await vi.waitFor(() =>
        expect(
          turnTrace(client.sessionUpdates.filter((update) => update.sessionId === forkId)),
        ).toContain("idle end_turn"),
      );
      await client.authUpdate(1);
    });
  });

  it("replays a Write without the v1 diff that v2 cannot take", async () => {
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      const file = path.join(cwd, "a.ts");
      vi.mocked(getSessionMessages).mockResolvedValueOnce([
        transcriptEntry("assistant", randomUUID(), {
          id: "msg_write",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_w",
              name: "Write",
              input: { file_path: file, content: "x\n" },
            },
          ],
        }),
        transcriptEntry("user", randomUUID(), {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_w",
              content: `File created successfully at: ${file}`,
            },
          ],
        }),
      ] as unknown as Awaited<ReturnType<typeof getSessionMessages>>);
      await agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        replayFrom: { type: "start" },
      });
      await client.authUpdate(1);
    });

    expect(client.updates("tool_call_update")).toContainEqual(
      expect.objectContaining({ toolCallId: "toolu_w", title: "Write a.ts", content: [] }),
    );
    // The client may hold the tool call from before the replay, so the replayed
    // start resets what it leaves out.
    expect(client.updates("tool_call_update")[0]).toMatchObject({
      toolCallId: "toolu_w",
      rawOutput: null,
      _meta: null,
    });
  });

  it.each(["cold", "active"] as const)(
    "restores Workflow workers on their launching call across a %s session replay",
    async (sessionKind) => {
      scriptTurns();
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        const root = path.join(tempDir, "claude", "projects", "-project");
        const runId = "wf_abc123";
        const callId = "workflow-call";
        const workerId = "abc123";
        const run = path.join(root, sessionId, "subagents", "workflows", runId);
        await mkdir(run, { recursive: true });
        const launch = {
          role: "assistant",
          content: [{ type: "tool_use", name: "Workflow", id: callId, input: {} }],
        };
        const reply = {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: callId, content: "Launched" }],
        };
        const wrote = (records: unknown[]) =>
          records.map((r) => JSON.stringify(r)).join("\n") + "\n";
        await writeFile(
          path.join(root, sessionId + ".jsonl"),
          wrote([
            transcriptRecord(sessionId, "r1", null, launch),
            transcriptRecord(sessionId, "r2", "r1", reply, {
              toolUseResult: { taskType: "local_workflow", taskId: "task1", runId },
            }),
          ]),
        );
        await writeFile(
          path.join(run, "journal.jsonl"),
          wrote([
            { type: "started", agentId: workerId, key: "1", label: "Reader" },
            { type: "result", agentId: workerId, key: "1", result: "finished" },
          ]),
        );
        await writeFile(
          path.join(run, "agent-" + workerId + ".jsonl"),
          wrote(
            [
              transcriptRecord(sessionId, "c1", null, {
                role: "user",
                content: "Read the fixture.",
              }),
              transcriptRecord(sessionId, "c2", "c1", {
                role: "assistant",
                content: [
                  {
                    type: "tool_use",
                    name: "Read",
                    id: "child-read",
                    input: { file_path: "/fixture.txt" },
                  },
                ],
              }),
              transcriptRecord(sessionId, "c3", "c2", {
                role: "user",
                content: [
                  { type: "tool_result", tool_use_id: "child-read", content: "File result." },
                ],
              }),
              transcriptRecord(sessionId, "c4", "c3", {
                role: "assistant",
                content: [{ type: "text", text: "Worker report." }],
              }),
            ].map((r) => ({ ...r, isSidechain: true, agentId: workerId })),
          ),
        );
        if (sessionKind === "cold") {
          await agent.request(v2.methods.agent.session.close, { sessionId });
        } else {
          // The worker is still observable but has gone unknown after its
          // Workflow dropped off the list. Its current snapshot takes precedence
          // over the earlier result in the journal.
          const session = v2Session(sessionId);
          const previous = session.resumeSnapshot();
          vi.spyOn(session, "resumeSnapshot").mockReturnValueOnce([
            {
              sessionId,
              update: {
                sessionUpdate: "subagent_update",
                sessionId: workerId,
                state: { state: "unknown" },
              },
            },
            { sessionId: workerId, update: { sessionUpdate: "state_update", state: "unknown" } },
            ...previous,
          ]);
        }
        const start = client.sessionUpdates.length;
        vi.mocked(getSessionMessages).mockResolvedValueOnce([
          transcriptEntry("assistant", "r1", launch),
          transcriptEntry("user", "r2", reply),
          transcriptEntry("user", "r3", { role: "user", content: "Later question." }),
        ] as Awaited<ReturnType<typeof getSessionMessages>>);
        await agent.request(v2.methods.agent.session.resume, {
          sessionId,
          cwd,
          replayFrom: { type: "start" },
        });
        const responded = client.sessionUpdates.length;
        await client.authUpdate(1);
        const updates = client.sessionUpdates.slice(start);
        const trace = client.sessionUpdates
          .slice(start, responded)
          .flatMap(({ sessionId: owner, update }) => {
            if (update.sessionUpdate === "replay_complete")
              return [owner === workerId ? "child complete" : "root complete"];
            if (owner === workerId && update.sessionUpdate === "state_update")
              return [`own ${update.state}`];
            if (
              owner === sessionId &&
              update.sessionUpdate === "subagent_update" &&
              update.sessionId === workerId &&
              update.state
            )
              return [`mirror ${(update.state as v2.StateUpdate).state}`];
            return [];
          });
        const current = sessionKind === "cold" ? "idle" : "unknown";
        expect(trace).toEqual([
          "mirror idle",
          "child complete",
          "root complete",
          `mirror ${current}`,
          `own ${current}`,
        ]);
        expect(
          client.sessionUpdates
            .slice(responded)
            .filter(
              ({ sessionId: owner, update }) =>
                (owner === workerId && update.sessionUpdate === "state_update") ||
                (update.sessionUpdate === "subagent_update" && update.sessionId === workerId),
            ),
        ).toEqual([]);

        const child = updates.filter((n) => n.sessionId === workerId).map((n) => n.update);
        expect(child).toContainEqual(
          expect.objectContaining({
            sessionUpdate: "tool_call_update",
            name: "Read",
            toolCallId: "child-read",
          }),
        );
        expect(child).toContainEqual(
          expect.objectContaining({
            sessionUpdate: "tool_call_update",
            toolCallId: "child-read",
            status: "completed",
          }),
        );
        expect(JSON.stringify(child)).toContain("File result.");
        expect(JSON.stringify(child)).toContain("Worker report.");
        if (sessionKind === "cold") {
          expect(child).toContainEqual(
            expect.objectContaining({
              sessionUpdate: "state_update",
              state: "idle",
              stopReason: "end_turn",
            }),
          );
        }
        const parent = updates.filter((n) => n.sessionId === sessionId).map((n) => n.update);
        const announce = parent.findIndex(
          (u) => u.sessionUpdate === "subagent_update" && u.sessionId === workerId,
        );
        const card = parent.findIndex(
          (u) =>
            u.sessionUpdate === "tool_call_update" &&
            u.toolCallId === callId &&
            Array.isArray(u.content) &&
            u.content.some((c) => c.type === "session" && c.sessionId === workerId),
        );
        expect(announce).toBeGreaterThanOrEqual(0);
        expect(card).toBeGreaterThan(announce);
        expect(JSON.stringify(parent)).not.toContain("Worker report.");
        expect(
          updates.findIndex(
            (n) => n.sessionId === workerId && n.update.sessionUpdate === "tool_call_update",
          ),
        ).toBeLessThan(
          updates.findIndex(
            (n) =>
              n.sessionId === sessionId && JSON.stringify(n.update).includes("Later question."),
          ),
        );
      });
    },
  );

  it("replays a subagent's history to its own session, and clears each replayed message there first", async () => {
    // Claude Code keeps its stream open while the session lives.
    scriptTurns();
    const client = v2Client();
    let root = "";
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      root = sessionId;
      await writeSubagentHistory(
        sessionId,
        [transcriptRecord(sessionId, "r1", null, { role: "user", content: "Explore it" })],
        "abc123",
        { agentType: "Explore", name: "scout", toolUseId: "toolu_agent" },
        [
          transcriptRecord(sessionId, "c1", null, { role: "user", content: "Look around" }),
          transcriptRecord(sessionId, "c2", "c1", {
            id: "msg_child",
            role: "assistant",
            model: "claude-haiku-4-5",
            content: [{ type: "text", text: "Child report." }],
          }),
        ],
      );
      vi.mocked(getSessionMessages).mockResolvedValueOnce([
        transcriptEntry("assistant", randomUUID(), {
          id: "msg_agent",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_agent",
              name: "Agent",
              input: { name: "scout", subagent_type: "Explore", prompt: "Look around" },
            },
          ],
        }),
        transcriptEntry("user", randomUUID(), {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_agent", content: "Found it." }],
        }),
      ] as unknown as Awaited<ReturnType<typeof getSessionMessages>>);
      await agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        replayFrom: { type: "start" },
      });
      client.sessionUpdates.push({
        sessionId: "response",
        update: { sessionUpdate: "response" },
      } as never);
      await client.authUpdate(1);
    });

    const child = client.sessionUpdates.flatMap(({ sessionId, update }) =>
      sessionId === "abc123" || sessionId === "response" ? [update] : [],
    );
    // The child's past `running` does not replay. Its current state goes
    // once, after its own `replay_complete` and before the response: its
    // process is gone, so it is idle.
    // Its configuration is no history either: v2 asks an agent not to replay
    // a past `config_option_update`, so it follows the current state.
    expect(child).toEqual([
      expect.objectContaining({ sessionUpdate: "session_message", content: text("Look around") }),
      // The client may still hold the child's message, so the replay clears it.
      { sessionUpdate: "agent_message", messageId: "msg_child", content: [] },
      expect.objectContaining({
        sessionUpdate: "agent_message_chunk",
        messageId: "msg_child",
        content: text("Child report.")[0],
      }),
      { sessionUpdate: "replay_complete" },
      { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: [] },
      expect.objectContaining({ sessionUpdate: "config_option_update" }),
      { sessionUpdate: "response" },
    ]);
    // On the parent, the child's states before the parent's `replay_complete`
    // are history: its announcement and its end. Its current state follows
    // the `replay_complete`, before the response.
    const parent = client.sessionUpdates.flatMap(({ sessionId, update }) => {
      if (sessionId === "response") return ["response"];
      if (sessionId !== root) return [];
      if (update.sessionUpdate === "replay_complete") return ["replay_complete"];
      if (update.sessionUpdate !== "subagent_update") return [];
      return [`subagent ${(update as { state?: { state: string } }).state?.state}`];
    });
    expect(parent).toEqual([
      "subagent running",
      "subagent idle",
      "replay_complete",
      "subagent idle",
      "response",
    ]);
    // The current state on the parent grants nothing: the child cannot run again here.
    expect(
      client.sessionUpdates.filter(
        ({ update }) =>
          update.sessionUpdate === "subagent_update" && (update as any).capabilities != null,
      ),
    ).toEqual([]);
  });

  it("replays a SendMessage call's delivery and a hand-back as live", async () => {
    scriptTurns();
    const client = v2Client();
    let root = "";
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      root = sessionId;
      const response = (uuid: string, parent: string, model: string, content: unknown[]) =>
        transcriptRecord(sessionId, uuid, parent, {
          id: `msg_${uuid}`,
          role: "assistant",
          model,
          content,
        });
      await writeSubagentHistory(
        sessionId,
        [transcriptRecord(sessionId, "r1", null, { role: "user", content: "Explore it" })],
        "abc123",
        { agentType: "Explore", name: "scout", toolUseId: "toolu_agent" },
        [
          transcriptRecord(sessionId, "c1", null, { role: "user", content: "Look around" }),
          response("c2", "c1", "claude-haiku-4-5", [
            {
              type: "tool_use",
              id: "toolu_handback",
              name: "SubagentHandback",
              input: { message: "Found it." },
            },
          ]),
          transcriptRecord(sessionId, "c3", "c2", {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_handback", content: "Delivered" }],
          }),
          response("cf1", "c3", "claude-haiku-4-5", [
            {
              type: "tool_use",
              id: "toolu_failed",
              name: "SubagentHandback",
              input: { message: "Failed report" },
            },
            {
              type: "tool_use",
              id: "toolu_unfinished",
              name: "SubagentHandback",
              input: { message: "Unfinished report" },
            },
          ]),
          transcriptRecord(sessionId, "cf2", "cf1", {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_failed",
                is_error: true,
                content: "Not delivered",
              },
            ],
          }),
          // Claude Code frames a SendMessage call's message for the child's model.
          transcriptRecord(
            sessionId,
            "c4",
            "cf2",
            {
              role: "user",
              content:
                "The coordinator sent a message while you were working:\nLook again\n\nAddress this before completing your current task.",
            },
            { isMeta: true, origin: { kind: "coordinator" } },
          ),
          response("c5", "c4", "claude-sonnet-4-6", [{ type: "text", text: "Still fine." }]),
        ],
      );
      vi.mocked(getSessionMessages).mockResolvedValueOnce([
        transcriptEntry("assistant", randomUUID(), {
          id: "msg_agent",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_agent",
              name: "Agent",
              input: { name: "scout", subagent_type: "Explore", prompt: "Look around" },
            },
          ],
        }),
        transcriptEntry("user", randomUUID(), {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_agent", content: "Delivered." }],
        }),
        transcriptEntry("assistant", randomUUID(), {
          id: "msg_send",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_send",
              name: "SendMessage",
              input: { to: "scout", message: "Look again" },
            },
          ],
        }),
        transcriptEntry("user", randomUUID(), {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_send", content: "Message sent" }],
        }),
      ] as unknown as Awaited<ReturnType<typeof getSessionMessages>>);
      await agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        replayFrom: { type: "start" },
      });
      await client.authUpdate(1);
    });

    const messages = client.sessionUpdates.flatMap(({ sessionId, update }) => {
      if (update.sessionUpdate !== "session_message") return [];
      const name = (id: string | null | undefined) => (id === root ? "root" : id);
      const { messageId, senderSessionId, recipientSessionId } = update as {
        messageId: string;
        senderSessionId?: string;
        recipientSessionId: string;
      };
      return [
        `${name(sessionId)} ${messageId} ${name(senderSessionId)} -> ${name(recipientSessionId)}`,
      ];
    });
    // The hand-back is the child's message to its parent, so the launch's
    // result is no reply. The delivered message replaces its call.
    expect(messages).toEqual([
      "root toolu_agent root -> abc123",
      "abc123 toolu_agent root -> abc123",
      "abc123 toolu_handback abc123 -> root",
      "root toolu_handback abc123 -> root",
      "abc123 toolu_send root -> abc123",
      "root toolu_send root -> abc123",
    ]);
    expect(
      client.updates("tool_call_update").map(({ toolCallId, status }) => [toolCallId, status]),
    ).toEqual([
      ["toolu_failed", "pending"],
      ["toolu_failed", "failed"],
    ]);
    // The client cannot fork a child, so the messages a child received get no cursor.
    expect(client.updates("cursor_update")).toEqual([]);
  });

  it("ends a resume with replay with one end event after replay_complete for a client with loadReplayEnd", async () => {
    const client = v2Client();
    const isEnd = (notification: v2.UpdateSessionNotification) =>
      (notification.update._meta as any)?.jetbrains?.air?.loadReplayEnd === true;
    let atResponse: v2.UpdateSessionNotification[] = [];
    let resumedSessionId = "";
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent, {
        _meta: { jetbrains: { air: { version: 1, capabilities: ["loadReplayEnd"] } } },
      } as v2.ClientCapabilities);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      resumedSessionId = sessionId;
      vi.mocked(getSessionMessages).mockResolvedValueOnce([
        transcriptEntry("user", randomUUID(), { role: "user", content: "Say hello" }),
        transcriptEntry("assistant", randomUUID(), {
          id: "msg_hello",
          role: "assistant",
          content: [{ type: "text", text: "Hello!" }],
        }),
      ] as unknown as Awaited<ReturnType<typeof getSessionMessages>>);
      client.sessionUpdates.length = 0;
      await agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        replayFrom: { type: "start" },
      });
      atResponse = [...client.sessionUpdates];
      // A resume without a replay sends no end event.
      await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
      await client.authUpdate(1);
    });

    // `replay_complete` closes the replay, and AIR's end event follows it:
    // it is not history. v2 then requires the state snapshot after the replay
    // and before the response.
    expect(atResponse.map(({ update }) => update.sessionUpdate)).toEqual([
      "user_message",
      "user_message_chunk",
      "agent_message",
      "agent_message_chunk",
      "cursor_update",
      "replay_complete",
      "session_info_update",
      "state_update",
    ]);
    expect(atResponse.at(-2)).toEqual({
      sessionId: resumedSessionId,
      update: {
        sessionUpdate: "session_info_update",
        _meta: { jetbrains: { air: { version: 1, loadReplayEnd: true } } },
      },
    });
    // An AIR client gets v2's `background` list too.
    expect(atResponse.at(-1)?.update).toEqual({
      sessionUpdate: "state_update",
      state: "idle",
      background: [],
    });
    expect(client.sessionUpdates.filter(isEnd)).toHaveLength(1);
  });

  it("replays the plan of an approved ExitPlanMode as a markdown plan", async () => {
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      vi.mocked(getSessionMessages).mockResolvedValueOnce([
        transcriptEntry("assistant", randomUUID(), {
          id: "msg_plan",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_plan",
              name: "ExitPlanMode",
              // The transcript keeps the plan that Claude Code adds to the input.
              input: { plan: "# Plan\n1. Do it", planFilePath: "/plans/p.md" },
            },
          ],
        }),
        transcriptEntry("user", randomUUID(), {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_plan",
              content: "User has approved your plan. You can now start coding.",
            },
          ],
        }),
      ] as unknown as Awaited<ReturnType<typeof getSessionMessages>>);
      await agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        replayFrom: { type: "start" },
      });
      await client.authUpdate(1);
    });

    expect(client.updates("plan_update")).toEqual([
      {
        sessionUpdate: "plan_update",
        plan: { type: "markdown", planId: "plan-mode", content: "# Plan\n1. Do it" },
      },
    ]);
  });

  it("removes the checklist and the approved plan on a conversation reset", async () => {
    scriptTurns(
      async function* (options) {
        const todoWrite = assistantText(options, "", "msg_todo");
        todoWrite.message.content = [
          {
            type: "tool_use",
            id: "toolu_todo",
            name: "TodoWrite",
            input: { todos: [{ content: "Do X", status: "pending", activeForm: "Doing X" }] },
          },
        ] as never;
        yield todoWrite;
        yield result(options);
      },
      async function* (options) {
        yield {
          type: "conversation_reset",
          new_conversation_id: randomUUID(),
          uuid: randomUUID(),
          session_id: options.sessionId,
        };
        yield result(options);
      },
    );
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("plan") });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("Again") });
      await vi.waitFor(() => expect(client.updates("plan_removed")).toHaveLength(2));
      await client.authUpdate(1);
    });

    expect(
      client.sessionUpdates
        .map(({ update }) => update)
        .filter(({ sessionUpdate }) => sessionUpdate.startsWith("plan_")),
    ).toEqual([
      {
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "plan",
          entries: [{ content: "Do X", status: "pending", priority: "medium" }],
        },
      },
      { sessionUpdate: "plan_removed", planId: "plan" },
      { sessionUpdate: "plan_removed", planId: "plan-mode" },
    ]);
  });

  it("reports Claude Code's warnings as live notices", async () => {
    scriptTurns(async function* (options) {
      yield {
        type: "system",
        subtype: "informational",
        level: "warning",
        content: "Stop hook blocked continuation\nThe hook said no.",
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield assistantText(options, "Done.");
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      await client.authUpdate(1);
    });

    expect(turnTrace(client.sessionUpdates)).toEqual([
      "user_message",
      "running",
      "notice",
      "agent_message_chunk",
      "idle end_turn",
    ]);
    expect(client.updates("notice")).toEqual([
      {
        sessionUpdate: "notice",
        severity: "warning",
        title: "Stop hook blocked continuation",
        description: "The hook said no.",
      },
    ]);
  });

  it("replays a compaction as one completed compaction_update at its position", async () => {
    const summary =
      "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n" +
      "Summary:\n1. Primary Request and Intent:\n   Count upward.\n\n" +
      "Continue the conversation from where it left off without asking the user any further questions. Resume directly — do not acknowledge the summary.";
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      vi.mocked(getSessionMessages).mockResolvedValueOnce([
        transcriptEntry("user", "prompt-uuid", { role: "user", content: text("count") }),
        {
          ...transcriptEntry("user", "summary-uuid", { role: "user", content: summary }),
          isCompactSummary: true,
        },
        transcriptEntry("assistant", randomUUID(), {
          id: "msg_after",
          role: "assistant",
          content: text("4"),
        }),
      ] as unknown as Awaited<ReturnType<typeof getSessionMessages>>);
      const before = client.sessionUpdates.length;
      await agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        replayFrom: { type: "start" },
      });
      // The materialized form only: no in-progress update and no summary
      // chunks, and the summary between the messages around it.
      expect(
        client.sessionUpdates
          .slice(before)
          .map(({ update }) => update)
          .filter((update) => !update.sessionUpdate.endsWith("_chunk")),
      ).toEqual([
        { sessionUpdate: "user_message", messageId: "prompt-uuid", content: [] },
        {
          sessionUpdate: "compaction_update",
          compactionId: "summary-uuid",
          status: "completed",
          summary: text("1. Primary Request and Intent:\n   Count upward."),
        },
        { sessionUpdate: "agent_message", messageId: "msg_after", content: [] },
        expect.objectContaining({ sessionUpdate: "cursor_update" }),
        { sessionUpdate: "replay_complete" },
        { sessionUpdate: "state_update", state: "idle", background: [] },
      ]);
      await client.authUpdate(1);
    });
  });

  it("replays the history before it answers session/resume, clearing each message first", async () => {
    const echoed = scriptTurns(
      async function* (options) {
        yield assistantText(options, "Hello!");
        yield result(options);
      },
      async function* (options) {
        yield assistantText(options, "Again.", "msg_again");
        yield result(options);
      },
    );
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      const { messageId } = await agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("hi"),
      });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));

      // Claude Code keeps the uuid of the prompt's user message in the transcript.
      vi.mocked(getSessionMessages).mockResolvedValueOnce([
        transcriptEntry("user", echoed[0], { role: "user", content: text("hi") }),
        transcriptEntry("assistant", randomUUID(), {
          id: "msg_answer",
          role: "assistant",
          content: text("Hello!"),
        }),
      ] as unknown as Awaited<ReturnType<typeof getSessionMessages>>);
      const before = client.sessionUpdates.length;
      await agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        replayFrom: { type: "start" },
      });
      const replayed = client.sessionUpdates.slice(before).map(({ update }) => update);
      // The prompt's user message replays under the id that its response returned.
      expect(replayed).toEqual([
        { sessionUpdate: "user_message", messageId, content: [] },
        { sessionUpdate: "user_message_chunk", messageId, content: text("hi")[0] },
        { sessionUpdate: "agent_message", messageId: "msg_answer", content: [] },
        {
          sessionUpdate: "agent_message_chunk",
          messageId: "msg_answer",
          content: text("Hello!")[0],
        },
        expect.objectContaining({ sessionUpdate: "cursor_update" }),
        { sessionUpdate: "replay_complete" },
        // The current foreground state, after the replay and before the response.
        { sessionUpdate: "state_update", state: "idle", background: [] },
      ]);

      // Live chunks after the replay get no clear.
      const afterReplay = client.sessionUpdates.length;
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("again") });
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates.slice(afterReplay))).toContain("idle end_turn"),
      );
      expect(
        client.sessionUpdates.slice(afterReplay).map(({ update }) => update.sessionUpdate),
      ).not.toContain("agent_message");
      await client.authUpdate(1);
    });
  });

  it("sends the context usage after the response of a resume, not after that of a new session", async () => {
    sdk.contextUsage = async () => ({ totalTokens: 75_000, rawMaxTokens: 967_000 });
    const usage = { sessionUpdate: "usage_update", used: 75_000, size: 967_000 };
    const params = { sessionId: randomUUID(), cwd };
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.resume, params);
      expect(client.updates("usage_update")).toEqual([]);
      await vi.waitFor(() => expect(client.updates("usage_update")).toEqual([usage]));

      // The session is active now, and its window is known.
      await agent.request(v2.methods.agent.session.resume, params);
      await vi.waitFor(() => expect(client.updates("usage_update")).toEqual([usage, usage]));
      await client.authUpdate(1);
    });
  });

  it("does not send a resumed session's context usage once a turn is open", async () => {
    const usage = Promise.withResolvers<{ totalTokens: number; rawMaxTokens: number }>();
    sdk.contextUsage = () => usage.promise;
    scriptTurns(async function* (options) {
      usage.resolve({ totalTokens: 75_000, rawMaxTokens: 967_000 });
      await new Promise((resolve) => setTimeout(resolve, 10));
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const sessionId = randomUUID();
      await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      expect(client.updates("usage_update")).toEqual([]);
      await client.authUpdate(1);
    });
  });

  it("sends the current session info after the replay and before the resume response", async () => {
    // No context usage, which would follow each resume response.
    sdk.contextUsage = () => new Promise(() => {});
    scriptTurns(async function* (options) {
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));

      vi.mocked(getSessionInfo).mockResolvedValue({
        sessionId,
        summary: "Say hi",
        lastModified: Date.UTC(2026, 9, 2),
      } as Awaited<ReturnType<typeof getSessionInfo>>);
      const info = {
        sessionUpdate: "session_info_update",
        title: "Say hi",
        updatedAt: "2026-10-02T00:00:00.000Z",
      };

      // Without a replay, and again although the client was already sent it.
      for (let i = 0; i < 2; i++) {
        const before = client.sessionUpdates.length;
        await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
        expect(client.sessionUpdates.slice(before).map(({ update }) => update)).toEqual([
          info,
          { sessionUpdate: "state_update", state: "idle", background: [] },
        ]);
      }

      // With a replay, after the replayed history.
      vi.mocked(getSessionMessages).mockResolvedValueOnce([
        transcriptEntry("assistant", randomUUID(), {
          id: "msg_answer",
          role: "assistant",
          content: text("Hello!"),
        }),
      ] as unknown as Awaited<ReturnType<typeof getSessionMessages>>);
      const before = client.sessionUpdates.length;
      await agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        replayFrom: { type: "start" },
      });
      expect(client.sessionUpdates.slice(before).map(({ update }) => update.sessionUpdate)).toEqual(
        [
          "agent_message",
          "agent_message_chunk",
          "cursor_update",
          "replay_complete",
          "session_info_update",
          "state_update",
        ],
      );
      await client.authUpdate(1);
    });
  });

  it("publishes the name Claude Code reports, without updatedAt", async () => {
    // `/rename` as Claude Code runs it: the name before the result.
    scriptTurns(async function* (options) {
      yield {
        type: "system",
        subtype: "session_title_changed",
        title: "aaa",
        uuid: randomUUID(),
        session_id: options.sessionId,
        written_at: new Date().toISOString(),
      };
      yield result(options);
      yield idleState(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("/rename aaa"),
      });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      await client.authUpdate(1);
    });
    expect(client.updates("session_info_update")).toEqual([
      { sessionUpdate: "session_info_update", title: "aaa" },
    ]);
  });

  it("titles a fork from its own prompt instead of the title it inherited", async () => {
    // A fork's transcript as `forkSession` and a resume of it write it.
    const sessionId = randomUUID();
    const dir = path.join(tempDir, "claude", "projects", encodeProjectPath(cwd));
    await mkdir(dir, { recursive: true });
    const forkedFrom = { forkedFrom: { sessionId: randomUUID(), messageUuid: randomUUID() } };
    const records = [
      { type: "user", sessionId, cwd, message: { role: "user", content: "hi" }, ...forkedFrom },
      { type: "custom-title", sessionId, customTitle: "Parent (fork)", uuid: randomUUID() },
      { type: "custom-title", customTitle: "Parent (fork)", sessionId },
    ];
    await writeFile(
      path.join(dir, `${sessionId}.jsonl`),
      records.map((record) => JSON.stringify(record)).join("\n") + "\n",
    );
    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId,
      summary: "Parent (fork)",
      customTitle: "Parent (fork)",
      lastModified: Date.UTC(2026, 9, 2),
    } as Awaited<ReturnType<typeof getSessionInfo>>);
    sdk.generateSessionTitle = async () => "Set up TestFlight";
    // Claude Code reports the inherited title as the fork resumes.
    scriptTurns(async function* (options) {
      yield {
        type: "system",
        subtype: "session_title_changed",
        title: "Parent (fork)",
        uuid: randomUUID(),
        session_id: options.sessionId,
        written_at: new Date().toISOString(),
      };
      yield result(options);
      yield idleState(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
      await agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("Set up TestFlight code signing for the iOS app"),
      });
      await vi.waitFor(() =>
        expect(client.updates("session_info_update").map(({ title }) => title)).toEqual([
          "Parent (fork)",
          "Set up TestFlight",
        ]),
      );
      await client.authUpdate(1);
    });
  });

  it("reports the running turn of a live session it resumes, before the response", async () => {
    const answer = Promise.withResolvers<void>();
    scriptTurns(async function* (options) {
      await answer.promise;
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("running"));

      const before = client.sessionUpdates.length;
      await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
      expect(client.sessionUpdates.slice(before).map(({ update }) => update)).toEqual([
        { sessionUpdate: "state_update", state: "running", background: [] },
      ]);

      answer.resolve();
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      await client.authUpdate(1);
    });
  });

  it("answers a priority prompt once Claude Code takes it in, without ending the foreground work", async () => {
    const firstAnswer = Promise.withResolvers<void>();
    const echoed = scriptTurns(
      async function* (options) {
        await firstAnswer.promise;
        yield result(options);
      },
      async function* (options) {
        yield result(options);
      },
    );
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("first") });
      let answered = false;
      const queued = agent
        .request(v2.methods.agent.session.prompt, { sessionId, prompt: text("second") })
        .finally(() => (answered = true));
      await waitForQueuedPrompt(sessionId);
      expect(answered).toBe(false);

      firstAnswer.resolve();
      expect(await queued).toEqual({ messageId: echoed[1] });
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates).filter((s) => s === "idle end_turn")).toHaveLength(
          1,
        ),
      );
      await client.authUpdate(1);
    });

    expect(turnTrace(client.sessionUpdates)).toEqual([
      "user_message",
      "running",
      "user_message",
      "idle end_turn",
    ]);
    expect(client.updates("user_message").map((update) => update.messageId)).toEqual(echoed);
  });

  it("cancels the running turn after its last output, and a queued prompt with -32800", async () => {
    const interrupted = Promise.withResolvers<void>();
    sdk.interrupt = async () => interrupted.resolve();
    scriptTurns(async function* (options) {
      yield stream(options, {
        type: "message_start",
        message: { id: "msg_working", role: "assistant", content: [], usage: {} },
      });
      yield stream(options, {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Working on it" },
      });
      await interrupted.promise;
      // Claude Code still sends what it had when the interrupt arrived.
      yield stream(options, {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: ", stopping" },
      });
      yield result(options);
      yield idleState(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("first") });
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toContain("agent_message_chunk"),
      );
      const queued = agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("second"),
      });
      await waitForQueuedPrompt(sessionId);

      await agent.notify(v2.methods.agent.session.cancel, { sessionId });

      await expect(queued).rejects.toMatchObject({ code: -32800 });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle cancelled"));
      await client.authUpdate(1);
    });

    expect(turnTrace(client.sessionUpdates)).toEqual([
      "user_message",
      "running",
      "agent_message_chunk",
      "agent_message_chunk",
      "idle cancelled",
    ]);
  });

  it.each([
    {
      sends: "the tail of a text block whose stream was cut short",
      consolidated: "Here is the answer.",
      chunks: ["Here is", " the answer."],
    },
    {
      sends: "nothing of a text block that a MessageDisplay hook rewrote",
      consolidated: "[11:05:31] Here is",
      chunks: ["Here is"],
    },
  ])("sends $sends from the consolidated message", async ({ consolidated, chunks }) => {
    scriptTurns(async function* (options) {
      yield stream(options, {
        type: "message_start",
        message: { id: "msg_answer", role: "assistant", content: [], usage: {} },
      });
      yield stream(options, {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      yield stream(options, {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Here is" },
      });
      yield assistantText(options, consolidated);
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      await client.authUpdate(1);
    });

    expect(
      client.updates("agent_message_chunk").map((update) => ({
        messageId: update.messageId,
        text: (update.content as { text: string }).text,
      })),
    ).toEqual(chunks.map((chunk) => ({ messageId: "msg_answer", text: chunk })));
  });

  it("drops the consolidated messages of the work a cancel stops, except the results of its shown tool calls", async () => {
    const interrupted = Promise.withResolvers<void>();
    sdk.interrupt = async () => interrupted.resolve();
    scriptTurns(async function* (options) {
      yield stream(options, {
        type: "message_start",
        message: { id: "msg_working", role: "assistant", content: [], usage: {} },
      });
      yield stream(options, {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      yield stream(options, {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Working on" },
      });
      yield stream(options, {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "toolu_shown", name: "Bash", input: {} },
      });
      await interrupted.promise;
      // What Claude Code had when the interrupt arrived: the consolidated
      // message, with the text's tail and a tool use that never streamed.
      yield {
        ...assistantText(options, "Working on it", "msg_working"),
        message: {
          ...assistantText(options, "", "msg_working").message,
          content: [
            { type: "text", text: "Working on it" },
            { type: "tool_use", id: "toolu_shown", name: "Bash", input: { command: "ls" } },
            { type: "tool_use", id: "toolu_unseen", name: "Bash", input: { command: "pwd" } },
          ],
          stop_reason: "tool_use",
        },
      };
      // The interrupt gives both tools an error result.
      yield {
        type: "user",
        message: {
          role: "user",
          content: ["toolu_shown", "toolu_unseen"].map((id) => ({
            type: "tool_result",
            tool_use_id: id,
            content: "[Request interrupted by user for tool use]",
            is_error: true,
          })),
        },
        parent_tool_use_id: null,
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield result(options, ABORTED_TOOLS);
      yield idleState(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("go") });
      await vi.waitFor(() =>
        expect(client.updates("tool_call_update").map((u) => u.toolCallId)).toContain(
          "toolu_shown",
        ),
      );

      await agent.notify(v2.methods.agent.session.cancel, { sessionId });

      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle cancelled"));
      await client.authUpdate(1);
    });

    expect(
      client.updates("agent_message_chunk").map((u) => (u.content as { text: string }).text),
    ).toEqual(["Working on"]);
    const toolCalls = client.updates("tool_call_update");
    expect(toolCalls.some((update) => update.toolCallId === "toolu_unseen")).toBe(false);
    expect(toolCalls.filter((update) => update.toolCallId === "toolu_shown").at(-1)).toMatchObject({
      status: "cancelled",
    });
  });

  it.each([
    ["Claude Code goes idle", false],
    ["the stream dies", true],
  ])(
    "reports a zero quota on the idle of a prompt's turn that a cancel stops before its result, when %s",
    async (_, dies) => {
      const interrupted = Promise.withResolvers<void>();
      sdk.interrupt = async () => interrupted.resolve();
      scriptTurns(async function* (options) {
        yield assistantText(options, "Working on it");
        await interrupted.promise;
        // The interrupt stops the turn before its result.
        if (dies) throw new Error("Claude Code process terminated by signal SIGTERM");
        yield idleState(options);
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("go") });
        await vi.waitFor(() =>
          expect(turnTrace(client.sessionUpdates)).toContain("agent_message_chunk"),
        );

        await agent.notify(v2.methods.agent.session.cancel, { sessionId });

        await vi.waitFor(() =>
          expect(turnTrace(client.sessionUpdates)).toContain("idle cancelled"),
        );
        await client.authUpdate(1);
      });

      const zero = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      expect(client.updates("state_update").at(-1)).toMatchObject({
        stopReason: "cancelled",
        _meta: { quota: { token_count: zero, model_usage: [] } },
      });
    },
  );

  it("reports idle cancelled when the stream dies while a cancel stops the turn", async () => {
    const interrupted = Promise.withResolvers<void>();
    sdk.interrupt = async () => interrupted.resolve();
    scriptTurns(async function* (options) {
      yield assistantText(options, "Working on it");
      await interrupted.promise;
      // Stopping the work kills Claude Code.
      throw new Error("Claude Code process terminated by signal SIGTERM");
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("go") });
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toContain("agent_message_chunk"),
      );

      await agent.notify(v2.methods.agent.session.cancel, { sessionId });

      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates).some((state) => state.startsWith("idle"))).toBe(
          true,
        ),
      );
      await client.authUpdate(1);
    });

    expect(turnTrace(client.sessionUpdates)).toEqual([
      "user_message",
      "running",
      "agent_message_chunk",
      "idle cancelled",
    ]);
  });

  it("answers a prompt that a session/close stops before it is queued with -32800", async () => {
    scriptTurns(async function* (options) {
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      // The prompt waits while the close runs, for the interrupt of an
      // earlier cancel.
      const guard = Promise.withResolvers<void>();
      const guarded = Promise.withResolvers<void>();
      sdk.interrupt = () => guard.promise;
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      guarded.resolve();
      const prompt = agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("go"),
      });
      const cancelled = expect(prompt).rejects.toMatchObject({ code: -32800 });
      await guarded.promise;
      await agent.request(v2.methods.agent.session.close, { sessionId });
      guard.resolve();

      await cancelled;
      await client.authUpdate(1);
    });

    expect(turnTrace(client.sessionUpdates)).toEqual([]);
  });

  it("ends a turn with idle cancelled before it answers session/close, when the turn does not end on its own", async () => {
    // Claude Code never answers again, and the consumer misses the teardown's
    // wake-up (its `cancelController` is replaced below).
    scriptTurns(async function* (options) {
      yield assistantText(options, "Working on it");
      await new Promise(() => {});
    });
    const client = v2Client();
    let atClose: string[] = [];
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("go") });
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toContain("agent_message_chunk"),
      );
      // The close ends the work itself: it waits for no consumer.

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const closed = agent.request(v2.methods.agent.session.close, { sessionId });
        await vi.advanceTimersByTimeAsync(5_000);
        await closed;
      } finally {
        vi.useRealTimers();
      }
      atClose = turnTrace(client.sessionUpdates);
      await client.authUpdate(1);
    });

    expect(atClose).toEqual(["user_message", "running", "agent_message_chunk", "idle cancelled"]);
  });

  it.each([
    ["Edit", "workflow-agent"],
    ["Write", undefined],
  ] as const)("does not publish a preview for a hook-only %s", async (name, agentId) => {
    const file = path.join(cwd, "app.ts");
    await writeFile(file, "const value = 1;\n");
    const input =
      name === "Edit"
        ? { file_path: file, old_string: "const value = 1;", new_string: "const value = 2;" }
        : { file_path: file, content: "const value = 2;\n" };
    scriptTurns(async function* (options) {
      // Workflow agents run these hooks without streaming their tool uses
      // or results to the root query.
      await previewToolUse(options, { id: "workflow-edit", name, input, agentId });
      await writeFile(file, "const value = 2;\n");
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
    });

    expect(client.updates("tool_call_update")).toEqual([]);
  });

  // Hook callbacks bypass the SDK's message queue, so the hook can also come
  // before the agent has seen the streamed tool_use.
  it.each([
    ["after the streamed tool_use", false],
    ["before the streamed tool_use", true],
  ])(
    "shows an auto-approved Edit's exact patch before the Edit runs, with the hook %s",
    async (_, hookFirst) => {
      const file = path.join(cwd, "app.ts");
      await writeFile(file, "line 1\nconst value = 1;\nline 3\n");
      const input = {
        file_path: file,
        old_string: "const value = 1;",
        new_string: "const value = 2;",
      };
      scriptTurns(async function* (options) {
        const toolUse = {
          type: "assistant",
          message: {
            id: "msg_edit",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "tool_use", id: "toolu_edit", name: "Edit", input }],
            stop_reason: "tool_use",
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
          parent_tool_use_id: null,
          uuid: randomUUID(),
          session_id: options.sessionId,
        };
        // Claude Code runs the PreToolUse hooks and waits for them; no
        // permission request comes for an auto-approved Edit.
        const preToolUse = () => previewToolUse(options, { id: "toolu_edit", name: "Edit", input });
        if (hookFirst) await preToolUse();
        yield stream(options, {
          type: "message_start",
          message: { id: "msg_edit", role: "assistant", content: [], usage: {} },
        });
        yield stream(options, {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_edit", name: "Edit", input: {} },
        });
        if (!hookFirst) await preToolUse();
        yield toolUse;
        // The Edit runs.
        await writeFile(file, "line 1\nconst value = 2;\nline 3\n");
        yield {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_edit",
                content: "The file has been updated.",
              },
            ],
          },
          parent_tool_use_id: null,
          uuid: randomUUID(),
          session_id: options.sessionId,
        };
        yield result(options);
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
        await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
        await client.authUpdate(1);
      });

      const edits = client
        .updates("tool_call_update")
        .filter((update) => update.toolCallId === "toolu_edit");
      const withPatch = edits.findIndex((update) =>
        update.content?.some((item) => item.type === "diff"),
      );
      // The patch of the file before the Edit: after it, old_string no longer
      // matches, and no patch could be built.
      expect(edits[withPatch]?.content).toEqual([
        expect.objectContaining({
          changes: [{ operation: "modify", path: file, fileType: "text" }],
          patch: {
            format: "git_patch",
            text: expect.stringContaining("-const value = 1;\n+const value = 2;\n"),
          },
        }),
      ]);
      // It arrives before the Edit's result.
      expect(withPatch).toBeLessThan(edits.findIndex((update) => update.status === "completed"));
      // The client got the tool call once, with its title, and the stream did
      // not replace the patch.
      expect(edits[0]).toMatchObject({ title: expect.any(String) });
      expect(
        edits.slice(withPatch + 1).some((update) => update.content && update.content.length === 0),
      ).toBe(false);
    },
  );

  it("reports a tool call whose run was interrupted as cancelled", async () => {
    scriptTurns(async function* (options) {
      yield {
        type: "assistant",
        message: {
          id: "msg_bash",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            { type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "make" } },
          ],
          stop_reason: "tool_use",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
        parent_tool_use_id: null,
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_bash",
              content: "[Request interrupted by user for tool use]",
              is_error: true,
            },
          ],
        },
        tool_result_meta: [{ id: "toolu_bash", non_execution_kind: "interrupted" }],
        parent_tool_use_id: null,
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      await client.authUpdate(1);
    });

    const statuses = client
      .updates("tool_call_update")
      .filter((update) => update.toolCallId === "toolu_bash" && update.status)
      .map((update) => update.status);
    expect(statuses.at(-1)).toBe("cancelled");
  });

  it("reports a command whose result says interrupted as cancelled", async () => {
    scriptTurns(async function* (options) {
      yield {
        type: "assistant",
        message: {
          id: "msg_bash",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            { type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "make" } },
          ],
          stop_reason: "tool_use",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
        parent_tool_use_id: null,
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      // Claude Code aborted the command for a steering message: a successful
      // result whose structured output says `interrupted`.
      yield {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_bash",
              content:
                "Command aborted before execution<error>Command was aborted before completion</error>",
            },
          ],
        },
        tool_use_result: {
          stdout: "",
          stderr: "Command aborted before execution",
          interrupted: true,
          isImage: false,
        },
        parent_tool_use_id: null,
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      await client.authUpdate(1);
    });

    const statuses = client
      .updates("tool_call_update")
      .filter((update) => update.toolCallId === "toolu_bash" && update.status)
      .map((update) => update.status);
    expect(statuses.at(-1)).toBe("cancelled");
  });

  describe("the tool calls that a cancel stops", () => {
    type Seen = { sessionId: string; update: Record<string, any> };

    /**
     * Runs a turn that the client cancels once `toolCallId` has an update, and
     * returns what the client got, and the id of the session. The turn ends
     * with the idle of that session: a subagent's child session has an idle of
     * its own, which comes before it.
     */
    async function cancelWhileRunning(toolCallId: string) {
      const client = v2Client();
      let root = "";
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        ({ sessionId: root } = await agent.request(v2.methods.agent.session.new, { cwd }));
        await agent.request(v2.methods.agent.session.prompt, {
          sessionId: root,
          prompt: text("go"),
        });
        await vi.waitFor(() =>
          expect(client.updates("tool_call_update").some((u) => u.toolCallId === toolCallId)).toBe(
            true,
          ),
        );
        await agent.notify(v2.methods.agent.session.cancel, { sessionId: root });
        await vi.waitFor(() =>
          expect(
            turnTrace(client.sessionUpdates.filter(({ sessionId }) => sessionId === root)),
          ).toContain("idle cancelled"),
        );
        await client.authUpdate(1);
      });
      return { root, updates: client.sessionUpdates as unknown as Seen[] };
    }
    const idleAt = (root: string, updates: Seen[]) =>
      updates.findIndex(
        ({ sessionId, update }) =>
          sessionId === root && update.sessionUpdate === "state_update" && update.state === "idle",
      );
    const lastStatusAt = (updates: Seen[], id: string) =>
      updates.findLastIndex(({ update }) => update.toolCallId === id && update.status);

    it("ends a stopped tool call and its subagent's as cancelled, before it reports idle cancelled", async () => {
      const interrupted = Promise.withResolvers<void>();
      sdk.interrupt = async () => interrupted.resolve();
      const subagentTask = (
        options: Options,
        subtype: string,
        fields: Record<string, unknown>,
      ) => ({
        type: "system",
        subtype,
        task_id: "agent-1",
        tool_use_id: "toolu_agent",
        uuid: randomUUID(),
        session_id: options.sessionId,
        ...fields,
      });
      scriptTurns(async function* (options) {
        yield toolUseMessage(options, "toolu_agent", "Agent", {
          description: "Run a slow command",
          subagent_type: "general-purpose",
          prompt: "Run it",
        });
        yield subagentTask(options, "task_started", {
          description: "Run a slow command",
          subagent_type: "general-purpose",
          prompt: "Run it",
        });
        yield toolUseMessage(options, "toolu_child", "Bash", { command: "make" }, "toolu_agent");
        await interrupted.promise;
        // Claude Code stops the subagent, then gives the Agent call a result, in
        // the stream. It stamps the result `user-rejected`, the kind of a tool
        // that the user refused, which is `failed`, though the cancel stopped
        // this one. The subagent's command gets none.
        yield subagentTask(options, "task_notification", {
          status: "stopped",
          output_file: "",
          summary: "stopped",
        });
        yield toolResultMessage(options, "toolu_agent", { is_error: true }, "user-rejected");
        yield result(options, ABORTED_TOOLS);
        yield idleState(options);
      });

      const { root, updates } = await cancelWhileRunning("toolu_child");

      // The parent does not show the Agent call: the child's idle reports the
      // stop. The subagent's command ends in the child's session, before the
      // root's idle.
      const idle = idleAt(root, updates);
      expect(lastStatusAt(updates, "toolu_agent")).toBe(-1);
      expect(updates[idleAt("agent-1", updates)]).toMatchObject({
        update: { stopReason: "cancelled" },
      });
      const childEnd = lastStatusAt(updates, "toolu_child");
      expect(updates[childEnd]).toMatchObject({
        sessionId: "agent-1",
        update: { status: "cancelled" },
      });
      expect(childEnd).toBeLessThan(idle);
    });

    it("ends the terminal of a stopped subagent's command with the tool call", async () => {
      const interrupted = Promise.withResolvers<void>();
      sdk.interrupt = async () => interrupted.resolve();
      const subagentTask = (
        options: Options,
        subtype: string,
        fields: Record<string, unknown>,
      ) => ({
        type: "system",
        subtype,
        task_id: "agent-1",
        tool_use_id: "toolu_agent",
        uuid: randomUUID(),
        session_id: options.sessionId,
        ...fields,
      });
      scriptTurns(async function* (options) {
        yield toolUseMessage(options, "toolu_agent", "Agent", {
          description: "Run a slow command",
          subagent_type: "general-purpose",
          prompt: "Run it",
        });
        yield subagentTask(options, "task_started", {
          description: "Run a slow command",
          subagent_type: "general-purpose",
          prompt: "Run it",
        });
        yield toolUseMessage(options, "toolu_child", "Bash", { command: "make" }, "toolu_agent");
        await interrupted.promise;
        // Claude Code sends no result for the subagent's command.
        yield subagentTask(options, "task_notification", {
          status: "stopped",
          output_file: "",
          summary: "stopped",
        });
        yield toolResultMessage(options, "toolu_agent", { is_error: true }, "user-rejected");
        yield result(options, ABORTED_TOOLS);
        yield idleState(options);
      });

      const { root, updates } = await cancelWhileRunning("toolu_child");

      // The command's terminal shows in the child's session, and its exit comes
      // with the tool call's end, before the root reports idle. The exit code is
      // unknown, so the exit carries none.
      const terminalAt = (predicate: (update: Seen["update"]) => boolean) =>
        updates.findIndex(
          ({ sessionId, update }) =>
            sessionId === "agent-1" &&
            update.sessionUpdate === "terminal_update" &&
            predicate(update),
        );
      const exit = terminalAt((update) => update.exitStatus !== undefined);
      expect(terminalAt((update) => update.exitStatus === undefined)).toBeGreaterThanOrEqual(0);
      expect(updates[exit]).toMatchObject({
        update: { terminalId: "toolu_child", exitStatus: {} },
      });
      expect(exit).toBeGreaterThan(terminalAt((update) => update.exitStatus === undefined));
      expect(exit).toBeLessThan(idleAt(root, updates));
      expect(updates[lastStatusAt(updates, "toolu_child")]).toMatchObject({
        sessionId: "agent-1",
        update: { status: "cancelled" },
      });
    });

    it("ends a tool call that finished as the cancel landed as completed, not cancelled", async () => {
      const interrupted = Promise.withResolvers<void>();
      sdk.interrupt = async () => interrupted.resolve();
      scriptTurns(async function* (options) {
        yield toolUseMessage(options, "toolu_bash", "Bash", { command: "make" });
        await interrupted.promise;
        yield toolResultMessage(options, "toolu_bash", {});
        yield result(options, ABORTED_TOOLS);
        yield idleState(options);
      });

      const { root, updates } = await cancelWhileRunning("toolu_bash");

      const at = lastStatusAt(updates, "toolu_bash");
      expect(updates[at]).toMatchObject({ update: { status: "completed" } });
      expect(at).toBeLessThan(idleAt(root, updates));
    });

    it("ends the tool call of a background subagent as cancelled when the SDK reports it stopped while the root is idle", async () => {
      const interrupted = Promise.withResolvers<void>();
      sdk.interrupt = async () => interrupted.resolve();
      const subagentTask = (
        options: Options,
        subtype: string,
        fields: Record<string, unknown>,
      ) => ({
        type: "system",
        subtype,
        task_id: "agent-1",
        tool_use_id: "toolu_agent",
        uuid: randomUUID(),
        session_id: options.sessionId,
        ...fields,
      });
      scriptTurns(async function* (options) {
        yield toolUseMessage(options, "toolu_agent", "Agent", {
          description: "Run a slow command",
          subagent_type: "general-purpose",
          prompt: "Run it",
          run_in_background: true,
        });
        yield subagentTask(options, "task_started", {
          description: "Run a slow command",
          subagent_type: "general-purpose",
          prompt: "Run it",
          is_backgrounded: true,
        });
        // Claude Code answers a background Agent call when the subagent launches.
        yield toolResultMessage(options, "toolu_agent", {});
        yield toolUseMessage(options, "toolu_child", "Bash", { command: "make" }, "toolu_agent");
        yield result(options);
        yield idleState(options);
        await interrupted.promise;
        // The interrupt stops the subagent while nothing else runs. Claude Code
        // sends the interrupted result of its command after that.
        yield subagentTask(options, "task_updated", { patch: { status: "killed" } });
        yield subagentTask(options, "task_notification", {
          status: "stopped",
          output_file: "",
          summary: "stopped",
        });
        yield {
          ...toolResultMessage(options, "toolu_child", { is_error: true }, "user-rejected"),
          parent_tool_use_id: "toolu_agent",
        };
        yield idleState(options);
      });

      const client = v2Client();
      let root = "";
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        ({ sessionId: root } = await agent.request(v2.methods.agent.session.new, { cwd }));
        await agent.request(v2.methods.agent.session.prompt, {
          sessionId: root,
          prompt: text("go"),
        });
        await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
        await agent.notify(v2.methods.agent.session.cancel, { sessionId: root });
        await vi.waitFor(() =>
          expect(
            client
              .updates("tool_call_update")
              .filter((update) => update.toolCallId === "toolu_child")
              .map((update) => update.status),
          ).toContain("cancelled"),
        );
        await client.authUpdate(1);
      });

      const updates = client.sessionUpdates as unknown as Seen[];
      // The command ends in the child's session, before the child's idle: v2
      // asks for the updates after a cancel before the idle that reports it.
      const childIdle = updates.findIndex(
        ({ sessionId, update }) =>
          sessionId === "agent-1" &&
          update.sessionUpdate === "state_update" &&
          update.state === "idle" &&
          update.stopReason === "cancelled",
      );
      expect(childIdle).toBeGreaterThanOrEqual(0);
      expect(updates[lastStatusAt(updates, "toolu_child")]).toMatchObject({
        sessionId: "agent-1",
        update: { status: "cancelled" },
      });
      expect(lastStatusAt(updates, "toolu_child")).toBeLessThan(childIdle);
      // Claude Code's result for the command was dropped, so only one report ended it.
      expect(
        updates.filter(
          ({ update }) => update.toolCallId === "toolu_child" && update.status === "cancelled",
        ),
      ).toHaveLength(1);
      // The cancel found no work to end: the root reported nothing after its idle.
      expect(turnTrace(updates.filter(({ sessionId }) => sessionId === root) as never)).toEqual([
        "user_message",
        "running",
        "idle end_turn",
      ]);
    });
  });

  it("reports a tool call that Claude dropped before it ran as cancelled", async () => {
    scriptTurns(async function* (options) {
      // Claude starts a tool_use, but no complete assistant message holds it,
      // so it never runs.
      yield stream(options, {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_dropped", name: "Bash", input: {} },
      });
      yield assistantText(options, "Here is the answer.");
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      await client.authUpdate(1);
    });

    const dropped = client
      .updates("tool_call_update")
      .filter((update) => update.toolCallId === "toolu_dropped" && update.status);
    expect(dropped.map((update) => update.status)).toEqual(["pending", "cancelled"]);
    expect(JSON.stringify(dropped.at(-1)?.content)).toContain(
      "Claude stopped this tool call before it ran.",
    );
    // It is not a failure of the turn.
    expect(turnTrace(client.sessionUpdates).at(-1)).toBe("idle end_turn");
  });

  /**
   * Scenario:
   * 1. Claude's response calls Read, and the model then refuses.
   * 2. Claude Code takes the response back, stops the call without a result,
   *    and retries on the fallback model. Its notice, or the first message of
   *    the retry, names the message that it took back.
   * Expected:
   * - The call ends `cancelled` when it is named, before the retry's answer.
   *   Nothing else ends a call that ran: it would stay open past the idle.
   */
  it.each<[string, { notice: boolean; retry: boolean }]>([
    ["the fallback notice", { notice: true, retry: false }],
    ["the first message of the retry", { notice: false, retry: true }],
  ])(
    "ends the tool call of a response that Claude Code took back, named by %s",
    async (_name, names) => {
      scriptTurns(async function* (options) {
        const refused = toolUseMessage(options, "toolu_refused", "Read", { file_path: "/a.log" });
        yield refused;
        yield refusalFallback(options, names.notice ? [refused.uuid] : undefined);
        yield {
          ...assistantText(options, "The logs are clean."),
          ...(names.retry && { supersedes: [refused.uuid] }),
        };
        yield result(options);
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
        await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
        await client.authUpdate(1);
      });

      const updates = client.sessionUpdates.map(({ update }) => update);
      const closed = updates.findIndex(
        (update) =>
          update.sessionUpdate === "tool_call_update" &&
          update.toolCallId === "toolu_refused" &&
          update.status === "cancelled",
      );
      expect(JSON.stringify(updates[closed])).toContain(
        "Claude Code replaced the response that made this tool call",
      );
      expect(closed).toBeLessThan(
        updates.findIndex((update) => update.sessionUpdate === "agent_message_chunk"),
      );
    },
  );

  // The model can write an input that Claude Code rejects when it runs the
  // tool, after the adapter reported the tool use (issue #1308).
  it("reports a Read with a number for file_path as failed, and ends the turn", async () => {
    scriptTurns(async function* (options) {
      yield toolUseMessage(options, "toolu_number_path", "Read", { file_path: 12345 });
      yield toolResultMessage(options, "toolu_number_path", {
        is_error: true,
        content:
          "InputValidationError: Read failed due to the following issue:\n" +
          "The parameter `file_path` type is expected as `string` but provided as `number`",
      });
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      await client.authUpdate(1);
    });

    const reports = client.sessionUpdates
      .map(({ update }) => update)
      .filter((update) => "toolCallId" in update && update.toolCallId === "toolu_number_path");
    expect(reports[0]).toMatchObject({
      title: "Read File",
      locations: [],
      rawInput: { file_path: 12345 },
    });
    expect(reports.at(-1)).toMatchObject({ status: "failed" });
  });

  /**
   * Scenario:
   * 1. Claude's reply calls the advisor, and its stream goes silent.
   * 2. Claude Code gives up on the reply, for example after its stream idle
   *    timeout, and asks again. The call never gets its result.
   * Expected:
   * - The advisor call ends `cancelled` once the next reply starts, before
   *   its text, rather than at the idle.
   */
  it.each<[string, boolean]>([
    ["streams", true],
    ["does not stream", false],
  ])(
    "ends an advisor call whose reply Claude Code gave up on once the next reply starts, which %s",
    async (_name, streams) => {
      const advisorCall = {
        type: "server_tool_use",
        id: "srvtoolu_cut_off",
        name: "advisor",
        input: {},
      };
      scriptTurns(async function* (options) {
        yield stream(options, {
          type: "message_start",
          message: { id: "msg_cut_off", role: "assistant", content: [], usage: {} },
        });
        yield stream(options, {
          type: "content_block_start",
          index: 0,
          content_block: advisorCall,
        });
        const cutOff = assistantText(options, "", "msg_cut_off");
        yield { ...cutOff, message: { ...cutOff.message, content: [advisorCall] } };
        if (streams) {
          yield stream(options, {
            type: "message_start",
            message: { id: "msg_asked_again", role: "assistant", content: [], usage: {} },
          });
          yield stream(options, {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          });
          yield stream(options, {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Next." },
          });
        }
        yield assistantText(options, "Next.", "msg_asked_again");
        yield result(options);
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
        await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
        await client.authUpdate(1);
      });

      const updates = client.sessionUpdates.map(({ update }) => update);
      const closed = updates.findIndex(
        (update) =>
          update.sessionUpdate === "tool_call_update" &&
          update.toolCallId === advisorCall.id &&
          update.status === "cancelled",
      );
      expect(JSON.stringify(updates[closed])).toContain(
        "Claude Code replaced the response that made this tool call, and stopped the call. If it had started, some of its effects may have happened.",
      );
      expect(closed).toBeLessThan(
        updates.findIndex((update) => update.sessionUpdate === "agent_message_chunk"),
      );
    },
  );

  it("reports a turn that fails after it was taken in as idle with the error stop reason", async () => {
    scriptTurns(async function* (options) {
      yield result(options, { is_error: true, result: "API Error: 529 Overloaded" });
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle error"));
      await client.authUpdate(1);
    });

    // The stop reason carries the failure, so no notice repeats it. The error
    // is the one v1 rejects the prompt with.
    expect(turnTrace(client.sessionUpdates)).toEqual(["user_message", "running", "idle error"]);
    expect(client.updates("notice")).toEqual([]);
    const v1Error = v1.RequestError.internalError(undefined, "API Error: 529 Overloaded");
    expect(client.updates("state_update").at(-1)).toEqual({
      sessionUpdate: "state_update",
      state: "idle",
      stopReason: "error",
      error: expect.objectContaining({ code: v1Error.code, message: v1Error.message }),
      background: [],
    });
  });

  it("keeps the auth_required code of a turn that fails for a missing login", async () => {
    scriptTurns(async function* (options) {
      yield result(options, { is_error: true, result: "Not logged in · Please run /login" });
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle error"));
      await client.authUpdate(1);
    });

    // The code starts the client's sign-in, which owns the login UI, so the
    // message does not say to run /login.
    expect(client.updates("state_update").at(-1)).toMatchObject({
      stopReason: "error",
      error: {
        code: v1.RequestError.authRequired().code,
        message: "Authentication required",
      },
    });
  });

  it("answers a queued prompt with the error of a turn that failed before it was taken in", async () => {
    // Claude Code answers the first prompt, then its stream ends.
    sdk.run = async function* (prompts, options) {
      const input = prompts[Symbol.asyncIterator]();
      const { value } = await input.next();
      yield {
        type: "user",
        message: value.message,
        parent_tool_use_id: null,
        uuid: value.uuid,
        session_id: options.sessionId,
        isReplay: true,
      };
      await input.next();
      yield result(options);
    };
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("first") });
      await expect(
        agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("second") }),
      ).rejects.toMatchObject({ code: -32603 });
      await client.authUpdate(1);
    });

    expect(turnTrace(client.sessionUpdates)).toEqual(["user_message", "running", "idle error"]);
  });

  it("gives a messageId to the chunks that the agent builds from a command's output and a result", async () => {
    const outputId = randomUUID();
    const resultId = randomUUID();
    scriptTurns(
      async function* (options) {
        yield {
          type: "system",
          subtype: "local_command_output",
          content: "Total cost: $0.00",
          uuid: outputId,
          session_id: options.sessionId,
        };
        yield result(options);
      },
      async function* (options) {
        // A result that answers without a streamed answer is forwarded (issue #453).
        yield result(options, {
          result: "Done.",
          uuid: resultId,
          usage: { input_tokens: 0, output_tokens: 0 },
        });
      },
    );
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      for (const prompt of ["/cost", "again"]) {
        const idles = turnTrace(client.sessionUpdates).filter((s) => s.startsWith("idle")).length;
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text(prompt) });
        await vi.waitFor(() =>
          expect(turnTrace(client.sessionUpdates).filter((s) => s.startsWith("idle"))).toHaveLength(
            idles + 1,
          ),
        );
      }
      await client.authUpdate(1);
    });

    expect(
      client.updates("agent_message_chunk").map(({ messageId, content }) => [messageId, content]),
    ).toEqual([
      [outputId, { type: "text", text: "Total cost: $0.00" }],
      [resultId, { type: "text", text: "Done." }],
    ]);
  });

  it("gives a refusal explanation the messageId of the refusing result", async () => {
    const resultId = randomUUID();
    scriptTurns(async function* (options) {
      yield {
        ...assistantText(options, ""),
        message: {
          ...assistantText(options, "").message,
          content: [],
          stop_reason: "refusal",
          stop_details: { explanation: "I can't help with that." },
        },
      };
      yield result(options, { stop_reason: "refusal", uuid: resultId });
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle refusal"));
      await client.authUpdate(1);
    });

    expect(client.updates("agent_message_chunk")).toEqual([
      {
        sessionUpdate: "agent_message_chunk",
        messageId: resultId,
        content: { type: "text", text: "I can't help with that." },
      },
    ]);
  });

  it("rejects a prompt with a content block that v1 cannot express", async () => {
    const echoed = scriptTurns();
    const { app, authUpdate } = v2Client();
    await app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await expect(
        agent.request(v2.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "_acme/widget", spec: 1 }],
        }),
      ).rejects.toMatchObject({ code: -32602 });
      await authUpdate(1);
    });
    expect(echoed).toEqual([]);
  });

  describe("the context window before the first result", () => {
    afterEach(() => clearContextWindowCache());

    /** The `size` of each `usage_update` of a session's first turn. */
    async function firstTurnSizes(
      modelUsage: Record<string, unknown> = {},
    ): Promise<Array<number | null | undefined>> {
      scriptTurns(async function* (options) {
        yield assistantText(options, "Done.");
        yield result(options, { modelUsage });
        yield idleState(options);
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
        await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
        await client.authUpdate(1);
      });
      return client.updates("usage_update").map((update) => update.size);
    }

    it("reports the window that Claude Code reads for the model", async () => {
      // Neither the default (1M) nor what the base double reports (200K).
      sdk.contextUsage = async () => ({ totalTokens: 0, rawMaxTokens: 967_000 });
      expect(await firstTurnSizes()).toEqual([967_000]);
    });

    it("reports a window that another session's result reported for the model", async () => {
      // The first session learns the window from its result.
      expect(
        await firstTurnSizes({
          "claude-sonnet-4-6": {
            inputTokens: 3,
            outputTokens: 2,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            webSearchRequests: 0,
            costUSD: 0,
            contextWindow: 500_000,
            maxOutputTokens: 32_000,
          },
        }),
      ).toEqual([500_000]);
      // The second session cannot read its window from Claude Code.
      sdk.contextUsage = () => Promise.reject(new Error("Unsupported control request"));
      expect(await firstTurnSizes()).toEqual([500_000]);
    });
  });

  it("clears the Task plan when Claude Code starts a fresh conversation", async () => {
    scriptTurns(
      async function* (options) {
        yield toolUseMessage(options, "toolu_task", "TaskCreate", {
          subject: "Run tests",
          description: "Run the test suite",
        });
        yield {
          ...toolResultMessage(options, "toolu_task", {}),
          tool_use_result: { task: { id: "1", subject: "Run tests" } },
        };
        yield result(options);
        yield idleState(options);
      },
      async function* (options) {
        yield {
          type: "conversation_reset",
          new_conversation_id: randomUUID(),
          uuid: randomUUID(),
          trigger: "clear",
          timestamp: new Date().toISOString(),
          session_id: options.sessionId,
        };
        yield result(options, { num_turns: 0 });
        yield idleState(options);
      },
    );
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("plan") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("Again") });
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates).filter((e) => e === "idle end_turn")).toHaveLength(
          2,
        ),
      );
      await client.authUpdate(1);
    });

    expect(client.updates("plan_update").at(-1)).toEqual({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "plan",
        entries: [{ content: "Run tests", status: "pending", priority: "medium" }],
      },
    });
    expect(client.updates("plan_removed")).toEqual([
      { sessionUpdate: "plan_removed", planId: "plan" },
      { sessionUpdate: "plan_removed", planId: "plan-mode" },
    ]);
  });
});

describe("ACP v2 idle compaction", () => {
  /** A main-thread request that wrote 250k tokens to the one-hour cache. */
  const largeOneHourRequest = (options: Options) => ({
    ...assistantText(options, "Done."),
    message: {
      ...assistantText(options, "Done.").message,
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_creation_input_tokens: 250_000,
        cache_creation: { ephemeral_1h_input_tokens: 250_000, ephemeral_5m_input_tokens: 0 },
      },
    },
  });

  /**
   * Prompts "hi" in a session created with `meta`, answers it with a large
   * one-hour request, and waits 54 minutes. Returns the prompts Claude Code
   * received and the client.
   */
  async function promptAndIdle(meta?: Record<string, unknown>) {
    const received: string[] = [];
    const origins: unknown[] = [];
    sdk.run = async function* (prompts, options) {
      const input = prompts[Symbol.asyncIterator]();
      for (;;) {
        const { value, done } = await input.next();
        if (done) return;
        received.push((value.message.content as Array<{ text: string }>)[0].text);
        origins.push(value.origin);
        if (received.length === 1) {
          yield {
            type: "user",
            message: value.message,
            parent_tool_use_id: null,
            uuid: value.uuid,
            session_id: options.sessionId,
            isReplay: true,
          };
          yield largeOneHourRequest(options);
        } else {
          yield { type: "system", subtype: "status", status: "compacting", uuid: randomUUID() };
        }
        yield result(options);
        yield idleState(options);
      }
    };
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, {
        cwd,
        _meta: meta,
      });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(54 * 60_000);
      for (let i = 0; i < 20 && received.length < 2; i++) await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 20 && turnTrace(client.sessionUpdates).length < 6; i++) {
        await vi.advanceTimersByTimeAsync(0);
      }
      await client.authUpdate(1);
    });
    return { received, origins, client };
  }

  /** The session is idle for 54 minutes after a large one-hour request, and the adapter's `/compact` runs. */
  it("reports the compaction that the adapter starts as running, then idle, with no user_message", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { received, origins, client } = await promptAndIdle();

      expect(received).toEqual(["hi", "/compact"]);
      // A person typed the client's prompt, not the adapter's `/compact`.
      expect(origins).toEqual([{ kind: "human" }, undefined]);
      expect(turnTrace(client.sessionUpdates)).toEqual([
        "user_message",
        "running",
        "agent_message_chunk",
        "idle end_turn",
        "running",
        "idle end_turn",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  /** The client's `settings` option reaches the CLI as `--settings`, and idle compaction reads it too. */
  it("does not compact a session whose client turned idle compaction off in the settings option", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { received } = await promptAndIdle({
        claudeCode: { options: { settings: { idleCompaction: false } } },
      });

      expect(received).toEqual(["hi"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Claude Code runs model cycles that no prompt started, for example its
// follow-up after a background command finished. v2 reports them as
// foreground work.
describe("ACP v2 model cycles that Claude Code starts on its own", () => {
  /** The result of a cycle that a background task's notification started. */
  const followupResult = (options: Options, overrides: Record<string, unknown> = {}) =>
    result(options, { origin: { kind: "task-notification" }, ...overrides });

  /** What the client saw of the turn of the prompt "hi" that ended. */
  const endedTurn = ["user_message", "running", "agent_message_chunk", "idle end_turn"];

  /**
   * Sends the prompt "hi", runs `during`, waits until the client saw `idles`
   * idle states, and returns the client.
   */
  async function promptAndWait(
    idles: number,
    during?: (
      agent: v2.ClientContext,
      sessionId: string,
      client: ReturnType<typeof v2Client>,
    ) => Promise<void>,
    capabilities: v2.ClientCapabilities = {},
  ) {
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent, capabilities);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await during?.(agent, sessionId, client);
      await vi.waitFor(() =>
        expect(
          turnTrace(client.sessionUpdates).filter((state) => state.startsWith("idle")),
        ).toHaveLength(idles),
      );
      await client.authUpdate(1);
    });
    return client;
  }

  it("reports a cycle after the turn ended as running, then idle with the cycle's tokens", async () => {
    scriptTurns(async function* (options) {
      yield assistantText(options, "Started the build in the background.");
      yield result(options);
      yield idleState(options);
      // The build finishes, and Claude Code wakes the model to report it.
      yield assistantText(options, "The build passed.", "msg_followup");
      yield followupResult(options, {
        usage: {
          input_tokens: 7,
          output_tokens: 4,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      });
      yield idleState(options);
    });
    const client = await promptAndWait(2);

    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
    expect(client.updates("state_update").at(-1)).toMatchObject({
      state: "idle",
      stopReason: "end_turn",
      _meta: { quota: { token_count: { inputTokens: 7, outputTokens: 4, totalTokens: 11 } } },
    });
  });

  // The result of a cycle that a scheduler fire started has no `origin`. v2
  // ends every cycle at its result, so unlike v1 it has no task left open.
  it("ends a cycle that a scheduler fire started at its result, which has no origin", async () => {
    scriptTurns(async function* (options) {
      yield assistantText(options, "Started the build in the background.");
      yield result(options);
      // The overdue ScheduleWakeup fires before the prompt's idle.
      yield {
        type: "command_lifecycle",
        command_uuid: "scheduler-fire",
        state: "started",
        wakeup_source: "loop_wakeup",
        scheduled_for: 1_790_000_000_000,
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield assistantText(options, "That wakeup was stale.", "msg_wakeup");
      yield result(options);
      // One idle covers both results.
      yield idleState(options);
    });
    const client = await promptAndWait(2);

    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
  });

  it("closes a tool call that Claude dropped before it ran in a cycle as cancelled, before the cycle's idle", async () => {
    scriptTurns(async function* (options) {
      yield assistantText(options, "Started the build in the background.");
      yield result(options);
      yield idleState(options);
      // Claude Code's follow-up starts a tool_use, but no complete assistant
      // message holds it, so it never runs.
      yield stream(options, {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_dropped", name: "Bash", input: {} },
      });
      yield assistantText(options, "The build passed.", "msg_followup");
      yield followupResult(options);
      yield idleState(options);
    });
    const client = await promptAndWait(2);

    const dropped = client.sessionUpdates.flatMap(({ update }) =>
      update.sessionUpdate === "tool_call_update" &&
      update.toolCallId === "toolu_dropped" &&
      update.status
        ? [update.status]
        : update.sessionUpdate === "state_update"
          ? [`state ${update.state}`]
          : [],
    );
    expect(dropped).toEqual([
      "state running",
      "state idle",
      "state running",
      "pending",
      "cancelled",
      "state idle",
    ]);
    expect(turnTrace(client.sessionUpdates).at(-1)).toBe("idle end_turn");
  });

  // A resumed session can run cycles before its first prompt, for example a
  // cron prompt. v2 reads the query from the start of the session, so that
  // output is reported as it comes and does not answer the prompt.
  it("reports a cycle that a resumed session runs before the first prompt, apart from the prompt's turn", async () => {
    sdk.run = async function* (prompts, options) {
      const input = prompts[Symbol.asyncIterator]();
      if (!options.resume) {
        while (!(await input.next()).done);
        return;
      }
      // A cron prompt: its result has no origin.
      yield assistantText(options, "Checked the build.", "msg_cron");
      yield result(options, { usage: { ...result(options).usage, input_tokens: 111 } });
      yield idleState(options);
      const { value } = await input.next();
      yield {
        type: "user",
        message: value!.message,
        parent_tool_use_id: null,
        uuid: value!.uuid,
        session_id: options.sessionId,
        isReplay: true,
      };
      yield assistantText(options, "Here is the answer.");
      yield result(options, { usage: { ...result(options).usage, input_tokens: 7 } });
      yield idleState(options);
      while (!(await input.next()).done);
    };
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.close, { sessionId });
      await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toContain("agent_message_chunk"),
      );
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() =>
        expect(
          turnTrace(client.sessionUpdates).filter((state) => state.startsWith("idle end")),
        ).toHaveLength(2),
      );
      await client.authUpdate(1);
    });
    // Without the `idle` that the resume reports.
    expect(turnTrace(client.sessionUpdates).filter((state) => state !== "idle")).toEqual([
      "running",
      "agent_message_chunk",
      "idle end_turn",
      "user_message",
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
    expect(
      client
        .updates("state_update")
        .filter((update: any) => update.stopReason)
        .map((update: any) => update._meta.quota.token_count.inputTokens),
    ).toEqual([111, 7]);
  });

  it("ends the tool call that a cancelled cycle runs with Claude Code's result, before idle cancelled", async () => {
    const interrupted = Promise.withResolvers<void>();
    sdk.interrupt = async () => interrupted.resolve();
    scriptTurns(async function* (options) {
      yield assistantText(options, "Started the build in the background.");
      yield result(options);
      yield idleState(options);
      // Claude Code's follow-up runs a command.
      yield toolUseMessage(options, "toolu_cycle", "Bash", { command: "make" });
      await interrupted.promise;
      yield toolResultMessage(options, "toolu_cycle", { is_error: true }, "user-rejected");
      yield followupResult(options, ABORTED_TOOLS);
      yield idleState(options);
    });
    const client = await promptAndWait(2, async (agent, sessionId, client) => {
      await vi.waitFor(() =>
        expect(client.updates("tool_call_update").some((u) => u.toolCallId === "toolu_cycle")).toBe(
          true,
        ),
      );
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
    });

    const updates = client.sessionUpdates.map(({ update }) => update) as Array<Record<string, any>>;
    const at = updates.findLastIndex((u) => u.toolCallId === "toolu_cycle" && u.status);
    expect(updates[at]).toMatchObject({ status: "cancelled" });
    const cycleIdle = updates.findLastIndex(
      (u) => u.sessionUpdate === "state_update" && u.state === "idle",
    );
    expect(updates[cycleIdle]).toMatchObject({ stopReason: "cancelled" });
    expect(at).toBeLessThan(cycleIdle);
  });

  describe("the tool calls that a cancelled cycle leaves open", () => {
    type Seen = { sessionId: string; update: Record<string, any> };

    /**
     * Sends the prompt "hi", cancels once the tool call `toolCallId` has an
     * update, which the script's cycle runs, and returns what the client got
     * once the root session reported its second idle.
     */
    async function cancelCycle(toolCallId: string) {
      const client = v2Client();
      let root = "";
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        ({ sessionId: root } = await agent.request(v2.methods.agent.session.new, { cwd }));
        await agent.request(v2.methods.agent.session.prompt, {
          sessionId: root,
          prompt: text("hi"),
        });
        await vi.waitFor(() =>
          expect(
            client.updates("tool_call_update").some((update) => update.toolCallId === toolCallId),
          ).toBe(true),
        );
        await agent.notify(v2.methods.agent.session.cancel, { sessionId: root });
        await vi.waitFor(() =>
          expect(
            turnTrace(client.sessionUpdates.filter(({ sessionId }) => sessionId === root)).filter(
              (state) => state.startsWith("idle"),
            ),
          ).toHaveLength(2),
        );
        await client.authUpdate(1);
      });
      return { root, updates: client.sessionUpdates as unknown as Seen[] };
    }
    const lastStatusAt = (updates: Seen[], id: string) =>
      updates.findLastIndex(({ update }) => update.toolCallId === id && update.status);
    const lastIdleAt = (updates: Seen[], sessionId: string) =>
      updates.findLastIndex(
        ({ sessionId: id, update }) =>
          id === sessionId && update.sessionUpdate === "state_update" && update.state === "idle",
      );
    const statusesOf = (updates: Seen[], id: string) =>
      updates.filter(({ update }) => update.toolCallId === id && update.status);
    /** A system frame about the task of a subagent that the Agent call `toolUseId` started. */
    const taskFrame = (
      options: Options,
      subtype: string,
      taskId: string,
      toolUseId: string,
      fields: Record<string, unknown> = {},
    ) => ({
      type: "system",
      subtype,
      task_id: taskId,
      tool_use_id: toolUseId,
      uuid: randomUUID(),
      session_id: options.sessionId,
      ...fields,
    });
    const agentCall = (options: Options, id: string, fields: Record<string, unknown> = {}) =>
      toolUseMessage(options, id, "Agent", {
        description: "Run it",
        subagent_type: "general-purpose",
        prompt: "Run it",
        ...fields,
      });

    it("ends the command of a foreground subagent that the cycle runs, which Claude Code sends no result for, before idle cancelled", async () => {
      const interrupted = Promise.withResolvers<void>();
      sdk.interrupt = async () => interrupted.resolve();
      scriptTurns(async function* (options) {
        yield assistantText(options, "Started the build in the background.");
        yield result(options);
        yield idleState(options);
        // Claude Code's follow-up runs a subagent, which runs a command.
        yield agentCall(options, "toolu_agent");
        yield taskFrame(options, "task_started", "agent-1", "toolu_agent", {
          description: "Run it",
          subagent_type: "general-purpose",
          prompt: "Run it",
        });
        yield toolUseMessage(options, "toolu_child", "Bash", { command: "make" }, "toolu_agent");
        await interrupted.promise;
        // The interrupt stops the subagent, and Claude Code answers the Agent
        // call, but not the subagent's command.
        yield taskFrame(options, "task_notification", "agent-1", "toolu_agent", {
          status: "stopped",
          output_file: "",
          summary: "stopped",
        });
        yield toolResultMessage(options, "toolu_agent", { is_error: true }, "user-rejected");
        yield followupResult(options, ABORTED_TOOLS);
        yield idleState(options);
      });

      const { root, updates } = await cancelCycle("toolu_child");

      // The parent does not show the Agent call: the child's idle reports the
      // stop. The command ends in the child's session, before the child's
      // idle, as v2 asks of the updates after a cancel.
      expect(statusesOf(updates, "toolu_agent")).toEqual([]);
      expect(updates[lastIdleAt(updates, "agent-1")]).toMatchObject({
        update: { stopReason: "cancelled" },
      });
      const end = lastStatusAt(updates, "toolu_child");
      expect(updates[end]).toMatchObject({ sessionId: "agent-1", update: { status: "cancelled" } });
      expect(statusesOf(updates, "toolu_child").map(({ update }) => update.status)).toEqual([
        "pending",
        "cancelled",
      ]);
      expect(end).toBeLessThan(lastIdleAt(updates, "agent-1"));
      expect(updates[lastIdleAt(updates, root)]).toMatchObject({
        update: { stopReason: "cancelled" },
      });
      expect(end).toBeLessThan(lastIdleAt(updates, root));
    });

    it("ends a tool call that Claude abandoned in the cycle before idle cancelled", async () => {
      const interrupted = Promise.withResolvers<void>();
      sdk.interrupt = async () => interrupted.resolve();
      scriptTurns(async function* (options) {
        yield assistantText(options, "Started the build in the background.");
        yield result(options);
        yield idleState(options);
        // Claude Code's follow-up starts a command, but no complete message holds it.
        yield stream(options, {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_dropped", name: "Bash", input: {} },
        });
        await interrupted.promise;
        yield followupResult(options, ABORTED);
        yield idleState(options);
      });

      const { root, updates } = await cancelCycle("toolu_dropped");

      const end = lastStatusAt(updates, "toolu_dropped");
      expect(updates[end]).toMatchObject({ update: { status: "cancelled" } });
      expect(JSON.stringify(updates[end].update.content)).toContain(
        "Claude stopped this tool call before it ran.",
      );
      expect(end).toBeLessThan(lastIdleAt(updates, root));
    });

    it("ends the tool calls of a cycle that the cancel ends at the idle, when no result comes", async () => {
      const interrupted = Promise.withResolvers<void>();
      sdk.interrupt = async () => interrupted.resolve();
      scriptTurns(async function* (options) {
        yield assistantText(options, "Started the build in the background.");
        yield result(options);
        yield idleState(options);
        yield stream(options, {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_dropped", name: "Bash", input: {} },
        });
        await interrupted.promise;
        // The interrupt ends the cycle with an idle, and no result.
        yield idleState(options);
      });

      const { root, updates } = await cancelCycle("toolu_dropped");

      const end = lastStatusAt(updates, "toolu_dropped");
      expect(updates[end]).toMatchObject({ update: { status: "cancelled" } });
      expect(updates[lastIdleAt(updates, root)]).toMatchObject({
        update: { stopReason: "cancelled" },
      });
      expect(end).toBeLessThan(lastIdleAt(updates, root));
    });

    it("leaves the tool call of a cycle that the SDK aborted without a cancel to Claude Code's result", async () => {
      const aborted = Promise.withResolvers<void>();
      scriptTurns(async function* (options) {
        yield assistantText(options, "Started the build in the background.");
        yield result(options);
        yield idleState(options);
        yield toolUseMessage(options, "toolu_cycle", "Bash", { command: "make" });
        // For example, a steering message aborts the cycle. Nobody cancelled it,
        // so Claude Code's result for the command is still to be delivered.
        yield followupResult(options, ABORTED_TOOLS);
        yield idleState(options);
        aborted.resolve();
        yield toolResultMessage(options, "toolu_cycle", { is_error: true }, "interrupted");
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
        await aborted.promise;
        await vi.waitFor(() =>
          expect(
            client
              .updates("tool_call_update")
              .filter((update) => update.toolCallId === "toolu_cycle" && update.status)
              .map((update) => update.status),
          ).toEqual(["pending", "cancelled"]),
        );
        await client.authUpdate(1);
      });

      // The end is Claude Code's, with the kind that it stamped, not this closing's.
      expect(
        client
          .updates("tool_call_update")
          .findLast((update) => update.toolCallId === "toolu_cycle" && update.status),
      ).toMatchObject({ _meta: { claudeCode: { nonExecutionKind: "interrupted" } } });
    });

    it("closes the calls of a held turn's follow-up before idle cancelled, and leaves a running background subagent's open", async () => {
      const interrupted = Promise.withResolvers<void>();
      sdk.interrupt = async () => interrupted.resolve();
      scriptTurns(async function* (options) {
        yield markersInit(options);
        // The turn starts two background subagents, and ends while they run, so
        // v1 holds its answer for them. Its work ended at the result.
        for (const n of [1, 2]) {
          yield agentCall(options, `toolu_bg_${n}`, { run_in_background: true });
          yield taskFrame(options, "task_started", `agent-bg-${n}`, `toolu_bg_${n}`, {
            description: "Run it",
            subagent_type: "general-purpose",
            prompt: "Run it",
            is_backgrounded: true,
          });
        }
        yield toolUseMessage(
          options,
          "toolu_bg_child",
          "Bash",
          { command: "sleep 99" },
          "toolu_bg_2",
        );
        yield assistantText(options, "Running two subagents in the background.");
        yield result(options);
        yield idleState(options);
        // The first subagent finishes, and Claude Code's follow-up runs another
        // subagent in the foreground, which runs a command.
        yield taskFrame(options, "task_notification", "agent-bg-1", "toolu_bg_1", {
          status: "completed",
          output_file: "",
          summary: "done",
        });
        yield requesting(options);
        yield agentCall(options, "toolu_agent");
        yield taskFrame(options, "task_started", "agent-1", "toolu_agent", {
          description: "Run it",
          subagent_type: "general-purpose",
          prompt: "Run it",
        });
        yield toolUseMessage(options, "toolu_child", "Bash", { command: "make" }, "toolu_agent");
        await interrupted.promise;
        yield taskFrame(options, "task_notification", "agent-1", "toolu_agent", {
          status: "stopped",
          output_file: "",
          summary: "stopped",
        });
        yield toolResultMessage(options, "toolu_agent", { is_error: true }, "user-rejected");
        yield followupResult(options, ABORTED_TOOLS);
        yield idleState(options);
      });

      const { root, updates } = await cancelCycle("toolu_child");

      // The follow-up is a cycle that v2 reports: its calls end before its idle,
      // not at the settle of the held turn, which comes after. Each ends once.
      const end = lastStatusAt(updates, "toolu_child");
      expect(updates[end]).toMatchObject({ sessionId: "agent-1", update: { status: "cancelled" } });
      expect(statusesOf(updates, "toolu_child")).toHaveLength(2);
      expect(end).toBeLessThan(lastIdleAt(updates, root));
      // The other background subagent was not stopped, so its command runs on.
      expect(statusesOf(updates, "toolu_bg_child").map(({ update }) => update.status)).toEqual([
        "pending",
      ]);
    });
  });

  it("ends a cycle that the client cancels with idle cancelled", async () => {
    const interrupted = Promise.withResolvers<void>();
    sdk.interrupt = async () => interrupted.resolve();
    scriptTurns(async function* (options) {
      yield assistantText(options, "Started the build in the background.");
      yield result(options);
      yield idleState(options);
      yield stream(options, {
        type: "message_start",
        message: { id: "msg_followup", role: "assistant", content: [], usage: {} },
      });
      yield stream(options, {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "The build" },
      });
      await interrupted.promise;
      yield followupResult(options);
      yield idleState(options);
    });
    const client = await promptAndWait(2, async (agent, sessionId, client) => {
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toEqual([
          ...endedTurn,
          "running",
          "agent_message_chunk",
        ]),
      );
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
    });

    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "running",
      "agent_message_chunk",
      "idle cancelled",
    ]);
  });

  it("lets a prompt that Claude Code takes in during a cycle take the cycle over", async () => {
    const echoed = scriptTurns(
      async function* (options) {
        yield assistantText(options, "Started the build in the background.");
        yield result(options);
        yield idleState(options);
        // The follow-up still runs when the next prompt comes in.
        yield assistantText(options, "The build passed.", "msg_followup");
      },
      async function* (options) {
        yield assistantText(options, "Deployed.", "msg_deploy");
        yield result(options);
        yield idleState(options);
      },
    );
    const client = await promptAndWait(2, async (agent, sessionId, client) => {
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toEqual([
          ...endedTurn,
          "running",
          "agent_message_chunk",
        ]),
      );
      expect(
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("deploy") }),
      ).toEqual({ messageId: echoed[1] });
    });

    // The work runs on under the turn: no idle, and no second running.
    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "running",
      "agent_message_chunk",
      "user_message",
      "agent_message_chunk",
      "idle end_turn",
    ]);
  });

  it("ends a cycle at its own result, not at a placeholder result or an idle owed to the turn", async () => {
    scriptTurns(async function* (options) {
      yield assistantText(options, "Started two builds in the background.");
      yield result(options);
      // The turn's idle comes late, after the follow-up started.
      yield assistantText(options, "The first build passed.", "msg_first");
      yield idleState(options);
      // Claude Code answers queued notifications with one model call, and
      // gives each but the last a placeholder result.
      yield followupResult(options, { num_turns: 0 });
      yield assistantText(options, "The second build passed too.", "msg_second");
      yield followupResult(options);
      yield idleState(options);
    });
    const client = await promptAndWait(2);

    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "running",
      "agent_message_chunk",
      "agent_message_chunk",
      "idle end_turn",
    ]);
  });

  it("ends a cycle at an idle when its result never comes", async () => {
    scriptTurns(async function* (options) {
      yield assistantText(options, "Started the build in the background.");
      yield result(options);
      yield idleState(options);
      yield assistantText(options, "The build", "msg_followup");
      // The stream lost the cycle's result.
      yield idleState(options);
    });
    const client = await promptAndWait(2);

    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
    expect(client.updates("state_update").at(-1)).not.toHaveProperty("usage");
  });

  it("reports a cycle that waits on a question as requires_action", async () => {
    scriptTurns(async function* (options) {
      yield assistantText(options, "Started the build in the background.");
      yield result(options);
      yield idleState(options);
      yield assistantText(options, "The build failed. One question first.", "msg_followup");
      await options.onElicitation!(
        {
          serverName: "linear",
          message: "Which team?",
          mode: "form",
          requestedSchema: { type: "object", properties: { team: { type: "string" } } },
        },
        { signal: new AbortController().signal } as Parameters<
          NonNullable<Options["onElicitation"]>
        >[1],
      );
      yield followupResult(options);
      yield idleState(options);
    });
    const client = await promptAndWait(2, undefined, { elicitation: { form: {} } });

    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "running",
      "agent_message_chunk",
      "requires_action",
      "running",
      "idle end_turn",
    ]);
  });

  it("reports a cycle whose result is an error as idle with the error stop reason", async () => {
    scriptTurns(async function* (options) {
      yield assistantText(options, "Started the build in the background.");
      yield result(options);
      yield idleState(options);
      yield assistantText(options, "Looking at the build.", "msg_followup");
      yield followupResult(options, { is_error: true, result: "API Error: 529 Overloaded" });
      yield idleState(options);
    });
    const client = await promptAndWait(2);

    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "running",
      "agent_message_chunk",
      "idle error",
    ]);
    expect(client.updates("state_update").at(-1)).toMatchObject({
      error: { code: -32603, message: expect.stringContaining("API Error: 529 Overloaded") },
    });
  });

  it.each([
    ["ends", false],
    ["fails", true],
  ])("ends a cycle with an error when the stream %s during it", async (_, fails) => {
    sdk.run = async function* (prompts, options) {
      const { value } = await prompts[Symbol.asyncIterator]().next();
      yield {
        type: "user",
        message: value!.message,
        parent_tool_use_id: null,
        uuid: value!.uuid,
        session_id: options.sessionId,
        isReplay: true,
      };
      yield assistantText(options, "Started the build in the background.");
      yield result(options);
      yield idleState(options);
      yield assistantText(options, "The build", "msg_followup");
      // Claude Code exits, or the stream breaks.
      if (fails) throw new Error("stream broke");
    };
    const client = await promptAndWait(2);

    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "running",
      "agent_message_chunk",
      "idle error",
    ]);
  });

  it("leaves output that comes before a queued prompt's echo to that prompt", async () => {
    sdk.run = async function* (prompts, options) {
      const input = prompts[Symbol.asyncIterator]();
      const echo = (value: SDKUserMessage) => ({
        type: "user",
        message: value.message,
        parent_tool_use_id: null,
        uuid: value.uuid,
        session_id: options.sessionId,
        isReplay: true,
      });
      yield echo((await input.next()).value);
      yield assistantText(options, "Started the build in the background.");
      yield result(options);
      yield idleState(options);
      // The next prompt's answer starts streaming before its echo.
      const next = (await input.next()).value;
      yield stream(options, {
        type: "message_start",
        message: { id: "msg_deploy", role: "assistant", content: [], usage: {} },
      });
      yield stream(options, {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Deploying" },
      });
      yield echo(next);
      yield result(options);
      yield idleState(options);
      while (!(await input.next()).done);
    };
    const client = await promptAndWait(2, async (agent, sessionId, client) => {
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toEqual(endedTurn));
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("deploy") });
    });

    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "agent_message_chunk",
      "user_message",
      "running",
      "idle end_turn",
    ]);
  });

  it("leaves a subagent's output after the turn to the session's background", async () => {
    scriptTurns(async function* (options) {
      yield assistantText(options, "Started a background review.");
      yield result(options);
      yield idleState(options);
      yield {
        ...assistantText(options, "Reviewing.", "msg_subagent"),
        parent_tool_use_id: "toolu_agent",
      };
      // Claude Code goes idle again while the subagent works. That idle would
      // end a cycle that the subagent's output had opened.
      yield idleState(options);
      yield assistantText(options, "The review is done.", "msg_followup");
      yield followupResult(options);
      yield idleState(options);
    });
    const client = await promptAndWait(2);

    // The cycle starts at the main conversation's output, not the subagent's.
    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
  });

  it("reports idle at the result of a turn that v1 holds for its background subagent, and the follow-up as a cycle", async () => {
    scriptTurns(async function* (options) {
      yield {
        type: "system",
        subtype: "task_started",
        task_id: "agent-1",
        tool_use_id: "toolu_agent-1",
        description: "Explore the project",
        subagent_type: "Explore",
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield assistantText(options, "Exploring in the background.");
      // The turn's result: v1 holds its answer for the live subagent.
      yield result(options);
      yield idleState(options);
      // The subagent asks for permission while the session is idle. The test
      // client declines, which rejects the request.
      await options.canUseTool!("Bash", { command: "ls" }, {
        signal: new AbortController().signal,
        suggestions: [],
        toolUseID: "toolu_explore",
        agentID: "agent-1",
        requestId: "request-explore",
      } as Parameters<NonNullable<Options["canUseTool"]>>[2]).catch(() => undefined);
      yield {
        type: "system",
        subtype: "task_notification",
        task_id: "agent-1",
        tool_use_id: "toolu_agent-1",
        status: "completed",
        output_file: "",
        summary: "done",
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      // Claude Code wakes the model to report what the subagent found.
      yield assistantText(options, "The exploration found three issues.", "msg_followup");
      yield followupResult(options);
      yield idleState(options);
    });
    const client = await promptAndWait(2);

    expect(client.permissionRequests).toHaveLength(1);
    // The background request leaves the idle session idle.
    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
    expect(client.updates("state_update")[1]).toMatchObject({
      state: "idle",
      stopReason: "end_turn",
      _meta: { quota: { token_count: { inputTokens: 3, outputTokens: 2 } } },
    });
  });

  it("starts a cycle at output before a queued prompt that Claude Code reports it has not started", async () => {
    sdk.run = async function* (prompts, options) {
      const input = prompts[Symbol.asyncIterator]();
      const echo = (value: SDKUserMessage) => ({
        type: "user",
        message: value.message,
        parent_tool_use_id: null,
        uuid: value.uuid,
        session_id: options.sessionId,
        isReplay: true,
      });
      const lifecycle = (value: SDKUserMessage, state: string) => ({
        type: "command_lifecycle",
        command_uuid: value.uuid,
        state,
        uuid: randomUUID(),
        session_id: options.sessionId,
      });
      yield {
        type: "system",
        subtype: "init",
        session_id: options.sessionId,
        capabilities: ["msg_lifecycle_v1"],
      };
      const first = (await input.next()).value;
      yield lifecycle(first, "started");
      yield echo(first);
      yield assistantText(options, "Started the build in the background.");
      yield result(options);
      yield idleState(options);
      // The next prompt is queued while Claude Code reports the build.
      const next = (await input.next()).value;
      yield assistantText(options, "The build passed.", "msg_followup");
      yield followupResult(options);
      yield lifecycle(next, "started");
      yield echo(next);
      yield result(options);
      yield idleState(options);
      while (!(await input.next()).done);
    };
    const client = await promptAndWait(3, async (agent, sessionId, client) => {
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toEqual(endedTurn));
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("deploy") });
    });

    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "running",
      "agent_message_chunk",
      "idle end_turn",
      "user_message",
      "running",
      "idle end_turn",
    ]);
  });

  it("ends a cycle with idle cancelled before it answers session/close", async () => {
    const followup = Promise.withResolvers<void>();
    scriptTurns(async function* (options) {
      yield assistantText(options, "Started the build in the background.");
      yield result(options);
      yield idleState(options);
      yield assistantText(options, "The build", "msg_followup");
      await followup.promise;
    });
    const client = v2Client();
    let atClose: string[] = [];
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toEqual([
          ...endedTurn,
          "running",
          "agent_message_chunk",
        ]),
      );
      await agent.request(v2.methods.agent.session.close, { sessionId });
      atClose = turnTrace(client.sessionUpdates);
      followup.resolve();
      await client.authUpdate(1);
    });

    expect(atClose).toEqual([...endedTurn, "running", "agent_message_chunk", "idle cancelled"]);
  });

  // After an interrupt, CLI 2.1.293 ends the interrupted work with an aborted
  // result, then goes on with its queue, and each model request starts with a
  // `status: requesting` frame that lists the prompts it serves.

  /** Claude Code's `system`/init, advertising that its requests list their prompts. */
  const markersInit = (options: Options) => ({
    type: "system",
    subtype: "init",
    capabilities: ["request_marker_lists_v1"],
    session_id: options.sessionId,
  });
  /** The frame that starts a model request serving `prompts`. */
  const requesting = (options: Options, ...prompts: string[]) => ({
    type: "system",
    subtype: "status",
    status: "requesting",
    ...(prompts.length > 0 ? { user_message_uuids: prompts } : {}),
    uuid: randomUUID(),
    session_id: options.sessionId,
  });
  /** How a result ends work that an interrupt stopped while the model streamed. */
  const ABORTED = {
    subtype: "error_during_execution",
    is_error: true,
    stop_reason: null,
    terminal_reason: "aborted_streaming",
  };

  it.each([
    { markers: true, streamReply: true },
    { markers: false, streamReply: true },
    { markers: true, streamReply: false },
    { markers: false, streamReply: false },
  ])(
    "steers a busy prompt without an idle between the replies (%o)",
    async ({ markers, streamReply }) => {
      const reply = Promise.withResolvers<void>();
      const priorities: unknown[] = [];
      sdk.run = async function* (prompts, options) {
        const input = prompts[Symbol.asyncIterator]();
        const first = (await input.next()).value;
        const echo = (value: SDKUserMessage) => ({
          type: "user",
          message: value.message,
          uuid: value.uuid,
          parent_tool_use_id: null,
          session_id: options.sessionId,
          isReplay: true,
        });
        yield markersInit(options);
        yield echo(first);
        yield assistantText(options, "First reply", "msg_first");
        const second = (await input.next()).value;
        priorities.push(second.priority);
        yield result(options, {
          ...ABORTED,
          ...(markers ? { user_message_uuids: [first.uuid] } : {}),
        });
        yield idleState(options);
        yield echo(second);
        if (streamReply) yield assistantText(options, "Stopped", "msg_second");
        await reply.promise;
        yield result(options, {
          result: "Stopped",
          uuid: "msg_second",
          ...(markers ? { user_message_uuids: [second.uuid] } : {}),
        });
        yield idleState(options);
        while (!(await input.next()).done);
      };
      const client = await promptAndWait(1, async (agent, sessionId, client) => {
        await vi.waitFor(() =>
          expect(turnTrace(client.sessionUpdates)).toContain("agent_message_chunk"),
        );
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("stop") });
        if (streamReply)
          await vi.waitFor(() => expect(client.updates("agent_message_chunk")).toHaveLength(2));
        expect(turnTrace(client.sessionUpdates)).not.toContain("idle end_turn");
        expect(turnTrace(client.sessionUpdates)).not.toContain("idle error");
        reply.resolve();
      });
      expect(priorities).toEqual(["next"]);
      expect(turnTrace(client.sessionUpdates)).toEqual([
        "user_message",
        "running",
        "agent_message_chunk",
        "user_message",
        "agent_message_chunk",
        "idle end_turn",
      ]);
      expect(client.updates("agent_message_chunk").map((update) => update.messageId)).toEqual([
        "msg_first",
        "msg_second",
      ]);
    },
  );

  it.each(["refused", "cancelled"])(
    "ends the foreground work when a waiting priority prompt is %s",
    async (state) => {
      sdk.run = async function* (prompts, options) {
        const input = prompts[Symbol.asyncIterator]();
        const first = (await input.next()).value;
        yield {
          type: "user",
          message: first.message,
          uuid: first.uuid,
          parent_tool_use_id: null,
          session_id: options.sessionId,
          isReplay: true,
        };
        yield assistantText(options, "First reply", "msg_first");
        const second = (await input.next()).value;
        yield result(options, { user_message_uuids: [first.uuid] });
        yield { type: "command_lifecycle", command_uuid: second.uuid, state };
        while (!(await input.next()).done);
      };
      await promptAndWait(1, async (agent, sessionId, client) => {
        await vi.waitFor(() => expect(client.updates("agent_message_chunk")).toHaveLength(1));
        await expect(
          agent.request(v2.methods.agent.session.prompt, {
            sessionId,
            prompt: text("stop"),
          }),
        ).rejects.toMatchObject({ code: state === "cancelled" ? -32800 : -32603 });
      });
    },
  );

  it.each([undefined, "agent-1"])(
    "keeps an open permission request while a busy prompt waits (%s)",
    async (agentID) => {
      const permission = Promise.withResolvers<v2.RequestPermissionResponse>();
      const priorities: unknown[] = [];
      sdk.run = async function* (prompts, options) {
        const input = prompts[Symbol.asyncIterator]();
        const echo = (value: SDKUserMessage) => ({
          type: "user",
          message: value.message,
          uuid: value.uuid,
          parent_tool_use_id: null,
          session_id: options.sessionId,
          isReplay: true,
        });
        yield echo((await input.next()).value);
        const decision = options.canUseTool!("Bash", { command: "ls" }, {
          signal: new AbortController().signal,
          suggestions: [],
          ...(agentID ? { agentID } : {}),
          toolUseID: "toolu_ls",
          requestId: randomUUID(),
        } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
        const second = (await input.next()).value;
        priorities.push(second.priority);
        await decision;
        yield result(options);
        yield echo(second);
        yield result(options);
        while (!(await input.next()).done);
      };
      const client = v2Client({ answerPermission: () => permission.promise });
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("go") });
        await vi.waitFor(() => expect(client.permissionRequests).toHaveLength(1));
        const queued = agent.request(v2.methods.agent.session.prompt, {
          sessionId,
          prompt: text("next"),
        });
        await vi.waitFor(() => expect(priorities).toEqual(["later"]));
        expect(client.cancelledRequests).toEqual([]);
        permission.resolve({ outcome: { outcome: "selected", optionId: "allow-once" } });
        await queued;
        await vi.waitFor(() =>
          expect(
            turnTrace(client.sessionUpdates).filter((value) => value === "idle end_turn"),
          ).toHaveLength(2),
        );
        await client.authUpdate(1);
      });
    },
  );

  it("ends a cancelled turn at its result and reports the follow-up after it as a cycle", async () => {
    const interrupted = Promise.withResolvers<void>();
    sdk.interrupt = async () => interrupted.resolve();
    scriptTurns(async function* (options) {
      yield markersInit(options);
      yield stream(options, {
        type: "message_start",
        message: { id: "msg_1", role: "assistant", content: [], usage: {} },
      });
      yield stream(options, {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Starting" },
      });
      await interrupted.promise;
      yield result(options, ABORTED);
      // A command that the turn backgrounded finished while it ran, so
      // Claude Code runs its follow-up next, with no idle in between.
      yield requesting(options);
      yield assistantText(options, "The build passed.", "msg_followup");
      yield followupResult(options);
      yield idleState(options);
    });
    const client = await promptAndWait(2, async (agent, sessionId, client) => {
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toEqual([
          "user_message",
          "running",
          "agent_message_chunk",
        ]),
      );
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
    });

    expect(turnTrace(client.sessionUpdates)).toEqual([
      "user_message",
      "running",
      "agent_message_chunk",
      "idle cancelled",
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
  });

  it("reports a follow-up that Claude Code runs after a cancel while nothing ran", async () => {
    const interrupted = Promise.withResolvers<void>();
    sdk.interrupt = async () => interrupted.resolve();
    scriptTurns(async function* (options) {
      yield markersInit(options);
      yield assistantText(options, "Started the build in the background.");
      yield result(options);
      yield idleState(options);
      await interrupted.promise;
      // An interrupt while nothing runs makes Claude Code report idle again.
      yield idleState(options);
      yield requesting(options);
      yield assistantText(options, "The build passed.", "msg_followup");
      yield followupResult(options);
      yield idleState(options);
    });
    const client = await promptAndWait(2, async (agent, sessionId, client) => {
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toEqual(endedTurn));
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
    });

    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
  });

  it("reports the compaction of a follow-up that Claude Code runs after a cancel", async () => {
    const interrupted = Promise.withResolvers<void>();
    sdk.interrupt = async () => interrupted.resolve();
    scriptTurns(async function* (options) {
      yield markersInit(options);
      yield assistantText(options, "Started the build in the background.");
      yield result(options);
      yield idleState(options);
      await interrupted.promise;
      yield idleState(options);
      // The follow-up's request compacts the context before the model runs.
      yield requesting(options);
      yield {
        type: "system",
        subtype: "status",
        status: "compacting",
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield {
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: { trigger: "auto", pre_tokens: 1000, post_tokens: 100, duration_ms: 7 },
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield {
        type: "system",
        subtype: "status",
        status: null,
        compact_result: "success",
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield assistantText(options, "The build passed.", "msg_followup");
      yield followupResult(options);
      yield idleState(options);
    });
    const client = await promptAndWait(2, async (agent, sessionId, client) => {
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toEqual(endedTurn));
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
    });

    expect(client.updates("compaction_update").length).toBeGreaterThan(0);
  });

  it("reports a later cycle after the client cancelled one", async () => {
    const interrupted = Promise.withResolvers<void>();
    sdk.interrupt = async () => interrupted.resolve();
    scriptTurns(async function* (options) {
      yield markersInit(options);
      yield assistantText(options, "Started two builds in the background.");
      yield result(options);
      yield idleState(options);
      yield requesting(options);
      yield assistantText(options, "The first build", "msg_first");
      await interrupted.promise;
      yield followupResult(options, ABORTED);
      yield idleState(options);
      yield requesting(options);
      yield assistantText(options, "The second build passed.", "msg_second");
      yield followupResult(options);
      yield idleState(options);
    });
    const client = await promptAndWait(3, async (agent, sessionId, client) => {
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toEqual([
          ...endedTurn,
          "running",
          "agent_message_chunk",
        ]),
      );
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
    });

    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "running",
      "agent_message_chunk",
      "idle cancelled",
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
  });

  it("ends a cycle that the interrupt stopped cancelled, when Claude Code had started it before the cancel arrived", async () => {
    const interrupted = Promise.withResolvers<void>();
    sdk.interrupt = async () => interrupted.resolve();
    scriptTurns(async function* (options) {
      yield markersInit(options);
      yield assistantText(options, "Started two builds in the background.");
      yield result(options);
      yield idleState(options);
      yield requesting(options);
      yield assistantText(options, "The first build passed.", "msg_first");
      await interrupted.promise;
      // Claude Code had finished the first cycle and started the second one
      // when the interrupt arrived, so the interrupt stops the second.
      yield followupResult(options);
      yield requesting(options);
      yield assistantText(options, "The second build", "msg_second");
      yield followupResult(options, ABORTED);
      yield idleState(options);
    });
    const client = await promptAndWait(3, async (agent, sessionId, client) => {
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toEqual([
          ...endedTurn,
          "running",
          "agent_message_chunk",
        ]),
      );
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
    });

    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "running",
      "agent_message_chunk",
      "idle cancelled",
      "running",
      "agent_message_chunk",
      "idle cancelled",
    ]);
  });

  it("drops the streamed answer to a prompt that Claude Code had taken before the cancel", async () => {
    const interrupted = Promise.withResolvers<void>();
    sdk.interrupt = async () => interrupted.resolve();
    const echo = (options: Options, prompt: { uuid?: string; message: unknown }) => ({
      type: "user",
      message: prompt.message,
      parent_tool_use_id: null,
      uuid: prompt.uuid,
      session_id: options.sessionId,
      isReplay: true,
    });
    // How Claude Code sends an answer: it streams the text, then sends the
    // whole message.
    const answer = (options: Options, text: string, id: string) => [
      stream(options, {
        type: "message_start",
        message: { id, role: "assistant", content: [], usage: {} },
      }),
      stream(options, {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }),
      stream(options, {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text },
      }),
      assistantText(options, text, id),
      stream(options, { type: "content_block_stop", index: 0 }),
      stream(options, { type: "message_stop" }),
    ];
    sdk.run = async function* (prompts, options) {
      const input = prompts[Symbol.asyncIterator]();
      const { value: first } = await input.next();
      yield markersInit(options);
      yield requesting(options, first.uuid!);
      yield echo(options, first);
      yield* answer(options, "Starting the build.", "msg_first");
      const { value: second } = await input.next();
      await interrupted.promise;
      yield result(options, { ...ABORTED, user_message_uuids: [first.uuid] });
      // Claude Code had already taken the second prompt, so it still runs it.
      yield requesting(options, second.uuid!);
      yield echo(options, second);
      yield* answer(options, "Here is the second answer.", "msg_second");
      yield result(options, { user_message_uuids: [second.uuid] });
      yield idleState(options);
      // A command that the first turn backgrounded finished.
      yield requesting(options);
      yield* answer(options, "The build passed.", "msg_followup");
      yield followupResult(options);
      yield idleState(options);
      while (!(await input.next()).done);
    };
    const client = await promptAndWait(2, async (agent, sessionId, client) => {
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toEqual([
          "user_message",
          "running",
          "agent_message_chunk",
        ]),
      );
      const queued = agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("and test it"),
      });
      await waitForQueuedPrompt(sessionId);
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      await expect(queued).rejects.toMatchObject({ code: -32800 });
    });

    expect(turnTrace(client.sessionUpdates)).toEqual([
      "user_message",
      "running",
      "agent_message_chunk",
      "idle cancelled",
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
    expect(client.updates("agent_message_chunk").map(({ content }) => content)).toEqual([
      { type: "text", text: "Starting the build." },
      { type: "text", text: "The build passed." },
    ]);
  });

  it("shows nothing of a tool that a prompt the cancel abandoned asks to run, and denies it (#1061)", async () => {
    const interrupted = Promise.withResolvers<void>();
    sdk.interrupt = async () => interrupted.resolve();
    const echo = (options: Options, prompt: { uuid?: string; message: unknown }) => ({
      type: "user",
      message: prompt.message,
      parent_tool_use_id: null,
      uuid: prompt.uuid,
      session_id: options.sessionId,
      isReplay: true,
    });
    const input = { file_path: path.join(cwd, "notes.md"), content: "done\n" };
    let decision: unknown;
    sdk.run = async function* (prompts, options) {
      const iter = prompts[Symbol.asyncIterator]();
      const { value: first } = await iter.next();
      yield markersInit(options);
      yield requesting(options, first.uuid!);
      yield echo(options, first);
      yield assistantText(options, "Starting the build.", "msg_first");
      const { value: second } = await iter.next();
      await interrupted.promise;
      yield result(options, { ...ABORTED, user_message_uuids: [first.uuid] });
      // Claude Code had already taken the second prompt, so it still runs it,
      // and its answer writes a file.
      yield requesting(options, second.uuid!);
      yield echo(options, second);
      yield stream(options, {
        type: "message_start",
        message: { id: "msg_second", role: "assistant", content: [], usage: {} },
      });
      yield stream(options, {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_late", name: "Write", input: {} },
      });
      yield {
        type: "assistant",
        message: {
          id: "msg_second",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "tool_use", id: "toolu_late", name: "Write", input }],
          stop_reason: "tool_use",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
        parent_tool_use_id: null,
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      // Claude Code runs the PreToolUse hooks, then asks for the permission.
      await previewToolUse(options, { id: "toolu_late", name: "Write", input });
      decision = await options.canUseTool!("Write", input, {
        signal: new AbortController().signal,
        suggestions: [],
        toolUseID: "toolu_late",
      } as never);
      yield {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_late",
              content: "The user cancelled this prompt.",
              is_error: true,
            },
          ],
        },
        parent_tool_use_id: null,
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield result(options, { user_message_uuids: [second.uuid] });
      yield idleState(options);
      while (!(await iter.next()).done);
    };
    const client = await promptAndWait(1, async (agent, sessionId, client) => {
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toEqual([
          "user_message",
          "running",
          "agent_message_chunk",
        ]),
      );
      const queued = agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("and write it down"),
      });
      await waitForQueuedPrompt(sessionId);
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      await expect(queued).rejects.toMatchObject({ code: -32800 });
      await vi.waitFor(() => expect(decision).toBeDefined());
    });

    expect(decision).toEqual({ behavior: "deny", message: "The user cancelled this prompt." });
    // Neither a tool call, which would never end, nor a patch, nor a request.
    expect(client.sessionUpdates.filter(({ update }) => "toolCallId" in update)).toEqual([]);
    expect(client.permissionRequests).toEqual([]);
    expect(turnTrace(client.sessionUpdates)).toEqual([
      "user_message",
      "running",
      "agent_message_chunk",
      "idle cancelled",
    ]);
  });

  it("reports what the interrupt flushes of a cycle that Claude Code started before idle cancelled", async () => {
    const interrupted = Promise.withResolvers<void>();
    sdk.interrupt = async () => interrupted.resolve();
    scriptTurns(async function* (options) {
      yield markersInit(options);
      yield assistantText(options, "Started the build in the background.");
      yield result(options);
      yield idleState(options);
      yield requesting(options);
      yield stream(options, {
        type: "message_start",
        message: { id: "msg_followup", role: "assistant", content: [], usage: {} },
      });
      yield stream(options, {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "The build" },
      });
      await interrupted.promise;
      yield stream(options, {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: " passed." },
      });
      yield assistantText(options, "The build passed.", "msg_followup");
      yield stream(options, { type: "message_stop" });
      yield followupResult(options, ABORTED);
      yield idleState(options);
    });
    const client = await promptAndWait(2, async (agent, sessionId, client) => {
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toEqual([
          ...endedTurn,
          "running",
          "agent_message_chunk",
        ]),
      );
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
    });

    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "running",
      "agent_message_chunk",
      "agent_message_chunk",
      "idle cancelled",
    ]);
  });

  it("drops the output of a held turn's follow-up that a cancel stopped before it showed any", async () => {
    const interrupted = Promise.withResolvers<void>();
    sdk.interrupt = async () => interrupted.resolve();
    scriptTurns(async function* (options) {
      yield markersInit(options);
      yield {
        type: "system",
        subtype: "task_started",
        task_id: "agent-1",
        tool_use_id: "toolu_agent-1",
        description: "Explore the project",
        subagent_type: "Explore",
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield assistantText(options, "Exploring in the background.");
      // The turn's result: v1 holds its answer for the live subagent, and v2
      // reports idle.
      yield result(options);
      yield idleState(options);
      yield {
        type: "system",
        subtype: "task_notification",
        task_id: "agent-1",
        tool_use_id: "toolu_agent-1",
        status: "completed",
        output_file: "",
        summary: "done",
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      // The follow-up's request starts, and the cancel comes before its output.
      yield requesting(options);
      await interrupted.promise;
      yield stream(options, {
        type: "message_start",
        message: { id: "msg_followup", role: "assistant", content: [], usage: {} },
      });
      yield stream(options, {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "The exploration" },
      });
      yield followupResult(options, ABORTED);
      yield idleState(options);
      // A later cycle shows that the session goes on.
      yield requesting(options);
      yield assistantText(options, "The build passed.", "msg_later");
      yield followupResult(options);
      yield idleState(options);
    });
    const client = await promptAndWait(2, async (agent, sessionId, client) => {
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toEqual(endedTurn));
      await vi.waitFor(() =>
        expect(v2Session(sessionId).stopped.modelRequestSinceResult).toBe(true),
      );
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
    });

    expect(turnTrace(client.sessionUpdates)).toEqual([
      ...endedTurn,
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
    expect(client.updates("agent_message_chunk").map(({ content }) => content)).toEqual([
      { type: "text", text: "Exploring in the background." },
      { type: "text", text: "The build passed." },
    ]);
  });
});

// The session reports `requires_action` only for a request that blocks its
// foreground work: the main conversation's, or a subagent's whose spawning tool
// call waits on it. A subagent in the background asks without blocking it.
describe("ACP v2 requests that subagents make", () => {
  /** Asks for permission for a Bash call of the subagent `agentID`, and
   *  resolves once the client answers, or Claude Code aborts `signal`. */
  const askFor = (options: Options, agentID: string, signal = new AbortController().signal) =>
    options.canUseTool!("Bash", { command: "ls" }, {
      signal,
      suggestions: [],
      toolUseID: `toolu_ls_${agentID}`,
      agentID,
      requestId: randomUUID(),
    } as Parameters<NonNullable<Options["canUseTool"]>>[2]).catch(() => undefined);

  /** Sends the prompt "hi" and returns the client once the turn is idle. */
  async function promptToIdle(
    client: ReturnType<typeof v2Client>,
    capabilities: v2.ClientCapabilities = {},
  ) {
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent, capabilities);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      await client.authUpdate(1);
    });
    return client;
  }

  /** One turn in which the subagent `agentID` asks for permission. */
  function turnWithRequest(tasks: Array<[string, Record<string, unknown>]>, agentID: string) {
    scriptTurns(async function* (options) {
      for (const [taskId, fields] of tasks) yield taskStarted(options, taskId, fields);
      yield assistantText(options, "Exploring.");
      await askFor(options, agentID);
      yield result(options);
      yield idleState(options);
    });
  }

  it("reports a subagent as a child session, with its work state also on the child's stream", async () => {
    scriptTurns(async function* (options) {
      yield {
        type: "assistant",
        message: {
          id: "msg_agent",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            {
              type: "tool_use",
              id: "toolu_agent-1",
              name: "Agent",
              input: { description: "Explore the project", prompt: "Look around" },
            },
          ],
          stop_reason: "tool_use",
          stop_sequence: null,
          usage: { input_tokens: 3, output_tokens: 2 },
        },
        parent_tool_use_id: null,
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield taskStarted(options, "agent-1", { prompt: "Look around" });
      yield {
        type: "system",
        subtype: "task_updated",
        task_id: "agent-1",
        patch: { status: "failed", error: "The model is overloaded" },
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield result(options);
      yield idleState(options);
    });
    const client = await promptToIdle(v2Client());

    const root = client.sessionUpdates.find(
      ({ update }) => update.sessionUpdate === "user_message",
    )!.sessionId;
    const traffic = client.sessionUpdates.flatMap(({ sessionId, update }) => {
      const on = sessionId === root ? "root" : sessionId;
      if (update.sessionUpdate === "subagent_update") {
        const state = update.state as { state: string; stopReason?: string } | undefined;
        return [
          `${on} subagent_update ${update.sessionId} ${state?.state} ${state?.stopReason ?? ""}`,
        ];
      }
      if (sessionId === root) return [];
      if (update.sessionUpdate === "state_update") {
        const { state, stopReason } = update as { state: string; stopReason?: string };
        return [`${on} state_update ${state} ${stopReason ?? ""}`];
      }
      return [`${on} ${update.sessionUpdate}`];
    });
    // The announcement comes first, and each state reaches the parent, then
    // the child.
    expect(traffic).toEqual([
      "root subagent_update agent-1 running ",
      "agent-1 state_update running ",
      "agent-1 session_message",
      "root subagent_update agent-1 idle error",
      "agent-1 state_update idle error",
    ]);
    expect(
      client.sessionUpdates.filter(
        ({ sessionId, update }) =>
          sessionId === "agent-1" && update.sessionUpdate === "state_update",
      )[1].update,
    ).toEqual({
      sessionUpdate: "state_update",
      state: "idle",
      stopReason: "error",
      error: { code: -32603, message: "The model is overloaded" },
      background: [],
    });
  });

  describe("a subagent's session", () => {
    /** Runs the hooks of `event` for a hook input of a subagent, as Claude Code does. */
    async function runHooks(options: Options, event: string, input: Record<string, unknown>) {
      const hooks = (options.hooks ?? {}) as Record<
        string,
        NonNullable<Options["hooks"]>["PreToolUse"]
      >;
      for (const matcher of hooks?.[event] ?? []) {
        for (const hook of matcher.hooks) {
          await hook(
            {
              hook_event_name: event,
              session_id: options.sessionId!,
              transcript_path: "",
              cwd,
              ...input,
            } as never,
            input.tool_use_id as string | undefined,
            { signal: new AbortController().signal },
          );
        }
      }
    }

    /** A message of the subagent that the Agent call `parent` launched. */
    const childMessage = (options: Options, message: Record<string, unknown>, parent: string) => ({
      ...message,
      parent_tool_use_id: parent,
    });

    /** The session messages, as `<session> <messageId> <sender> -> <recipient> <text>`. */
    const sessionMessages = (client: ReturnType<typeof v2Client>, root: string) =>
      client.sessionUpdates.flatMap(({ sessionId, update }) => {
        if (update.sessionUpdate !== "session_message") return [];
        const name = (id: string | null | undefined) => (id === root ? "root" : id);
        const { messageId, senderSessionId, recipientSessionId, content } = update as {
          messageId: string;
          senderSessionId?: string;
          recipientSessionId: string;
          content: Array<{ text: string }>;
        };
        return [
          `${name(sessionId)} ${messageId} ${name(senderSessionId)} -> ${name(recipientSessionId)} ${content[0]?.text}`,
        ];
      });

    /** The tool calls the client was shown, by id. */
    const shownToolCalls = (client: ReturnType<typeof v2Client>) => [
      ...new Set(
        client.sessionUpdates.flatMap(({ update }) =>
          update.sessionUpdate === "tool_call_update"
            ? [(update as { toolCallId: string }).toolCallId]
            : [],
        ),
      ),
    ];

    it("reports the mode, effort and agent type of a subagent's hooks, with its model, as its configuration", async () => {
      scriptTurns(async function* (options) {
        yield toolUseMessage(options, "toolu_agent-1", "Agent", {
          description: "Explore the project",
          prompt: "Look around",
          subagent_type: "Explore",
        });
        yield taskStarted(options, "agent-1", { prompt: "Look around" });
        await runHooks(options, "PostToolUse", {
          agent_id: "agent-1",
          agent_type: "Explore",
          permission_mode: "acceptEdits",
          effort: { level: "high" },
          tool_name: "Read",
          tool_input: {},
          tool_response: {},
          tool_use_id: "toolu_read",
        });
        yield childMessage(options, assistantText(options, "Done.", "msg_child"), "toolu_agent-1");
        yield taskNotification(options, "agent-1", {});
        yield result(options);
        yield idleState(options);
      });
      const client = await promptToIdle(v2Client());

      const configurations = client.sessionUpdates.flatMap(({ sessionId, update }) =>
        sessionId === "agent-1" && update.sessionUpdate === "config_option_update"
          ? [
              (
                update as { configOptions: Array<{ configId: string; currentValue: unknown }> }
              ).configOptions.map(({ configId, currentValue }) => `${configId}=${currentValue}`),
            ]
          : [],
      );
      // The hook's options, then all of them again with the model of the
      // child's response, in the root session's order: the model first.
      expect(configurations).toEqual([
        ["effort=high", "mode=acceptEdits", "agent=Explore"],
        ["model=claude-sonnet-4-6", "effort=high", "mode=acceptEdits", "agent=Explore"],
      ]);
    });

    it.each([v2.methods.agent.session.status, "_session/unarchive"])(
      "refuses %s of a subagent's session",
      async (method) => {
        let finish!: () => void;
        const finished = new Promise<void>((resolve) => {
          finish = resolve;
        });
        scriptTurns(async function* (options) {
          yield toolUseMessage(options, "toolu_agent-1", "Agent", {
            description: "Explore the project",
            prompt: "Look around",
            subagent_type: "Explore",
          });
          yield taskStarted(options, "agent-1", { prompt: "Look around" });
          await finished;
          yield taskNotification(options, "agent-1", {});
          yield result(options);
          yield idleState(options);
        });
        const client = v2Client();
        await client.app.connectWith(connectRouter(), async (agent) => {
          await initializeV2(agent, {
            _meta: { jetbrains: { air: { version: 1, capabilities: ["sessionIndex"] } } },
          });
          const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
          await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
          await vi.waitFor(() =>
            expect(
              client.sessionUpdates.some(
                (notification) =>
                  notification.sessionId === "agent-1" &&
                  notification.update.sessionUpdate === "state_update",
              ),
            ).toBe(true),
          );

          await expect(agent.request(method, { sessionId: "agent-1" })).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining("agent-1 is a subagent session"),
          });

          finish();
          await vi.waitFor(() =>
            expect(
              client
                .updates("state_update")
                .some((update) => (update as { state: string }).state === "idle"),
            ).toBe(true),
          );
          await client.authUpdate(1);
        });
      },
    );

    it("sends a live child's configuration after a replay, not the model of its stored response", async () => {
      scriptTurns(async function* (options) {
        yield toolUseMessage(options, "toolu_agent-1", "Agent", {
          description: "Explore the project",
          prompt: "Look around",
          subagent_type: "Explore",
        });
        yield taskStarted(options, "agent-1", { prompt: "Look around" });
        await runHooks(options, "PostToolUse", {
          agent_id: "agent-1",
          agent_type: "Explore",
          permission_mode: "acceptEdits",
          tool_name: "Read",
          tool_input: {},
          tool_response: {},
          tool_use_id: "toolu_read",
        });
        yield childMessage(options, assistantText(options, "Done.", "msg_child"), "toolu_agent-1");
        yield taskNotification(options, "agent-1", {});
        yield result(options);
        yield idleState(options);
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
        await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
        await writeSubagentHistory(
          sessionId,
          [transcriptRecord(sessionId, "r1", null, { role: "user", content: "hi" })],
          "agent-1",
          { agentType: "Explore", toolUseId: "toolu_agent-1" },
          [
            transcriptRecord(sessionId, "c1", null, { role: "user", content: "Look around" }),
            transcriptRecord(sessionId, "c2", "c1", {
              id: "msg_child",
              role: "assistant",
              model: "claude-sonnet-4-6",
              content: [{ type: "text", text: "Done." }],
            }),
          ],
        );
        vi.mocked(getSessionMessages).mockResolvedValueOnce([
          transcriptEntry("assistant", randomUUID(), {
            id: "msg_agent",
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "toolu_agent-1",
                name: "Agent",
                input: { subagent_type: "Explore", prompt: "Look around" },
              },
            ],
          }),
          transcriptEntry("user", randomUUID(), {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_agent-1", content: "Done." }],
          }),
        ] as unknown as Awaited<ReturnType<typeof getSessionMessages>>);
        client.sessionUpdates.length = 0;
        await agent.request(v2.methods.agent.session.resume, {
          sessionId,
          cwd,
          replayFrom: { type: "start" },
        });
        client.sessionUpdates.push({
          sessionId: "agent-1",
          update: { sessionUpdate: "response" },
        } as never);
        await client.authUpdate(1);
      });

      const configurations = client.sessionUpdates.flatMap(({ sessionId, update }) => {
        if (sessionId !== "agent-1") return [];
        if (update.sessionUpdate === "response") return ["response"];
        if (update.sessionUpdate !== "config_option_update") return [];
        return [
          (
            update as { configOptions: Array<{ configId: string; currentValue: unknown }> }
          ).configOptions
            .map(({ configId, currentValue }) => `${configId}=${currentValue}`)
            .join(" "),
        ];
      });
      // The live session's configuration of the child has its mode and agent
      // too. It goes once, after the replay and before the response: the
      // client may not show what it held before the resume.
      expect(configurations).toEqual([
        "model=claude-sonnet-4-6 mode=acceptEdits agent=Explore",
        "response",
      ]);
      // The live child's work has ended, so the replay reports its current
      // state too: once on its own stream, before the response.
      const states = client.sessionUpdates.flatMap(({ sessionId, update }) => {
        if (sessionId !== "agent-1") return [];
        if (update.sessionUpdate === "response") return ["response"];
        if (update.sessionUpdate !== "state_update") return [];
        return [(update as { state: string }).state];
      });
      expect(states).toEqual(["idle", "response"]);
    });

    it.each([
      {
        // The latest response's model, as the session's model list names it.
        name: "its latest response's model",
        responses: ["claude-haiku-4-5", "claude-sonnet-4-6"],
        expected: ["claude-sonnet-4-6 Claude Sonnet 4.6", "response"],
      },
      // The replay does not guess the launch input's or the parent's model.
      { name: "none without a response", responses: [], expected: ["response"] },
    ])(
      "sends a replayed child's configuration on a resume of a closed session: $name",
      async ({ responses, expected }) => {
        scriptTurns();
        const client = v2Client();
        await client.app.connectWith(connectRouter(), async (agent) => {
          await initializeV2(agent);
          const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
          await agent.request(v2.methods.agent.session.close, { sessionId });
          await writeSubagentHistory(
            sessionId,
            [transcriptRecord(sessionId, "r1", null, { role: "user", content: "hi" })],
            "agent-1",
            { agentType: "Explore", toolUseId: "toolu_agent-1" },
            [
              transcriptRecord(sessionId, "c1", null, { role: "user", content: "Look around" }),
              ...responses.map((model, index) =>
                transcriptRecord(sessionId, `a${index}`, index === 0 ? "c1" : `a${index - 1}`, {
                  id: `msg_child_${index}`,
                  role: "assistant",
                  model,
                  content: [{ type: "text", text: "Done." }],
                }),
              ),
            ],
          );
          vi.mocked(getSessionMessages).mockResolvedValueOnce([
            transcriptEntry("assistant", randomUUID(), {
              id: "msg_agent",
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "toolu_agent-1",
                  name: "Agent",
                  input: { subagent_type: "Explore", prompt: "Look around" },
                },
              ],
            }),
            transcriptEntry("user", randomUUID(), {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "toolu_agent-1", content: "Done." }],
            }),
          ] as unknown as Awaited<ReturnType<typeof getSessionMessages>>);
          await agent.request(v2.methods.agent.session.resume, {
            sessionId,
            cwd,
            replayFrom: { type: "start" },
          });
          client.sessionUpdates.push({
            sessionId: "agent-1",
            update: { sessionUpdate: "response" },
          } as never);
          await client.authUpdate(1);
        });

        const models = client.sessionUpdates.flatMap(({ sessionId, update }) => {
          if (sessionId !== "agent-1") return [];
          if (update.sessionUpdate === "response") return ["response"];
          if (update.sessionUpdate !== "config_option_update") return [];
          const [option] = (
            update as {
              configOptions: Array<{ currentValue: unknown; options: Array<{ name: string }> }>;
            }
          ).configOptions;
          return [`${option!.currentValue} ${option!.options[0]!.name}`];
        });
        // After the replay, when Claude Code has started: the session's model
        // list is known.
        expect(models).toEqual(expected);
      },
    );

    it("references a replayed child from a TaskStop call that names it by its agent id", async () => {
      scriptTurns();
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.close, { sessionId });
        await writeSubagentHistory(
          sessionId,
          [transcriptRecord(sessionId, "r1", null, { role: "user", content: "hi" })],
          "agent-1",
          { agentType: "Explore", toolUseId: "toolu_agent-1" },
          [transcriptRecord(sessionId, "c1", null, { role: "user", content: "Look around" })],
        );
        const toolUse = (id: string, name: string, input: Record<string, unknown>) =>
          transcriptEntry("assistant", randomUUID(), {
            id: `msg_${id}`,
            role: "assistant",
            content: [{ type: "tool_use", id, name, input }],
          });
        const toolResult = (id: string, content: string) =>
          transcriptEntry("user", randomUUID(), {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: id, content }],
          });
        vi.mocked(getSessionMessages).mockResolvedValueOnce([
          // The child is not announced yet: a call that names it references nothing.
          toolUse("toolu_early", "TaskStop", { task_id: "agent-1" }),
          toolResult("toolu_early", "No such task"),
          toolUse("toolu_agent-1", "Agent", { subagent_type: "Explore", prompt: "Look around" }),
          toolResult("toolu_agent-1", "Done."),
          toolUse("toolu_stop", "TaskStop", { task_id: "agent-1" }),
          toolResult("toolu_stop", "Stopped agent-1"),
        ] as unknown as Awaited<ReturnType<typeof getSessionMessages>>);
        client.sessionUpdates.length = 0;
        await agent.request(v2.methods.agent.session.resume, {
          sessionId,
          cwd,
          replayFrom: { type: "start" },
        });
        await client.authUpdate(1);
      });

      const references = (toolCallId: string) =>
        client.updates("tool_call_update").flatMap((update) => {
          const call = update as { toolCallId: string; content?: Array<{ type: string }> | null };
          if (call.toolCallId !== toolCallId || call.content == null) return [];
          return [call.content.filter((item) => item.type === "session")];
        });
      expect(references("toolu_stop").length).toBeGreaterThan(0);
      for (const reference of references("toolu_stop")) {
        expect(reference).toEqual([{ type: "session", sessionId: "agent-1" }]);
      }
      expect(references("toolu_early").flat()).toEqual([]);
    });

    it("drops a foreground child's consolidated messages after the root's cancel, except the results of its shown tool calls", async () => {
      const interrupted = Promise.withResolvers<void>();
      sdk.interrupt = async () => interrupted.resolve();
      const child = (message: Record<string, unknown>) =>
        childMessage(options!, message, "toolu_agent-1");
      let options: Options | undefined;
      scriptTurns(async function* (turnOptions) {
        options = turnOptions;
        yield toolUseMessage(turnOptions, "toolu_agent-1", "Agent", {
          description: "Explore the project",
          prompt: "Look around",
        });
        yield taskStarted(turnOptions, "agent-1", { prompt: "Look around" });
        yield child(
          stream(turnOptions, {
            type: "message_start",
            message: { id: "msg_child", role: "assistant", content: [], usage: {} },
          }),
        );
        yield child(
          stream(turnOptions, {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          }),
        );
        yield child(
          stream(turnOptions, {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Working on" },
          }),
        );
        yield child(
          stream(turnOptions, {
            type: "content_block_start",
            index: 1,
            content_block: { type: "tool_use", id: "toolu_shown", name: "Bash", input: {} },
          }),
        );
        await interrupted.promise;
        // What the child had when the interrupt arrived: the consolidated
        // message, with the text's tail and a tool use that never streamed.
        yield child({
          ...assistantText(turnOptions, "", "msg_child"),
          message: {
            ...assistantText(turnOptions, "", "msg_child").message,
            content: [
              { type: "text", text: "Working on it" },
              { type: "tool_use", id: "toolu_shown", name: "Bash", input: { command: "ls" } },
              { type: "tool_use", id: "toolu_unseen", name: "Bash", input: { command: "pwd" } },
            ],
            stop_reason: "tool_use",
          },
        });
        yield child({
          type: "user",
          message: {
            role: "user",
            content: ["toolu_shown", "toolu_unseen"].map((id) => ({
              type: "tool_result",
              tool_use_id: id,
              content: "[Request interrupted by user for tool use]",
              is_error: true,
            })),
          },
          uuid: randomUUID(),
          session_id: turnOptions.sessionId,
        });
        yield taskNotification(turnOptions, "agent-1", { status: "stopped" });
        yield toolResultMessage(turnOptions, "toolu_agent-1", {
          content: "[Request interrupted by user for tool use]",
          is_error: true,
        });
        yield result(turnOptions, ABORTED_TOOLS);
        yield idleState(turnOptions);
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("go") });
        await vi.waitFor(() =>
          expect(client.updates("tool_call_update").map((u) => u.toolCallId)).toContain(
            "toolu_shown",
          ),
        );

        await agent.notify(v2.methods.agent.session.cancel, { sessionId });

        await vi.waitFor(() =>
          expect(turnTrace(client.sessionUpdates)).toContain("idle cancelled"),
        );
        await client.authUpdate(1);
      });

      const ofChild = client.sessionUpdates.flatMap(({ sessionId, update }) =>
        sessionId === "agent-1" ? [update] : [],
      );
      expect(
        ofChild.flatMap((update) =>
          update.sessionUpdate === "agent_message_chunk"
            ? [(update.content as { text: string }).text]
            : [],
        ),
      ).toEqual(["Working on"]);
      const toolCalls = ofChild.flatMap((update) =>
        update.sessionUpdate === "tool_call_update"
          ? [update as { toolCallId: string; status?: string }]
          : [],
      );
      expect(toolCalls.some((update) => update.toolCallId === "toolu_unseen")).toBe(false);
      expect(
        toolCalls.filter((update) => update.toolCallId === "toolu_shown").at(-1),
      ).toMatchObject({ status: "cancelled" });
    });

    it("reports the subagents that work as unknown when Claude Code starts a fresh conversation", async () => {
      scriptTurns(
        async function* (options) {
          yield toolUseMessage(options, "toolu_agent-1", "Agent", {
            description: "Explore the project",
            prompt: "Look around",
            run_in_background: true,
          });
          yield taskStarted(options, "agent-1", { prompt: "Look around", is_backgrounded: true });
          yield childMessage(
            options,
            toolUseMessage(options, "toolu_ls", "Bash", { command: "ls" }),
            "toolu_agent-1",
          );
          yield toolResultMessage(options, "toolu_agent-1", { content: "Launched." });
          yield result(options);
          yield idleState(options);
        },
        async function* (options) {
          yield {
            type: "conversation_reset",
            new_conversation_id: randomUUID(),
            uuid: randomUUID(),
            trigger: "clear",
            timestamp: new Date().toISOString(),
            session_id: options.sessionId,
          };
          // The reset forgot the child: its later end changes nothing.
          yield taskNotification(options, "agent-1", {});
          yield result(options, { num_turns: 0 });
          yield idleState(options);
        },
      );
      const client = v2Client();
      let root = "";
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        root = sessionId;
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("go") });
        await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
        client.sessionUpdates.length = 0;
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("Again") });
        await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
        await client.authUpdate(1);
      });

      const trace = client.sessionUpdates.flatMap(({ sessionId, update }) => {
        const on = sessionId === root ? "root" : sessionId;
        const state = (value: unknown) => {
          const { state, stopReason } = value as { state: string; stopReason?: string };
          return `${state}${stopReason ? ` ${stopReason}` : ""}`;
        };
        switch (update.sessionUpdate) {
          case "subagent_update":
            return update.state
              ? [
                  `${on} subagent ${update.sessionId} ${state(update.state)}` +
                    (update.capabilities === null ? ", no capabilities" : ""),
                ]
              : [];
          case "state_update": {
            const listed = (
              (update as { background?: Array<{ sessionId?: string }> }).background ?? []
            )
              .map((item) => item.sessionId)
              .join(",");
            return [`${on} ${state(update)} [${listed}]`];
          }
          case "tool_call_update": {
            const { toolCallId, status } = update as { toolCallId: string; status?: string };
            return status ? [`${on} ${toolCallId} ${status}`] : [];
          }
          default:
            return [];
        }
      });
      // The child may go on working, and the adapter no longer follows it: it
      // is `unknown`, not idle, and it cannot be cancelled. Nothing says that
      // its tool call ended, so the call keeps its status.
      expect(trace).toEqual([
        "root running []",
        "root subagent agent-1 unknown, no capabilities",
        "agent-1 unknown []",
        "root idle end_turn []",
      ]);
    });

    it("sends a SendMessage call's message and each SubagentHandback call's report as session messages, instead of the calls", async () => {
      scriptTurns(async function* (options) {
        yield toolUseMessage(options, "toolu_agent-1", "Agent", {
          description: "Explore the project",
          prompt: "Look around",
        });
        yield taskStarted(options, "agent-1", { prompt: "Look around" });
        yield toolUseMessage(
          options,
          "toolu_handback",
          "SubagentHandback",
          { message: "Found it." },
          "toolu_agent-1",
        );
        yield childMessage(
          options,
          toolResultMessage(options, "toolu_handback", { content: "Delivered" }),
          "toolu_agent-1",
        );
        yield toolUseMessage(
          options,
          "toolu_handback-2",
          "SubagentHandback",
          { message: "Checked again." },
          "toolu_agent-1",
        );
        yield childMessage(
          options,
          toolResultMessage(options, "toolu_handback-2", { content: "Delivered" }),
          "toolu_agent-1",
        );
        yield taskNotification(options, "agent-1", {});
        // The run handed back its reports: its result repeats no report.
        yield {
          ...toolResultMessage(options, "toolu_agent-1", {
            content: [{ type: "text", text: "The report was delivered as a message." }],
          }),
          tool_use_result: { status: "completed", handbackReport: { text: "Checked again." } },
        };
        yield toolUseMessage(options, "toolu_send", "SendMessage", {
          to: "agent-1",
          message: "Look again",
        });
        yield taskStarted(options, "agent-1", {
          tool_use_id: "toolu_send",
          prompt: "Look again",
          is_backgrounded: true,
        });
        yield toolResultMessage(options, "toolu_send", { content: "Message sent" });
        yield taskNotification(options, "agent-1", {
          tool_use_id: "toolu_send",
        });
        yield result(options);
        yield idleState(options);
      });
      const client = await promptToIdle(v2Client());
      const root = client.sessionUpdates.find(
        ({ update }) => update.sessionUpdate === "user_message",
      )!.sessionId;

      expect(sessionMessages(client, root)).toEqual([
        "root toolu_agent-1 root -> agent-1 Look around",
        "agent-1 toolu_agent-1 root -> agent-1 Look around",
        "agent-1 toolu_handback agent-1 -> root Found it.",
        "root toolu_handback agent-1 -> root Found it.",
        "agent-1 toolu_handback-2 agent-1 -> root Checked again.",
        "root toolu_handback-2 agent-1 -> root Checked again.",
        "root toolu_send root -> agent-1 Look again",
        "agent-1 toolu_send root -> agent-1 Look again",
      ]);
      expect(shownToolCalls(client)).toEqual([]);
    });

    it("keeps a structured hand-back report when Claude Code sends no child stream", async () => {
      scriptTurns(async function* (options) {
        yield toolUseMessage(options, "toolu_agent-1", "Agent", {
          description: "Explore the project",
          prompt: "Look around",
        });
        yield taskStarted(options, "agent-1", { prompt: "Look around" });
        yield taskNotification(options, "agent-1", {});
        yield {
          ...toolResultMessage(options, "toolu_agent-1", {
            content: "The report was delivered as a message.",
          }),
          tool_use_result: { status: "completed", handbackReport: { text: "Found it." } },
        };
        yield result(options);
        yield idleState(options);
      });
      const client = await promptToIdle(v2Client());
      const root = client.sessionUpdates.find(
        ({ update }) => update.sessionUpdate === "user_message",
      )!.sessionId;
      expect(sessionMessages(client, root)).toEqual([
        "root toolu_agent-1 root -> agent-1 Look around",
        "agent-1 toolu_agent-1 root -> agent-1 Look around",
        "agent-1 toolu_agent-1:handback agent-1 -> root Found it.",
        "root toolu_agent-1:handback agent-1 -> root Found it.",
      ]);
      expect(shownToolCalls(client)).toEqual([]);
    });

    it("shows a SendMessage call whose message reached no child session as a tool call", async () => {
      scriptTurns(async function* (options) {
        yield toolUseMessage(options, "toolu_send", "SendMessage", {
          to: "team-lead",
          message: "Status?",
        });
        yield toolResultMessage(options, "toolu_send", { content: "Message sent" });
        yield result(options);
        yield idleState(options);
      });
      const client = await promptToIdle(v2Client());

      expect(client.updates("tool_call_update")).toContainEqual(
        expect.objectContaining({ toolCallId: "toolu_send", status: "completed" }),
      );
      expect(client.updates("session_message")).toEqual([]);
    });

    it.each([
      // The client holds the call from the request: it keeps getting it, and
      // the message goes to the child only, and names its sender.
      ["before", 1, ["agent-1 toolu_send root -> agent-1 Look again"]],
      [
        "after",
        0,
        [
          "root toolu_send root -> agent-1 Look again",
          "agent-1 toolu_send root -> agent-1 Look again",
        ],
      ],
    ])(
      "shows a SendMessage call only when its permission request came %s its tool use streamed",
      async (order, completedUpdates, delivery) => {
        scriptTurns(async function* (options) {
          yield toolUseMessage(options, "toolu_agent-1", "Agent", {
            description: "Explore the project",
            prompt: "Look around",
          });
          yield taskStarted(options, "agent-1", { prompt: "Look around" });
          yield taskNotification(options, "agent-1", {});
          yield toolResultMessage(options, "toolu_agent-1", {
            content: [{ type: "text", text: "Found it." }],
          });
          const ask = () =>
            options.canUseTool!("SendMessage", { to: "agent-1", message: "Look again" }, {
              signal: new AbortController().signal,
              suggestions: [],
              toolUseID: "toolu_send",
              requestId: randomUUID(),
            } as unknown as Parameters<NonNullable<Options["canUseTool"]>>[2]);
          if (order === "before") await ask();
          yield toolUseMessage(options, "toolu_send", "SendMessage", {
            to: "agent-1",
            message: "Look again",
          });
          if (order === "after") await ask();
          yield taskStarted(options, "agent-1", {
            tool_use_id: "toolu_send",
            prompt: "Look again",
            is_backgrounded: true,
          });
          yield toolResultMessage(options, "toolu_send", { content: "Message sent" });
          yield taskNotification(options, "agent-1", { tool_use_id: "toolu_send" });
          yield result(options);
          yield idleState(options);
        });
        const client = await promptToIdle(
          v2Client({
            answerPermission: (request) => ({
              outcome: {
                outcome: "selected",
                optionId: request.options.find((option) => option.kind === "allow_once")!.optionId,
              },
            }),
          }),
        );
        const root = client.sessionUpdates.find(
          ({ update }) => update.sessionUpdate === "user_message",
        )!.sessionId;

        expect(client.permissionRequests).toHaveLength(1);
        const completed = client.sessionUpdates.filter(
          ({ sessionId, update }) =>
            sessionId === root &&
            update.sessionUpdate === "tool_call_update" &&
            (update as { toolCallId: string }).toolCallId === "toolu_send" &&
            (update as { status?: string }).status === "completed",
        );
        expect(completed).toHaveLength(completedUpdates);
        // The call that stays shown references the child that it resumed.
        for (const { update } of completed) {
          expect((update as { content?: unknown[] }).content?.at(-1)).toEqual({
            type: "session",
            sessionId: "agent-1",
          });
        }
        expect(sessionMessages(client, root).slice(3)).toEqual(delivery);
      },
    );

    it("sends no reply for a child that runs in the background", async () => {
      scriptTurns(async function* (options) {
        yield toolUseMessage(options, "toolu_agent-1", "Agent", { description: "Explore" });
        yield taskStarted(options, "agent-1", { is_backgrounded: true });
        yield toolResultMessage(options, "toolu_agent-1", { content: "Async agent launched." });
        yield result(options);
        yield idleState(options);
      });
      const client = await promptToIdle(v2Client());

      expect(client.updates("session_message")).toEqual([]);
    });

    it("references an announced child from a TaskStop call that names it by its agent id", async () => {
      scriptTurns(async function* (options) {
        // No child is announced yet: a call that names one references nothing.
        yield toolUseMessage(options, "toolu_early", "TaskStop", { task_id: "agent-1" });
        yield toolResultMessage(options, "toolu_early", { content: "No such task" });
        yield toolUseMessage(options, "toolu_agent-1", "Agent", {
          description: "Explore the project",
          prompt: "Look around",
          run_in_background: true,
        });
        yield taskStarted(options, "agent-1", { prompt: "Look around", is_backgrounded: true });
        yield toolResultMessage(options, "toolu_agent-1", { content: "Launched." });
        yield toolUseMessage(options, "toolu_stop", "TaskStop", { task_id: "agent-1" });
        yield toolResultMessage(options, "toolu_stop", { content: "Stopped agent-1" });
        yield taskNotification(options, "agent-1", { status: "stopped" });
        // A task that is no child session.
        yield toolUseMessage(options, "toolu_bash", "TaskStop", { task_id: "bash_1" });
        yield toolResultMessage(options, "toolu_bash", { content: "Stopped bash_1" });
        yield result(options);
        yield idleState(options);
      });
      const client = await promptToIdle(v2Client());

      const references = (toolCallId: string) =>
        client.updates("tool_call_update").flatMap((update) => {
          const call = update as { toolCallId: string; content?: Array<{ type: string }> | null };
          if (call.toolCallId !== toolCallId || call.content == null) return [];
          return [call.content.filter((item) => item.type === "session")];
        });
      // Every report of the call that carries content carries the reference:
      // a report's content replaces what the client holds.
      expect(references("toolu_stop").length).toBeGreaterThan(0);
      for (const reference of references("toolu_stop")) {
        expect(reference).toEqual([{ type: "session", sessionId: "agent-1" }]);
      }
      expect(references("toolu_early").flat()).toEqual([]);
      expect(references("toolu_bash").flat()).toEqual([]);
      // The announcement comes before the first reference, as the RFD requires.
      const index = (matches: (update: v2.SessionUpdate) => boolean) =>
        client.sessionUpdates.findIndex(({ update }) => matches(update));
      expect(
        index(
          (update) => update.sessionUpdate === "subagent_update" && update.sessionId === "agent-1",
        ),
      ).toBeLessThan(
        index(
          (update) =>
            update.sessionUpdate === "tool_call_update" &&
            (update as { toolCallId: string }).toolCallId === "toolu_stop",
        ),
      );
    });

    it.each(["its task_started", "the resumedAgentId of its result alone"])(
      "restores a subagent that a SendMessage call resumes from the session's subagent history, at %s",
      async (signal) => {
        const started = signal === "its task_started";
        scriptTurns(async function* (options) {
          // Claude Code no longer tracks the agent, from before a restart:
          // its history names the call that launched it from the root.
          const sessionId = options.sessionId!;
          await writeSubagentHistory(
            sessionId,
            [
              transcriptRecord(sessionId, "r1", null, {
                role: "assistant",
                content: [
                  {
                    type: "tool_use",
                    id: "toolu_old",
                    name: "Agent",
                    input: { name: "scout", prompt: "Look around" },
                  },
                ],
              }),
            ],
            "abc123",
            { agentType: "Explore", name: "scout", toolUseId: "toolu_old" },
            [transcriptRecord(sessionId, "c1", null, { role: "user", content: "Look around" })],
          );
          yield toolUseMessage(options, "toolu_send", "SendMessage", {
            to: "scout",
            message: "Look again",
          });
          if (started) {
            yield taskStarted(options, "abc123", {
              tool_use_id: "toolu_send",
              prompt: "Look again",
              subagent_type: "Explore",
              is_backgrounded: true,
            });
          } else {
            // Claude Code can resume an agent without a `task_started`.
            yield {
              ...toolResultMessage(options, "toolu_send", { content: "Message sent" }),
              tool_use_result: { success: true, message: "Resumed", resumedAgentId: "abc123" },
            };
          }
          // The resumed run's messages carry the call that launched it.
          yield childMessage(
            options,
            assistantText(options, "Still fine.", "msg_child"),
            "toolu_old",
          );
          if (started) yield toolResultMessage(options, "toolu_send", { content: "Message sent" });
          yield taskNotification(options, "abc123", {
            tool_use_id: "toolu_send",
          });
          yield result(options);
          yield idleState(options);
        });
        const client = await promptToIdle(v2Client());
        const sessionId = client.sessionUpdates.find(
          ({ update }) => update.sessionUpdate === "user_message",
        )!.sessionId;

        expect(
          client.sessionUpdates.flatMap(({ sessionId: on, update }) => {
            const where = on === sessionId ? "root" : on;
            if (update.sessionUpdate === "subagent_update") {
              const { title, state } = update as { title?: string; state?: { state: string } };
              return [`${where} subagent_update ${title ?? ""} ${state?.state ?? ""}`];
            }
            if (on === sessionId) {
              return update.sessionUpdate === "session_message" ? [`${where} session_message`] : [];
            }
            return update.sessionUpdate === "state_update"
              ? []
              : [`${where} ${update.sessionUpdate}`];
          }),
        ).toEqual([
          "root subagent_update scout running",
          "root session_message",
          "abc123 session_message",
          "abc123 config_option_update",
          "abc123 agent_message_chunk",
          "root subagent_update  idle",
        ]);
        expect(sessionMessages(client, sessionId)).toEqual([
          "root toolu_send root -> abc123 Look again",
          "abc123 toolu_send root -> abc123 Look again",
        ]);
        expect(shownToolCalls(client)).toEqual([]);
      },
    );
  });

  it("shows a subagent's checklist in the subagent's session, apart from the root's", async () => {
    const todoWrite = (
      options: Options,
      id: string,
      content: string,
      parentToolUseId: string | null,
    ) => ({
      type: "assistant",
      message: {
        id: `msg_${id}`,
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [
          {
            type: "tool_use",
            id,
            name: "TodoWrite",
            input: { todos: [{ content, status: "pending", activeForm: content }] },
          },
        ],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 2 },
      },
      parent_tool_use_id: parentToolUseId,
      uuid: randomUUID(),
      session_id: options.sessionId,
    });
    scriptTurns(async function* (options) {
      yield todoWrite(options, "toolu_main_todo", "Main step", null);
      yield {
        type: "assistant",
        message: {
          id: "msg_agent",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            {
              type: "tool_use",
              id: "toolu_agent-1",
              name: "Agent",
              input: { description: "Explore the project", prompt: "Look around" },
            },
          ],
          stop_reason: "tool_use",
          stop_sequence: null,
          usage: { input_tokens: 3, output_tokens: 2 },
        },
        parent_tool_use_id: null,
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield taskStarted(options, "agent-1", { prompt: "Look around" });
      yield todoWrite(options, "toolu_agent_todo", "Agent step", "toolu_agent-1");
      yield result(options);
      yield idleState(options);
    });
    const client = await promptToIdle(v2Client());

    const root = client.sessionUpdates.find(
      ({ update }) => update.sessionUpdate === "user_message",
    )!.sessionId;
    expect(
      client.sessionUpdates.flatMap(({ sessionId, update }) =>
        update.sessionUpdate === "plan_update"
          ? [{ on: sessionId === root ? "root" : sessionId, plan: update.plan }]
          : [],
      ),
    ).toEqual([
      {
        on: "root",
        plan: {
          type: "items",
          planId: "plan",
          entries: [{ content: "Main step", status: "pending", priority: "medium" }],
        },
      },
      {
        on: "agent-1",
        plan: {
          type: "items",
          planId: "plan",
          entries: [{ content: "Agent step", status: "pending", priority: "medium" }],
        },
      },
    ]);
  });

  describe("background work", () => {
    /** Claude Code's live background task set. */
    const level = (options: Options, tasks: Array<Record<string, unknown>>) => ({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: tasks.map((fields) => ({ description: "Explore the project", ...fields })),
      uuid: randomUUID(),
      session_id: options.sessionId,
    });
    const agent1 = { task_id: "agent-1", task_type: "local_agent", subagent_type: "Explore" };
    /** The root starts the subagent `agent-1`, in the background unless it waits for it. */
    const agentUse = (options: Options, background = true) => ({
      type: "assistant",
      message: {
        id: "msg_agent",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [
          {
            type: "tool_use",
            id: "toolu_agent-1",
            name: "Agent",
            input: {
              description: "Explore the project",
              prompt: "Look around",
              run_in_background: background,
            },
          },
        ],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 2 },
      },
      parent_tool_use_id: null,
      uuid: randomUUID(),
      session_id: options.sessionId,
    });
    const taskEnd = (options: Options, taskId: string, toolUseId: string) => ({
      type: "system",
      subtype: "task_notification",
      task_id: taskId,
      tool_use_id: toolUseId,
      status: "completed",
      output_file: `/tmp/tasks/${taskId}.output`,
      summary: "Done",
      uuid: randomUUID(),
      session_id: options.sessionId,
    });

    /** The states of each session with their lists, and the subagent's mirrored states. */
    const trace = (client: ReturnType<typeof v2Client>, root: string) =>
      client.sessionUpdates.flatMap(({ sessionId, update }) => {
        if (update.sessionUpdate === "subagent_update") {
          return [`subagent ${(update.state as { state?: string } | undefined)?.state ?? ""}`];
        }
        if (update.sessionUpdate === "terminal_update" && update.exitStatus) {
          return [`${sessionId} exit`];
        }
        if (update.sessionUpdate !== "state_update") return [];
        const { background } = update as { background?: v2.BackgroundWork[] };
        const items = background?.map((item) =>
          "sessionId" in item
            ? String(item.sessionId)
            : "terminalId" in item
              ? String(item.terminalId)
              : "",
        );
        return [`${sessionId === root ? "root" : sessionId} ${update.state} [${items ?? "none"}]`];
      });

    /** Prompts once, and runs `during` once the trace holds `until`. */
    async function promptUntil(
      until: string,
      during: (
        agent: v2.ClientContext,
        root: string,
        client: ReturnType<typeof v2Client>,
      ) => Promise<unknown> = async () => {},
    ) {
      const client = v2Client();
      let root = "";
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        ({ sessionId: root } = await agent.request(v2.methods.agent.session.new, { cwd }));
        await agent.request(v2.methods.agent.session.prompt, {
          sessionId: root,
          prompt: text("hi"),
        });
        await vi.waitFor(() => expect(trace(client, root)).toContain(until));
        await during(agent, root, client);
      });
      return { client, root };
    }

    it("lists a background subagent's session in the root's list until it reports idle", async () => {
      scriptTurns(async function* (options) {
        yield agentUse(options);
        yield level(options, [agent1]);
        yield taskStarted(options, "agent-1", { prompt: "Look around", is_backgrounded: true });
        yield result(options);
        yield idleState(options);
        yield taskEnd(options, "agent-1", "toolu_agent-1");
        // The level that drops the subagent can come later: the SDK leaves its
        // order against the task's end open. The child's idle drops it already.
      });
      const { client, root } = await promptUntil("root idle []");

      // The child's own idle comes before the list that drops it. The child
      // reports its own list, which is empty.
      expect(trace(client, root)).toEqual([
        "root running []",
        "subagent running",
        "agent-1 running []",
        "root running [agent-1]",
        "root idle [agent-1]",
        "subagent idle",
        "agent-1 idle []",
        "root idle []",
      ]);
    });

    it("starts a subagent's task without a tool call on the subagent's stream, and lists it there", async () => {
      const workflow = {
        task_id: "wf1",
        task_type: "local_workflow",
        description: "Review",
        parent_task_id: "agent-1",
      };
      scriptTurns(async function* (options) {
        yield agentUse(options);
        yield level(options, [agent1]);
        yield taskStarted(options, "agent-1", { prompt: "Look around", is_backgrounded: true });
        yield result(options);
        yield idleState(options);
        yield level(options, [agent1, workflow]);
        yield {
          type: "system",
          subtype: "task_started",
          ...workflow,
          uuid: randomUUID(),
          session_id: options.sessionId,
        };
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
        await vi.waitFor(() =>
          expect(
            client.sessionUpdates
              .filter(
                ({ sessionId, update }) =>
                  sessionId === "agent-1" && update.sessionUpdate === "state_update",
              )
              .at(-1)?.update,
          ).toMatchObject({ background: [{ type: "tool_call", toolCallId: "task_wf1" }] }),
        );
      });

      expect(
        client.sessionUpdates.filter(
          ({ update }) =>
            update.sessionUpdate === "tool_call_update" && update.toolCallId === "task_wf1",
        )[0],
      ).toMatchObject({
        sessionId: "agent-1",
        update: { title: "Review", kind: "other", status: "in_progress" },
      });
    });

    const bash = { task_id: "bg1", task_type: "local_bash", parent_task_id: "agent-1" };
    /** `agent-1` runs the command `bash` in the background, which makes `tasks` the live set. */
    function* childCommand(options: Options, tasks: Array<Record<string, unknown>>) {
      const childMessage = (message: Record<string, unknown>) => ({
        ...message,
        parent_tool_use_id: "toolu_agent-1",
        uuid: randomUUID(),
        session_id: options.sessionId,
      });
      yield childMessage({
        type: "assistant",
        message: {
          id: "msg_child_bash",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            {
              type: "tool_use",
              id: "toolu_bg",
              name: "Bash",
              input: { command: "make test", run_in_background: true },
            },
          ],
          stop_reason: "tool_use",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      });
      yield level(options, tasks);
      yield {
        type: "system",
        subtype: "task_started",
        task_id: "bg1",
        task_type: "local_bash",
        description: "make test",
        tool_use_id: "toolu_bg",
        parent_task_id: "agent-1",
        owned_by_subagent: true,
        is_backgrounded: true,
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      // As seen live (CLI 2.1.318): a subagent's tool result has no
      // `tool_use_result`, so only the `task_started` above names the task.
      yield childMessage({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_bg",
              content: "Command running in background with ID: bg1.",
            },
          ],
        },
      });
    }

    it("keeps an idle subagent listed while its own command runs in the background", async () => {
      scriptTurns(async function* (options) {
        yield agentUse(options);
        yield level(options, [agent1]);
        yield taskStarted(options, "agent-1", { prompt: "Look around", is_backgrounded: true });
        yield result(options);
        yield idleState(options);
        // The subagent runs a command in the background, and finishes.
        yield* childCommand(options, [agent1, bash]);
        yield taskEnd(options, "agent-1", "toolu_agent-1");
        yield level(options, [bash]);
        // The command ends later.
        yield taskEnd(options, "bg1", "toolu_bg");
        yield level(options, []);
      });
      const { client, root } = await promptUntil("root idle []");

      expect(trace(client, root).slice(5)).toEqual([
        "subagent running",
        "agent-1 running [toolu_bg]",
        "subagent idle",
        "agent-1 idle [toolu_bg]",
        "agent-1 exit",
        "subagent idle",
        "agent-1 idle []",
        "root idle []",
      ]);
      expect(trace(client, root).slice(0, 5)).toEqual([
        "root running []",
        "subagent running",
        "agent-1 running []",
        "root running [agent-1]",
        "root idle [agent-1]",
      ]);
    });

    it("lists a subagent that the root waits for only after its run, when its own command goes on", async () => {
      scriptTurns(async function* (options) {
        yield agentUse(options, false);
        yield taskStarted(options, "agent-1", { prompt: "Look around", is_backgrounded: false });
        yield* childCommand(options, [bash]);
        yield taskEnd(options, "agent-1", "toolu_agent-1");
        yield result(options);
        yield idleState(options);
      });
      const { client, root } = await promptUntil("root idle [agent-1]");

      expect(trace(client, root)).toEqual([
        "root running []",
        "subagent running",
        "agent-1 running []",
        "subagent running",
        "agent-1 running [toolu_bg]",
        "subagent idle",
        "agent-1 idle [toolu_bg]",
        "root running [agent-1]",
        "root idle [agent-1]",
      ]);
    });

    it("sends the current state of each listed subagent before the state snapshot of session/resume", async () => {
      scriptTurns(async function* (options) {
        yield agentUse(options);
        yield level(options, [agent1]);
        yield taskStarted(options, "agent-1", { prompt: "Look around", is_backgrounded: true });
        yield result(options);
        yield idleState(options);
      });
      let resumed: v2.UpdateSessionNotification[] = [];
      await promptUntil("root idle [agent-1]", async (agent, root, client) => {
        const before = client.sessionUpdates.length;
        await agent.request(v2.methods.agent.session.resume, { sessionId: root, cwd });
        resumed = client.sessionUpdates.slice(before);
      });

      expect(resumed.map(({ update }) => update)).toEqual([
        {
          sessionUpdate: "subagent_update",
          sessionId: "agent-1",
          title: "Explore the project",
          description: "Explore",
          capabilities: { cancel: {} },
          state: { state: "running", background: [] },
        },
        // The child's own stream gets its state too, as for every subagent_update.
        { sessionUpdate: "state_update", state: "running", background: [] },
        {
          sessionUpdate: "state_update",
          state: "idle",
          background: [{ type: "subagent", sessionId: "agent-1" }],
        },
      ]);
      expect(resumed.map(({ sessionId }) => sessionId)).toEqual([
        expect.not.stringMatching(/^agent-1$/),
        "agent-1",
        expect.not.stringMatching(/^agent-1$/),
      ]);
    });
  });

  it("stops a child's task when the client cancels the child session, and reports the child idle cancelled on both streams", async () => {
    const stopped = Promise.withResolvers<string>();
    sdk.stopTask = async (taskId) => stopped.resolve(taskId);
    let interrupted = false;
    sdk.interrupt = async () => {
      interrupted = true;
    };
    scriptTurns(async function* (options) {
      yield {
        type: "assistant",
        message: {
          id: "msg_agent",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            {
              type: "tool_use",
              id: "toolu_agent-1",
              name: "Agent",
              input: { description: "Explore the project", prompt: "Look around" },
            },
          ],
          stop_reason: "tool_use",
          stop_sequence: null,
          usage: { input_tokens: 3, output_tokens: 2 },
        },
        parent_tool_use_id: null,
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield taskStarted(options, "agent-1", { prompt: "Look around" });
      await stopped.promise;
      // As seen live: the child's end, then the Agent call's interrupted
      // result, and the turn goes on.
      yield {
        type: "system",
        subtype: "task_updated",
        task_id: "agent-1",
        patch: { status: "killed" },
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_agent-1",
              is_error: true,
              content: "[Request interrupted by user for tool use]",
            },
          ],
        },
        parent_tool_use_id: null,
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield assistantText(options, "The subagent was stopped.");
      yield result(options);
      yield idleState(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() =>
        expect(
          client.sessionUpdates.some(({ update }) => update.sessionUpdate === "subagent_update"),
        ).toBe(true),
      );
      await agent.notify(v2.methods.agent.session.cancel, { sessionId: "agent-1" });
      await expect(stopped.promise).resolves.toBe("agent-1");
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      await client.authUpdate(1);
    });

    expect(interrupted).toBe(false);
    const subagentUpdates = client.sessionUpdates.flatMap(({ update }) =>
      update.sessionUpdate === "subagent_update" ? [update] : [],
    );
    expect(subagentUpdates[0]).toMatchObject({
      sessionId: "agent-1",
      capabilities: { cancel: {} },
      state: { state: "running" },
    });
    expect(subagentUpdates.at(-1)).toEqual({
      sessionUpdate: "subagent_update",
      sessionId: "agent-1",
      state: { state: "idle", stopReason: "cancelled", background: [] },
    });
    expect(
      client.sessionUpdates
        .filter(
          ({ sessionId, update }) =>
            sessionId === "agent-1" && update.sessionUpdate === "state_update",
        )
        .map(({ update }) => update),
    ).toEqual([
      { sessionUpdate: "state_update", state: "running", background: [] },
      { sessionUpdate: "state_update", state: "idle", stopReason: "cancelled", background: [] },
    ]);
    // The turn goes on, and ends as Claude Code ends it.
    expect(turnTrace(client.sessionUpdates).at(-1)).toBe("idle end_turn");
  });

  it("keeps the turn running while a background subagent's request is open", async () => {
    turnWithRequest([["agent-1", { is_backgrounded: true }]], "agent-1");
    const client = await promptToIdle(v2Client());

    expect(client.permissionRequests).toHaveLength(1);
    expect(turnTrace(client.sessionUpdates)).toEqual([
      "user_message",
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
  });

  it("keeps the turn running while a background subagent's question is open", async () => {
    scriptTurns(async function* (options) {
      yield taskStarted(options, "agent-1", { is_backgrounded: true });
      yield assistantText(options, "Exploring.");
      await options.canUseTool!(
        "AskUserQuestion",
        {
          questions: [
            {
              question: "Which package?",
              header: "Package",
              options: [
                { label: "core", description: "The core package" },
                { label: "cli", description: "The CLI" },
              ],
              multiSelect: false,
            },
          ],
        },
        {
          signal: new AbortController().signal,
          suggestions: [],
          toolUseID: "toolu_question",
          agentID: "agent-1",
          requestId: randomUUID(),
        } as Parameters<NonNullable<Options["canUseTool"]>>[2],
      ).catch(() => undefined);
      yield result(options);
      yield idleState(options);
    });
    const client = await promptToIdle(v2Client(), { elicitation: { form: {} } });

    expect(client.elicitations).toHaveLength(1);
    expect(turnTrace(client.sessionUpdates)).toEqual([
      "user_message",
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
  });

  it.each(["root", "child"])(
    "keeps running while a tool can progress beside a blocked %s request",
    async (owner) => {
      const answer = Promise.withResolvers<v2.RequestPermissionResponse>();
      const client = v2Client({
        answerPermission: () => answer.promise as unknown as v2.RequestPermissionResponse,
      });
      let whileRunning: string | undefined;
      scriptTurns(async function* (options) {
        yield toolUseMessage(options, "toolu_running", "Bash", { command: "sleep 10" });
        if (owner === "child") {
          yield taskStarted(options, "agent-1", { is_backgrounded: false });
        } else {
          yield toolUseMessage(options, "toolu_wait", "Bash", { command: "ls" });
        }
        const asking =
          owner === "child"
            ? askFor(options, "agent-1")
            : options.canUseTool!(
                "Bash",
                { command: "ls" },
                {
                  signal: new AbortController().signal,
                  suggestions: [],
                  toolUseID: "toolu_wait",
                  requestId: randomUUID(),
                },
              );
        await vi.waitFor(() => expect(client.permissionRequests).toHaveLength(1));
        whileRunning = turnTrace(client.sessionUpdates).at(-1);
        yield toolResultMessage(options, "toolu_running", {});
        await vi.waitFor(() =>
          expect(turnTrace(client.sessionUpdates).at(-1)).toBe("requires_action"),
        );
        answer.resolve({ outcome: { outcome: "cancelled" } });
        await asking;
        yield result(options);
      });
      await promptToIdle(client);
      expect(whileRunning).toBe("running");
    },
  );

  it("reports requires_action while a foreground subagent's request is open", async () => {
    turnWithRequest([["agent-1", { is_backgrounded: false }]], "agent-1");
    const client = await promptToIdle(v2Client());

    expect(turnTrace(client.sessionUpdates)).toEqual([
      "user_message",
      "running",
      "agent_message_chunk",
      "requires_action",
      "running",
      "idle end_turn",
    ]);
  });

  it("keeps the turn running for a foreground subagent that a background subagent launched", async () => {
    turnWithRequest(
      [
        ["agent-1", { is_backgrounded: true }],
        ["agent-2", { is_backgrounded: false, parent_task_id: "agent-1" }],
      ],
      "agent-2",
    );
    const client = await promptToIdle(v2Client());

    expect(client.permissionRequests).toHaveLength(1);
    expect(turnTrace(client.sessionUpdates)).toEqual([
      "user_message",
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
  });

  it("waits for a request once its subagent, which asked before its task_started, turns out to run in the foreground", async () => {
    const answer = Promise.withResolvers<v2.RequestPermissionResponse>();
    const client = v2Client({
      answerPermission: () => answer.promise as unknown as v2.RequestPermissionResponse,
    });
    let beforeTaskStarted: string[] = [];
    let atAnswer: string[] = [];
    scriptTurns(async function* (options) {
      yield assistantText(options, "Exploring.");
      // The consumer can read the request before the subagent's task_started.
      const asking = askFor(options, "agent-1");
      await vi.waitFor(() => expect(client.permissionRequests).toHaveLength(1));
      beforeTaskStarted = turnTrace(client.sessionUpdates);
      yield taskStarted(options, "agent-1", { is_backgrounded: false });
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates).at(-1)).toBe("requires_action"),
      );
      atAnswer = turnTrace(client.sessionUpdates);
      answer.resolve({ outcome: { outcome: "cancelled" } });
      await asking;
      yield result(options);
      yield idleState(options);
    });
    await promptToIdle(client);

    expect(beforeTaskStarted).toEqual(["user_message", "running", "agent_message_chunk"]);
    expect(atAnswer).toEqual(["user_message", "running", "agent_message_chunk", "requires_action"]);
  });

  it("preserves an ended child's pending request when changed-root resume is refused", async () => {
    const answer = Promise.withResolvers<v2.RequestPermissionResponse>();
    const client = v2Client({
      answerPermission: () => answer.promise as unknown as v2.RequestPermissionResponse,
    });
    let answered: unknown;
    scriptTurns(async function* (options) {
      yield toolUseMessage(options, "toolu_agent-1", "Agent", {
        description: "Explore the project",
        prompt: "Look around",
        run_in_background: true,
      });
      yield taskStarted(options, "agent-1", { is_backgrounded: true });
      const asking = askFor(options, "agent-1").then((result) => {
        answered = result;
      });
      await vi.waitFor(() => expect(client.permissionRequests).toHaveLength(1));
      yield {
        type: "system",
        subtype: "task_updated",
        task_id: "agent-1",
        patch: { status: "completed" },
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield result(options);
      await asking;
    });
    const extra = await mkdtemp(path.join(tempDir, "extra-"));
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("work") });
      await vi.waitFor(() =>
        expect(
          turnTrace(client.sessionUpdates.filter((update) => update.sessionId === sessionId)).at(
            -1,
          ),
        ).toBe("idle end_turn"),
      );
      const session = v2Session(sessionId);
      expect(session.canReplaceRoots()).toBe(false);
      await expect(
        agent.request(v2.methods.agent.session.resume, {
          sessionId,
          cwd,
          additionalDirectories: [extra],
        }),
      ).rejects.toMatchObject({ code: -32602 });
      await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
      expect(v2Session(sessionId)).toBe(session);
      expect(sdk.queryOptions).toHaveLength(1);
      expect(client.cancelledRequests).toEqual([]);
      expect(client.permissionRequests[0]?.sessionId).toBe("agent-1");
      answer.resolve({
        outcome: {
          outcome: "selected",
          optionId: client.permissionRequests[0]!.options.find(
            (option) => option.kind === "allow_once",
          )!.optionId,
        },
      });
      await vi.waitFor(() => expect(answered).toMatchObject({ behavior: "allow" }));
      await vi.waitFor(() => expect(session.canReplaceRoots()).toBe(true));
    });
  });

  it("stops waiting for a request once its foreground subagent settles", async () => {
    const answer = Promise.withResolvers<v2.RequestPermissionResponse>();
    const client = v2Client({
      answerPermission: () => answer.promise as unknown as v2.RequestPermissionResponse,
    });
    let atAnswer: string[] = [];
    scriptTurns(async function* (options) {
      yield taskStarted(options, "agent-1", { is_backgrounded: false });
      yield assistantText(options, "Exploring.");
      const asking = askFor(options, "agent-1");
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates).at(-1)).toBe("requires_action"),
      );
      // Claude Code stops the subagent before the client answers.
      yield {
        type: "system",
        subtype: "task_updated",
        task_id: "agent-1",
        patch: { status: "killed" },
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates).at(-1)).toBe("running"));
      atAnswer = turnTrace(client.sessionUpdates);
      answer.resolve({ outcome: { outcome: "cancelled" } });
      await asking;
      yield result(options);
      yield idleState(options);
    });
    await promptToIdle(client);

    expect(atAnswer).toEqual([
      "user_message",
      "running",
      "agent_message_chunk",
      "requires_action",
      "running",
    ]);
  });

  it("stops waiting for a request once Claude Code moves its subagent to the background", async () => {
    const answer = Promise.withResolvers<v2.RequestPermissionResponse>();
    const client = v2Client({
      answerPermission: () => answer.promise as unknown as v2.RequestPermissionResponse,
    });
    let atAnswer: string[] = [];
    scriptTurns(async function* (options) {
      yield taskStarted(options, "agent-1", { is_backgrounded: false });
      yield assistantText(options, "Exploring.");
      const asking = askFor(options, "agent-1");
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates).at(-1)).toBe("requires_action"),
      );
      yield {
        type: "system",
        subtype: "task_updated",
        task_id: "agent-1",
        patch: { is_backgrounded: true },
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates).at(-1)).toBe("running"));
      atAnswer = turnTrace(client.sessionUpdates);
      answer.resolve({ outcome: { outcome: "cancelled" } });
      await asking;
      yield result(options);
      yield idleState(options);
    });
    await promptToIdle(client);

    expect(atAnswer).toEqual([
      "user_message",
      "running",
      "agent_message_chunk",
      "requires_action",
      "running",
    ]);
  });

  it("reports no running before idle cancelled for a child's request that a cancel withdraws, and for the turn that waits on it", async () => {
    // Claude Code's interrupt withdraws the request, which the client holds and
    // would not settle, then it stops the child.
    const withdrawal = new AbortController();
    sdk.interrupt = async () => withdrawal.abort();
    const client = v2Client({
      answerPermission: () =>
        new Promise<never>(() => {}) as unknown as v2.RequestPermissionResponse,
    });
    scriptTurns(async function* (options) {
      yield toolUseMessage(options, "toolu_agent-1", "Agent", {
        description: "Explore the project",
        prompt: "Look around",
        subagent_type: "Explore",
      });
      yield taskStarted(options, "agent-1", { is_backgrounded: false });
      await options.canUseTool!("Bash", { command: "ls" }, {
        signal: withdrawal.signal,
        suggestions: [],
        toolUseID: "toolu_ls",
        agentID: "agent-1",
        requestId: randomUUID(),
      } as Parameters<NonNullable<Options["canUseTool"]>>[2]).catch(() => undefined);
      yield {
        type: "system",
        subtype: "task_updated",
        task_id: "agent-1",
        patch: { status: "killed" },
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield result(options, ABORTED_TOOLS);
      yield idleState(options);
    });
    let root = "";
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      ({ sessionId: root } = await agent.request(v2.methods.agent.session.new, { cwd }));
      await agent.request(v2.methods.agent.session.prompt, { sessionId: root, prompt: text("go") });
      await vi.waitFor(() => expect(client.permissionRequests).toHaveLength(1));
      await agent.notify(v2.methods.agent.session.cancel, { sessionId: root });
      await vi.waitFor(() =>
        expect(
          turnTrace(client.sessionUpdates.filter(({ sessionId }) => sessionId === root)),
        ).toContain("idle cancelled"),
      );
      await client.authUpdate(1);
    });

    expect(client.permissionRequests[0].sessionId).toBe("agent-1");
    // The child's own stream, and the parent's copy of its states.
    expect(
      turnTrace(client.sessionUpdates.filter(({ sessionId }) => sessionId === "agent-1")),
    ).toEqual(["running", "requires_action", "idle cancelled"]);
    // The turn waits on the foreground child, so its request holds the root too.
    expect(turnTrace(client.sessionUpdates.filter(({ sessionId }) => sessionId === root))).toEqual([
      "user_message",
      "running",
      "requires_action",
      "idle cancelled",
    ]);
    expect(
      client.sessionUpdates.flatMap(({ sessionId, update }) => {
        if (sessionId !== root || update.sessionUpdate !== "subagent_update" || !update.state) {
          return [];
        }
        const { state, stopReason } = update.state as { state: string; stopReason?: string };
        return [stopReason ? `${state} ${stopReason}` : state];
      }),
    ).toEqual(["running", "requires_action", "idle cancelled"]);
  });

  it("reports nothing for a background subagent's request that a cancel withdraws", async () => {
    const withdrawal = new AbortController();
    sdk.interrupt = async () => withdrawal.abort();
    const client = v2Client({
      answerPermission: () =>
        new Promise<never>(() => {}) as unknown as v2.RequestPermissionResponse,
    });
    scriptTurns(async function* (options) {
      yield taskStarted(options, "agent-1", { is_backgrounded: true });
      yield assistantText(options, "Exploring.");
      await askFor(options, "agent-1", withdrawal.signal);
      yield result(options, ABORTED_TOOLS);
      yield idleState(options);
    });
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("go") });
      await vi.waitFor(() => expect(client.permissionRequests).toHaveLength(1));
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle cancelled"));
      await client.authUpdate(1);
    });

    // The request does not hold the turn, so the cancel changes nothing of the
    // turn's states but its end.
    expect(turnTrace(client.sessionUpdates)).toEqual([
      "user_message",
      "running",
      "agent_message_chunk",
      "idle cancelled",
    ]);
  });

  it("reports no running for a turn's request that a cancel withdraws along with a background subagent's", async () => {
    const withdrawal = new AbortController();
    sdk.interrupt = async () => withdrawal.abort();
    const client = v2Client({
      answerPermission: () =>
        new Promise<never>(() => {}) as unknown as v2.RequestPermissionResponse,
    });
    scriptTurns(async function* (options) {
      yield taskStarted(options, "agent-1", { is_backgrounded: true });
      yield assistantText(options, "Exploring.");
      await Promise.all([
        // The turn's own request, and the subagent's.
        options.canUseTool!("Bash", { command: "make" }, {
          signal: withdrawal.signal,
          suggestions: [],
          toolUseID: "toolu_make",
          requestId: randomUUID(),
        } as Parameters<NonNullable<Options["canUseTool"]>>[2]).catch(() => undefined),
        askFor(options, "agent-1", withdrawal.signal),
      ]);
      yield result(options, ABORTED_TOOLS);
      yield idleState(options);
    });
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("go") });
      await vi.waitFor(() => expect(client.permissionRequests).toHaveLength(2));
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle cancelled"));
      await client.authUpdate(1);
    });

    expect(turnTrace(client.sessionUpdates)).toEqual([
      "user_message",
      "running",
      "agent_message_chunk",
      "requires_action",
      "idle cancelled",
    ]);
  });
});

// Claude Code's interrupt withdraws each request that is open: the SDK aborts
// the signal of the request's callback. A client that holds the request does
// not settle it, so the withdrawal alone ends it. The work is being stopped
// then and reports idle next, so it reports no running before that. A
// withdrawal without a cancel is something else answering the request, such as
// a `PermissionRequest` hook, and the work goes on.
describe("ACP v2 requests that a cancel withdraws", () => {
  /** What Claude Code asks of the user, with the signal that it aborts to withdraw the request. */
  type Ask = (options: Options, signal: AbortSignal) => Promise<unknown>;

  const askPermission =
    (toolUseID = "toolu_ls"): Ask =>
    (options, signal) =>
      options.canUseTool!("Bash", { command: "ls" }, {
        signal,
        suggestions: [],
        toolUseID,
        requestId: randomUUID(),
      } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
  const askQuestion: Ask = (options, signal) =>
    options.canUseTool!(
      "AskUserQuestion",
      {
        questions: [
          {
            question: "Which package?",
            header: "Package",
            options: [
              { label: "core", description: "The core package" },
              { label: "cli", description: "The CLI" },
            ],
            multiSelect: false,
          },
        ],
      },
      {
        signal,
        suggestions: [],
        toolUseID: "toolu_question",
        requestId: randomUUID(),
      } as Parameters<NonNullable<Options["canUseTool"]>>[2],
    );
  const askElicitation: Ask = (options, signal) =>
    options.onElicitation!(
      {
        serverName: "linear",
        message: "Which team?",
        mode: "form",
        requestedSchema: { type: "object", properties: { team: { type: "string" } } },
      },
      { signal } as Parameters<NonNullable<Options["onElicitation"]>>[1],
    );
  const askRefusalFallback: Ask = (options, signal) =>
    options.onUserDialog!(
      {
        dialogKind: "refusal_fallback_prompt",
        payload: { originalModel: "claude-fable-5", fallbackModel: "claude-opus-4-8" },
      },
      { signal } as Parameters<NonNullable<Options["onUserDialog"]>>[1],
    );
  /** Every kind of request that holds the work, with the tool use it is for, if any. */
  const ASKS: Array<[string, Ask, string | undefined]> = [
    ["a permission request", askPermission(), "toolu_ls"],
    ["a question", askQuestion, "toolu_question"],
    ["an MCP server's elicitation", askElicitation, undefined],
    ["the refusal fallback's consent prompt", askRefusalFallback, undefined],
  ];

  const hold = () => new Promise<never>(() => {});
  /** A client that holds each request it gets, as one does that ignores `$/cancel_request`. */
  const holdingClient = () =>
    v2Client({
      answerPermission: hold as unknown as () => v2.RequestPermissionResponse,
      answerElicitation: hold,
    });
  const allowOnce: v2.RequestPermissionResponse = {
    outcome: { outcome: "selected", optionId: "allow-once" },
  };
  const toolCallOf = (request: v2.RequestPermissionRequest) =>
    (request.subject as { toolCall?: { toolCallId?: string } }).toolCall?.toolCallId;

  /** Resolves once the turn waits for the user. */
  const awaitsUser = (client: ReturnType<typeof v2Client>) =>
    vi.waitFor(() => expect(turnTrace(client.sessionUpdates).at(-1)).toBe("requires_action"));

  /**
   * Sends the prompt "go", runs `during`, and returns what the client saw of
   * the turn once it is idle.
   */
  async function runTurn(
    client: ReturnType<typeof v2Client>,
    during: (agent: v2.ClientContext, sessionId: string) => Promise<unknown> = async () => {},
  ): Promise<string[]> {
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent, { elicitation: { form: {} } });
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("go") });
      await during(agent, sessionId);
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates).some((state) => state.startsWith("idle"))).toBe(
          true,
        ),
      );
      await client.authUpdate(1);
    });
    return turnTrace(client.sessionUpdates);
  }

  it.each(ASKS)(
    "reports no running before idle cancelled for %s that a cancel withdraws",
    async (_, ask) => {
      const withdrawal = new AbortController();
      sdk.interrupt = async () => withdrawal.abort();
      scriptTurns(async function* (options) {
        await ask(options, withdrawal.signal).catch(() => undefined);
        yield result(options, ABORTED_TOOLS);
        yield idleState(options);
      });
      const client = holdingClient();

      const trace = await runTurn(client, async (agent, sessionId) => {
        await awaitsUser(client);
        await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      });

      expect(trace).toEqual(["user_message", "running", "requires_action", "idle cancelled"]);
      // The client does not answer the request, so the agent cancels it.
      expect(client.cancelledRequests).toHaveLength(1);
    },
  );

  it.each(ASKS)(
    "reports no running before idle cancelled for %s that a session/close withdraws",
    async (_, ask) => {
      const withdrawal = new AbortController();
      // The SDK's cleanup of a closed query aborts every request that is open.
      sdk.close = () => withdrawal.abort();
      const closed = Promise.withResolvers<void>();
      scriptTurns(async function* (options) {
        await ask(options, withdrawal.signal).catch(() => undefined);
        // Claude Code sends nothing more once the session is closed.
        await closed.promise;
        yield idleState(options);
      });
      const client = holdingClient();

      let atClose: string[] = [];
      let cancelledAtClose: string[] = [];
      await runTurn(client, async (agent, sessionId) => {
        await awaitsUser(client);
        await agent.request(v2.methods.agent.session.close, { sessionId });
        atClose = turnTrace(client.sessionUpdates);
        cancelledAtClose = [...client.cancelledRequests];
      });
      closed.resolve();

      expect(atClose).toEqual(["user_message", "running", "requires_action", "idle cancelled"]);
      // The request is cancelled with `$/cancel_request` before session/close responds.
      expect(cancelledAtClose).toHaveLength(1);
    },
  );

  it.each(ASKS)(
    "reports running when Claude Code withdraws %s without a cancel, since the work goes on",
    async (_, ask, toolUseId) => {
      const withdrawal = new AbortController();
      const client = holdingClient();
      scriptTurns(async function* (options) {
        const asking = ask(options, withdrawal.signal).catch(() => undefined);
        await awaitsUser(client);
        // A hook answers the request in the user's place.
        withdrawal.abort();
        await asking;
        if (toolUseId) yield toolResultMessage(options, toolUseId, {});
        yield assistantText(options, "Done.");
        yield result(options);
        yield idleState(options);
      });

      expect(await runTurn(client)).toEqual([
        "user_message",
        "running",
        "requires_action",
        "running",
        "agent_message_chunk",
        "idle end_turn",
      ]);
    },
  );

  it("reports running when the user answers the request after the cancel", async () => {
    const interrupted = Promise.withResolvers<void>();
    sdk.interrupt = async () => interrupted.resolve();
    const answer = Promise.withResolvers<v2.RequestPermissionResponse>();
    const client = v2Client({
      answerPermission: () => answer.promise as unknown as v2.RequestPermissionResponse,
    });
    scriptTurns(async function* (options) {
      // Claude Code does not withdraw the request.
      const asking = askPermission()(options, new AbortController().signal);
      await interrupted.promise;
      answer.resolve(allowOnce);
      await asking;
      yield result(options, ABORTED_TOOLS);
      yield idleState(options);
    });

    const trace = await runTurn(client, async (agent, sessionId) => {
      await awaitsUser(client);
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
    });

    expect(trace).toEqual([
      "user_message",
      "running",
      "requires_action",
      "running",
      "idle cancelled",
    ]);
  });

  it("reports running when Claude Code withdraws a request that opened after the cancel", async () => {
    // The cancel came before the request opened, so it did not stop that
    // request's work: a prompt that Claude Code took up after the cancel can ask
    // before the agent has seen its echo.
    const interrupted = Promise.withResolvers<void>();
    sdk.interrupt = async () => interrupted.resolve();
    const withdrawal = new AbortController();
    const client = holdingClient();
    scriptTurns(async function* (options) {
      await interrupted.promise;
      yield toolUseMessage(options, "toolu_ls", "Bash", { command: "ls" });
      const asking = askPermission()(options, withdrawal.signal).catch(() => undefined);
      await awaitsUser(client);
      withdrawal.abort();
      await asking;
      yield result(options, ABORTED_TOOLS);
      yield idleState(options);
    });

    const trace = await runTurn(client, async (agent, sessionId) => {
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
    });

    expect(trace).toEqual([
      "user_message",
      "running",
      "requires_action",
      "running",
      "idle cancelled",
    ]);
  });

  describe("two requests that are open together", () => {
    // The work reports once, when the last of them ends, by how that one ended.
    const wait = (client: ReturnType<typeof v2Client>) =>
      vi.waitFor(() => expect(client.permissionRequests).toHaveLength(2));

    it("reports no running when a cancel withdraws both", async () => {
      const withdrawal = new AbortController();
      sdk.interrupt = async () => withdrawal.abort();
      const client = holdingClient();
      scriptTurns(async function* (options) {
        await Promise.all(
          [askPermission("toolu_a"), askPermission("toolu_b")].map((ask) =>
            ask(options, withdrawal.signal).catch(() => undefined),
          ),
        );
        yield result(options, ABORTED_TOOLS);
        yield idleState(options);
      });

      const trace = await runTurn(client, async (agent, sessionId) => {
        await wait(client);
        await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      });

      expect(trace).toEqual(["user_message", "running", "requires_action", "idle cancelled"]);
    });

    it("reports running when the user answers the one that the cancel did not withdraw", async () => {
      const withdrawal = new AbortController();
      sdk.interrupt = async () => withdrawal.abort();
      const answer = Promise.withResolvers<v2.RequestPermissionResponse>();
      const client = v2Client({
        answerPermission: (request) =>
          (toolCallOf(request) === "toolu_b"
            ? answer.promise
            : hold()) as unknown as v2.RequestPermissionResponse,
      });
      scriptTurns(async function* (options) {
        const a = askPermission("toolu_a")(options, withdrawal.signal).catch(() => undefined);
        const b = askPermission("toolu_b")(options, new AbortController().signal);
        // The cancel withdraws the first, which ends while the second is open.
        await a;
        answer.resolve(allowOnce);
        await b;
        yield result(options, ABORTED_TOOLS);
        yield idleState(options);
      });

      const trace = await runTurn(client, async (agent, sessionId) => {
        await wait(client);
        await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      });

      expect(trace).toEqual([
        "user_message",
        "running",
        "requires_action",
        "running",
        "idle cancelled",
      ]);
    });

    it("reports no running when a cancel withdraws the one that ends last, after the user answered the other", async () => {
      const withdrawal = new AbortController();
      sdk.interrupt = async () => withdrawal.abort();
      const answer = Promise.withResolvers<v2.RequestPermissionResponse>();
      const client = v2Client({
        answerPermission: (request) =>
          (toolCallOf(request) === "toolu_b"
            ? answer.promise
            : hold()) as unknown as v2.RequestPermissionResponse,
      });
      scriptTurns(async function* (options) {
        const a = askPermission("toolu_a")(options, withdrawal.signal).catch(() => undefined);
        const b = askPermission("toolu_b")(options, new AbortController().signal);
        await b;
        await a;
        yield result(options, ABORTED_TOOLS);
        yield idleState(options);
      });

      const trace = await runTurn(client, async (agent, sessionId) => {
        await wait(client);
        // The first is still open, so the answer changes nothing.
        answer.resolve(allowOnce);
        await vi.waitFor(() => expect(v2Session(sessionId).requests.size).toBe(1));
        await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      });

      expect(trace).toEqual(["user_message", "running", "requires_action", "idle cancelled"]);
    });
  });

  it("reports no running before idle cancelled for a request of a cycle that Claude Code started, which a cancel withdraws", async () => {
    const withdrawal = new AbortController();
    sdk.interrupt = async () => withdrawal.abort();
    const client = holdingClient();
    scriptTurns(async function* (options) {
      yield assistantText(options, "Started the build in the background.");
      yield result(options);
      yield idleState(options);
      // The build finished, and Claude Code wakes the model to report it.
      yield assistantText(options, "The build failed.", "msg_followup");
      await askQuestion(options, withdrawal.signal).catch(() => undefined);
      yield result(options, {
        origin: { kind: "task-notification" },
        ...ABORTED_TOOLS,
      });
      yield idleState(options);
    });

    const trace = await runTurn(client, async (agent, sessionId) => {
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toEqual([
          "user_message",
          "running",
          "agent_message_chunk",
          "idle end_turn",
          "running",
          "agent_message_chunk",
          "requires_action",
        ]),
      );
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle cancelled"));
    });

    expect(trace.slice(4)).toEqual([
      "running",
      "agent_message_chunk",
      "requires_action",
      "idle cancelled",
    ]);
  });
});

// A Bash call that sends its command to the background returns at once, while
// the command runs on, so the command's terminal exits when its task ends.
describe("ACP v2 terminal of a command in the background", () => {
  const bashUse = (options: Options) => ({
    type: "assistant",
    message: {
      id: "msg_bg",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-6",
      content: [
        {
          type: "tool_use",
          id: "toolu_bg",
          name: "Bash",
          input: { command: "make test", run_in_background: true },
        },
      ],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    parent_tool_use_id: null,
    uuid: randomUUID(),
    session_id: options.sessionId,
  });
  let dir: string;
  let outputFile: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "background-output-"));
    outputFile = path.join(dir, "tasks", "bg1.output");
    await mkdir(path.dirname(outputFile));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  /** The Bash call's result: the command went on in the background, and writes to `file`. */
  const backgrounded = (options: Options, file?: string) => ({
    type: "user",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_bg",
          content: `Command running in background with ID: bg1.${file ? ` Output is being written to: ${file}` : ""}`,
        },
      ],
    },
    tool_use_result: {
      stdout: "",
      stderr: "",
      interrupted: false,
      isImage: false,
      backgroundTaskId: "bg1",
    },
    parent_tool_use_id: null,
    uuid: randomUUID(),
    session_id: options.sessionId,
  });
  const taskEvent = (options: Options, subtype: string, fields: Record<string, unknown>) => ({
    type: "system",
    subtype,
    task_id: "bg1",
    uuid: randomUUID(),
    session_id: options.sessionId,
    ...fields,
  });
  /** The command's task starts; Claude Code sends this before the Bash result. */
  const taskStarted = (options: Options) =>
    taskEvent(options, "task_started", {
      task_type: "local_bash",
      description: "make test",
      tool_use_id: "toolu_bg",
      is_backgrounded: true,
    });
  /** The command exits with code 3, which Claude Code names only in the summary. */
  const taskEnded = (options: Options) => [
    taskEvent(options, "task_updated", { patch: { status: "failed" } }),
    taskEvent(options, "task_notification", {
      tool_use_id: "toolu_bg",
      status: "failed",
      output_file: outputFile,
      summary: 'Background command "make test" failed with exit code 3',
    }),
  ];

  /** The outputs, chunks and exits that `updates` give the command's terminal. */
  const outputTrace = (updates: v2.UpdateSessionNotification[]) =>
    updates.flatMap(({ update }) => {
      const decode = (data: unknown) => Buffer.from(String(data), "base64").toString();
      if (update.sessionUpdate === "terminal_output_chunk") return [`chunk ${decode(update.data)}`];
      if (update.sessionUpdate !== "terminal_update") return [];
      const { output, exitStatus } = update as {
        output?: { data: string };
        exitStatus?: { exitCode?: number };
      };
      return [
        ...(output ? [`output ${decode(output.data)}`] : []),
        ...(exitStatus ? [`exit ${exitStatus.exitCode}`] : []),
      ];
    });

  /** The stored history of the Bash call and its result. */
  const mockHistory = () => {
    const options = { sessionId: "stored" } as Options;
    vi.mocked(getSessionMessages).mockResolvedValueOnce(
      [bashUse(options), backgrounded(options, outputFile)].map(({ type, message, uuid }) => ({
        type,
        message,
        uuid,
        session_id: "stored",
        parent_tool_use_id: null,
        parent_agent_id: null,
      })) as Awaited<ReturnType<typeof getSessionMessages>>,
    );
  };

  /** The command's terminal updates (`exit` when one carries the exit) and the
   *  session's states, in order. */
  const terminalTrace = (client: ReturnType<typeof v2Client>) =>
    client.sessionUpdates.flatMap(({ update }) =>
      update.sessionUpdate === "terminal_update"
        ? [update.exitStatus ? "exit" : "terminal"]
        : update.sessionUpdate === "state_update"
          ? [
              update.state +
                ("stopReason" in update && update.stopReason ? ` ${update.stopReason}` : ""),
            ]
          : [],
    );

  async function promptUntilIdle(idles: number) {
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() =>
        expect(
          turnTrace(client.sessionUpdates).filter((state) => state.startsWith("idle")),
        ).toHaveLength(idles),
      );
      await client.authUpdate(1);
    });
    return client;
  }

  it("keeps the terminal running after the Bash call, and ends it when the command's task ends", async () => {
    scriptTurns(async function* (options) {
      yield taskStarted(options);
      yield bashUse(options);
      yield backgrounded(options);
      yield result(options);
      yield idleState(options);
      yield* taskEnded(options);
      yield assistantText(options, "The tests failed.", "msg_followup");
      yield result(options, { origin: { kind: "task-notification" } });
      yield idleState(options);
    });
    const client = await promptUntilIdle(2);

    const trace = terminalTrace(client);
    expect(trace.filter((entry) => entry === "exit")).toHaveLength(1);
    expect(trace.indexOf("exit")).toBeGreaterThan(trace.indexOf("idle end_turn"));
    // Claude Code reports no exit code for a command in the background.
    expect(
      client.updates("terminal_update").find((update) => update.exitStatus)?.exitStatus,
    ).toEqual({});
    expect(
      client
        .updates("tool_call_update")
        .filter((update) => update.toolCallId === "toolu_bg" && update.status)
        .map((update) => update.status),
    ).toEqual(["pending", "completed"]);
  });

  it("shows the output and ends the terminal at the Bash result when the command's task ended before it", async () => {
    await writeFile(outputFile, "failed\n");
    scriptTurns(async function* (options) {
      yield taskStarted(options);
      yield bashUse(options);
      yield* taskEnded(options);
      yield backgrounded(options, outputFile);
      yield result(options);
      yield idleState(options);
    });
    const client = await promptUntilIdle(1);

    const trace = terminalTrace(client);
    expect(outputTrace(client.sessionUpdates)).toEqual(["output failed\r\n", "exit undefined"]);
    expect(trace.indexOf("exit")).toBeLessThan(trace.indexOf("idle end_turn"));
  });

  it("replays the command's output, with no exit code", async () => {
    await writeFile(outputFile, "failed\n");
    mockHistory();
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      await agent.request(v2.methods.agent.session.resume, {
        sessionId: randomUUID(),
        cwd,
        replayFrom: { type: "start" },
      });
    });

    expect(outputTrace(client.sessionUpdates)).toEqual(["output failed\r\n", "exit undefined"]);
  });

  describe("background work", () => {
    /** Claude Code's live background task set. A task joins it before its
     *  `task_started`, and leaves it after its `task_notification`. */
    const level = (options: Options, tasks: Array<Record<string, unknown>>) => ({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: tasks.map((fields) => ({
        task_id: "bg1",
        task_type: "local_bash",
        description: "make test",
        ...fields,
      })),
      uuid: randomUUID(),
      session_id: options.sessionId,
    });

    /** The session's states with their `background` lists, and the terminal
     *  updates that change whether it can be cancelled or end it. */
    const backgroundTrace = (client: ReturnType<typeof v2Client>) =>
      client.sessionUpdates.flatMap(({ update }) => {
        if (update.sessionUpdate === "terminal_update") {
          if (update.exitStatus) return [update.capabilities === null ? "exit, no cancel" : "exit"];
          const capabilities = update.capabilities as { cancel?: unknown } | null | undefined;
          return capabilities?.cancel ? ["cancel"] : [];
        }
        if (update.sessionUpdate !== "state_update") return [];
        const stopReason =
          "stopReason" in update && update.stopReason ? ` ${update.stopReason}` : "";
        const { background } = update as { background?: v2.BackgroundWork[] | null };
        const items = (background ?? []).map((item) =>
          "terminalId" in item
            ? String(item.terminalId)
            : "toolCallId" in item
              ? String(item.toolCallId)
              : String(item.type),
        );
        return [`${update.state}${stopReason} [${items.join(",")}]`];
      });

    /** Prompts once, and runs `during` once the trace holds `until`. */
    async function promptUntil(
      until: string,
      during: (
        agent: v2.ClientContext,
        sessionId: string,
        client: ReturnType<typeof v2Client>,
      ) => Promise<unknown> = async () => {},
    ) {
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
        await vi.waitFor(() => expect(backgroundTrace(client)).toContain(until));
        await during(agent, sessionId, client);
      });
      return client;
    }

    it("lists the terminal from the Bash result until the command's task ends, and lets the client cancel it meanwhile", async () => {
      scriptTurns(async function* (options) {
        yield level(options, [{}]);
        yield taskStarted(options);
        yield bashUse(options);
        yield backgrounded(options);
        yield result(options);
        yield idleState(options);
        yield* taskEnded(options);
        yield level(options, []);
        yield assistantText(options, "The tests failed.", "msg_followup");
        yield result(options, { origin: { kind: "task-notification" } });
        yield idleState(options);
      });
      const client = await promptUntil("idle end_turn []");

      // The terminal can be cancelled before a list names it, and no longer
      // once it exits, before the list drops it. A repeated state has no stop
      // reason.
      expect(backgroundTrace(client)).toEqual([
        "running []",
        "cancel",
        "running [toolu_bg]",
        "idle end_turn [toolu_bg]",
        "exit, no cancel",
        "idle []",
        "running []",
        "idle end_turn []",
      ]);
    });

    it("ends the terminal before the list drops it when Claude Code reports no end for its task", async () => {
      scriptTurns(async function* (options) {
        yield level(options, [{}]);
        yield taskStarted(options);
        yield bashUse(options);
        yield backgrounded(options);
        yield result(options);
        yield idleState(options);
        yield level(options, []);
      });
      const client = await promptUntil("idle []");

      expect(backgroundTrace(client).slice(-3)).toEqual([
        "idle end_turn [toolu_bg]",
        "exit, no cancel",
        "idle []",
      ]);
    });

    it("reads the command's output file into its terminal, and the rest before its exit", async () => {
      await writeFile(outputFile, "compiling\n");
      const ended = Promise.withResolvers<void>();
      scriptTurns(async function* (options) {
        yield level(options, [{}]);
        yield taskStarted(options);
        yield bashUse(options);
        yield backgrounded(options, outputFile);
        yield result(options);
        yield idleState(options);
        await ended.promise;
        yield* taskEnded(options);
        yield level(options, []);
      });
      const client = await promptUntil(
        "idle end_turn [toolu_bg]",
        async (agent, sessionId, client) => {
          const shows = (entry: string) =>
            vi.waitFor(() => expect(outputTrace(client.sessionUpdates)).toContain(entry), {
              timeout: 2000,
            });
          await shows("output compiling\r\n");
          await appendFile(outputFile, "tests passed\n");
          await shows("chunk tests passed\r\n");
          // A replay shows the placeholder again, so the whole output follows it.
          mockHistory();
          await agent.request(v2.methods.agent.session.resume, {
            sessionId,
            cwd,
            replayFrom: { type: "start" },
          });
          await shows("output compiling\r\ntests passed\r\n");
          // Claude Code writes the closing line as the command ends.
          await appendFile(outputFile, "[exited with code 3]\n");
          ended.resolve();
          await vi.waitFor(() => expect(backgroundTrace(client)).toContain("idle []"));
        },
      );

      const placeholder = expect.stringMatching(/^output Command running in background/);
      expect(outputTrace(client.sessionUpdates)).toEqual([
        placeholder,
        // The file's first text replaces the Bash result's placeholder.
        "output compiling\r\n",
        "chunk tests passed\r\n",
        placeholder,
        "output compiling\r\ntests passed\r\n",
        "chunk [exited with code 3]\r\n",
        "exit undefined",
      ]);
    });

    it("ends the listed terminals when the query ends, as its background tasks end with it", async () => {
      scriptTurns(async function* (options) {
        yield level(options, [{}]);
        yield taskStarted(options);
        yield bashUse(options);
        yield backgrounded(options);
        yield result(options);
        yield idleState(options);
        throw new Error("The Claude Code process exited");
      });
      const client = await promptUntil("idle []");

      expect(backgroundTrace(client).slice(-3)).toEqual([
        "idle end_turn [toolu_bg]",
        "exit, no cancel",
        "idle []",
      ]);
    });

    it("reports no list when the session's interrupt would stop background tasks", async () => {
      scriptTurns(async function* (options) {
        yield level(options, [{}]);
        yield taskStarted(options);
        yield bashUse(options);
        yield backgrounded(options);
        yield result(options);
        yield idleState(options);
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        // Without the declaration, Claude Code's interrupt kills background
        // tasks, so session/cancel could not leave listed work running.
        const { sessionId } = await agent.request(v2.methods.agent.session.new, {
          cwd,
          _meta: { claudeCode: { options: { perTaskStopAffordance: false } } },
        });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
        await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
        await expect(
          agent.request(v2.methods.agent.terminal.cancel, { sessionId, terminalId: "toolu_bg" }),
        ).rejects.toMatchObject({ code: -32602 });
      });

      expect(sdk.queryOptions.at(-1)?.perTaskStopAffordance).toBe(false);
      expect(client.updates("state_update").filter((update) => "background" in update)).toEqual([]);
      expect(backgroundTrace(client)).not.toContain("cancel");
    });

    it("leaves out a task that Claude Code marks ambient", async () => {
      scriptTurns(async function* (options) {
        yield level(options, [{ ambient: true }]);
        yield taskStarted(options);
        yield bashUse(options);
        yield backgrounded(options);
        yield result(options);
        yield idleState(options);
      });
      const client = await promptUntil("idle end_turn []");

      expect(backgroundTrace(client)).toEqual(["running []", "idle end_turn []"]);
    });

    it("stops the command's task on terminal/cancel, and rejects a terminal that is not listed", async () => {
      const stopped = Promise.withResolvers<string>();
      sdk.stopTask = async (taskId) => stopped.resolve(taskId);
      scriptTurns(async function* (options) {
        yield level(options, [{}]);
        yield taskStarted(options);
        yield bashUse(options);
        yield backgrounded(options);
        yield result(options);
        yield idleState(options);
        await stopped.promise;
        yield taskEvent(options, "task_notification", {
          tool_use_id: "toolu_bg",
          status: "stopped",
          output_file: "/tmp/tasks/bg1.output",
          summary: "Stopped",
        });
        yield level(options, []);
      });
      let rejected: unknown;
      const client = await promptUntil(
        "idle end_turn [toolu_bg]",
        async (agent, sessionId, client) => {
          await expect(
            agent.request(v2.methods.agent.terminal.cancel, { sessionId, terminalId: "toolu_bg" }),
          ).resolves.toEqual({});
          expect(await stopped.promise).toBe("bg1");
          await vi.waitFor(() => expect(backgroundTrace(client)).toContain("idle []"));
          rejected = await agent
            .request(v2.methods.agent.terminal.cancel, { sessionId, terminalId: "toolu_bg" })
            .catch((error: unknown) => error);
        },
      );

      // The response does not wait for the command to stop: its exit follows.
      expect(backgroundTrace(client).slice(-2)).toEqual(["exit, no cancel", "idle []"]);
      expect(rejected).toMatchObject({ code: -32602 });
    });

    describe("a task that a tool call started", () => {
      // Claude Code marks every live-update watcher ambient, a requested
      // Monitor's task included.
      const monitor: {
        task_id: string;
        task_type: string;
        description: string;
        ambient?: boolean;
      } = {
        task_id: "mon1",
        task_type: "local_monitor",
        description: "Watch the logs",
        ambient: true,
      };
      const workflow = { task_id: "wf1", task_type: "local_workflow", description: "Review" };
      /** A Monitor's task as the CLI reports it: the type of a shell command, not ambient. */
      const localBashMonitor = {
        task_id: "mon1",
        task_type: "local_bash",
        description: "Watch the logs",
      };
      async function* workflowStarts(
        options: Options,
        script: string,
        earlyProgress?: ReturnType<typeof taskEvent>,
      ) {
        yield toolUseMessage(options, "toolu_wf", "Workflow", { script });
        yield level(options, [workflow]);
        yield taskEvent(options, "task_started", { ...workflow, tool_use_id: "toolu_wf" });
        if (earlyProgress) yield earlyProgress;
        yield {
          ...toolResultMessage(options, "toolu_wf", { content: "Workflow launched." }),
          tool_use_result: {
            status: "async_launched",
            taskId: workflow.task_id,
            taskType: workflow.task_type,
          },
        };
      }
      /** A Monitor call whose task `mon1` runs on after the call returns. The
       *  tool starts the task, which joins the level before its
       *  `task_started`, and returns. */
      async function* monitorStarts(
        options: Options,
        task: typeof monitor = monitor,
        resultFirst = false,
      ) {
        yield toolUseMessage(options, "toolu_mon", "Monitor", { command: "tail -f app.log" });
        const result = {
          ...toolResultMessage(options, "toolu_mon", { content: "Monitor started (task mon1)." }),
          tool_use_result: { taskId: "mon1", timeoutMs: 0, persistent: true },
        };
        if (resultFirst) {
          yield result;
          yield level(options, [task]);
          yield taskEvent(options, "task_started", { ...task, tool_use_id: "toolu_mon" });
          return;
        }
        yield level(options, [task]);
        yield taskEvent(options, "task_started", { ...task, tool_use_id: "toolu_mon" });
        yield result;
      }
      const monitorEvent = (options: Options, subtype: string, fields: Record<string, unknown>) =>
        taskEvent(options, subtype, { ...fields, task_id: "mon1" });

      /** The states with their lists, and one call's statuses and capability. */
      const toolCallTrace = (client: ReturnType<typeof v2Client>, toolCallId = "toolu_mon") =>
        client.sessionUpdates.flatMap(({ update }) => {
          if (update.sessionUpdate === "tool_call_update" && update.toolCallId === toolCallId) {
            const capabilities = update.capabilities as { cancel?: unknown } | null | undefined;
            return [
              ...(update.status ? [String(update.status)] : []),
              ...(capabilities === null ? ["no cancel"] : capabilities?.cancel ? ["cancel"] : []),
            ];
          }
          if (update.sessionUpdate !== "state_update") return [];
          const stopReason =
            "stopReason" in update && update.stopReason ? ` ${update.stopReason}` : "";
          const { background } = update as { background?: v2.BackgroundWork[] | null };
          const items = (background ?? []).map((item) =>
            "toolCallId" in item ? String(item.toolCallId) : String(item.type),
          );
          return [`${update.state}${stopReason} [${items.join(",")}]`];
        });

      it("keeps the call in_progress and listed until its task ends, and paused while the task is", async () => {
        scriptTurns(async function* (options) {
          yield* monitorStarts(options);
          yield result(options);
          yield idleState(options);
          yield monitorEvent(options, "task_updated", { patch: { status: "paused" } });
          yield monitorEvent(options, "task_updated", { patch: { status: "running" } });
          yield monitorEvent(options, "task_notification", {
            tool_use_id: "toolu_mon",
            status: "completed",
            output_file: "/tmp/tasks/mon1.output",
            summary: "Done",
          });
          yield level(options, []);
        });
        const client = await promptUntil("idle end_turn [toolu_mon]");
        await vi.waitFor(() => expect(toolCallTrace(client)).toContain("idle []"));

        // The task is part of the call until the call returns, so nothing is
        // listed before. The call can be cancelled before a list names it, and
        // no longer once it ends, before the list drops it.
        expect(toolCallTrace(client)).toEqual([
          "running []",
          "pending",
          "in_progress",
          "cancel",
          "running [toolu_mon]",
          "idle end_turn [toolu_mon]",
          "paused",
          "in_progress",
          "completed",
          "no cancel",
          "idle []",
        ]);
      });

      it("keeps the call in_progress and listed when Claude Code reports the Monitor's task as local_bash, not ambient", async () => {
        // What Claude Code sends for a requested Monitor in practice: the task
        // type of a shell command and no `ambient` flag. The call, not a
        // terminal, is the task's entity, as `Monitor` is in TASK_TOOLS.
        scriptTurns(async function* (options) {
          yield* monitorStarts(options, localBashMonitor);
          yield result(options);
          yield idleState(options);
          yield monitorEvent(options, "task_notification", {
            tool_use_id: "toolu_mon",
            status: "completed",
            output_file: "/tmp/tasks/mon1.output",
            summary: "Done",
          });
          yield level(options, []);
        });
        const client = await promptUntil("idle end_turn [toolu_mon]");
        await vi.waitFor(() => expect(toolCallTrace(client)).toContain("idle []"));

        expect(toolCallTrace(client)).toEqual([
          "running []",
          "pending",
          "in_progress",
          "cancel",
          "running [toolu_mon]",
          "idle end_turn [toolu_mon]",
          "completed",
          "no cancel",
          "idle []",
        ]);
      });

      // Claude Code can name a task in `background_tasks_changed` only after
      // the tool call that started it returned. The call is the task's entity
      // either way, so it must not fall back to a `task_<taskId>` card.
      type TaskAfterResult = {
        toolCallId: string;
        taskId: string;
        starts: TurnScript;
      };
      async function* workflowStartsAfterResult(options: Options) {
        yield toolUseMessage(options, "toolu_wf", "Workflow", { script: "review" });
        yield {
          ...toolResultMessage(options, "toolu_wf", { content: "Workflow launched." }),
          tool_use_result: {
            status: "async_launched",
            taskId: workflow.task_id,
            taskType: workflow.task_type,
          },
        };
        yield level(options, [workflow]);
        yield taskEvent(options, "task_started", { ...workflow, tool_use_id: "toolu_wf" });
      }
      const taskAfterResultSpecs: Array<[string, TaskAfterResult]> = [
        [
          "Monitor",
          {
            toolCallId: "toolu_mon",
            taskId: localBashMonitor.task_id,
            starts: (options) => monitorStarts(options, localBashMonitor, true),
          },
        ],
        [
          "Workflow",
          {
            toolCallId: "toolu_wf",
            taskId: workflow.task_id,
            starts: workflowStartsAfterResult,
          },
        ],
      ];

      it.each(taskAfterResultSpecs)(
        "keeps a %s call in_progress when its task joins the live set after the result",
        async (_tool, spec) => {
          const ended = Promise.withResolvers<void>();
          scriptTurns(async function* (options) {
            yield* spec.starts(options);
            yield result(options);
            yield idleState(options);
            await ended.promise;
            yield taskEvent(options, "task_notification", {
              tool_use_id: spec.toolCallId,
              status: "completed",
              output_file: `/tmp/tasks/${spec.taskId}.output`,
              summary: "Done",
            });
            yield level(options, []);
          });
          const client = await promptUntil(
            `idle end_turn [${spec.toolCallId}]`,
            async (_agent, _sessionId, seen) => {
              ended.resolve();
              await vi.waitFor(() => expect(backgroundTrace(seen)).toContain("idle []"));
            },
          );

          expect(toolCallTrace(client, spec.toolCallId)).toEqual([
            "running []",
            "pending",
            "in_progress",
            "cancel",
            `running [${spec.toolCallId}]`,
            `idle end_turn [${spec.toolCallId}]`,
            "completed",
            "no cancel",
            "idle []",
          ]);
        },
      );

      it.each([
        ["with a task_notification", true],
        ["without a task_notification", false],
      ])(
        "stays completed when its task ends before the result names it, %s",
        async (_name, notify) => {
          scriptTurns(async function* (options) {
            yield toolUseMessage(options, "toolu_mon", "Monitor", { command: "tail -f app.log" });
            // With a notification, the task never joins a level: only `taskEnded` records its end.
            if (!notify) yield level(options, [localBashMonitor]);
            yield taskEvent(options, "task_started", {
              ...localBashMonitor,
              tool_use_id: "toolu_mon",
            });
            if (notify) {
              yield monitorEvent(options, "task_notification", {
                tool_use_id: "toolu_mon",
                status: "completed",
                output_file: "/tmp/tasks/mon1.output",
                summary: "Done",
              });
            }
            if (!notify) yield level(options, []);
            yield {
              ...toolResultMessage(options, "toolu_mon", {
                content: "Monitor started (task mon1).",
              }),
              tool_use_result: { taskId: "mon1", timeoutMs: 0, persistent: true },
            };
            yield result(options);
            yield idleState(options);
          });
          const client = await promptUntil("idle end_turn []");

          expect(toolCallTrace(client, "toolu_mon")).toEqual([
            "running []",
            "pending",
            "completed",
            "idle end_turn []",
          ]);
          expect(backgroundTrace(client).join(" ")).not.toContain("task_mon1");
        },
      );

      it.each([
        ["with task_type at task_started", "local_bash"],
        ["without task_type at task_started", undefined],
      ])(
        "ends a PowerShell call with a local_bash task completed, %s",
        async (_name, startedType) => {
          scriptTurns(async function* (options) {
            yield toolUseMessage(options, "toolu_ps", "PowerShell", { command: "Start-Job" });
            yield taskEvent(options, "task_started", {
              task_id: "ps1",
              ...(startedType ? { task_type: startedType } : {}),
              description: "PowerShell job",
              tool_use_id: "toolu_ps",
            });
            yield {
              ...toolResultMessage(options, "toolu_ps", { content: "job started" }),
              tool_use_result: { taskId: "ps1" },
            };
            yield level(options, [
              { task_id: "ps1", task_type: "local_bash", description: "PowerShell job" },
            ]);
            yield result(options);
            yield idleState(options);
          });
          const client = await promptUntil("idle end_turn []");

          expect(toolCallTrace(client, "toolu_ps")).toEqual(
            startedType
              ? ["running []", "pending", "completed", "idle end_turn []"]
              : ["running []", "pending", "in_progress", "completed", "idle end_turn []"],
          );
          expect(backgroundTrace(client).join(" ")).not.toContain("task_ps1");
        },
      );

      it("keeps a paused call paused when the task paused before the level named it", async () => {
        scriptTurns(async function* (options) {
          yield toolUseMessage(options, "toolu_wf", "Workflow", { script: "review" });
          yield {
            ...toolResultMessage(options, "toolu_wf", { content: "Workflow launched." }),
            tool_use_result: {
              status: "async_launched",
              taskId: workflow.task_id,
              taskType: workflow.task_type,
            },
          };
          yield taskEvent(options, "task_started", { ...workflow, tool_use_id: "toolu_wf" });
          yield taskEvent(options, "task_updated", {
            task_id: workflow.task_id,
            patch: { status: "paused" },
          });
          yield level(options, [workflow]);
          yield result(options);
          yield idleState(options);
        });
        const client = await promptUntil("idle end_turn [toolu_wf]");

        expect(toolCallTrace(client, "toolu_wf")).toEqual([
          "running []",
          "pending",
          "in_progress",
          "paused",
          "cancel",
          "running [toolu_wf]",
          "idle end_turn [toolu_wf]",
        ]);
      });

      it("stops the task on tool_call/cancel, and reports the call cancelled", async () => {
        const stopped = Promise.withResolvers<string>();
        sdk.stopTask = async (taskId) => stopped.resolve(taskId);
        scriptTurns(async function* (options) {
          yield* monitorStarts(options);
          yield result(options);
          yield idleState(options);
          await stopped.promise;
          // Claude Code reports a stopped task as killed first.
          yield monitorEvent(options, "task_updated", { patch: { status: "killed" } });
          yield monitorEvent(options, "task_notification", {
            tool_use_id: "toolu_mon",
            status: "stopped",
            output_file: "/tmp/tasks/mon1.output",
            summary: "Stopped",
          });
          yield level(options, []);
        });
        let rejected: unknown;
        const client = await promptUntil(
          "idle end_turn [toolu_mon]",
          async (agent, sessionId, client) => {
            await expect(
              agent.request(v2.methods.agent.toolCall.cancel, {
                sessionId,
                toolCallId: "toolu_mon",
              }),
            ).resolves.toEqual({});
            expect(await stopped.promise).toBe("mon1");
            await vi.waitFor(() => expect(toolCallTrace(client)).toContain("idle []"));
            rejected = await agent
              .request(v2.methods.agent.toolCall.cancel, { sessionId, toolCallId: "toolu_mon" })
              .catch((error: unknown) => error);
          },
        );

        expect(toolCallTrace(client).slice(-3)).toEqual(["cancelled", "no cancel", "idle []"]);
        expect(rejected).toMatchObject({ code: -32602 });
      });

      it("cancels the call when the query ends, as its task ends with it", async () => {
        scriptTurns(async function* (options) {
          yield* monitorStarts(options);
          yield result(options);
          yield idleState(options);
          throw new Error("The Claude Code process exited");
        });
        const client = await promptUntil("idle []");

        expect(toolCallTrace(client).slice(-4)).toEqual([
          "idle end_turn [toolu_mon]",
          "cancelled",
          "no cancel",
          "idle []",
        ]);
      });

      it("leaves a listed Workflow running on session/cancel", async () => {
        const interrupted = Promise.withResolvers<void>();
        sdk.interrupt = async () => interrupted.resolve();
        const stopTask = vi.fn(async () => {});
        sdk.stopTask = stopTask;
        scriptTurns(async function* (options) {
          yield* workflowStarts(options, "review");
          await interrupted.promise;
          yield result(options, ABORTED_TOOLS);
          yield idleState(options);
        });
        const client = await promptUntil("running [toolu_wf]", async (agent, sessionId, client) => {
          await agent.notify(v2.methods.agent.session.cancel, { sessionId });
          await vi.waitFor(() =>
            expect(backgroundTrace(client)).toContain("idle cancelled [toolu_wf]"),
          );
        });

        expect(stopTask).not.toHaveBeenCalled();
        expect(
          client
            .updates("tool_call_update")
            .filter((update) => update.toolCallId === "toolu_wf" && update.status)
            .map((update) => update.status),
        ).toEqual(["pending", "in_progress"]);
      });

      it("updates a workflow card from SDK progress before launch and while idle, and keeps it on resume", async () => {
        const finish = Promise.withResolvers<void>();
        const progress = (options: Options, fields: Record<string, unknown> = {}) =>
          taskEvent(options, "task_progress", {
            task_id: "wf1",
            tool_use_id: "toolu_wf",
            description: "Probe: probe",
            summary: "Run a probe",
            last_tool_name: "probe",
            usage: { total_tokens: 0, tool_uses: 0, duration_ms: 29 },
            ...fields,
          });
        scriptTurns(async function* (options) {
          yield progress(options, { task_id: "unknown" });
          yield toolUseMessage(options, "toolu_wf", "Workflow", { script: "probe" });
          yield level(options, [workflow]);
          yield taskEvent(options, "task_started", { ...workflow, tool_use_id: "toolu_wf" });
          // Observed on CLI 2.1.319: workflow progress can precede the launch
          // result. last_tool_name is the active agent's label, not a tool.
          yield progress(options);
          yield {
            ...toolResultMessage(options, "toolu_wf", { content: "Workflow launched." }),
            tool_use_result: {
              status: "async_launched",
              taskId: "wf1",
              taskType: "local_workflow",
            },
          };
          yield result(options);
          yield idleState(options);
          yield taskEvent(options, "task_updated", { task_id: "wf1", patch: { status: "paused" } });
          yield progress(options, {
            summary: undefined,
            last_tool_name: undefined,
            usage: { total_tokens: 4003, tool_uses: 2, duration_ms: 1494 },
          });
          yield level(options, [workflow]);
          yield progress(options, {
            usage: { total_tokens: 4003, tool_uses: 2, duration_ms: 1494 },
          });
          await finish.promise;
          yield taskEvent(options, "task_updated", {
            task_id: "wf1",
            patch: { status: "completed" },
          });
          yield progress(options, { description: "Late progress" });
          yield level(options, []);
        });
        const body = (tokens: string, tools: number, seconds: number) => [
          {
            type: "content",
            content: {
              type: "text",
              text: `Run a probe\n\nLast activity: probe\n\n${tokens} tokens · ${tools} tool calls · ${seconds}s`,
            },
          },
        ];
        let resumed: v2.SessionUpdate[] = [];
        let live: v2.SessionUpdate[] = [];
        const client = await promptUntil(
          "idle end_turn [toolu_wf]",
          async (agent, sessionId, client) => {
            await vi.waitFor(() =>
              expect(client.updates("tool_call_update")).toContainEqual(
                expect.objectContaining({ content: body("4,003", 2, 1) }),
              ),
            );
            live = client.updates("tool_call_update");
            const before = client.sessionUpdates.length;
            await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
            resumed = client.sessionUpdates.slice(before).map(({ update }) => update);
            finish.resolve();
            await vi.waitFor(() => expect(backgroundTrace(client)).toContain("idle []"));
          },
        );

        expect(
          live.filter(
            (update) =>
              update.sessionUpdate === "tool_call_update" &&
              update.title === "Workflow: Probe: probe",
          ),
        ).toEqual([
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "toolu_wf",
            title: "Workflow: Probe: probe",
            content: body("0", 0, 0),
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "toolu_wf",
            title: "Workflow: Probe: probe",
            content: body("4,003", 2, 1),
          },
        ]);
        expect(resumed[0]).toMatchObject({
          toolCallId: "toolu_wf",
          title: "Workflow: Probe: probe",
          content: body("4,003", 2, 1),
          status: "paused",
        });
        expect(
          client
            .updates("tool_call_update")
            .flatMap((update) => (update.status ? [update.status] : [])),
        ).toEqual(["pending", "in_progress", "paused", "paused", "completed"]);
        const calls = client.updates("tool_call_update");
        const completed = calls.findIndex((update) => update.status === "completed");
        expect(
          calls.slice(completed + 1).filter((update) => update.title || update.content),
        ).toEqual([]);
      });

      function linkedWorkflowCard(updates: v2.UpdateSessionNotification[]) {
        return updates.findIndex(
          ({ update }) =>
            update.sessionUpdate === "tool_call_update" &&
            update.toolCallId === "toolu_wf" &&
            Array.isArray(update.content) &&
            update.content.some((item) => item.type === "session"),
        );
      }

      it("lists a workflow's phases and agents on its card, and keeps them when a report has none", async () => {
        // As CLI 2.1.319 sends it, trimmed of the fields the card ignores.
        const snapshot = [
          { type: "workflow_phase", index: 1, title: "Count" },
          { type: "workflow_phase", index: 2, title: "Sum" },
          {
            type: "workflow_agent",
            index: 1,
            label: "two",
            phaseIndex: 1,
            phaseTitle: "Count",
            agentId: "af3724ea06eadb5dd",
            model: "claude-haiku-5-5",
            state: "done",
            attempt: 1,
            promptPreview: "Reply with only the number 2.",
            tokens: 14629,
            toolCalls: 0,
            durationMs: 1329,
            resultPreview: "2",
          },
          {
            type: "workflow_agent",
            index: 2,
            label: "three",
            phaseIndex: 1,
            phaseTitle: "Count",
            model: "claude-haiku-5-5",
            state: "start",
            lastToolName: "Bash",
            lastToolSummary: "echo 3",
          },
        ];
        const progress = (options: Options, fields: Record<string, unknown>) =>
          taskEvent(options, "task_progress", {
            task_id: "wf1",
            tool_use_id: "toolu_wf",
            description: "Count: three",
            ...fields,
          });
        scriptTurns(async function* (options) {
          yield* workflowStarts(
            options,
            "probe",
            progress(options, {
              usage: { total_tokens: 14629, tool_uses: 0, duration_ms: 1343 },
              workflow_progress: snapshot,
            }),
          );
          // The CLI leaves the snapshot out of some reports.
          yield progress(options, {
            usage: { total_tokens: 29282, tool_uses: 1, duration_ms: 2806 },
          });
          yield result(options);
          yield idleState(options);
        });
        const list = [
          "**Count**",
          "- two: done · 14,629 tokens · 0 tool calls · 1s",
          "- three: running · Bash: echo 3",
          "",
          "**Sum**",
          "- not started",
        ].join("\n");
        const client = await promptUntil("idle end_turn [toolu_wf]");

        // This worker's first available snapshot already records its outcome.
        const announced = client.sessionUpdates.findIndex(
          ({ update }) => update.sessionUpdate === "subagent_update",
        );
        expect(announced).toBeLessThan(linkedWorkflowCard(client.sessionUpdates));
        expect(client.updates("subagent_update")).toEqual([
          expect.objectContaining({
            sessionId: "af3724ea06eadb5dd",
            title: "two",
            state: expect.objectContaining({ state: "idle", stopReason: "end_turn" }),
          }),
        ]);
        expect(
          client
            .updates("tool_call_update")
            .flatMap((update) => (update.content ? [update.content] : []))
            .slice(-2),
        ).toEqual(
          ["14,629 tokens · 0 tool calls · 1s", "29,282 tokens · 1 tool calls · 2s"].map(
            (usage) => [
              {
                type: "content",
                content: { type: "text", text: `Count: three\n\n${usage}\n\n${list}` },
              },
              { type: "session", sessionId: "af3724ea06eadb5dd" },
            ],
          ),
        );
      });

      function rootTurnEnd(client: ReturnType<typeof v2Client>, root: string) {
        return client.sessionUpdates.find(
          ({ sessionId, update }) =>
            sessionId === root &&
            update.sessionUpdate === "state_update" &&
            "stopReason" in update &&
            update.stopReason === "end_turn",
        )?.update;
      }

      it("reads the running Workflow worker's own SDK transcript and drains the last result before idle", async () => {
        const finish = Promise.withResolvers<void>();
        const worker = {
          type: "workflow_agent",
          label: "Review",
          index: 1,
          agentId: "adeadbeef00000001",
        };
        const recordIds = Array.from({ length: 7 }, () => randomUUID());
        const modelMessage = "msg_shared";
        scriptTurns(async function* (options) {
          const root = options.sessionId!;
          const pieces = [
            {
              role: "user",
              content: "Read logs<system-reminder>private-reminder</system-reminder>",
            },
            {
              role: "assistant",
              id: modelMessage,
              content: [
                { type: "thinking", thinking: "private-thought", signature: "private-signature" },
                { type: "text", text: "Looking now." },
              ],
            },
            {
              role: "assistant",
              id: modelMessage,
              content: [
                {
                  type: "tool_use",
                  id: "toolu_child",
                  name: "Bash",
                  input: { command: "echo checked" },
                },
              ],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "toolu_child", content: "checked" }],
            },
            {
              role: "assistant",
              id: "msg_submit",
              content: [
                {
                  type: "tool_use",
                  id: "toolu_submit",
                  name: "StructuredOutput",
                  input: { checked: true },
                },
              ],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "toolu_submit", content: "Accepted." }],
            },
            {
              role: "assistant",
              id: "msg_done",
              content: [{ type: "text", text: "Finished checking." }],
            },
          ].map((message, i) =>
            transcriptRecord(root, recordIds[i], recordIds[i - 1] ?? null, message, {
              agentId: worker.agentId,
              isSidechain: true,
            }),
          );
          const file = await writeSubagentHistory(
            root,
            [transcriptRecord(root, randomUUID(), null, { role: "user", content: "hi" })],
            worker.agentId,
            {},
            pieces.slice(0, 3),
            "wf_test",
          );
          yield* workflowStarts(options, "review");
          const progress = (state: string) =>
            taskEvent(options, "task_progress", {
              task_id: "wf1",
              tool_use_id: "toolu_wf",
              description: "Review",
              workflow_progress: [{ ...worker, state }],
            });
          yield progress("start");
          yield result(options);
          yield idleState(options);
          await finish.promise;
          await appendFile(
            file,
            pieces
              .slice(3)
              .map((piece) => JSON.stringify(piece) + "\n")
              .join(""),
          );
          yield progress("done");
          yield progress("done");
          yield level(options, []);
        });
        const client = await promptUntil("running []", async (_agent, root, client) => {
          try {
            await vi.waitFor(() => {
              const updates = client.sessionUpdates
                .filter((item) => item.sessionId === worker.agentId)
                .map((item) => item.update);
              expect(updates).toContainEqual(
                expect.objectContaining({
                  sessionUpdate: "terminal_update",
                  terminalId: "toolu_child",
                  command: "echo checked",
                }),
              );
              expect(rootTurnEnd(client, root)).toBeDefined();
            });
          } finally {
            finish.resolve();
          }
          await vi.waitFor(() =>
            expect(client.sessionUpdates).toContainEqual(
              expect.objectContaining({
                sessionId: worker.agentId,
                update: expect.objectContaining({ sessionUpdate: "state_update", state: "idle" }),
              }),
            ),
          );
        });
        const updates = client.sessionUpdates
          .filter(({ sessionId }) => sessionId === worker.agentId)
          .map(({ update }) => update);
        const trace = updates.flatMap((u) => {
          const content = ("content" in u ? u.content : undefined) as
            { type?: string; text?: string } | undefined;
          if (
            (u.sessionUpdate === "user_message_chunk" ||
              u.sessionUpdate === "agent_message_chunk") &&
            content?.type === "text"
          )
            return [u.messageId + " " + content.text];
          if (
            u.sessionUpdate === "tool_call_update" &&
            u.toolCallId === "toolu_child" &&
            u.status === "completed"
          )
            return ["tool completed"];
          if (u.sessionUpdate === "state_update" && u.state === "idle") return ["idle"];
          return [];
        });
        expect(trace).toEqual([
          recordIds[0] + " Read logs",
          recordIds[1] + " Looking now.",
          "tool completed",
          recordIds[6] + " Finished checking.",
          "idle",
        ]);
        expect(updates).toContainEqual(
          expect.objectContaining({
            sessionUpdate: "terminal_update",
            terminalId: "toolu_child",
            output: expect.objectContaining({ data: Buffer.from("checked").toString("base64") }),
          }),
        );
        expect(updates).toContainEqual(
          expect.objectContaining({
            sessionUpdate: "tool_call_update",
            toolCallId: "toolu_submit",
            status: "completed",
            content: expect.arrayContaining([
              expect.objectContaining({
                type: "content",
                content: { type: "text", text: expect.stringContaining('"checked": true') },
              }),
            ]),
          }),
        );
        expect(JSON.stringify(updates)).not.toContain("private-");
        expect(
          client.sessionUpdates
            .filter(({ sessionId }) => sessionId !== worker.agentId)
            .some(({ update }) => JSON.stringify(update).includes("toolu_child")),
        ).toBe(false);
      });

      it("reports each identified Workflow worker while the root is idle, through its own outcome", async () => {
        const finish = Promise.withResolvers<void>();
        const stopTask = vi.fn(async () => {});
        sdk.stopTask = stopTask;
        const read = { type: "workflow_agent", index: 1, label: "Read", phaseIndex: 1, attempt: 1 };
        const first = { ...read, agentId: "a1", state: "start" };
        const second = { ...read, index: 2, agentId: "a2", state: "start" };
        const progress = (options: Options, fields: Record<string, unknown>) =>
          taskEvent(options, "task_progress", {
            task_id: workflow.task_id,
            tool_use_id: "toolu_wf",
            description: "Read",
            ...fields,
          });
        scriptTurns(async function* (options) {
          yield* workflowStarts(options, "review");
          yield progress(options, {
            workflow_progress: [first, second, { ...read, index: 3, state: "start" }],
          });
          yield progress(options, {
            usage: { total_tokens: 14000, tool_uses: 2, duration_ms: 600 },
          });
          yield result(options);
          yield idleState(options);
          await finish.promise;
          yield progress(options, {
            workflow_progress: [
              { ...first, state: "error", error: "Model unavailable" },
              { ...second, state: "done" },
            ],
          });
          yield taskEvent(options, "task_updated", {
            task_id: "wf1",
            patch: { status: "completed" },
          });
          yield level(options, []);
        });

        await promptUntil("running []", async (agent, root, client) => {
          const rootUpdates = () =>
            client.sessionUpdates.filter(({ sessionId }) => sessionId === root);
          try {
            await vi.waitFor(() =>
              expect(rootTurnEnd(client, root)).toMatchObject({
                background: expect.arrayContaining([
                  { type: "tool_call", toolCallId: "toolu_wf" },
                  { type: "subagent", sessionId: "a1" },
                  { type: "subagent", sessionId: "a2" },
                ]),
              }),
            );
            const start = client.sessionUpdates.length;
            await agent.request(v2.methods.agent.session.resume, { sessionId: root, cwd });
            const resumed = client.sessionUpdates.slice(start);
            const listed = resumed.findIndex(
              ({ sessionId, update }) =>
                sessionId === root && update.sessionUpdate === "state_update",
            );
            const linked = linkedWorkflowCard(resumed);
            expect(linked).toBeGreaterThanOrEqual(0);
            expect(resumed[linked].update).toMatchObject({
              content: [
                expect.objectContaining({ type: "content" }),
                { type: "session", sessionId: first.agentId },
                { type: "session", sessionId: second.agentId },
              ],
            });
            for (const child of [first, second]) {
              const announce = resumed.findIndex(
                ({ sessionId, update }) =>
                  sessionId === root &&
                  update.sessionUpdate === "subagent_update" &&
                  update.sessionId === child.agentId,
              );
              expect(announce).toBeGreaterThanOrEqual(0);
              expect(announce).toBeLessThan(listed);
              expect(announce).toBeLessThan(linked);
              expect(resumed[announce].update).toMatchObject({
                title: child.label,
                state: { state: "running" },
              });
            }
            await agent.notify(v2.methods.agent.session.cancel, { sessionId: first.agentId });
          } finally {
            finish.resolve();
          }
          await vi.waitFor(() =>
            expect(
              rootUpdates().findLast(({ update }) => update.sessionUpdate === "state_update")
                ?.update,
            ).toMatchObject({
              sessionUpdate: "state_update",
              state: "idle",
              background: [],
            }),
          );
          expect(stopTask).not.toHaveBeenCalled();
          const announcements = client.updates("subagent_update");
          expect(new Set(announcements.map((u) => u.sessionId))).toEqual(new Set(["a1", "a2"]));
          expect(announcements.every((u) => !u.capabilities?.cancel)).toBe(true);
          for (const [id, outcome] of [
            ["a1", { state: "idle", stopReason: "error", error: { message: "Model unavailable" } }],
            ["a2", { state: "idle", stopReason: "end_turn" }],
          ] as const) {
            expect(announcements.filter((u) => u.sessionId === id).at(-1)).toMatchObject({
              state: outcome,
            });
            expect(
              client.sessionUpdates
                .filter(
                  ({ sessionId, update }) =>
                    sessionId === id && update.sessionUpdate === "state_update",
                )
                .at(-1)?.update,
            ).toMatchObject(outcome);
          }
        });
      });

      it("tracks a retry by its new worker id and accepts final outcomes after the Workflow leaves the list", async () => {
        const slot = { type: "workflow_agent", index: 1, label: "Read", phaseIndex: 1 };
        const first = { ...slot, attempt: 1, agentId: "reader-one", state: "progress" };
        const retry = { ...slot, attempt: 2, agentId: "reader-two", state: "progress" };
        const verifier = { ...slot, index: 2, agentId: "verifier", label: "Verify", state: "done" };
        scriptTurns(async function* (options) {
          yield* workflowStarts(options, "review");
          for (const worker of [first, retry]) {
            yield taskEvent(options, "task_progress", {
              task_id: "wf1",
              tool_use_id: "toolu_wf",
              description: "Read",
              workflow_progress: [worker],
            });
          }
          yield result(options);
          yield idleState(options);
          yield level(options, []);
          yield taskEvent(options, "task_notification", {
            task_id: "wf1",
            tool_use_id: "toolu_wf",
            status: "completed",
            output_file: "/tmp/tasks/wf1.output",
            summary: "Done",
            workflow_progress: [{ ...retry, state: "done" }, verifier],
          });
        });

        await promptUntil("running []", async (_, root, client) => {
          const states = (id: string) =>
            client
              .updates("subagent_update")
              .filter((u) => u.sessionId === id)
              .map((u) => u.state?.state);
          await vi.waitFor(() => expect(states(verifier.agentId)).toEqual(["idle"]));
          expect(states(first.agentId)).toEqual(["running", "unknown"]);
          expect(states(retry.agentId)).toEqual(["running", "unknown", "idle"]);
          const lastCard = client
            .updates("tool_call_update")
            .findLast((u) => u.toolCallId === "toolu_wf" && Array.isArray(u.content));
          expect(lastCard?.content).toMatchObject([
            { type: "content" },
            ...[first, retry, verifier].map(({ agentId }) => ({
              type: "session",
              sessionId: agentId,
            })),
          ]);
          expect(rootTurnEnd(client, root)).toMatchObject({
            background: [
              { type: "tool_call", toolCallId: "toolu_wf" },
              { type: "subagent", sessionId: retry.agentId },
            ],
          });
        });
      });

      it("reannounces a nested Workflow's workers on resume while its final notification is pending", async () => {
        const notify = Promise.withResolvers<void>();
        const nested = { ...workflow, parent_task_id: "coordinator" };
        const worker = {
          type: "workflow_agent",
          index: 1,
          label: "Read",
          agentId: "reader",
          state: "start",
        };
        scriptTurns(async function* (options) {
          yield taskEvent(options, "task_started", {
            task_id: "coordinator",
            task_type: "local_agent",
            description: "Coordinator",
          });
          yield level(options, [nested]);
          yield taskEvent(options, "task_started", nested);
          yield taskEvent(options, "task_progress", {
            task_id: "wf1",
            description: "Review",
            workflow_progress: [worker],
          });
          yield taskEvent(options, "task_updated", {
            task_id: "coordinator",
            patch: { status: "completed" },
          });
          yield level(options, []);
          yield result(options);
          yield idleState(options);
          await notify.promise;
          yield taskEvent(options, "task_notification", {
            task_id: "wf1",
            status: "completed",
            output_file: "/tmp/tasks/wf1.output",
            summary: "Done",
            workflow_progress: [{ ...worker, state: "done" }],
          });
        });

        await promptUntil("idle end_turn []", async (agent, root, client) => {
          await vi.waitFor(() =>
            expect(rootTurnEnd(client, root)).toMatchObject({ background: [] }),
          );
          const start = client.sessionUpdates.length;
          try {
            await agent.request(v2.methods.agent.session.resume, { sessionId: root, cwd });
            const announced = client.sessionUpdates
              .slice(start)
              .flatMap(({ sessionId, update }) =>
                update.sessionUpdate === "subagent_update" ? [[sessionId, update.sessionId]] : [],
              );
            const owner = announced.findIndex(
              ([parent, id]) => parent === root && id === "coordinator",
            );
            expect(owner).toBeGreaterThanOrEqual(0);
            expect(
              announced.findIndex(([parent, id]) => parent === "coordinator" && id === "reader"),
            ).toBeGreaterThan(owner);
          } finally {
            notify.resolve();
          }
          await vi.waitFor(() =>
            expect(client.sessionUpdates.slice(start)).toContainEqual(
              expect.objectContaining({
                sessionId: "coordinator",
                update: expect.objectContaining({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "task_wf1",
                  content: expect.arrayContaining([{ type: "session", sessionId: "reader" }]),
                }),
              }),
            ),
          );
        });
      });

      it("sends each listed call's current state before the state snapshot of session/resume", async () => {
        scriptTurns(async function* (options) {
          yield* monitorStarts(options);
          yield result(options);
          yield idleState(options);
          yield monitorEvent(options, "task_updated", { patch: { status: "paused" } });
        });
        let resumed: v2.SessionUpdate[] = [];
        await promptUntil("idle end_turn [toolu_mon]", async (agent, sessionId, client) => {
          await vi.waitFor(() => expect(toolCallTrace(client)).toContain("paused"));
          const before = client.sessionUpdates.length;
          await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
          resumed = client.sessionUpdates.slice(before).map(({ update }) => update);
        });

        // The call as its tool use shows it, with its status now, then its
        // capability.
        expect(resumed).toEqual([
          expect.objectContaining({
            sessionUpdate: "tool_call_update",
            toolCallId: "toolu_mon",
            name: "Monitor",
            status: "paused",
            rawInput: { command: "tail -f app.log" },
          }),
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "toolu_mon",
            capabilities: { cancel: {} },
          },
          {
            sessionUpdate: "state_update",
            state: "idle",
            background: [{ type: "tool_call", toolCallId: "toolu_mon" }],
          },
        ]);
      });

      /** The adapter's own call for the task `mcp1`, which an MCP call started
       *  but which started only after that call returned with its final status. */
      async function* lateTaskStarts(options: Options) {
        yield toolUseMessage(options, "toolu_mcp", "mcp__ci__watch", { job: "build" });
        yield toolResultMessage(options, "toolu_mcp", { content: "Watching the build." });
        const task = { task_id: "mcp1", task_type: "mcp_task", description: "Watch the build" };
        yield level(options, [task]);
        yield taskEvent(options, "task_started", { ...task, tool_use_id: "toolu_mcp" });
        yield result(options);
        yield idleState(options);
      }

      it("starts a tool call for a task whose call returned before the task started, and lists it", async () => {
        scriptTurns(lateTaskStarts);
        const client = await promptUntil("idle end_turn [task_mcp1]");

        const updates = client.sessionUpdates.map(({ update }) => update);
        const started = updates.findIndex(
          (update) =>
            update.sessionUpdate === "tool_call_update" && update.toolCallId === "task_mcp1",
        );
        const listed = updates.findIndex(
          (update) =>
            update.sessionUpdate === "state_update" &&
            JSON.stringify(update).includes('"task_mcp1"'),
        );
        expect(updates[started]).toMatchObject({
          title: "Watch the build",
          kind: "other",
          status: "in_progress",
        });
        expect(started).toBeLessThan(listed);
        // The call that started the task keeps its final status.
        expect(
          updates
            .filter(
              (update) =>
                update.sessionUpdate === "tool_call_update" &&
                update.toolCallId === "toolu_mcp" &&
                update.status !== undefined,
            )
            .map((update) => (update as { status?: unknown }).status)
            .at(-1),
        ).toBe("completed");
      });

      it("stops such a task on tool_call/cancel, and reports its call cancelled", async () => {
        const stopped = Promise.withResolvers<string>();
        sdk.stopTask = async (taskId) => stopped.resolve(taskId);
        scriptTurns(async function* (options) {
          yield* lateTaskStarts(options);
          await stopped.promise;
          yield taskEvent(options, "task_notification", {
            task_id: "mcp1",
            tool_use_id: "toolu_mcp",
            status: "stopped",
            summary: "Stopped",
          });
          yield level(options, []);
        });
        const client = await promptUntil(
          "idle end_turn [task_mcp1]",
          async (agent, sessionId, client) => {
            await expect(
              agent.request(v2.methods.agent.toolCall.cancel, {
                sessionId,
                toolCallId: "task_mcp1",
              }),
            ).resolves.toEqual({});
            expect(await stopped.promise).toBe("mcp1");
            await vi.waitFor(() => expect(backgroundTrace(client)).toContain("idle []"));
          },
        );

        const statuses = client.sessionUpdates.flatMap(({ update }) =>
          update.sessionUpdate === "tool_call_update" &&
          update.toolCallId === "task_mcp1" &&
          update.status
            ? [String(update.status)]
            : [],
        );
        expect(statuses).toEqual(["in_progress", "cancelled"]);
      });

      it("sends such a task's call before the state snapshot of session/resume", async () => {
        scriptTurns(lateTaskStarts);
        let resumed: v2.SessionUpdate[] = [];
        await promptUntil("idle end_turn [task_mcp1]", async (agent, sessionId, client) => {
          const before = client.sessionUpdates.length;
          await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
          resumed = client.sessionUpdates.slice(before).map(({ update }) => update);
        });

        expect(resumed).toEqual([
          expect.objectContaining({
            sessionUpdate: "tool_call_update",
            toolCallId: "task_mcp1",
            title: "Watch the build",
            kind: "other",
            status: "in_progress",
          }),
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "task_mcp1",
            capabilities: { cancel: {} },
          },
          {
            sessionUpdate: "state_update",
            state: "idle",
            background: [{ type: "tool_call", toolCallId: "task_mcp1" }],
          },
        ]);
      });

      // No tool call started these, such as tasks that a hook started.
      it.each([
        {
          task: workflow,
          trace: ["running []", "running [task_wf1]", "idle end_turn [task_wf1]"],
          background: [{ type: "tool_call", toolCallId: "task_wf1" }],
        },
        // A watcher Claude Code started by itself is housekeeping.
        {
          task: monitor,
          trace: ["running []", "idle end_turn []"],
          background: [],
        },
      ])(
        "starts and lists a tool call for a $task.task_type task without such a call unless it is ambient",
        async ({ task, trace, background }) => {
          scriptTurns(async function* (options) {
            yield level(options, [task]);
            yield taskEvent(options, "task_started", task);
            yield result(options);
            yield idleState(options);
          });
          const client = await promptUntil(trace.at(-1)!);

          expect(backgroundTrace(client)).toEqual(trace);
          expect(client.updates("state_update").at(-1)).toMatchObject({ background });
        },
      );
    });

    it("rejects terminal/cancel with -32602 when the command ends before Claude Code stops it", async () => {
      // Without Claude Code's closing line, the terminal exits 500 ms after the command's end.
      await writeFile(outputFile, "compiling\n");
      const ended = Promise.withResolvers<void>();
      const taken = Promise.withResolvers<void>();
      scriptTurns(async function* (options) {
        yield level(options, [{}]);
        yield taskStarted(options);
        yield bashUse(options);
        yield backgrounded(options, outputFile);
        yield result(options);
        yield idleState(options);
        await ended.promise;
        yield* taskEnded(options);
        yield level(options, []);
        taken.resolve();
      });
      // The command ends while Claude Code handles the stop, which then finds
      // no task.
      sdk.stopTask = async () => {
        ended.resolve();
        await taken.promise;
        throw new Error("No task bg1");
      };
      await promptUntil("idle end_turn [toolu_bg]", async (agent, sessionId, client) => {
        await expect(
          agent.request(v2.methods.agent.terminal.cancel, { sessionId, terminalId: "toolu_bg" }),
        ).rejects.toMatchObject({ code: -32602 });
        expect(backgroundTrace(client).at(-1)).toBe("idle end_turn [toolu_bg]");
      });
    });

    it.each(["terminal", "tool_call"])(
      "preserves an idle %s when a resume changes roots, then activates roots after completion",
      async (kind) => {
        const finish = Promise.withResolvers<void>();
        const workflow = { task_id: "wf1", task_type: "local_workflow", description: "Review" };
        const item =
          kind === "terminal"
            ? { type: "terminal", terminalId: "toolu_bg" }
            : { type: "tool_call", toolCallId: "task_wf1" };
        scriptTurns(async function* (options) {
          if (kind === "terminal") {
            yield level(options, [{}]);
            yield taskStarted(options);
            yield bashUse(options);
            yield backgrounded(options);
          } else {
            yield level(options, [workflow]);
            yield taskEvent(options, "task_started", workflow);
          }
          yield result(options);
          yield idleState(options);
          await finish.promise;
          if (kind === "terminal") yield* taskEnded(options);
          else
            yield taskEvent(options, "task_updated", {
              task_id: "wf1",
              patch: { status: "completed" },
            });
          yield level(options, []);
        });
        const extra = await mkdtemp(path.join(tempDir, "extra-"));
        sdk.setMcpServers = vi.fn(sdkDefaults.setMcpServers);
        sdk.close = vi.fn();
        await promptUntil(
          `idle end_turn [${kind === "terminal" ? "toolu_bg" : "task_wf1"}]`,
          async (agent, sessionId, client) => {
            const original = v2Session(sessionId);
            await expect(
              agent.request(v2.methods.agent.session.resume, {
                sessionId,
                cwd,
                additionalDirectories: [extra],
                mcpServers: [{ type: "http", name: "github", url: "https://github.dev/mcp" }],
              }),
            ).rejects.toMatchObject({ code: -32602 });
            expect(sdk.queryOptions).toHaveLength(1);
            expect(sdk.close).not.toHaveBeenCalled();
            expect(sdk.setMcpServers).not.toHaveBeenCalled();
            expect(v2Session(sessionId)).toBe(original);
            expect(original.atTurnBoundary(true)).toBe(true);
            expect(original.canReplaceRoots()).toBe(false);
            await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
            expect(client.updates("state_update").at(-1)).toMatchObject({
              state: "idle",
              background: [item],
            });
            finish.resolve();
            await vi.waitFor(() => expect(backgroundTrace(client)).toContain("idle []"));
            scriptTurns(async function* (options) {
              yield result(options);
            });
            await agent.request(v2.methods.agent.session.resume, {
              sessionId,
              cwd,
              additionalDirectories: [extra],
            });
            expect(sdk.queryOptions).toHaveLength(2);
            expect(v2Session(sessionId).additionalDirectories).toEqual([extra]);
            const before = client.updates("state_update").length;
            await agent.request(v2.methods.agent.session.prompt, {
              sessionId,
              prompt: text("follow up"),
            });
            await vi.waitFor(() =>
              expect(client.updates("state_update").slice(before).at(-1)).toMatchObject({
                state: "idle",
                stopReason: "end_turn",
              }),
            );
          },
        );
      },
    );

    it.each(["terminal", "tool_call"])(
      "retires an idle background %s when the provider is disabled",
      async (kind) => {
        scriptTurns(
          async function* (options) {
            if (kind === "terminal") {
              yield level(options, [{}]);
              yield taskStarted(options);
              yield bashUse(options);
              yield backgrounded(options);
            } else {
              yield level(options, [
                { task_id: "wf1", task_type: "local_workflow", description: "Review" },
              ]);
              yield taskEvent(options, "task_started", {
                task_id: "wf1",
                task_type: "local_workflow",
                description: "Review",
              });
            }
            yield result(options);
            yield idleState(options);
          },
          async function* (options) {
            yield result(options);
          },
        );
        sdk.close = vi.fn();
        const client = v2Client();
        await client.app.connectWith(connectRouter(), async (agent) => {
          await initializeV2(agent);
          await agent.request(v2.methods.agent.providers.set, {
            providerId: "main",
            apiType: "anthropic",
            baseUrl: "https://gateway.example.com",
          });
          const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
          await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("work") });
          await vi.waitFor(() =>
            expect(client.updates("state_update").at(-1)).toMatchObject({
              state: "idle",
              background: [expect.objectContaining({ type: kind })],
            }),
          );
          scriptTurns(async function* (options) {
            yield result(options);
          });
          await agent.request(v2.methods.agent.providers.disable, { providerId: "main" });
          expect(sdk.queryOptions).toHaveLength(2);
          expect(sdk.close).toHaveBeenCalledOnce();
          expect(sdk.queryOptions[1]).toMatchObject({ resume: sessionId });
          expect(sdk.queryOptions[1].env?.ANTHROPIC_BASE_URL).toBeUndefined();
          const before = client.updates("state_update").length;
          await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("next") });
          await vi.waitFor(() =>
            expect(client.updates("state_update").slice(before).at(-1)).toMatchObject({
              state: "idle",
              stopReason: "end_turn",
              background: [],
            }),
          );
        });
      },
    );

    it("sends each listed terminal's current state before the state snapshot of session/resume", async () => {
      scriptTurns(async function* (options) {
        yield level(options, [{}]);
        yield taskStarted(options);
        yield bashUse(options);
        yield backgrounded(options);
        yield result(options);
        yield idleState(options);
      });
      let resumed: v2.SessionUpdate[] = [];
      await promptUntil("idle end_turn [toolu_bg]", async (agent, sessionId, client) => {
        const before = client.sessionUpdates.length;
        await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
        resumed = client.sessionUpdates.slice(before).map(({ update }) => update);
      });

      expect(resumed).toEqual([
        {
          sessionUpdate: "terminal_update",
          terminalId: "toolu_bg",
          command: "make test",
          capabilities: { cancel: {} },
        },
        {
          sessionUpdate: "state_update",
          state: "idle",
          background: [{ type: "terminal", terminalId: "toolu_bg" }],
        },
      ]);
    });
  });
});

describe("ACP v2 output of a command in the foreground", () => {
  /** Claude Code's result for a command that an interrupt stopped (CLI 2.1.325, shortened). */
  const STOP_NOTICE =
    "The user doesn't want to proceed with this tool use. The tool use was rejected. " +
    "Correction to the text above: this call was stopped while running, not refused before it ran.";

  /**
   * Claude Code runs `make test` in the foreground until `done` resolves, as
   * CLI 2.1.325 reports it: the command's task starts once it has run for
   * about 3 s, and ends before its tool result, which comes once `resulted`
   * resolves too. A command that an interrupt `stopped` has Claude Code's
   * notice for the model as its result, stamped as not executed.
   */
  async function* foregroundCommand(
    options: Options,
    done: Promise<void>,
    resulted: Promise<void>,
    stopped = false,
  ) {
    yield toolUseMessage(options, "toolu_fg", "Bash", { command: "make test" });
    const task = {
      type: "system",
      task_id: "fg1",
      tool_use_id: "toolu_fg",
      session_id: options.sessionId,
    };
    yield {
      ...task,
      subtype: "task_started",
      task_type: "local_bash",
      description: "make test",
      is_backgrounded: false,
      uuid: randomUUID(),
    };
    await done;
    yield {
      ...task,
      subtype: "task_notification",
      status: stopped ? "stopped" : "completed",
      output_file: "",
      summary: "",
      uuid: randomUUID(),
    };
    await resulted;
    yield stopped
      ? {
          ...toolResultMessage(
            options,
            "toolu_fg",
            { content: STOP_NOTICE, is_error: true },
            "user-rejected",
          ),
          tool_use_result: "User rejected tool use",
        }
      : {
          ...toolResultMessage(options, "toolu_fg", { content: "line1\nline2" }),
          tool_use_result: {
            stdout: "line1\nline2",
            stderr: "",
            interrupted: false,
            isImage: false,
          },
        };
    yield result(options);
    yield idleState(options);
  }

  /** What the client was sent for the terminal: appended chunks, and outputs that replace. */
  const output = (client: ReturnType<typeof v2Client>) =>
    client.sessionUpdates.flatMap(({ update }) => {
      if (update.sessionUpdate === "terminal_output_chunk") {
        return [`chunk ${Buffer.from(String(update.data), "base64").toString()}`];
      }
      if (update.sessionUpdate !== "terminal_update" || !update.output) return [];
      return [
        `output ${Buffer.from((update.output as { data: string }).data, "base64").toString()}`,
      ];
    });

  it("sends the output as chunks while the command runs, then the result's output as the terminal's", async () => {
    let written = "line1\n";
    sdk.getTaskOutput = async () => ({
      output: written,
      total_bytes: Buffer.byteLength(written),
      truncated: false,
    });
    const done = Promise.withResolvers<void>();
    scriptTurns((options) => foregroundCommand(options, done.promise, done.promise));

    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      const prompt = agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("hi"),
      });
      await vi.waitFor(() => expect(output(client)).toEqual(["chunk line1\r\n"]), {
        timeout: 2000,
      });
      written = "line1\nline2";
      await vi.waitFor(() => expect(output(client)).toHaveLength(2), { timeout: 2000 });
      // Claude Code drops the output of a command that ended (CLI 2.1.325).
      written = "";
      done.resolve();
      await prompt;
      await vi.waitFor(() => expect(output(client)).toHaveLength(3), { timeout: 2000 });
    });

    // A v2 terminal's lines end in CR LF, as a PTY's do.
    expect(output(client)).toEqual(["chunk line1\r\n", "chunk line2", "output line1\r\nline2"]);
  });

  // The result of a command that an interrupt stopped is Claude Code's notice
  // for the model: it must not replace the output that the user was reading.
  it("keeps what the terminal showed of a stopped command, and appends Claude Code's notice", async () => {
    sdk.getTaskOutput = async () => ({ output: "line1\n", total_bytes: 6, truncated: false });
    const done = Promise.withResolvers<void>();
    scriptTurns((options) => foregroundCommand(options, done.promise, done.promise, true));

    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      const prompt = agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("hi"),
      });
      await vi.waitFor(() => expect(output(client)).toHaveLength(1), { timeout: 2000 });
      done.resolve();
      await prompt;
      await vi.waitFor(() => expect(output(client)).toHaveLength(2), { timeout: 2000 });
    });

    expect(output(client)).toEqual(["chunk line1\r\n", `chunk ${STOP_NOTICE}`]);
  });

  // A tool call that gets no result, such as one of a reply that Claude Code
  // took back, must not be read until the query ends.
  it("reads no more output once the command's task ended", async () => {
    let reads = 0;
    // The command prints nothing, so no read tells that it ended.
    sdk.getTaskOutput = async () => {
      reads++;
      return { output: "", total_bytes: 0, truncated: false };
    };
    const done = Promise.withResolvers<void>();
    const resulted = Promise.withResolvers<void>();
    scriptTurns((options) => foregroundCommand(options, done.promise, resulted.promise));

    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      const prompt = agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("hi"),
      });
      await vi.waitFor(() => expect(reads).toBeGreaterThan(0), { timeout: 2000 });
      done.resolve();
      // The task's end reaches the agent a few steps later.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const readsAtTaskEnd = reads;
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(reads).toBe(readsAtTaskEnd);
      resulted.resolve();
      await prompt;
    });
  });

  it("reads no task output for a command that Claude Code runs in the background", async () => {
    const reads: string[] = [];
    sdk.getTaskOutput = async (taskId) => {
      reads.push(taskId);
      return { output: "x", total_bytes: 1, truncated: false };
    };
    const done = Promise.withResolvers<void>();
    scriptTurns(async function* (options) {
      yield {
        type: "assistant",
        message: {
          id: "msg_bg",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            {
              type: "tool_use",
              id: "toolu_bg",
              name: "Bash",
              input: { command: "make serve", run_in_background: true },
            },
          ],
          stop_reason: "tool_use",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
        parent_tool_use_id: null,
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      yield {
        type: "system",
        subtype: "task_started",
        task_id: "bg1",
        task_type: "local_bash",
        description: "make serve",
        tool_use_id: "toolu_bg",
        is_backgrounded: true,
        uuid: randomUUID(),
        session_id: options.sessionId,
      };
      await done.promise;
      yield result(options);
      yield idleState(options);
    });

    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      const prompt = agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("hi"),
      });
      // Longer than a few polls (BACKGROUND_OUTPUT_POLL_MS).
      await new Promise((resolve) => setTimeout(resolve, 1500));
      done.resolve();
      await prompt;
    });

    expect(reads).toEqual([]);
  });
});

describe("ACP v2 session translation", () => {
  it("renames the group id of grouped select options", () => {
    expect(
      v2ConfigOptions([
        {
          id: "model",
          name: "Model",
          type: "select",
          currentValue: "sonnet",
          options: [{ group: "claude", name: "Claude", options: [{ value: "sonnet", name: "S" }] }],
        },
      ]),
    ).toEqual([
      {
        configId: "model",
        name: "Model",
        type: "select",
        currentValue: "sonnet",
        options: [{ groupId: "claude", name: "Claude", options: [{ value: "sonnet", name: "S" }] }],
      },
    ]);
  });

  it("passes systemPrompt to every v1 session lifecycle request", () => {
    const systemPrompt = {
      mode: "override",
      content: [{ type: "text" as const, text: "Be brief.", annotations: { audience: ["_bot"] } }],
    };
    // The audience holds only a role v1 does not know, so it is dropped.
    const v1SystemPrompt = {
      mode: "override",
      content: [{ type: "text", text: "Be brief.", annotations: {} }],
    };
    const cwd = "/work";
    expect(v1NewSessionRequest({ cwd, systemPrompt }).systemPrompt).toEqual(v1SystemPrompt);
    expect(v1ForkSessionRequest({ sessionId: "s", cwd, systemPrompt }).systemPrompt).toEqual(
      v1SystemPrompt,
    );
  });

  it.each([
    {
      option: {
        configId: "model",
        type: "id" as const,
        value: "sonnet",
        _meta: { source: "client" },
      },
      expected: { configId: "model", value: "sonnet", _meta: { source: "client" } },
    },
    {
      option: { configId: "fast", type: "boolean" as const, value: true },
      expected: { configId: "fast", type: "boolean", value: true },
    },
  ])(
    "applies an initial $option.type config value after the session starts",
    ({ option, expected }) => {
      expect(
        v1NewSessionRequest({ cwd: "/workspace", configOptions: [option] }).configOptions,
      ).toBeUndefined();
      const requests = initialConfigRequests("s", [option]);
      expect(requests.map(v1SetSessionConfigOptionRequest)).toEqual([
        { sessionId: "s", ...expected },
      ]);
    },
  );

  it("rejects an initial config value that the shared setup cannot express", () => {
    expect(() =>
      initialConfigRequests("s", [{ configId: "range", type: "_range", value: 3 }]),
    ).toThrow("Config option values of type _range are not supported");
  });

  it("rejects a config option value type that v1 cannot express", () => {
    expect(() =>
      v1SetSessionConfigOptionRequest({
        sessionId: "s",
        configId: "c",
        type: "_range",
        value: 3,
      }),
    ).toThrow("Config option values of type _range are not supported");
  });

  it("fails on session updates that it does not translate yet", () => {
    expect(() =>
      v2SessionUpdate({
        sessionUpdate: "subagent_state_update",
        subagentSessionId: "agent_n",
        state: "failed",
      }),
    ).toThrow("does not translate subagent_state_update session updates yet");
  });

  it("passes the subagent updates through, which v1 and v2 share", () => {
    const announcement = {
      sessionUpdate: "subagent_update" as const,
      sessionId: "agent-1",
      title: "Explore",
      description: "Look around",
      cwd: "/project/.claude/worktrees/agent-1",
      state: { state: "running" as const },
    };
    expect(v2SessionUpdate(announcement)).toEqual(announcement);
    const cleared = { sessionUpdate: "subagent_update" as const, sessionId: "agent-1", cwd: null };
    expect(v2SessionUpdate(cleared)).toEqual(cleared);
    const message = {
      sessionUpdate: "session_message" as const,
      messageId: "toolu_agent",
      senderSessionId: "root",
      recipientSessionId: "agent-1",
      content: text("Look around"),
    };
    expect(v2SessionUpdate(message)).toEqual(message);
    const chunk = {
      sessionUpdate: "session_message_chunk" as const,
      messageId: "m",
      content: text("Look")[0],
    };
    expect(v2SessionUpdate(chunk)).toEqual(chunk);
  });

  it("fails on a subagent state that the subagents RFD does not define", () => {
    expect(() =>
      v2SessionUpdate({
        sessionUpdate: "subagent_update",
        sessionId: "agent-1",
        state: { state: "_paused" },
      }),
    ).toThrow("does not translate the subagent state _paused");
    expect(() =>
      v2SessionUpdate({
        sessionUpdate: "subagent_update",
        sessionId: "agent-1",
        state: { state: "idle", stopReason: "_timeout" },
      }),
    ).toThrow("the subagent state idle with the stop reason _timeout");
  });

  it("sends compaction updates as they are, which v1 and v2 share", () => {
    const update = {
      sessionUpdate: "compaction_update" as const,
      compactionId: "c",
      status: "completed",
      summary: text("The summary."),
    };
    expect(v2SessionUpdate(update)).toEqual(update);
    const chunk = {
      sessionUpdate: "compaction_summary_chunk" as const,
      compactionId: "c",
      content: { type: "text" as const, text: "The" },
    };
    expect(v2SessionUpdate(chunk)).toEqual(chunk);
  });

  it("reports the plan of the session as one v2 plan", () => {
    const entries = [{ content: "Test", priority: "high" as const, status: "pending" as const }];
    const meta = { claudeCode: { parentToolUseId: "toolu_agent" } };
    expect(v2SessionUpdate({ sessionUpdate: "plan", entries, _meta: meta })).toEqual({
      sessionUpdate: "plan_update",
      plan: { type: "items", planId: "plan", entries },
      _meta: meta,
    });
  });

  it("reports an empty legacy plan as the removal of the session's v2 plan", () => {
    expect(v2SessionUpdate({ sessionUpdate: "plan", entries: [] })).toEqual({
      sessionUpdate: "plan_removed",
      planId: "plan",
    });
  });

  it("passes the agent's plan operations through, which have v2's shape", () => {
    const update = {
      sessionUpdate: "plan_update" as const,
      plan: { type: "markdown" as const, planId: "plan-mode", content: "# Plan" },
    };
    expect(v2SessionUpdate(update)).toEqual(update);
    const removed = { sessionUpdate: "plan_removed" as const, planId: "plan-mode" };
    expect(v2SessionUpdate(removed)).toEqual(removed);
  });

  it("reports a new tool call with an upserting tool_call_update", () => {
    expect(
      v2SessionUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "t",
        title: "Read",
        name: "Read",
        kind: "read",
        status: "pending",
        content: [{ type: "content", content: text("a.ts")[0] }],
        locations: [{ path: "/p/a.ts" }],
      }),
    ).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "t",
      title: "Read",
      name: "Read",
      kind: "read",
      status: "pending",
      content: [{ type: "content", content: text("a.ts")[0] }],
      locations: [{ path: "/p/a.ts" }],
    });
  });

  it("leaves out the null fields of a tool call update, which v2 would clear", () => {
    // In v1, null leaves a tool call field unchanged; in v2 it clears it.
    expect(
      v2SessionUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "t",
        status: "completed",
        title: null,
        name: null,
        content: null,
        locations: null,
        rawOutput: null,
        _meta: null,
      }),
    ).toEqual({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" });
    // An empty array still clears, in both.
    expect(
      v2SessionUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t", content: [] }),
    ).toEqual({ sessionUpdate: "tool_call_update", toolCallId: "t", content: [] });
  });

  it("sends the diffs that the agent built for v2 as they are", () => {
    const diff = v2DiffContent("/p/a.ts", "update", [
      { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] },
    ]);
    expect(
      v2SessionUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t", content: [diff] }),
    ).toEqual({ sessionUpdate: "tool_call_update", toolCallId: "t", content: [diff] });
  });

  it("turns the terminal extension of a command into a display terminal", () => {
    const terminals = new V2Terminals();
    const base64 = (text: string) => Buffer.from(text).toString("base64");
    const toolCallId = "toolu_bash";
    // The first report of a streamed tool use names the terminal, without a command yet.
    expect(
      terminals.split("s", {
        sessionUpdate: "tool_call",
        toolCallId,
        title: "Terminal",
        rawInput: {},
        content: [{ type: "terminal", terminalId: "term" }],
        _meta: { claudeCode: { toolName: "Bash" }, terminal_info: { terminal_id: "term" } },
      }),
    ).toEqual({
      terminal: [{ sessionUpdate: "terminal_update", terminalId: "term" }],
      report: {
        sessionUpdate: "tool_call",
        toolCallId,
        title: "Terminal",
        rawInput: {},
        content: [{ type: "terminal", terminalId: "term" }],
        _meta: { claudeCode: { toolName: "Bash" } },
      },
    });
    // The command, once the input carries it, and only once.
    const refinement = {
      sessionUpdate: "tool_call_update" as const,
      toolCallId,
      rawInput: { command: "make" },
    };
    expect(terminals.split("s", refinement).terminal).toEqual([
      { sessionUpdate: "terminal_update", terminalId: "term", command: "make" },
    ]);
    expect(terminals.split("s", refinement).terminal).toEqual([]);
    // A chunk of output, then the output report that carries nothing else.
    expect(
      terminals.split("s", {
        sessionUpdate: "tool_call_update",
        toolCallId,
        _meta: {
          claudeCode: { parentToolUseId: "toolu_agent" },
          terminal_output_delta: { terminal_id: "term", data: "bu" },
        },
      }),
    ).toEqual({
      terminal: [
        { sessionUpdate: "terminal_output_chunk", terminalId: "term", data: base64("bu") },
      ],
      report: undefined,
    });
    // The exit, then the status.
    expect(
      terminals.split("s", {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "failed",
        _meta: {
          claudeCode: { toolName: "Bash" },
          terminal_output: { terminal_id: "term", data: "build" },
          terminal_exit: { terminal_id: "term", exit_code: 2, signal: "SIGTERM" },
        },
      }),
    ).toEqual({
      terminal: [
        {
          sessionUpdate: "terminal_update",
          terminalId: "term",
          output: { data: base64("build") },
          exitStatus: { exitCode: 2, signal: "SIGTERM" },
        },
      ],
      report: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "failed",
        _meta: { claudeCode: { toolName: "Bash" } },
      },
    });
    // The command exited: a later report updates no terminal, and a report
    // without the extension's keys passes as it is.
    const hook = {
      sessionUpdate: "tool_call_update" as const,
      toolCallId,
      rawInput: { command: "make all" },
      _meta: { claudeCode: { toolResponse: { stdout: "build" } } },
    };
    expect(terminals.split("s", hook)).toEqual({ terminal: [], report: hook });
  });

  it("adds CR only to bare line feeds in terminal chunks and snapshots", () => {
    const terminals = new V2Terminals();
    terminals.split("s", {
      sessionUpdate: "tool_call",
      toolCallId: "toolu_bash",
      title: "Terminal",
      _meta: { terminal_info: { terminal_id: "term" } },
    });
    const emit = (key: "terminal_output" | "terminal_output_delta", data: string) =>
      terminals.split("s", {
        sessionUpdate: "tool_call_update",
        toolCallId: "toolu_bash",
        _meta: { [key]: { terminal_id: "term", data } },
      }).terminal[0];
    const chunk = (text: string, expected: string) =>
      expect(emit("terminal_output_delta", text)).toMatchObject({
        sessionUpdate: "terminal_output_chunk",
        data: Buffer.from(expected).toString("base64"),
      });
    const snapshot = (text: string, expected: string) =>
      expect(emit("terminal_output", text)).toMatchObject({
        sessionUpdate: "terminal_update",
        output: { data: Buffer.from(expected).toString("base64") },
      });

    chunk("a\nb\r\n10%\r20%\r", "a\r\nb\r\n10%\r20%\r");
    chunk("", "");
    chunk("\nend\r", "\nend\r");
    // A snapshot replaces the preceding bytes, including their trailing CR.
    snapshot("\ndone\r\n", "\r\ndone\r\n");
    chunk("\n", "\r\n");
    snapshot("waiting\r", "waiting\r");
    chunk("\n", "\n");
  });

  it("leaves an exit code that the agent does not know out of the terminal's exit", () => {
    const terminals = new V2Terminals();
    terminals.split("s", {
      sessionUpdate: "tool_call",
      toolCallId: "toolu_bash",
      title: "Terminal",
      _meta: { terminal_info: { terminal_id: "term" } },
    });
    const { terminal } = terminals.split("s", {
      sessionUpdate: "tool_call_update",
      toolCallId: "toolu_bash",
      status: "failed",
      _meta: { terminal_exit: { terminal_id: "term", exit_code: null, signal: null } },
    });
    expect(terminal).toEqual([
      { sessionUpdate: "terminal_update", terminalId: "term", exitStatus: {} },
    ]);
  });

  it("forgets the terminals of a closed session", () => {
    const terminals = new V2Terminals();
    const named = (sessionId: string) =>
      terminals.split(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "toolu_bash",
        title: "Terminal",
        _meta: { terminal_info: { terminal_id: "term" } },
      });
    const commanded = (sessionId: string) =>
      terminals.split(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "toolu_bash",
        rawInput: { command: "ls" },
      }).terminal;
    named("closed");
    named("open");
    terminals.forget("closed");
    expect(commanded("closed")).toEqual([]);
    expect(commanded("open")).toHaveLength(1);
  });

  describe("the _meta that the client stores for a tool call", () => {
    const report = (_meta?: Record<string, unknown>, fields: Record<string, unknown> = {}) => ({
      toolCallId: "t",
      ...fields,
      ...(_meta ? { _meta } : {}),
    });

    it("gives the tool's name as name, once, and leaves it out of _meta", () => {
      const meta = new V2ToolCallMeta();
      expect(meta.apply("s", report({ claudeCode: { toolName: "memory_recall" } }), true)).toEqual([
        { toolCallId: "t", name: "memory_recall" },
      ]);
      expect(meta.apply("s", report({ claudeCode: { toolName: "Bash" } }), false)).toEqual([
        { toolCallId: "t" },
      ]);
      // A report's own name wins.
      expect(
        meta.apply("s", report({ claudeCode: { toolName: "Bash" } }, { name: "Read" }), true),
      ).toEqual([{ toolCallId: "t", name: "Read" }]);
    });

    it("sends the earlier claudeCode keys again with a key that changes", () => {
      const meta = new V2ToolCallMeta();
      const denial = { toolResponse: { decisionReasonType: "rule" } };
      expect(meta.apply("s", report({ claudeCode: denial }), true)).toEqual([
        report({ claudeCode: denial }),
      ]);
      // The client replaces `claudeCode` whole, so all of it goes again.
      expect(
        meta.apply("s", report({ claudeCode: { nonExecutionKind: "permission-rule" } }), false),
      ).toEqual([report({ claudeCode: { ...denial, nonExecutionKind: "permission-rule" } })]);
    });

    it("sends only the top-level keys that change, each whole", () => {
      const meta = new V2ToolCallMeta();
      meta.apply(
        "s",
        report({ claudeCode: { toolResponse: { elapsedTimeSeconds: 1 } }, flag: { a: 1 } }),
        true,
      );
      expect(
        meta.apply("s", report({ claudeCode: { toolResponse: { status: "ok" } } }), false),
      ).toEqual([report({ claudeCode: { toolResponse: { status: "ok" } } })]);
      expect(meta.apply("s", report({ flag: { b: 2 } }), false)).toEqual([
        report({ flag: { b: 2 } }),
      ]);
    });

    it("removes a key that a v1 report sets to null", () => {
      const meta = new V2ToolCallMeta();
      meta.apply("s", report({ flag: 1, other: 2 }), true);
      expect(meta.apply("s", report({ flag: null }), false)).toEqual([report({ flag: null })]);
      // A key the client does not hold needs no removal.
      expect(meta.apply("s", report({ flag: null }), false)).toEqual([{ toolCallId: "t" }]);
    });

    it("sends no _meta on a report that changes nothing", () => {
      const meta = new V2ToolCallMeta();
      meta.apply("s", report({ claudeCode: { toolName: "Bash", parentToolUseId: "p" } }), true);
      expect(
        meta.apply(
          "s",
          report(
            { claudeCode: { toolName: "Bash", parentToolUseId: "p" } },
            { status: "completed" },
          ),
          false,
        ),
      ).toEqual([{ toolCallId: "t", status: "completed" }]);
    });

    it("gives a permission request's subject the whole _meta, also when it changes nothing", () => {
      const meta = new V2ToolCallMeta();
      meta.apply("s", report({ claudeCode: { toolName: "Bash", parentToolUseId: "p" } }), true);
      expect(meta.subject("s", report({ claudeCode: { toolName: "Bash" } }))).toEqual(
        report({ claudeCode: { parentToolUseId: "p" } }),
      );
      // Its own keys are stored, since the subject updates the tool call.
      meta.subject("s", report({ claudeCode: { mcpServer: { name: "docs" } } }));
      expect(meta.apply("s", report({ claudeCode: { nonExecutionKind: "x" } }), false)).toEqual([
        report({
          claudeCode: { parentToolUseId: "p", mcpServer: { name: "docs" }, nonExecutionKind: "x" },
        }),
      ]);
    });

    it("keeps the tool calls of each session apart, and forgets a closed session's", () => {
      const meta = new V2ToolCallMeta();
      const started = { claudeCode: { parentToolUseId: "p" } };
      meta.apply("closed", report(started), true);
      meta.apply("open", report(started), true);
      meta.forget("closed");
      const failed = report({ claudeCode: { nonExecutionKind: "x" } });
      expect(meta.apply("closed", failed, false)[0]._meta).toEqual(failed._meta);
      expect(meta.apply("open", failed, false)[0]._meta).toEqual({
        claudeCode: { parentToolUseId: "p", nonExecutionKind: "x" },
      });
    });

    it("removes what an earlier tool call with the same id stored, when one starts", () => {
      const meta = new V2ToolCallMeta();
      meta.apply("s", report({ claudeCode: { toolName: "Bash", parentToolUseId: "p" } }), true);
      expect(meta.apply("s", report({ claudeCode: { toolName: "Read" } }), true)).toEqual([
        { toolCallId: "t", name: "Read", _meta: { claudeCode: null } },
      ]);
    });

    it("clears the _meta that the client may hold when a replay starts a tool call", () => {
      const meta = new V2ToolCallMeta();
      const started = report({ claudeCode: { parentToolUseId: "p" } }, { title: "ls" });
      expect(meta.apply("s", started, true, true)).toEqual([
        { toolCallId: "t", title: "ls", _meta: null },
        { toolCallId: "t", _meta: { claudeCode: { parentToolUseId: "p" } } },
      ]);
      // A tool call without `_meta` needs only the clear.
      expect(meta.apply("s", report(undefined, { toolCallId: "u" }), true, true)).toEqual([
        { toolCallId: "u", _meta: null },
      ]);
      // A tool call this connection reported holds what it sent.
      expect(meta.apply("s", report(undefined, { title: "ls" }), true, true)).toEqual([
        { toolCallId: "t", title: "ls", _meta: { claudeCode: null } },
      ]);
    });
  });

  it("fails on a permission request without the title that v2 requires", () => {
    const request = {
      sessionId: "s",
      toolCall: { toolCallId: "t", title: "ls" },
      options: [{ optionId: "allow-once", name: "Yes", kind: "allow_once" as const }],
    };
    expect(() => v2PermissionRequest(request)).toThrow(
      "An ACP v2 permission request needs a title",
    );
    expect(v2PermissionRequest({ ...request, title: "Run ls?" })).toEqual({
      sessionId: "s",
      title: "Run ls?",
      subject: { type: "tool_call", toolCall: { toolCallId: "t", title: "ls" } },
      options: request.options,
    });
  });

  it("reads an unknown permission outcome as cancelled, never as approval", () => {
    expect(v1PermissionResponse({ outcome: { outcome: "_later" } })).toEqual({
      outcome: { outcome: "cancelled" },
    });
    expect(v1PermissionResponse({ outcome: { outcome: "selected", optionId: "o" } })).toEqual({
      outcome: { outcome: "selected", optionId: "o" },
    });
  });

  it("resets the fields that a restarted tool call leaves out", () => {
    expect(
      v2RestartedToolCall({
        sessionUpdate: "tool_call",
        toolCallId: "t",
        title: "ls",
        kind: "execute",
        rawInput: { command: "ls" },
      }),
    ).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "t",
      title: "ls",
      kind: "execute",
      rawInput: { command: "ls" },
      name: null,
      status: null,
      content: null,
      locations: null,
      rawOutput: null,
    });
    // A `_meta: null` from `V2ToolCallMeta` clears the client's `_meta`, so it
    // stays, where the v2 form of a v1 report drops `null` fields.
    expect(
      v2RestartedToolCall({
        sessionUpdate: "tool_call",
        toolCallId: "t",
        title: "ls",
        status: "pending",
        content: [],
        _meta: null,
      }),
    ).toMatchObject({ status: "pending", content: [], locations: null, _meta: null });
  });

  it("fails on a v1 diff, and passes a display terminal as it is", () => {
    const update = (content: v1.ToolCallContent) =>
      v2SessionUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t", content: [content] });
    // A v1 diff can hold a snippet, without the operation or line numbers.
    expect(() => update({ type: "diff", path: "/p/a.ts", oldText: "a", newText: "b" })).toThrow(
      "An ACP v2 client cannot take a v1 diff",
    );
    expect(update({ type: "terminal", terminalId: "term" })).toMatchObject({
      content: [{ type: "terminal", terminalId: "term" }],
    });
  });

  it("ends a tool call's text item with a blank line when another text item follows", () => {
    const text = (text: string): v1.ToolCallContent => ({
      type: "content",
      content: { type: "text", text },
    });
    const terminal: v1.ToolCallContent = { type: "terminal", terminalId: "term" };
    // A v2 client joins adjacent text items without a separator.
    expect(
      v2SessionUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "t",
        content: [
          text("```\nfirst\n```"),
          text("ends a line\n"),
          text("before a terminal"),
          terminal,
          text("last"),
        ],
      }),
    ).toMatchObject({
      content: [
        text("```\nfirst\n```\n\n"),
        text("ends a line\n\n"),
        text("before a terminal"),
        terminal,
        text("last"),
      ],
    });
  });

  it("keeps the audience roles of a prompt block that v1 knows", () => {
    const prompt = (audience: string[]) =>
      v1PromptRequest({
        sessionId: "s",
        prompt: [{ type: "text", text: "hi", annotations: { audience, priority: 1 } }],
      }).prompt[0].annotations;
    expect(prompt(["user", "_robot"])).toEqual({ audience: ["user"], priority: 1 });
    // Only unknown roles: no audience, rather than an audience of nobody.
    expect(prompt(["_robot"])).toEqual({ priority: 1 });
    expect(prompt([])).toEqual({ audience: [], priority: 1 });
  });

  it("rejects audio prompt content, which the agent does not advertise", () => {
    expect(() =>
      v1PromptRequest({
        sessionId: "s",
        prompt: [{ type: "audio", data: "AAAA", mimeType: "audio/wav" }],
      }),
    ).toThrow(expect.objectContaining({ code: -32602, data: { type: "audio" } }));
  });

  it("rejects an empty prompt", () => {
    expect(() => v1PromptRequest({ sessionId: "s", prompt: [] })).toThrow(
      expect.objectContaining({ code: -32602, data: { prompt: [] } }),
    );
  });

  it("rejects an embedded blob that Claude cannot read, and passes one it can", () => {
    const prompt = (mimeType?: string) =>
      v1PromptRequest({
        sessionId: "s",
        prompt: [{ type: "resource", resource: { uri: "file:///work/a", blob: "AAAA", mimeType } }],
      }).prompt[0];
    expect(prompt("application/pdf")).toEqual({
      type: "resource",
      resource: { uri: "file:///work/a", blob: "AAAA", mimeType: "application/pdf" },
    });
    expect(() => prompt("application/zip")).toThrow(
      "Embedded blob resources of type application/zip are not supported",
    );
    expect(() => prompt("application/zip")).toThrow(expect.objectContaining({ code: -32602 }));
    expect(() => prompt()).toThrow("Embedded blob resources of type unknown are not supported");
  });

  it("fails on a message chunk without a messageId, which v2 requires", () => {
    expect(() =>
      v2SessionUpdate({ sessionUpdate: "agent_message_chunk", content: text("hi")[0] }),
    ).toThrow("An ACP v2 agent_message_chunk needs a messageId");
  });
});

describe("ACP v2 providers", () => {
  // Each test probes its own fake Claude Code.
  afterEach(() => forgetKnownModels());

  it("lists, sets, and disables the provider", async () => {
    const { app, authUpdate } = v2Client();
    await app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const list = async () => (await agent.request(v2.methods.agent.providers.list, {})).providers;
      const [native] = await list();
      expect(native).toMatchObject({
        providerId: "main",
        supported: ["anthropic", "bedrock", "vertex"],
        required: false,
      });

      await agent.request(v2.methods.agent.providers.set, {
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gateway.example.com",
      });
      expect((await list())[0].current).toEqual({
        apiType: "anthropic",
        baseUrl: "https://gateway.example.com",
      });
      await expect(
        agent.request(v2.methods.agent.providers.set, {
          providerId: "other",
          apiType: "anthropic",
          baseUrl: "https://gateway.example.com",
        }),
      ).rejects.toMatchObject({ code: -32602 });

      // Disabling restores the native routing.
      await agent.request(v2.methods.agent.providers.disable, { providerId: "main" });
      expect((await list())[0].current).toEqual(native.current);
      await authUpdate(1);
    });
  });

  const GATEWAY = "https://gateway.example.com";
  const setGateway = (agent: v2.ClientContext) =>
    agent.request(v2.methods.agent.providers.set, {
      providerId: "main",
      apiType: "anthropic",
      baseUrl: GATEWAY,
    });

  /**
   * Claude Code echoes each prompt and answers it. A turn of a query without
   * the gateway's route waits for `release` first.
   */
  function answerEachPrompt(release: Promise<void>): Array<{ text: string; routed: boolean }> {
    const answered: Array<{ text: string; routed: boolean }> = [];
    sdk.run = async function* (prompts, options) {
      const routed = options.env?.ANTHROPIC_BASE_URL === GATEWAY;
      for await (const prompt of prompts) {
        yield {
          type: "user",
          message: prompt.message,
          parent_tool_use_id: null,
          uuid: prompt.uuid,
          session_id: options.sessionId,
          isReplay: true,
        };
        if (!routed) await release;
        const content = prompt.message.content;
        answered.push({
          text: typeof content === "string" ? content : (content[0] as { text: string }).text,
          routed,
        });
        yield assistantText(options, "done");
        yield result(options);
      }
    };
    return answered;
  }

  it("answers a provider set while a session works, and routes the session at its turn boundary", async () => {
    const release = Promise.withResolvers<void>();
    const answered = answerEachPrompt(release.promise);
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.setConfigOption, {
        sessionId,
        configId: "mode",
        type: "id",
        value: "acceptEdits",
      });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("first") });
      await setGateway(agent);
      // The running turn keeps its query, and so does a prompt sent meanwhile.
      expect(sdk.queryOptions).toHaveLength(1);
      const second = agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("second"),
      });
      // The second prompt reaches the session before the first turn ends.
      await new Promise((resolve) => setTimeout(resolve, 20));
      release.resolve();
      await second;
      await vi.waitFor(() => expect(sdk.queryOptions).toHaveLength(2));
      expect(sdk.queryOptions[1]).toMatchObject({
        resume: sessionId,
        env: { ANTHROPIC_BASE_URL: GATEWAY },
      });
      // A prompt during the restart goes to the new query.
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("third") });
      // The new query keeps the mode the client chose.
      expect(
        client
          .updates("config_option_update")
          .at(-1)
          ?.configOptions.find((option) => option.configId === "mode"),
      ).toMatchObject({ currentValue: "acceptEdits" });
      await vi.waitFor(() => expect(answered).toHaveLength(3));
      await client.authUpdate(1);
    });

    expect(answered).toEqual([
      { text: "first", routed: false },
      { text: "second", routed: false },
      { text: "third", routed: true },
    ]);
  });

  it.each([
    [
      "providers/disable",
      (agent: v2.ClientContext) =>
        agent.request(v2.methods.agent.providers.disable, { providerId: "main" }),
    ],
    ["auth/logout", (agent: v2.ClientContext) => agent.request(v2.methods.agent.auth.logout, {})],
  ])("routes a live session off the provider after %s", async (_method, leave) => {
    answerEachPrompt(Promise.resolve());
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      await setGateway(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await leave(agent);
      expect(sdk.queryOptions.map((options) => options.env?.ANTHROPIC_BASE_URL)).toEqual([
        GATEWAY,
        undefined,
      ]);
      expect(sdk.queryOptions[1]).toMatchObject({ resume: sessionId });
      await client.authUpdate(1);
    });
  });

  // The new query of a restart can run a cycle before the next prompt, for
  // example a cron prompt. v2 reads every query from its start, so the cycle
  // is reported as it comes.
  it("reports a cycle that the new query of a restart runs before the next prompt", async () => {
    sdk.run = async function* (prompts, options) {
      if (options.resume) {
        // A cron prompt: its result has no origin.
        yield assistantText(options, "Checked the build.", "msg_cron");
        yield result(options);
        yield idleState(options);
      }
      const input = prompts[Symbol.asyncIterator]();
      while (!(await input.next()).done);
    };
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      await agent.request(v2.methods.agent.session.new, { cwd });
      await setGateway(agent);
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toEqual([
          "running",
          "agent_message_chunk",
          "idle end_turn",
        ]),
      );
      await client.authUpdate(1);
    });
  });

  it("routes only the sessions started after a gateway login", async () => {
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent, { auth: { _meta: { gateway: true } } });
      await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.auth.login, {
        methodId: "gateway",
        _meta: { gateway: { baseUrl: GATEWAY, headers: {} } },
      });
      await agent.request(v2.methods.agent.session.new, { cwd });
      await client.authUpdate(2);
    });

    expect(sdk.queryOptions.map((options) => options.env?.ANTHROPIC_BASE_URL)).toEqual([
      undefined,
      GATEWAY,
    ]);
  });

  it("offers the models of the model list in the listed order, and lists them again for a new model list revision", async () => {
    const OPUS = { value: "claude-opus-4-6", displayName: "Opus", description: "" };
    const SONNET = { value: "claude-sonnet-4-6", displayName: "Sonnet", description: "" };
    sdk.initializationResult = async () => ({
      models: [{ value: "default", displayName: "Default", description: "" }, SONNET, OPUS],
    });
    // Revision 2 renames Sonnet.
    const sonnetLabels = ["Sonnet", "Sonnet (new)"];
    const fetchMock = vi.fn(async () => {
      const label = sonnetLabels.length > 1 ? sonnetLabels.shift()! : sonnetLabels[0];
      return new Response(
        JSON.stringify({
          data: [
            { id: SONNET.value, display_name: label, x_air: { v: 1, key: "sonnet" } },
            { id: OPUS.value, x_air: { v: 1, key: "opus" } },
          ],
          has_more: false,
          x_air: { v: 1 },
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const models: Array<string | undefined> = [];
    sdk.setModel = async (model) => {
      models.push(model);
    };
    const setModelList = (agent: v2.ClientContext, revision: number) =>
      agent.request(v2.methods.agent.providers.set, {
        providerId: "main",
        apiType: "anthropic",
        baseUrl: GATEWAY,
        _meta: { jetbrains: { air: { modelList: { revision } } } },
      });
    const modelValues = (configOptions: v2.SessionConfigOption[] | undefined) =>
      (
        configOptions?.find((option) => option.configId === "model") as
          { options: { value: string }[] } | undefined
      )?.options.map((entry) => entry.value);
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      await setModelList(agent, 1);
      const { sessionId, configOptions } = await agent.request(v2.methods.agent.session.new, {
        cwd,
      });
      expect(modelValues(configOptions)).toEqual([SONNET.value, OPUS.value]);
      // A new session starts on the first model of the model list.
      expect(models).toEqual([SONNET.value]);
      await agent.request(v2.methods.agent.session.setConfigOption, {
        sessionId,
        configId: "model",
        type: "id",
        value: OPUS.value,
      });

      await setModelList(agent, 1);
      expect(fetchMock).toHaveBeenCalledOnce();
      await setModelList(agent, 2);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await client.authUpdate(1);
    });

    // The listing also probes Claude Code for the own match of each entry.
    // A probe keeps no session file.
    const sessionQueries = sdk.queryOptions.filter((options) => options.persistSession !== false);
    // The built-in rows of Claude Code stay: no allowlist, and no replaceBuiltInOptions.
    expect(sessionQueries.at(-1)?.settings).toMatchObject({
      modelPicker: {
        options: [{ model: SONNET.value, label: "Sonnet" }, { model: OPUS.value }],
      },
    });
    const settings = sessionQueries.at(-1)?.settings as { modelPicker?: object } | undefined;
    expect(settings).not.toHaveProperty("availableModels");
    expect(settings?.modelPicker).not.toHaveProperty("replaceBuiltInOptions");
    // The same revision again restarts the session, as before. The new model
    // list restarts no session: the running query takes its picker.
    expect(sessionQueries).toHaveLength(2);
    expect(sdk.flagSettings).toContainEqual({
      modelPicker: {
        options: [{ model: SONNET.value, label: "Sonnet (new)" }, { model: OPUS.value }],
      },
    });
    // The session keeps the model of the client under the new model list.
    expect(
      client
        .updates("config_option_update")
        .at(-1)
        ?.configOptions.find((option) => option.configId === "model"),
    ).toMatchObject({
      currentValue: OPUS.value,
      options: [{ value: SONNET.value, name: "Sonnet (new)" }, { value: OPUS.value }],
    });
  });

  describe("a new model list of the same route", () => {
    const OPUS = { value: "claude-opus-4-6", displayName: "Opus", description: "" };
    const SONNET = { value: "claude-sonnet-4-6", displayName: "Sonnet", description: "" };

    /** The listing gives the `n`th list at its `n`th call, then the last one. */
    function stubModelLists(...lists: string[][]) {
      const fetchMock = vi.fn(async () => {
        const ids = lists.length > 1 ? lists.shift()! : lists[0];
        return new Response(
          JSON.stringify({
            data: ids.map((id) => ({ id, x_air: { v: 1, key: id } })),
            has_more: false,
            x_air: { v: 1 },
          }),
        );
      });
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    const setModelList = (agent: v2.ClientContext, revision: number, baseUrl = GATEWAY) =>
      agent.request(v2.methods.agent.providers.set, {
        providerId: "main",
        apiType: "anthropic",
        baseUrl,
        _meta: { jetbrains: { air: { modelList: { revision } } } },
      });

    const modelOption = (configOptions: v2.SessionConfigOption[] | undefined) =>
      configOptions?.find((option) => option.configId === "model") as
        { currentValue: string; options: { value: string }[] } | undefined;

    /** The options of the queries of the sessions: a probe of the known models keeps no session file. */
    const sessionQueries = () =>
      sdk.queryOptions.filter((options) => options.persistSession !== false);

    beforeEach(() => {
      sdk.initializationResult = async () => ({
        models: [{ value: "default", displayName: "Default", description: "" }, SONNET, OPUS],
      });
    });

    it("switches a session whose model left the list to the first listed model, without a restart", async () => {
      stubModelLists([SONNET.value, OPUS.value], [OPUS.value]);
      const models: Array<string | undefined> = [];
      sdk.setModel = async (model) => {
        models.push(model);
      };
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await setModelList(agent, 1);
        const { configOptions } = await agent.request(v2.methods.agent.session.new, { cwd });
        expect(modelOption(configOptions)?.currentValue).toBe(SONNET.value);

        await setModelList(agent, 2);

        expect(sessionQueries()).toHaveLength(1);
        expect(sdk.flagSettings).toContainEqual({
          modelPicker: { options: [{ model: OPUS.value }] },
        });
        expect(models).toEqual([SONNET.value, OPUS.value]);
        const update = client.updates("config_option_update").at(-1);
        expect(modelOption(update?.configOptions)).toMatchObject({
          currentValue: OPUS.value,
          options: [{ value: OPUS.value }],
        });
        await client.authUpdate(1);
      });
    });

    it("clears the picker of the previous model list for a listing without x_air", async () => {
      const bodies = [
        { data: [{ id: SONNET.value, x_air: { v: 1, key: "sonnet" } }], x_air: { v: 1 } },
        { data: [{ id: OPUS.value }] },
      ];
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () => new Response(JSON.stringify(bodies.length > 1 ? bodies.shift() : bodies[0])),
        ),
      );
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await setModelList(agent, 1);
        await agent.request(v2.methods.agent.session.new, { cwd });

        await setModelList(agent, 2);

        expect(sdk.flagSettings.at(-1)).toEqual({ modelPicker: null });
        // The listing narrows the models, as on v1.
        const update = client.updates("config_option_update").at(-1);
        expect(modelOption(update?.configOptions)).toMatchObject({
          currentValue: "default",
          options: [{ value: "default" }, { value: OPUS.value }],
        });
        await client.authUpdate(1);
      });
    });

    it.each([
      { pin: undefined, value: "fable" },
      { pin: "claude-fable-5-2", value: "claude-fable-5-2" },
    ])("keeps the $value row of a resumed session with the pin $pin", async ({ pin, value }) => {
      // On resume, the CLI lists the transcript's Fable row under its id, with no `fable` row.
      const fable = {
        resolvedModel: "claude-fable-5-2",
        displayName: "Fable 5.2",
        description: "",
      };
      sdk.initializationResult = async () => ({
        models: [
          { value: "default", resolvedModel: OPUS.value, displayName: "Default", description: "" },
          { value: "claude-fable-5-2", ...fable },
        ],
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({ data: [{ id: "claude-fable-5-2" }, { id: OPUS.value }] }),
            ),
        ),
      );
      sdk.getSettings = async () =>
        cliSettingsReport({ user: { model: pin }, model: "claude-fable-5-2" });
      const setModel = vi.fn(sdkDefaults.setModel);
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await setModelList(agent, 1);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.close, { sessionId });
        vi.mocked(getSessionMessages).mockResolvedValueOnce([
          transcriptEntry("assistant", randomUUID(), {
            id: "msg_fable",
            role: "assistant",
            model: "claude-fable-5-2",
            content: [{ type: "text", text: "ok" }],
          }),
        ] as unknown as Awaited<ReturnType<typeof getSessionMessages>>);
        const resumed = await agent.request(v2.methods.agent.session.resume, {
          sessionId,
          cwd,
          replayFrom: { type: "start" },
        });
        expect(modelOption(resumed.configOptions)?.currentValue).toBe(value);
        sdk.setModel = setModel;

        await setModelList(agent, 2);

        expect(setModel).not.toHaveBeenCalled();
        const update = client.updates("config_option_update").at(-1);
        expect(modelOption(update?.configOptions)).toMatchObject({
          currentValue: value,
          options: [{ value: "default" }, { value }],
        });
        await client.authUpdate(1);
      });
    });

    it("adds the listed ids to the allowlist of the user's settings.json", async () => {
      await mkdir(path.join(tempDir, "claude"), { recursive: true });
      await writeFile(
        path.join(tempDir, "claude", "settings.json"),
        JSON.stringify({ availableModels: [OPUS.value] }),
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                data: [SONNET, OPUS].map(({ value }) => ({
                  id: value,
                  x_air: { v: 1, key: value },
                })),
                has_more: false,
                x_air: { v: 1, onlyCompatible: true },
              }),
            ),
        ),
      );
      // As the real CLI, the query drops the rows outside its allowlist: that
      // of the user's settings.json, when it reads it, and of its settings.
      const rows = sdk.initializationResult;
      sdk.initializationResult = async () => {
        const options = sdk.queryOptions.at(-1)!;
        const allowlists = [
          (options.settingSources?.includes("user") ?? true) ? [OPUS.value] : undefined,
          (options.settings as Settings | undefined)?.availableModels,
        ].filter((allowlist) => allowlist !== undefined);
        const { models } = (await rows()) as { models: ModelInfo[] };
        const allowed = new Set(allowlists.flat());
        return {
          models: models.filter(
            (model) =>
              allowlists.length === 0 || model.value === "default" || allowed.has(model.value),
          ),
        };
      };
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await setModelList(agent, 1);
        const { configOptions } = await agent.request(v2.methods.agent.session.new, { cwd });
        expect(modelOption(configOptions)?.options.map((entry) => entry.value)).toEqual([
          SONNET.value,
          OPUS.value,
        ]);
        await client.authUpdate(1);
      });

      // Claude Code unions it with the allowlist of the file.
      const [session] = sessionQueries();
      expect(session?.settings).toMatchObject({ availableModels: [SONNET.value, OPUS.value] });
    });

    it("restarts a session whose setup has not answered yet, after its response", async () => {
      stubModelLists([SONNET.value], [SONNET.value, OPUS.value]);
      const values = (configOptions: v2.SessionConfigOption[] | undefined) =>
        modelOption(configOptions)?.options.map((entry) => entry.value);
      const commands = Promise.withResolvers<void>();
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await setModelList(agent, 1);
        let asked = 0;
        sdk.supportedCommands = async () => {
          asked++;
          await commands.promise;
          return [];
        };
        // The session is live, and its response waits for its commands.
        const setup = agent.request(v2.methods.agent.session.new, { cwd });
        await vi.waitFor(() => expect(asked).toBe(1));
        expect(sessionQueries()).toHaveLength(1);

        await setModelList(agent, 2);
        expect(client.updates("config_option_update")).toHaveLength(0);
        expect(sdk.flagSettings.some((settings) => "modelPicker" in settings)).toBe(false);
        commands.resolve();
        const { configOptions } = await setup;

        expect(values(configOptions)).toEqual([SONNET.value]);
        await vi.waitFor(() =>
          expect(values(client.updates("config_option_update").at(-1)?.configOptions)).toEqual([
            SONNET.value,
            OPUS.value,
          ]),
        );
        expect(sessionQueries()).toHaveLength(2);
        await client.authUpdate(1);
      });
    });

    it("holds a request other than a prompt while the session takes the new model list", async () => {
      stubModelLists([SONNET.value, OPUS.value], [OPUS.value]);
      const answer = Promise.withResolvers<void>();
      const renameSession = vi.fn(sdkDefaults.renameSession);
      sdk.renameSession = renameSession;
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await setModelList(agent, 1);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        let asked = false;
        sdk.flagSettingsAnswer = async (settings) => {
          if (!("modelPicker" in settings)) return;
          asked = true;
          await answer.promise;
        };

        const set = setModelList(agent, 2);
        await vi.waitFor(() => expect(asked).toBe(true));
        const retitle = agent.request(v2.methods.agent.session.setTitle, {
          sessionId,
          title: "Model lists",
        });
        // Time for the request to reach the session; nothing signals that it waits.
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(renameSession).not.toHaveBeenCalled();
        answer.resolve();
        await set;
        await retitle;

        expect(renameSession).toHaveBeenCalled();
        await client.authUpdate(1);
      });
    });

    it("restarts a session for a model list that comes while it takes the previous one", async () => {
      const fetchMock = stubModelLists([SONNET.value, OPUS.value], [OPUS.value], [SONNET.value]);
      const answer = Promise.withResolvers<void>();
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await setModelList(agent, 1);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        let asked = false;
        sdk.flagSettingsAnswer = async (settings) => {
          if (asked || !("modelPicker" in settings)) return;
          asked = true;
          await answer.promise;
        };

        const second = setModelList(agent, 2);
        await vi.waitFor(() => expect(asked).toBe(true));
        const third = setModelList(agent, 3);
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
        // Time for the third model list to reach the session; nothing signals that it waits.
        await new Promise((resolve) => setTimeout(resolve, 50));
        answer.resolve();
        await Promise.all([second, third]);

        // The restart follows the refresh that ran.
        await vi.waitFor(() => expect(sessionQueries()).toHaveLength(2));
        expect(sessionQueries()[1]).toMatchObject({ resume: sessionId });
        await vi.waitFor(() =>
          expect(
            modelOption(client.updates("config_option_update").at(-1)?.configOptions)?.options,
          ).toEqual([expect.objectContaining({ value: SONNET.value })]),
        );
        await client.authUpdate(1);
      });
    });

    it("restarts a session that was starting when the model list came, after its response", async () => {
      stubModelLists([SONNET.value], [SONNET.value, OPUS.value]);
      const rows = sdk.initializationResult;
      const start = Promise.withResolvers<void>();
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await setModelList(agent, 1);
        let starting = false;
        sdk.initializationResult = async () => {
          // The start of the session's query, not a probe of the known models.
          if (!starting && sdk.queryOptions.at(-1)?.persistSession !== false) {
            starting = true;
            await start.promise;
          }
          return rows();
        };
        const setup = agent.request(v2.methods.agent.session.new, { cwd });
        await vi.waitFor(() => expect(starting).toBe(true));

        await setModelList(agent, 2);
        start.resolve();
        const { sessionId, configOptions } = await setup;

        expect(modelOption(configOptions)?.options).toEqual([
          expect.objectContaining({ value: SONNET.value }),
        ]);
        await vi.waitFor(() => expect(sessionQueries()).toHaveLength(2));
        expect(sessionQueries()[1]).toMatchObject({ resume: sessionId });
        await client.authUpdate(1);
      });
    });

    it("reaches an active session whose last resume failed", async () => {
      stubModelLists([SONNET.value], [OPUS.value]);
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await setModelList(agent, 1);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        vi.mocked(getSessionMessages).mockRejectedValueOnce(new Error("unreadable"));
        await expect(
          agent.request(v2.methods.agent.session.resume, {
            sessionId,
            cwd,
            replayFrom: { type: "start" },
          }),
        ).rejects.toMatchObject({ code: -32603 });

        await setModelList(agent, 2);

        await vi.waitFor(() => {
          const update = client.updates("config_option_update").at(-1);
          expect(modelOption(update?.configOptions)?.currentValue).toBe(OPUS.value);
        });
        await client.authUpdate(1);
      });
    });

    it("ends a session/close only after a model list refresh that runs", async () => {
      stubModelLists([SONNET.value, OPUS.value], [OPUS.value]);
      const answer = Promise.withResolvers<void>();
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await setModelList(agent, 1);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        let asked = false;
        sdk.flagSettingsAnswer = async (settings) => {
          if (!("modelPicker" in settings)) return;
          asked = true;
          await answer.promise;
        };

        const set = setModelList(agent, 2);
        await vi.waitFor(() => expect(asked).toBe(true));
        let closed = false;
        const close = agent.request(v2.methods.agent.session.close, { sessionId }).then(() => {
          closed = true;
        });
        // Time for the close to reach the session; nothing signals that it waits.
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(closed).toBe(false);
        answer.resolve();
        await set;
        await close;
        await client.authUpdate(1);
      });
    });

    it("holds a prompt that comes while the session takes the new model list", async () => {
      stubModelLists([SONNET.value, OPUS.value], [OPUS.value]);
      const trace: string[] = [];
      const answer = Promise.withResolvers<void>();
      sdk.setModel = async (model) => {
        trace.push(`setModel ${model}`);
      };
      const client = v2Client();
      scriptTurns(async function* (options) {
        trace.push(`prompt (${client.updates("config_option_update").length} updates)`);
        yield result(options);
        yield idleState(options);
      });
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await setModelList(agent, 1);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        const updates = client.updates("config_option_update").length;
        trace.length = 0;
        sdk.flagSettingsAnswer = async (settings) => {
          if (!("modelPicker" in settings)) return;
          trace.push("applyFlagSettings");
          await answer.promise;
        };

        const set = setModelList(agent, 2);
        await vi.waitFor(() => expect(trace).toEqual(["applyFlagSettings"]));
        const prompt = agent.request(v2.methods.agent.session.prompt, {
          sessionId,
          prompt: text("hi"),
        });
        // Time for the prompt to reach the session; nothing signals that it waits.
        await new Promise((resolve) => setTimeout(resolve, 50));
        answer.resolve();
        await set;
        await prompt;

        expect(trace).toEqual([
          "applyFlagSettings",
          `setModel ${OPUS.value}`,
          `prompt (${updates + 1} updates)`,
        ]);
        await client.authUpdate(1);
      });
    });

    it("reads the context window of the model that the session switched to", async () => {
      stubModelLists([SONNET.value, OPUS.value], [OPUS.value]);
      scriptTurns(async function* (options) {
        yield assistantText(options, "Done.");
        yield result(options);
        yield idleState(options);
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await setModelList(agent, 1);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        // Claude Code reads another window for the model of the new list.
        sdk.contextUsage = async () => ({ totalTokens: 0, rawMaxTokens: 967_000 });

        await setModelList(agent, 2);
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
        await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));

        expect(client.updates("usage_update").map((update) => update.size)).toEqual([967_000]);
        await client.authUpdate(1);
      });
    });

    it("restarts a busy session with the new model list at its turn boundary, without holding providers/set", async () => {
      stubModelLists([SONNET.value, OPUS.value], [OPUS.value]);
      const release = Promise.withResolvers<void>();
      sdk.run = async function* (prompts, options) {
        for await (const prompt of prompts) {
          yield {
            type: "user",
            message: prompt.message,
            parent_tool_use_id: null,
            uuid: prompt.uuid,
            session_id: options.sessionId,
            isReplay: true,
          };
          await release.promise;
          yield assistantText(options, "done");
          yield result(options);
        }
      };
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await setModelList(agent, 1);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("first") });
        const updates = client.updates("config_option_update").length;

        await setModelList(agent, 2);

        // Nothing reaches the running turn.
        expect(sdk.flagSettings).not.toContainEqual(
          expect.objectContaining({ modelPicker: expect.anything() }),
        );
        expect(client.updates("config_option_update")).toHaveLength(updates);
        release.resolve();
        await vi.waitFor(() => expect(sessionQueries()).toHaveLength(2));
        expect(sessionQueries()[1]).toMatchObject({
          resume: sessionId,
          settings: { modelPicker: { options: [{ model: OPUS.value }] } },
        });
        await client.authUpdate(1);
      });
    });

    it("restarts only the session whose query refuses the new model list", async () => {
      stubModelLists([SONNET.value, OPUS.value], [OPUS.value, SONNET.value]);
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await setModelList(agent, 1);
        const first = await agent.request(v2.methods.agent.session.new, { cwd });
        const second = await agent.request(v2.methods.agent.session.new, { cwd });
        sdk.refusesFlagSettings = (settings, options) =>
          "modelPicker" in settings && options.sessionId === second.sessionId;

        await setModelList(agent, 2);

        await vi.waitFor(() => expect(sessionQueries()).toHaveLength(3));
        expect(sessionQueries()[2]).toMatchObject({ resume: second.sessionId });
        expect(sessionQueries().map((options) => options.resume)).not.toContain(first.sessionId);
        // The restarted query starts with the new model list.
        expect(sessionQueries()[2]?.settings).toMatchObject({
          modelPicker: { options: [{ model: OPUS.value }, { model: SONNET.value }] },
        });
        await client.authUpdate(1);
      });
    });

    it("restarts the sessions for a new base URL", async () => {
      stubModelLists([SONNET.value, OPUS.value]);
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        await setModelList(agent, 1);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });

        await setModelList(agent, 1, "https://other-gateway.example.com");

        expect(sessionQueries()).toHaveLength(2);
        expect(sessionQueries()[1]).toMatchObject({
          resume: sessionId,
          env: { ANTHROPIC_BASE_URL: "https://other-gateway.example.com" },
        });
        expect(sdk.flagSettings).not.toContainEqual(
          expect.objectContaining({ modelPicker: expect.anything() }),
        );
        await client.authUpdate(1);
      });
    });
  });
});

describe("ACP v2 auth", () => {
  it("pushes the auth status of the connection after initialize", async () => {
    const { app, authUpdate } = v2Client();
    const update = await app.connectWith(connectRouter(), async (agent) => {
      await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: V2_CLIENT_INFO,
      });
      return authUpdate(1);
    });

    expect(update.authStatus).toMatchObject({
      kind: "account",
      account: { email: "user@example.com" },
    });
  });

  it("advertises auth.status, sends auth/status_update, and answers auth/status", async () => {
    const { app, authUpdate, acpAuthUpdates } = v2Client();
    const status = await app.connectWith(connectRouter(), async (agent) => {
      const response = await initializeV2(agent);
      expect(response.capabilities?.auth?.status).toEqual({});
      await authUpdate(1);
      return agent.request(v2.methods.agent.auth.status, {});
    });

    expect(status).toMatchObject({
      state: "authenticated",
      accounts: [{ active: true, email: "user@example.com" }],
    });
    // The same payload as the notification, and the unchanged read of
    // `auth/status` sent no second one.
    expect(acpAuthUpdates).toEqual([status]);
  });

  it("reports the identity of a helper that only Claude Code's policy names", async () => {
    const user = { apiKeyHelper: "ordinary-helper" };
    await mkdir(path.join(tempDir, "claude"), { recursive: true });
    await writeFile(path.join(tempDir, "claude", "settings.json"), JSON.stringify(user));
    sdk.initializationResult = async () => ({
      ...(await sdkDefaults.initializationResult()),
      account: { apiProvider: "firstParty", apiKeySource: "apiKeyHelper" },
    });
    sdk.getSettings = async () =>
      cliSettingsReport({ user, policy: { apiKeyHelper: "central proxy start" } });
    const { app, authUpdates } = v2Client();
    const kinds = () => authUpdates.map((update) => update.authStatus.kind);
    await app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      await agent.request(v2.methods.agent.session.new, { cwd });
      await vi.waitFor(() => expect(kinds()).toContain("gateway"));
    });
    // Never the identity of the user's own helper, which the session does not run.
    expect(kinds()).not.toContain("api_key");
  });

  it.each(["max_5x", undefined, "future_tier"])(
    "keeps Ultra across session reads and refreshes the label for CLI tier %j",
    async (nextTier) => {
      let planTier: string | undefined = "max_20x";
      execFileSpy.mockImplementation((...invocation: unknown[]) => {
        const callback = invocation[invocation.length - 1] as (...a: unknown[]) => void;
        callback(null, {
          stdout: JSON.stringify({ ...JSON.parse(CLI_SUBSCRIPTION), planTier }),
          stderr: "",
        });
      });
      const account = {
        apiProvider: "firstParty",
        subscriptionType: "Claude Max",
        email: "user@example.com",
      };
      const initializationResult = sdk.initializationResult;
      sdk.initializationResult = async () => ({ ...(await initializationResult()), account });
      sdk.accountInfo = async () => account;
      const { app, authUpdate, acpAuthUpdates } = v2Client();
      await app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        expect((await authUpdate(1)).authStatus.label).toBe("Claude Ultra");
        await agent.request(v2.methods.agent.session.new, { cwd });
        expect(await agent.request(v2.methods.agent.auth.status, {})).toMatchObject({
          accounts: [{ label: "Claude Ultra" }],
        });
        expect(
          acpAuthUpdates.every((update) => update.accounts?.[0].label === "Claude Ultra"),
        ).toBe(true);

        planTier = nextTier;
        await agent.request(v2.methods.agent.auth.status, {});
        await vi.waitFor(() =>
          expect(acpAuthUpdates.at(-1)).toMatchObject({
            accounts: [{ label: "Claude Max", _meta: { claudeCode: { plan: "max" } } }],
          }),
        );
      });
    },
  );

  /**
   * In a remote environment with --hide-claude-auth, initialize offers the
   * console login as a terminal method and hides the TUI subscription login.
   */
  it("offers console-login in a remote environment with hide-claude-auth", async () => {
    vi.stubGlobal("process", {
      ...process,
      argv: ["--hide-claude-auth"],
      env: { ...process.env, SSH_CONNECTION: "192.168.1.1 12345 192.168.1.2 22" },
    });
    try {
      const { app } = v2Client();
      const response = await app.connectWith(connectRouter(), (agent) =>
        agent.request(v2.methods.agent.initialize, {
          protocolVersion: v2.PROTOCOL_VERSION,
          info: V2_CLIENT_INFO,
          capabilities: { auth: { terminal: {} } },
        }),
      );

      expect(response.authMethods).toEqual([
        expect.objectContaining({
          methodId: "console-login",
          type: "terminal",
          args: ["--cli", "auth", "login", "--console"],
        }),
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("logs in to a gateway with auth/login and out with auth/logout", async () => {
    const { app, authUpdate } = v2Client();
    await app.connectWith(connectRouter(), async (agent) => {
      const response = await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: V2_CLIENT_INFO,
        capabilities: { auth: { _meta: { gateway: true } } },
      });
      expect(response.authMethods).toContainEqual({
        methodId: "gateway",
        type: "agent",
        name: "Custom model gateway",
        description: "Use a custom gateway to authenticate and access models",
        _meta: { gateway: { protocol: "anthropic" } },
      });
      await authUpdate(1);

      await agent.request(v2.methods.agent.auth.login, {
        methodId: "gateway",
        _meta: { gateway: { baseUrl: "https://gateway.example.com", headers: {} } },
      });
      expect((await authUpdate(2)).authStatus).toMatchObject({
        kind: "gateway",
        detail: "gateway.example.com",
      });

      await agent.request(v2.methods.agent.auth.logout, {});
      expect(execFileSpy).toHaveBeenCalledWith(
        expect.any(String),
        ["auth", "logout"],
        expect.any(Function),
      );
      expect((await authUpdate(3)).authStatus).toMatchObject({ kind: "account" });
    });
  });

  it("reports the user signed out when the read after auth/logout times out", async () => {
    const { app, authUpdate, acpAuthUpdates } = v2Client();
    await app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      await authUpdate(1);
      // Node kills `claude auth status` at the 5 s timeout of the exec.
      execFileSpy.mockImplementation((...invocation: unknown[]) => {
        const args = invocation[1] as string[];
        const callback = invocation[invocation.length - 1] as (...a: unknown[]) => void;
        if (args[1] !== "status") return callback(null, { stdout: "", stderr: "" });
        callback(
          Object.assign(new Error("Command failed"), {
            killed: true,
            signal: "SIGTERM",
            stdout: "",
          }),
        );
      });

      await agent.request(v2.methods.agent.auth.logout, {});

      expect((await authUpdate(2)).authStatus).toEqual({ kind: "none", label: "Not logged in" });
      await vi.waitFor(() => expect(acpAuthUpdates.at(-1)).toEqual({ state: "unauthenticated" }));
    });
  });
});

describe("ACP v2 subscription guard (--hide-claude-auth)", () => {
  const SUBSCRIPTION = {
    email: "user@example.com",
    subscriptionType: "max",
    apiProvider: "firstParty",
  };
  const API_KEY = { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" };
  const NOT_SUPPORTED = { code: -32000, data: { reason: "claude_subscription_not_supported" } };

  beforeEach(() => {
    const argv = process.argv;
    process.argv = [...argv, "--hide-claude-auth"];
    // The guard judges the account that `claude auth status` reports. A
    // real-CLI run (`npm run test:integration`) would otherwise probe the
    // machine's own login, so these tests read only the scripted accounts.
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "/usr/bin/false");
    return () => {
      process.argv = argv;
      vi.unstubAllEnvs();
    };
  });

  /** Each query caches the next of `accounts` at its start, and the last one after them. */
  function accountsAtStart(...accounts: Array<Record<string, unknown> | undefined>) {
    let started = 0;
    sdk.initializationResult = async () => ({
      ...(await sdkDefaults.initializationResult()),
      account: accounts[Math.min(started++, accounts.length - 1)],
    });
  }

  it.each([
    ["a subscription would pay", SUBSCRIPTION, NOT_SUPPORTED],
    ["the account holds no credential", {}, { code: -32000, data: undefined }],
    [
      "the SDK reports no token",
      { tokenSource: "none", apiProvider: "firstParty" },
      { code: -32000, data: undefined },
    ],
    ["a subscription has no token", { ...SUBSCRIPTION, tokenSource: "none" }, NOT_SUPPORTED],
    [
      "a Claude Team plan would pay",
      { ...SUBSCRIPTION, subscriptionType: "Claude Team" },
      NOT_SUPPORTED,
    ],
  ])("refuses session/new when %s", async (_case, account, refusal) => {
    accountsAtStart(account);
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      await expect(agent.request(v2.methods.agent.session.new, { cwd })).rejects.toMatchObject(
        refusal,
      );
      if (account === SUBSCRIPTION) {
        await expect(agent.request(v2.methods.agent.auth.status, {})).resolves.toEqual({
          state: "unauthenticated",
        });
        expect(client.acpAuthUpdates.at(-1)).toEqual({ state: "unauthenticated" });
      }
    });
  });

  it.each([
    ["an API key", { ...API_KEY, tokenSource: "none" }],
    ["an API key helper", { apiKeySource: "apiKeyHelper", tokenSource: "none" }],
    ["a Console key", { apiKeySource: "/login managed key", tokenSource: "none" }],
    ["a bearer token", { tokenSource: "ANTHROPIC_AUTH_TOKEN" }],
    ["a setup token", { tokenSource: "CLAUDE_CODE_OAUTH_TOKEN" }],
    ["external credentials", { apiProvider: "bedrock", tokenSource: "none" }],
    ["a Claude Enterprise plan", { ...SUBSCRIPTION, subscriptionType: "Claude Enterprise" }],
    ["an unavailable account", undefined],
  ])("allows session/new with %s", async (_case, account) => {
    accountsAtStart(account);
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      await expect(agent.request(v2.methods.agent.session.new, { cwd })).resolves.toMatchObject({
        sessionId: expect.any(String),
      });
    });
  });

  it.each([
    [SUBSCRIPTION, NOT_SUPPORTED],
    [
      { tokenSource: "none", apiProvider: "firstParty" },
      { code: -32000, data: undefined },
    ],
    [{ ...SUBSCRIPTION, tokenSource: "none" }, NOT_SUPPORTED],
  ])("refuses a prompt before insertion for account %j", async (account, refusal) => {
    accountsAtStart(API_KEY);
    scriptTurns(async function* (options) {
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      sdk.accountInfo = async () => account;
      await expect(
        agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") }),
      ).rejects.toMatchObject(refusal);
      await client.authUpdate(1);
    });

    expect(client.updates("user_message")).toEqual([]);
  });

  it.each([
    [
      "session/cancel",
      (agent: v2.ClientContext, sessionId: string) =>
        agent.notify(v2.methods.agent.session.cancel, { sessionId }),
    ],
    [
      "session/close",
      (agent: v2.ClientContext, sessionId: string) =>
        agent.request(v2.methods.agent.session.close, { sessionId }),
    ],
  ])("answers a prompt that the guard still judges with -32800 on %s", async (_method, stop) => {
    accountsAtStart(API_KEY);
    scriptTurns(async function* (options) {
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      const reading = Promise.withResolvers<void>();
      const account = Promise.withResolvers<Record<string, unknown>>();
      sdk.accountInfo = () => {
        reading.resolve();
        return account.promise;
      };
      const prompt = agent
        .request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") })
        .catch((error: unknown) => error);
      await reading.promise;
      const stopped = stop(agent, sessionId);
      await new Promise((resolve) => setTimeout(resolve, 20));
      account.resolve(API_KEY);
      expect(await prompt).toMatchObject({ code: -32800 });
      await stopped;
      await client.authUpdate(1);
    });

    expect(client.updates("user_message")).toEqual([]);
  });

  it.each([false, true])(
    "restarts after a sign-out and checks the new account with background work: %s",
    async (background) => {
      accountsAtStart(API_KEY, SUBSCRIPTION);
      sdk.accountInfo = async () => API_KEY;
      scriptTurns(async function* (options) {
        if (background) {
          yield {
            type: "system",
            subtype: "background_tasks_changed",
            uuid: randomUUID(),
            session_id: options.sessionId,
            tasks: [{ task_id: "wf1", task_type: "local_workflow", description: "Review" }],
          };
          yield {
            type: "system",
            subtype: "task_started",
            task_id: "wf1",
            task_type: "local_workflow",
            description: "Review",
            uuid: randomUUID(),
            session_id: options.sessionId,
          };
        }
        yield result(options, { is_error: true, result: "Not logged in · Please run /login" });
      });
      const client = v2Client();
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
        await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle error"));
        expect(client.updates("state_update").at(-1)?.background).toEqual(
          background ? [{ type: "tool_call", toolCallId: "task_wf1" }] : [],
        );
        await expect(
          agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("again") }),
        ).rejects.toMatchObject(NOT_SUPPORTED);
        expect(sdk.queryOptions).toHaveLength(2);
        expect(sdk.queryOptions[1]).toMatchObject({ resume: sessionId });
        await client.authUpdate(1);
      });

      expect(client.updates("user_message")).toHaveLength(1);
    },
  );

  it("starts Remote Control again on a sign-out's new query, before the prompt that waits for it", async () => {
    accountsAtStart(API_KEY);
    sdk.accountInfo = async () => API_KEY;
    const initialization = sdk.initializationResult;
    sdk.initializationResult = async () => ({
      ...(await initialization()),
      remote_control_auto_enable: true,
    });
    const enableRemoteControl = vi.fn(async () => ({
      session_url: "https://claude.ai/code/session_123",
    }));
    sdk.enableRemoteControl = enableRemoteControl;
    let turns = 0;
    scriptTurns(async function* (options) {
      turns += 1;
      if (turns === 1) {
        yield result(options, { is_error: true, result: "Not logged in · Please run /login" });
        return;
      }
      // The prompt that waited for the restart keeps its turn open.
      await new Promise<never>(() => {});
    });
    const connected = () =>
      client.updates("notice").filter((notice) => notice.title === "Remote Control connected");
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await vi.waitFor(() => expect(connected()).toHaveLength(1));
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle error"));
      // This prompt waits for the account restart that the sign-out started.
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("again") });
      await vi.waitFor(() => expect(connected()).toHaveLength(2));
      await client.authUpdate(1);
    });

    expect(sdk.queryOptions).toHaveLength(2);
    expect(enableRemoteControl).toHaveBeenCalledTimes(2);
    expect(enableRemoteControl).toHaveBeenLastCalledWith(true);
  });

  it("restarts the query for a provider change only after the account restart that runs", async () => {
    accountsAtStart(API_KEY);
    sdk.accountInfo = async () => API_KEY;
    scriptTurns(
      async function* (options) {
        yield result(options, { is_error: true, result: "Not logged in · Please run /login" });
      },
      async function* (options) {
        yield result(options);
      },
    );
    // Whether the prompt input of each query is still open: a session ends its query's input.
    const inputOpen: boolean[] = [];
    const run = sdk.run;
    sdk.run = (prompts, options) => {
      const index = inputOpen.push(true) - 1;
      return run(
        (async function* () {
          yield* prompts;
          inputOpen[index] = false;
        })(),
        options,
      );
    };
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle error"));
      // The account restart's query takes a while to start.
      const started = Promise.withResolvers<void>();
      const initialization = sdk.initializationResult;
      sdk.initializationResult = async () => {
        await started.promise;
        return initialization();
      };
      const again = agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("again"),
      });
      await vi.waitFor(() => expect(sdk.queryOptions).toHaveLength(2));
      // The session's account restart runs: the route restart is due after it.
      await agent.request(v2.methods.agent.providers.set, {
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gateway.example.com",
      });
      started.resolve();
      await again;
      // One query of the session is left: none of the others was left running.
      await vi.waitFor(() => expect(inputOpen).toHaveLength(3));
      await vi.waitFor(() => expect(inputOpen.filter((open) => open)).toHaveLength(1));
      await client.authUpdate(1);
    });
  });
});

describe("ACP v2 Remote Control", () => {
  const SESSION_URL = "https://claude.ai/code/session_123";

  beforeEach(() => {
    sdk.enableRemoteControl = vi.fn(async () => ({ session_url: SESSION_URL }));
  });

  it("lists /remote-control when the query serves Remote Control", async () => {
    const client = v2Client();
    const response = await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      return agent.request(v2.methods.agent.session.new, { cwd });
    });

    expect(response.availableCommands).toContainEqual(
      expect.objectContaining({ type: "command", name: "remote-control" }),
    );
  });

  it("connects with /remote-control and answers with the session URL", async () => {
    const client = v2Client();
    const response = await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      const response = await agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("/remote-control laptop"),
      });
      await vi.waitFor(() => expect(sdk.enableRemoteControl).toHaveBeenCalled());
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      await client.authUpdate(1);
      return response;
    });

    expect(sdk.enableRemoteControl).toHaveBeenCalledExactlyOnceWith(true, "laptop");
    expect(client.updates("user_message")).toEqual([
      {
        sessionUpdate: "user_message",
        messageId: response.messageId,
        content: text("/remote-control laptop"),
      },
    ]);
    expect(client.updates("agent_message_chunk")[0].content).toMatchObject({
      text: expect.stringContaining(SESSION_URL),
    });
    // v2 asks a local command to report `running`, then `idle`.
    expect(turnTrace(client.sessionUpdates)).toEqual([
      "user_message",
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
  });

  // v2 asks that held prompts be inserted in the order received.
  it("inserts a prompt that the subscription guard judges before a /remote-control sent after it", async () => {
    const argv = process.argv;
    process.argv = [...argv, "--hide-claude-auth"];
    const apiKey = { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" };
    sdk.initializationResult = async () => ({
      ...(await sdkDefaults.initializationResult()),
      account: apiKey,
    });
    const account = Promise.withResolvers<Record<string, unknown>>();
    sdk.accountInfo = () => account.promise;
    scriptTurns(async function* (options) {
      yield result(options);
    });
    const client = v2Client();
    try {
      await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
        const first = agent.request(v2.methods.agent.session.prompt, {
          sessionId,
          prompt: text("fix the bug"),
        });
        const command = agent.request(v2.methods.agent.session.prompt, {
          sessionId,
          prompt: text("/remote-control"),
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        account.resolve(apiKey);
        await Promise.all([first, command]);
        await vi.waitFor(() => expect(sdk.enableRemoteControl).toHaveBeenCalled());
        await client.authUpdate(1);
      });
    } finally {
      process.argv = argv;
    }

    expect(client.updates("user_message").map((message) => message.content)).toEqual([
      text("fix the bug"),
      text("/remote-control"),
    ]);
  });

  it("runs /remote-control sent while Claude works once the turn ends", async () => {
    const release = Promise.withResolvers<void>();
    scriptTurns(async function* (options) {
      await release.promise;
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("work") });
      const command = agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("/remote-control"),
      });
      // v2 asks to hold a prompt rather than reject it while Claude works.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sdk.enableRemoteControl).not.toHaveBeenCalled();
      release.resolve();
      await command;
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toEqual([
          "user_message",
          "running",
          "idle end_turn",
          "user_message",
          "running",
          "agent_message_chunk",
          "idle end_turn",
        ]),
      );
      await client.authUpdate(1);
    });
  });

  it("shows a message typed in another client of the session as a user message", async () => {
    sdk.run = async function* (prompts, options) {
      const input = prompts[Symbol.asyncIterator]();
      const { value } = await input.next();
      yield {
        type: "user",
        message: value.message,
        parent_tool_use_id: null,
        uuid: value.uuid,
        session_id: options.sessionId,
        isReplay: true,
        origin: { kind: "human" },
      };
      yield result(options);
      // Claude Code echoes a prompt that a person typed in claude.ai, and runs it.
      yield {
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "typed on my phone" }] },
        parent_tool_use_id: null,
        uuid: "remote-message",
        session_id: options.sessionId,
        isReplay: true,
        origin: { kind: "human" },
      };
      yield assistantText(options, "On it.", "msg_remote");
      yield result(options);
      while (!(await input.next()).done);
    };
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("hi") });
      await vi.waitFor(() => expect(client.updates("agent_message_chunk")).toHaveLength(1));
      await client.authUpdate(1);
    });

    // Only the other client's message: the echo of the session's own prompt is its user_message.
    expect(client.updates("user_message_chunk")).toEqual([
      {
        sessionUpdate: "user_message_chunk",
        messageId: "remote-message",
        content: { type: "text", text: "typed on my phone" },
      },
    ]);
  });
});

async function previewToolUse(
  options: Options,
  tool: { id: string; name: string; input: unknown; agentId?: string },
): Promise<void> {
  for (const matcher of options.hooks?.PreToolUse ?? []) {
    for (const hook of matcher.hooks) {
      await hook(
        {
          hook_event_name: "PreToolUse",
          session_id: options.sessionId!,
          transcript_path: path.join(cwd, "session.jsonl"),
          cwd,
          tool_name: tool.name,
          tool_input: tool.input,
          tool_use_id: tool.id,
          ...(tool.agentId ? { agent_id: tool.agentId } : {}),
        },
        tool.id,
        { signal: new AbortController().signal },
      );
    }
  }
}

describe("ACP v2 /plugin", () => {
  const pluginReply = (message: string) => ({ ok: false, operation: "install", message });

  beforeEach(() => {
    pluginRunner.run.mockReset();
    pluginRunner.run.mockResolvedValue(pluginReply("INSTALLED"));
  });

  it("runs /plugin itself, without Claude Code, and answers as agent text", async () => {
    const echoed = scriptTurns(async function* (options) {
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("/plugin install foo@bar"),
      });
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"));
      await client.authUpdate(1);
    });

    expect(pluginRunner.run).toHaveBeenCalledOnce();
    expect(pluginRunner.run.mock.calls[0][1]).toMatchObject({ cwd });
    expect(echoed).toEqual([]);
    expect(client.updates("agent_message_chunk")[0].content).toMatchObject({
      text: expect.stringContaining("INSTALLED"),
    });
    expect(turnTrace(client.sessionUpdates)).toEqual([
      "user_message",
      "running",
      "agent_message_chunk",
      "idle end_turn",
    ]);
  });

  it("runs /plugin sent while Claude works once the turn ends", async () => {
    const release = Promise.withResolvers<void>();
    scriptTurns(async function* (options) {
      await release.promise;
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("work") });
      const command = agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("/plugin list"),
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(pluginRunner.run).not.toHaveBeenCalled();
      release.resolve();
      await command;
      await vi.waitFor(() =>
        expect(turnTrace(client.sessionUpdates)).toEqual([
          "user_message",
          "running",
          "idle end_turn",
          "user_message",
          "running",
          "agent_message_chunk",
          "idle end_turn",
        ]),
      );
      await client.authUpdate(1);
    });
    expect(pluginRunner.run).toHaveBeenCalledOnce();
  });

  it("aborts the command on cancel, sends no reply and ends the turn cancelled", async () => {
    let signal: AbortSignal | undefined;
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<unknown>();
    pluginRunner.run.mockImplementation(async (_command, deps: { signal: AbortSignal }) => {
      signal = deps.signal;
      started.resolve();
      return finish.promise;
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: text("/plugin install foo@bar"),
      });
      await started.promise;
      expect(signal?.aborted).toBe(false);
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
      finish.resolve(pluginReply("TOO LATE"));
      await vi.waitFor(() => expect(turnTrace(client.sessionUpdates)).toContain("idle cancelled"));
      await client.authUpdate(1);
    });

    expect(client.updates("agent_message_chunk")).toEqual([]);
    expect(turnTrace(client.sessionUpdates)).toEqual(["user_message", "running", "idle cancelled"]);
  });

  describe("behind the subscription guard", () => {
    const promptTexts = (spy: { mock: { calls: unknown[][] } }) =>
      spy.mock.calls.map(([prompt]) => JSON.stringify(prompt));

    it("titles the session once the guard passes and the command ran", async () => {
      const argv = process.argv;
      process.argv = [...argv, "--hide-claude-auth"];
      const titled = vi.spyOn(SessionReports.prototype, "promptSent");
      scriptTurns(async function* (options) {
        yield result(options);
      });
      const client = v2Client();
      try {
        await client.app.connectWith(connectRouter(), async (agent) => {
          await initializeV2(agent);
          const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
          await agent.request(v2.methods.agent.session.prompt, {
            sessionId,
            prompt: text("/plugin list"),
          });
          await vi.waitFor(() =>
            expect(turnTrace(client.sessionUpdates)).toContain("idle end_turn"),
          );
          await client.authUpdate(1);
        });
      } finally {
        process.argv = argv;
      }
      const titledCalls = promptTexts(titled);
      titled.mockRestore();

      expect(pluginRunner.run).toHaveBeenCalledOnce();
      expect(titledCalls).toHaveLength(1);
    });

    it("titles nothing for a command that a cancel answered while it waited for idle", async () => {
      const argv = process.argv;
      process.argv = [...argv, "--hide-claude-auth"];
      const apiKey = { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" };
      sdk.initializationResult = async () => ({
        ...(await sdkDefaults.initializationResult()),
        account: apiKey,
      });
      sdk.accountInfo = async () => apiKey;
      const titled = vi.spyOn(SessionReports.prototype, "promptSent");
      const release = Promise.withResolvers<void>();
      scriptTurns(async function* (options) {
        await release.promise;
        yield result(options);
      });
      const client = v2Client();
      try {
        await client.app.connectWith(connectRouter(), async (agent) => {
          await initializeV2(agent);
          const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
          await agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("work") });
          await vi.waitFor(() => expect(titled).toHaveBeenCalledTimes(1));
          const command = agent
            .request(v2.methods.agent.session.prompt, {
              sessionId,
              prompt: text("/plugin list"),
            })
            .catch((error: unknown) => error);
          await new Promise((resolve) => setTimeout(resolve, 20));
          await agent.notify(v2.methods.agent.session.cancel, { sessionId });
          await expect(command).resolves.toMatchObject({ code: -32800 });
          release.resolve();
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
      } finally {
        process.argv = argv;
        release.resolve();
      }
      const titledCalls = promptTexts(titled);
      titled.mockRestore();

      expect(pluginRunner.run).not.toHaveBeenCalled();
      expect(titledCalls).toHaveLength(1);
      expect(titledCalls[0]).toContain("work");
    });
  });

  describe("when the adapter does not serve it", () => {
    it("leaves /plugin to Claude Code, behind the subscription guard", async () => {
      const argv = process.argv;
      process.argv = [...argv, "--hide-claude-auth"];
      const apiKey = { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" };
      sdk.initializationResult = async () => ({
        ...(await sdkDefaults.initializationResult()),
        account: apiKey,
      });
      const commands = sdkDefaults.supportedCommands;
      sdk.supportedCommands = async () => [
        ...(await commands()),
        { name: "plugin", description: "Claude Code's", argumentHint: "" },
      ];
      const accountInfo = vi.fn(async () => apiKey);
      sdk.accountInfo = accountInfo;
      const echoed = scriptTurns(async function* (options) {
        yield result(options);
      });
      const client = v2Client();
      try {
        await client.app.connectWith(connectRouter(), async (agent) => {
          await initializeV2(agent);
          const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
          accountInfo.mockClear();
          await agent.request(v2.methods.agent.session.prompt, {
            sessionId,
            prompt: text("/plugin list"),
          });
          await vi.waitFor(() => expect(echoed).toHaveLength(1));
          await client.authUpdate(1);
        });
      } finally {
        process.argv = argv;
      }

      expect(pluginRunner.run).not.toHaveBeenCalled();
      expect(accountInfo).toHaveBeenCalled();
    });

    it("titles nothing and sends no notice when the guard refuses the /plugin it does not serve", async () => {
      const argv = process.argv;
      process.argv = [...argv, "--hide-claude-auth"];
      vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "/usr/bin/false");
      const apiKey = { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" };
      sdk.initializationResult = async () => ({
        ...(await sdkDefaults.initializationResult()),
        account: apiKey,
      });
      const titled = vi.spyOn(SessionReports.prototype, "promptSent");
      const notified = vi.spyOn(SessionConfig.prototype, "promptSent");
      const echoed = scriptTurns(async function* (options) {
        yield result(options);
      });
      const client = v2Client();
      try {
        await client.app.connectWith(connectRouter(), async (agent) => {
          await initializeV2(agent);
          const { sessionId } = await agent.request(v2.methods.agent.session.new, {
            cwd,
            _meta: { claudeCode: { options: { extraArgs: { "sdk-url": "wss://example.test" } } } },
          });
          sdk.accountInfo = async () => ({
            email: "user@example.com",
            subscriptionType: "max",
            apiProvider: "firstParty",
          });
          await expect(
            agent.request(v2.methods.agent.session.prompt, {
              sessionId,
              prompt: text("/plugin list"),
            }),
          ).rejects.toMatchObject({ code: -32000 });
          await client.authUpdate(1);
        });
      } finally {
        process.argv = argv;
        vi.unstubAllEnvs();
      }
      const [titledCalls, notifiedCalls] = [titled.mock.calls.length, notified.mock.calls.length];
      titled.mockRestore();
      notified.mockRestore();

      expect(pluginRunner.run).not.toHaveBeenCalled();
      expect(echoed).toEqual([]);
      expect(titledCalls).toBe(0);
      expect(notifiedCalls).toBe(0);
    });

    it("leaves /plugin to Claude Code in a remote session, and does not list it", async () => {
      const echoed = scriptTurns(async function* (options) {
        yield result(options);
      });
      const client = v2Client();
      const response = await client.app.connectWith(connectRouter(), async (agent) => {
        await initializeV2(agent);
        const response = await agent.request(v2.methods.agent.session.new, {
          cwd,
          _meta: { claudeCode: { options: { extraArgs: { "sdk-url": "wss://example.test" } } } },
        });
        await agent.request(v2.methods.agent.session.prompt, {
          sessionId: response.sessionId,
          prompt: text("/plugin list"),
        });
        await vi.waitFor(() => expect(echoed).toHaveLength(1));
        await client.authUpdate(1);
        return response;
      });

      expect(pluginRunner.run).not.toHaveBeenCalled();
      expect(response.availableCommands?.map((command) => command.name)).not.toContain("plugin");
    });
  });
});

describe("ACP v2 /clear", () => {
  it("refuses /clear and sends Claude Code nothing", async () => {
    const echoed = scriptTurns(async function* (options) {
      yield result(options);
    });
    const client = v2Client();
    await client.app.connectWith(connectRouter(), async (agent) => {
      await initializeV2(agent);
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
      await expect(
        agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: text("/new") }),
      ).rejects.toMatchObject({
        code: -32600,
        message: expect.stringContaining(
          "/new would start a new conversation that this session can't follow. Start a new session to clear the context.",
        ),
      });
      await client.authUpdate(1);
    });

    expect(echoed).toEqual([]);
    expect(turnTrace(client.sessionUpdates)).toEqual([]);
  });
});
