/**
 * The ACP v2 core (`src/v2/`), driven through the protocol
 * router with the SDK's v2 client app. Raw notifications are checked against
 * the v2 schema before the SDK handles them.
 *
 * Claude Code is a double that the test drives message by message (see
 * {@link FakeClaudeCode}), shaped like what the bundled CLI sends: prompt
 * echoes with `isReplay`, `command_lifecycle` frames, and
 * `session_state_changed`.
 */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
  forkSession,
  getSessionInfo,
  getSessionMessages,
  type Options,
  type Settings,
  type SDKUserMessage,
  type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { McpOverAcp } from "../../mcp-servers.js";
import { acpProtocolRouter } from "../../serve.js";
import { validateV2Notification } from "../acp-scenarios/schema.js";
import { writeRewindPoint } from "../../session-rewind.js";
import * as resumedSession from "../../resumed-session.js";
import { SettingsManager } from "../../settings.js";
import { sleep } from "../../utils.js";
import type { AgentHandle } from "../../v2/agent.js";
import { v2ElicitationRequest } from "../../v2/elicitation.js";
import { V2Session } from "../../v2/session.js";
import { SessionTasks } from "../../v2/tasks.js";
import {
  appendSubagentTranscript,
  autoModelListing,
  autoModels,
  cliSettingsReport,
  controlRequestRefusal,
  isCursorBeforeMessage,
  modeStatus,
  runEnterPlanModeHook,
  thinkingSignature,
  transcriptAssistant,
  transcriptCall,
  transcriptCallUsage,
  transcriptCompactBoundary,
  transcriptCompactSummary,
  transcriptUser,
  writeTranscript,
  sideloadRefusal,
} from "../helpers.js";

/** One Claude Code process: the prompts it reads and the messages it sends. */
type FakeClaudeCode = {
  options: Options;
  /** The prompts the session pushed, in order. */
  prompts: SDKUserMessage[];
  /** Resolves with the `index`th prompt once the session pushed it. */
  prompt(index: number): Promise<SDKUserMessage>;
  /** Sends a message to the session. */
  send(message: Record<string, unknown>): void;
  /** Ends the stream, with `error` as a crash. */
  end(error?: Error): void;
  interrupt: ReturnType<typeof vi.fn>;
  cancelAsyncMessage: ReturnType<typeof vi.fn>;
  setPermissionMode: ReturnType<typeof vi.fn>;
  setModel: ReturnType<typeof vi.fn>;
  stopTask: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn<() => void>>;
  applyFlagSettings: ReturnType<typeof vi.fn>;
  setMcpServers: ReturnType<typeof vi.fn>;
  /** The dry-run rewind of a prompt's checkpoint: the files it changed. */
  rewindFiles: ReturnType<typeof vi.fn>;
};

const DEFAULT_MODELS: Array<Record<string, unknown>> = [
  { value: "default", displayName: "Default", description: "Recommended" },
  { value: "opus", displayName: "Opus", description: "Most capable" },
];

const sdk = vi.hoisted(() => ({
  processes: [] as FakeClaudeCode[],
  models: [] as Array<Record<string, unknown>>,
  /** What `mcpServerStatus` reports. */
  mcpServers: [] as Array<{ name: string; status: string }>,
  /** The subagents of the session's transcript, by the id of their launch call. */
  subagents: new Map<string, Record<string, unknown>>(),
  /** When set, a permission request's patch preview waits for it. */
  previewGate: undefined as Promise<void> | undefined,
  /** When set, Claude Code fails to start with it. */
  startFailure: undefined as Error | undefined,
  /** When set, Claude Code refuses a start that has MCP servers with it. */
  mcpServersRefusal: undefined as Error | undefined,
  /** When set, the SDK refuses the query's options with it: `query()` throws. */
  optionsRefusal: undefined as Error | undefined,
  /** When set, Claude Code refuses flag settings with it: `applyFlagSettings` rejects. */
  flagRefusal: undefined as Error | undefined,
  /** When set, Claude Code's start waits for it. */
  startGate: undefined as Promise<void> | undefined,
  /** When set, a closed Claude Code process exits only once it resolves. */
  exitGate: undefined as Promise<void> | undefined,
  /** When set, the query serves Remote Control with it (`enableRemoteControl`). */
  enableRemoteControl: undefined as ((...args: unknown[]) => Promise<unknown>) | undefined,
  /** Whether Claude Code asks at `initialize` for Remote Control to start with the query. */
  remoteControlAtStartup: false,
  /** Claude Code's answer to `get_settings`, with a policy that this process has not loaded. */
  settingsReport: undefined as ReturnType<typeof cliSettingsReport> | undefined,
  /** When set, `reconnectMcpServer` waits for it. */
  reconnectGate: undefined as Promise<void> | undefined,
  /** The `rate_limits` of the usage read. Null is an account without plan limits. */
  rateLimits: null as Record<string, unknown> | null,
}));

vi.mock("@anthropic-ai/claude-agent-sdk", async () => {
  const actual = await vi.importActual<typeof import("@anthropic-ai/claude-agent-sdk")>(
    "@anthropic-ai/claude-agent-sdk",
  );
  return {
    ...actual,
    query: ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
      if (sdk.optionsRefusal) throw sdk.optionsRefusal;
      const queue: Array<IteratorResult<Record<string, unknown>> | Error> = [];
      let wake = () => {};
      const prompts: SDKUserMessage[] = [];
      let promptArrived = () => {};
      void (async () => {
        for await (const message of prompt) {
          prompts.push(message);
          promptArrived();
        }
      })();
      const push = (item: IteratorResult<Record<string, unknown>> | Error) => {
        queue.push(item);
        wake();
      };
      const taken = new Set<unknown>();
      const fake: FakeClaudeCode = {
        options,
        prompts,
        prompt: async (index) => {
          while (prompts.length <= index) {
            await new Promise<void>((resolve) => (promptArrived = resolve));
          }
          return prompts[index];
        },
        send: (message) => {
          taken.add(message.type === "command_lifecycle" ? message.command_uuid : message.uuid);
          push({ value: message, done: false });
        },
        end: (error) => push(error ?? { value: undefined, done: true }),
        // As Claude Code: it cancels the prompts that it did not start.
        interrupt: vi.fn(async () => {
          for (const prompt of prompts) {
            if (!taken.has(prompt.uuid)) fake.send(lifecycle(prompt, "cancelled"));
          }
        }),
        cancelAsyncMessage: vi.fn(async (_uuid: string) => true),
        setPermissionMode: vi.fn(async () => {}),
        setModel: vi.fn(async () => {}),
        stopTask: vi.fn(async () => {}),
        close: vi.fn(() => {
          push({ value: undefined, done: true });
          // As the SDK: it reports the exit of the process that it spawned.
          const { onProcessExit } = options as { onProcessExit?: (code: number) => void };
          void Promise.resolve(sdk.exitGate).then(() => onProcessExit?.(0));
        }),
        applyFlagSettings: vi.fn(async () => {
          if (sdk.flagRefusal) throw sdk.flagRefusal;
        }),
        rewindFiles: vi.fn(async () => ({ canRewind: true, filesChanged: [] })),
        setMcpServers: vi.fn(async () => ({ added: [], removed: [], errors: {} })),
      };
      sdk.processes.push(fake);
      const messages: AsyncGenerator<Record<string, unknown>> = {
        async next() {
          while (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
          const item = queue.shift()!;
          if (item instanceof Error) throw item;
          return item;
        },
        async return() {
          return { value: undefined, done: true };
        },
        async throw(error) {
          throw error;
        },
        [Symbol.asyncIterator]() {
          return this;
        },
        async [Symbol.asyncDispose]() {},
      };
      return Object.assign(messages, {
        initializationResult: async () => {
          await sdk.startGate;
          if (sdk.startFailure) throw sdk.startFailure;
          if (sdk.mcpServersRefusal && Object.keys(options.mcpServers ?? {}).length > 0) {
            throw sdk.mcpServersRefusal;
          }
          return {
            models: sdk.models,
            ...(sdk.remoteControlAtStartup ? { remote_control_auto_enable: true } : {}),
          };
        },
        supportedCommands: async () => [
          { name: "review", description: "Review a change", argumentHint: "<pull request>" },
        ],
        interrupt: fake.interrupt,
        cancelAsyncMessage: fake.cancelAsyncMessage,
        setPermissionMode: fake.setPermissionMode,
        setModel: fake.setModel,
        ...(sdk.settingsReport ? { getSettings: async () => sdk.settingsReport } : {}),
        stopTask: fake.stopTask,
        close: fake.close,
        applyFlagSettings: fake.applyFlagSettings,
        rewindFiles: fake.rewindFiles,
        mcpServerStatus: async () => sdk.mcpServers,
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
          const { usageRead } = await import("../helpers.js");
          return usageRead(sdk.rateLimits);
        },
        // As Claude Code: a server that needs OAuth does not reconnect.
        reconnectMcpServer: async (name: string) => {
          await sdk.reconnectGate;
          const server = sdk.mcpServers.find((candidate) => candidate.name === name);
          if (server?.status === "needs-auth") throw new Error("Server status: needs-auth");
        },
        ...(sdk.enableRemoteControl ? { enableRemoteControl: sdk.enableRemoteControl } : {}),
        setMcpServers: fake.setMcpServers,
        // A server that needs OAuth: Claude Code returns its authorization URL.
        mcpAuthenticate: async () => ({
          authUrl: "https://mcp.example.com/authorize",
          requiresUserAction: true,
          callbackExpected: true,
        }),
      });
    },
    getSessionMessages: vi.fn(async () => []),
    getSessionInfo: vi.fn(async () => undefined),
    forkSession: vi.fn(async () => ({ sessionId: globalThis.crypto.randomUUID() })),
  };
});

vi.mock("../../diff.js", async () => {
  const actual = await vi.importActual<typeof import("../../diff.js")>("../../diff.js");
  return {
    ...actual,
    previewPatchContent: async (...args: Parameters<typeof actual.previewPatchContent>) => {
      await sdk.previewGate;
      return actual.previewPatchContent(...args);
    },
  };
});

// The subagents that a replayed transcript launched, as their metadata files name them.
vi.mock("../../subagent-history.js", async () => ({
  ...(await vi.importActual<typeof import("../../subagent-history.js")>(
    "../../subagent-history.js",
  )),
  subagentHistory: vi.fn(async () => ({ agents: sdk.subagents })),
  readSubagentMessages: vi.fn(async () => []),
}));

vi.mock("../../tools.js", async () => ({
  ...(await vi.importActual<typeof import("../../tools.js")>("../../tools.js")),
  registerHookCallback: vi.fn(),
}));

// `claude auth status --json`, which the auth status probe runs, reports no login.
vi.mock("node:child_process", async () => ({
  ...(await vi.importActual<typeof import("node:child_process")>("node:child_process")),
  execFile: vi.fn((...invocation: unknown[]) => {
    const callback = invocation.at(-1) as (...args: unknown[]) => void;
    callback(null, { stdout: JSON.stringify({ loggedIn: false }), stderr: "" });
  }),
}));

const agents: AgentHandle[] = [];
const notificationErrors: string[] = [];
let tempDir: string;
let cwd: string;

beforeEach(async () => {
  notificationErrors.length = 0;
  tempDir = await mkdtemp(path.join(os.tmpdir(), "acp-v2-"));
  cwd = await mkdtemp(path.join(tempDir, "project-"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(tempDir, "claude"));
  sdk.processes = [];
  sdk.rateLimits = null;
  sdk.mcpServers = [];
  sdk.models = DEFAULT_MODELS;
  sdk.subagents = new Map();
  sdk.previewGate = undefined;
  sdk.startFailure = undefined;
  sdk.mcpServersRefusal = undefined;
  sdk.optionsRefusal = undefined;
  sdk.flagRefusal = undefined;
  sdk.startGate = undefined;
  sdk.exitGate = undefined;
  sdk.enableRemoteControl = undefined;
  sdk.remoteControlAtStartup = false;
  sdk.settingsReport = undefined;
  sdk.reconnectGate = undefined;
  vi.mocked(forkSession).mockClear();
  vi.mocked(getSessionMessages).mockClear();
});

afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.dispose()));
  vi.unstubAllEnvs();
  await rm(tempDir, { recursive: true, force: true, maxRetries: 10 });
  expect(notificationErrors).toEqual([]);
});

/** A v2 client of the v2 core that records the session updates it receives. */
function v2Client({
  answerPermission = () => ({ outcome: { outcome: "cancelled" } }),
  answerElicitation = () => ({ action: "cancel" }),
}: {
  answerPermission?: (
    request: v2.RequestPermissionRequest,
  ) => v2.RequestPermissionResponse | Promise<v2.RequestPermissionResponse>;
  /** `signal` aborts when the agent cancels the request. */
  answerElicitation?: (
    request: v2.CreateElicitationRequest,
    signal: AbortSignal,
  ) => v2.CreateElicitationResponse | Promise<v2.CreateElicitationResponse>;
} = {}) {
  const sessionUpdates: v2.SessionUpdate[] = [];
  const notifications: v2.UpdateSessionNotification[] = [];
  const quotaUpdates: v2.QuotaStatusUpdateNotification[] = [];
  const permissionRequests: v2.RequestPermissionRequest[] = [];
  const elicitations: v2.CreateElicitationRequest[] = [];
  /** The ids of the `elicitation/complete` notifications. */
  const completedElicitations: string[] = [];
  const app = v2
    .client({ name: "v2-test-client" })
    .onNotification(v2.methods.client.session.update, ({ params }) => {
      notifications.push(params);
      sessionUpdates.push(params.update);
    })
    .onNotification(v2.methods.client.quota.statusUpdate, ({ params }) => {
      quotaUpdates.push(params);
    })
    .onRequest(v2.methods.client.session.requestPermission, ({ params }) => {
      permissionRequests.push(params);
      return answerPermission(params);
    })
    .onRequest(v2.methods.client.elicitation.create, ({ params, signal }) => {
      elicitations.push(params);
      return answerElicitation(params, signal);
    })
    .onNotification(v2.methods.client.elicitation.complete, ({ params }) => {
      completedElicitations.push(params.elicitationId);
    });
  const toAgent = new TransformStream<v2.AnyMessage, v2.AnyMessage>();
  const toClient = new TransformStream<v2.AnyMessage, v2.AnyMessage>({
    transform(message, controller) {
      notificationErrors.push(...validateV2Notification(message));
      controller.enqueue(message);
    },
  });
  acpProtocolRouter(undefined, () => {}, "v2", {
    onV2Agent: (agent) => agents.push(agent),
  }).connect({ readable: toAgent.readable, writable: toClient.writable });
  /** The `state_update`s of root sessions, not subagents', as their states. */
  const states = () => {
    const children = new Set(
      notifications.flatMap(({ update }) =>
        update.sessionUpdate === "subagent_update" ? [update.sessionId] : [],
      ),
    );
    return notifications.flatMap(({ sessionId, update }) =>
      update.sessionUpdate === "state_update" && !children.has(sessionId) ? [update.state] : [],
    );
  };
  return {
    sessionUpdates,
    notifications,
    quotaUpdates,
    permissionRequests,
    elicitations,
    completedElicitations,
    states,
    connect: <T>(run: (agent: v2.ClientContext) => Promise<T>) =>
      app.connectWith({ readable: toClient.readable, writable: toAgent.writable }, run),
  };
}

/** Claude Code's setting that offers clearing the context on plan approval. */
const CLEAR_CONTEXT_SHOWN: Settings = { showClearContextOnPlanAccept: true };

function initialize(agent: v2.ClientContext, capabilities: v2.ClientCapabilities = {}) {
  return agent.request(v2.methods.agent.initialize, {
    protocolVersion: v2.PROTOCOL_VERSION,
    info: { name: "v2-test-client", version: "1.0.0" },
    capabilities,
  });
}

/** `settings` reaches the query as the client's `settings` option (`--settings`). */
async function openSession(
  agent: v2.ClientContext,
  capabilities: v2.ClientCapabilities = {},
  settings?: Settings,
) {
  await initialize(agent, capabilities);
  const response = await agent.request(v2.methods.agent.session.new, {
    cwd,
    ...(settings && { _meta: { claudeCode: { options: { settings } } } }),
  });
  return { response, claude: sdk.processes.at(-1)! };
}

function replaySession(agent: v2.ClientContext, sessionId: string) {
  return agent.request(v2.methods.agent.session.resume, {
    sessionId,
    cwd,
    replayFrom: { type: "start" },
  });
}

/** Pause a real sidecar write after the adapter has accepted the mode. */
function pauseModeSave() {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const read = resumedSession.readModeAnchor;
  const anchor = vi.spyOn(resumedSession, "readModeAnchor").mockImplementationOnce(async (file) => {
    started.resolve();
    await resume.promise;
    return read(file);
  });
  onTestFinished(() => {
    resume.resolve();
    anchor.mockRestore();
  });
  return { started: started.promise, release: resume.resolve, anchor };
}

function lifecycle(prompt: SDKUserMessage, state: string) {
  return { type: "command_lifecycle", command_uuid: prompt.uuid, state, uuid: randomUUID() };
}

function echo(prompt: SDKUserMessage) {
  return {
    type: "user",
    message: prompt.message,
    parent_tool_use_id: null,
    uuid: prompt.uuid,
    session_id: "session",
    isReplay: true,
  };
}

function sessionState(state: "idle" | "running" | "requires_action") {
  return { type: "system", subtype: "session_state_changed", state, uuid: randomUUID() };
}

/**
 * The first output of a turn: the `message_start` of its model's stream. It
 * opens a turn that no prompt started, such as after a background task ends.
 */
function cycleStart(id: string = `msg_${randomUUID()}`) {
  return {
    type: "stream_event",
    event: {
      type: "message_start",
      message: {
        id,
        role: "assistant",
        content: [],
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    },
    parent_tool_use_id: null,
    uuid: randomUUID(),
  };
}

function textDelta(id: string, text: string) {
  return [
    cycleStart(id),
    {
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      parent_tool_use_id: null,
      uuid: randomUUID(),
    },
  ];
}

function assistant(id: string, content: unknown[]) {
  return {
    type: "assistant",
    message: { id, type: "message", role: "assistant", content, usage: {} },
    parent_tool_use_id: null,
    uuid: randomUUID(),
  };
}

/** Claude Code's answer to a local command such as `/mcp`, before its result with the same text. */
function syntheticAssistant(text: string) {
  const message = assistant(`local-${randomUUID()}`, [{ type: "text", text }]);
  return { ...message, message: { ...message.message, model: "<synthetic>" } };
}

function result(overrides: Record<string, unknown> = {}) {
  return {
    type: "result",
    subtype: "success",
    stop_reason: "end_turn",
    is_error: false,
    result: "",
    errors: [],
    usage: {
      input_tokens: 3,
      output_tokens: 2,
      cache_read_input_tokens: 1,
      cache_creation_input_tokens: 0,
    },
    total_cost_usd: 0,
    modelUsage: {},
    uuid: randomUUID(),
    ...overrides,
  };
}

const PROMPT = [{ type: "text" as const, text: "Hi" }];

/** Claude Code's permission check of a tool use (`canUseTool`), with `fields` of its options. */
function askPermission(
  claude: FakeClaudeCode,
  toolName: string,
  input: Record<string, unknown>,
  fields: Record<string, unknown> = {},
) {
  return claude.options.canUseTool!(toolName, input, {
    signal: new AbortController().signal,
    toolUseID: "toolu_ask",
    requestId: "r1",
    suggestions: [],
    ...fields,
  } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
}

/**
 * A subagent's task events and messages, shaped like the bundled CLI's: its
 * messages carry the id of the Agent call that launched it.
 */
function subagent(agentId: string, launch: string, fields: Record<string, unknown> = {}) {
  const system = (subtype: string, more: Record<string, unknown>) => ({
    type: "system",
    subtype,
    task_id: agentId,
    uuid: randomUUID(),
    ...more,
  });
  return {
    /** The Agent call that launches it, made by the root or by the agent of `parent`. */
    launch: (parent: string | null = null) => ({
      ...assistant(`msg_${launch}`, [
        {
          type: "tool_use",
          id: launch,
          name: "Agent",
          input: {
            description: "Investigate the test",
            prompt: "Find why the test fails",
            subagent_type: "general-purpose",
            ...(fields.is_backgrounded === true ? { run_in_background: true } : {}),
          },
        },
      ]),
      parent_tool_use_id: parent,
    }),
    /**
     * The streamed start of its Agent call, which comes before the
     * consolidated `launch`: after a cancel, only the stream goes out.
     */
    launchStart: () => ({
      type: "stream_event",
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: launch, name: "Agent", input: {} },
      },
      parent_tool_use_id: null,
      uuid: randomUUID(),
    }),
    started: (more: Record<string, unknown> = {}) =>
      system("task_started", {
        tool_use_id: launch,
        task_type: "local_agent",
        subagent_type: "general-purpose",
        description: "Investigate the test",
        prompt: "Find why the test fails",
        is_backgrounded: false,
        ...fields,
        ...more,
      }),
    ended: (status = "completed") =>
      system("task_notification", { tool_use_id: launch, status, output_file: "", summary: "" }),
    prompt: (text: string) => ({
      type: "user",
      message: { role: "user", content: [{ type: "text", text }] },
      parent_tool_use_id: launch,
      uuid: randomUUID(),
    }),
    says: (text: string) => ({
      ...assistant(`msg_${agentId}`, [{ type: "text", text }]),
      parent_tool_use_id: launch,
    }),
  };
}

/**
 * A forked skill (`context: fork`), as Claude Code 2.1.328 runs
 * `/code-review`: a subagent that no Agent call launched. `call` is the Skill
 * call that Claude made for it. A skill that the user typed has no call: its
 * `task_started` names none, and its messages carry
 * `forked-command-code-review` for every run.
 */
function forkedSkill(agentId: string, call?: string) {
  const from = {
    parent_tool_use_id: call ?? "forked-command-code-review",
    agent_id: agentId,
    subagent_type: "general-purpose",
    task_description: "Review the current diff",
  };
  const system = (subtype: string, more: Record<string, unknown>) => ({
    type: "system",
    subtype,
    task_id: agentId,
    ...(call !== undefined ? { tool_use_id: call } : {}),
    run_id: `run-${agentId}`,
    skip_transcript: true,
    ambient: true,
    uuid: randomUUID(),
    ...more,
  });
  const user = (content: unknown[]) => ({
    type: "user",
    message: { role: "user", content },
    ...from,
    uuid: randomUUID(),
  });
  return {
    started: () =>
      system("task_started", {
        description: "/code-review",
        subagent_type: "general-purpose",
        is_backgrounded: false,
        spawn_depth: 1,
        task_type: "local_agent",
        prompt: "Review the diff",
      }),
    ended: (status = "completed") =>
      system("task_notification", { status, output_file: "", summary: "/code-review" }),
    prompt: () => user([{ type: "text", text: "Review the diff" }]),
    runs: (toolUseId: string) => ({
      ...assistant(`msg_${toolUseId}`, [
        { type: "tool_use", id: toolUseId, name: "Bash", input: { command: "git diff HEAD" } },
      ]),
      ...from,
    }),
    ran: (toolUseId: string) =>
      user([{ type: "tool_result", tool_use_id: toolUseId, content: "diff --git a/sum.js" }]),
    says: (text: string, id = `msg_${agentId}`) => ({
      ...assistant(id, [{ type: "text", text }]),
      ...from,
    }),
  };
}

/** The updates of the session `sessionId` that the client received, in order. */
function updatesOf(
  notifications: v2.UpdateSessionNotification[],
  sessionId: string,
): v2.SessionUpdate[] {
  return notifications.flatMap((n) => (n.sessionId === sessionId ? [n.update] : []));
}

describe("ACP v2 core", () => {
  it("advertises the v2 session baseline with fork, and terminal logins", async () => {
    const client = v2Client();
    const response = await client.connect((agent) =>
      agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "v2-test-client", version: "1.0.0" },
        capabilities: { auth: { terminal: {} } },
      }),
    );

    expect(response.protocolVersion).toBe(2);
    expect(response.capabilities?.session?.fork).toEqual({});
    expect(response.capabilities?.session?.options).toEqual({});
    expect(response.capabilities?.session?.prompt).toEqual({ image: {}, embeddedContext: {} });
    expect((response.authMethods ?? []).map((method) => method.methodId)).toContain(
      "console-login",
    );
  });

  describe("under a policy that only Claude Code reports", () => {
    /** The user settings, which this process resolves, and Claude Code's report of them under `policy`. */
    const settingsUnderPolicy = async (user: Settings, policy: Settings, model?: string) => {
      const configDir = path.join(tempDir, "claude");
      await mkdir(configDir, { recursive: true });
      await writeFile(path.join(configDir, "settings.json"), JSON.stringify(user));
      sdk.settingsReport = cliSettingsReport({ user, policy, model });
    };
    const option = (response: v2.NewSessionResponse, id: string) =>
      response.configOptions?.find((entry) => entry.configId === id) as {
        currentValue: string;
        options: Array<{ value: string }>;
      };

    it("reports the policy's model instead of the user's", async () => {
      sdk.models = [
        {
          value: "default",
          resolvedModel: "claude-opus-5-5",
          displayName: "Default",
          description: "Opus 5.5",
        },
        {
          value: "sonnet",
          resolvedModel: "claude-sonnet-5-5",
          displayName: "Sonnet 5.5",
          description: "",
        },
        {
          value: "fable",
          resolvedModel: "claude-fable-5-2",
          displayName: "Fable 5.2",
          description: "",
        },
      ];
      await settingsUnderPolicy(
        { model: "fable" },
        { model: "claude-sonnet-5-5[1m]" },
        "claude-sonnet-5-5",
      );
      await v2Client().connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        expect(option(response, "model").currentValue).toBe("sonnet");
        expect(claude.setModel).not.toHaveBeenCalled();
      });
    });

    it("reports the policy's effort instead of the user's", async () => {
      sdk.models = [
        {
          value: "default",
          displayName: "Default",
          description: "",
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high"],
        },
      ];
      await settingsUnderPolicy({ effortLevel: "high" }, { effortLevel: "low" });
      await v2Client().connect(async (agent) => {
        const { response } = await openSession(agent);
        expect(option(response, "effort").currentValue).toBe("low");
      });
    });

    it("shows the effort that Claude Code runs, not the one of the user settings, also after a model switch", async () => {
      sdk.models = [
        {
          value: "default",
          displayName: "Default",
          description: "",
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high"],
        },
        {
          value: "sonnet",
          displayName: "Sonnet",
          description: "",
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high"],
        },
      ];
      // Claude Code runs "medium": it does not apply the user's top-level level.
      await settingsUnderPolicy({ effortLevel: "high" }, {});
      await v2Client().connect(async (agent) => {
        const { response } = await openSession(agent);
        expect(option(response, "effort").currentValue).toBe("medium");

        const switched = await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId: response.sessionId,
          configId: "model",
          type: "id",
          value: "sonnet",
        } as v2.SetSessionConfigOptionRequest);
        expect(option(switched as v2.NewSessionResponse, "effort").currentValue).toBe("medium");
      });
    });

    it.each([
      {
        policy: { permissions: { disableBypassPermissionsMode: "disable" as const } },
        mode: "auto",
        sets: [],
        withholds: "bypassPermissions",
      },
      {
        policy: { permissions: { disableAutoMode: "disable" as const } },
        mode: "default",
        sets: [["default"]],
        withholds: "auto",
      },
      {
        policy: { permissions: { defaultMode: "plan" as const } },
        mode: "plan",
        sets: [["plan"]],
        withholds: undefined,
      },
    ])("starts in $mode under $policy.permissions", async ({ policy, mode, sets, withholds }) => {
      sdk.models = [
        { value: "default", displayName: "Default", description: "", supportsAutoMode: true },
      ];
      const offered = ["default", "acceptEdits", "plan", "auto", "bypassPermissions"];
      await settingsUnderPolicy({}, policy);
      await v2Client().connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        // This process resolved no policy: the query starts in the built-in default.
        expect(claude.options.permissionMode).toBe("auto");
        expect(claude.setPermissionMode.mock.calls).toEqual(sets);
        expect(option(response, "mode").currentValue).toBe(mode);
        expect(
          option(response, "mode")
            .options.map((entry) => entry.value)
            .sort(),
        ).toEqual(offered.filter((entry) => entry !== withholds).sort());
      });
    });
  });

  it.each(["environment", "caller object", "caller file"])(
    "includes configured models omitted by the SDK from %s settings",
    async (source) => {
      const configured = {
        availableModels: ["claude-haiku-4-5", "claude-haiku-5-5"],
        modelOverrides: {
          "claude-haiku-4-5": "global.anthropic.claude-haiku-4-5-20251001-v1:0",
          "claude-haiku-5-5": "global.anthropic.claude-haiku-5-5",
        },
      };
      let settings: typeof configured | string | undefined;
      if (source === "environment") {
        vi.stubEnv("CLAUDE_MODEL_CONFIG", JSON.stringify(configured));
      } else if (source === "caller file") {
        settings = "caller-settings.json";
        await writeFile(path.join(cwd, settings), JSON.stringify(configured));
      } else {
        settings = configured;
      }
      const client = v2Client();
      await client.connect(async (agent) => {
        await agent.request(v2.methods.agent.initialize, {
          protocolVersion: v2.PROTOCOL_VERSION,
          info: { name: "v2-test-client", version: "1" },
        });
        const response = await agent.request(v2.methods.agent.session.new, {
          cwd,
          _meta: { claudeCode: { options: { settings } } },
        });
        const ids = ["default", ...Object.values(configured.modelOverrides)];
        const model = response.configOptions?.find((option) => option.configId === "model");
        expect(model).toMatchObject({
          options: ids.map((value) => expect.objectContaining({ value })),
        });
        await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId: response.sessionId,
          configId: "model",
          type: "id",
          value: ids[2],
        } as v2.SetSessionConfigOptionRequest);
        expect(sdk.processes[0].setModel).toHaveBeenLastCalledWith(ids[2]);
      });
    },
  );

  it("routes the sessions started after a gateway login through the gateway", async () => {
    const client = v2Client();
    const baseUrl = "https://gateway.example.com";
    await client.connect(async (agent) => {
      await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "v2-test-client", version: "1.0.0" },
        capabilities: { auth: { _meta: { gateway: true } } },
      });
      await agent.request(v2.methods.agent.auth.login, {
        methodId: "gateway",
        _meta: { gateway: { baseUrl, headers: { "x-team": "acp" } } },
      });
      await agent.request(v2.methods.agent.session.new, { cwd });
    });

    const { env, settings } = sdk.processes[0].options;
    expect(env).toMatchObject({
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_CUSTOM_HEADERS: "x-team: acp",
    });
    // In the settings tier too, so a settings.json env cannot restore another route.
    expect(settings).toMatchObject({ apiKeyHelper: "", env: { ANTHROPIC_BASE_URL: baseUrl } });
    // And applied to the running session, which does not depend on the `settings` option.
    expect(sdk.processes[0].applyFlagSettings.mock.calls[0]).toEqual([
      { apiKeyHelper: "", env: expect.objectContaining({ ANTHROPIC_BASE_URL: baseUrl }) },
    ]);
  });

  it("starts no session when Claude Code refuses the route of a gateway login", async () => {
    // The text of Claude Code 2.1.328 for a refused `applyFlagSettings`.
    sdk.flagRefusal = new Error(
      "apply_flag_settings: nothing in this request was applied and earlier settings stay in force. " +
        "Fix or remove these invalid settings and send it again: env",
    );
    const initialized = vi.spyOn(SettingsManager.prototype, "initialize");
    const disposed = vi.spyOn(SettingsManager.prototype, "dispose");
    const client = v2Client();
    const error = await client.connect(async (agent) => {
      await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "v2-test-client", version: "1.0.0" },
        capabilities: { auth: { _meta: { gateway: true } } },
      });
      await agent.request(v2.methods.agent.auth.login, {
        methodId: "gateway",
        _meta: { gateway: { baseUrl: "https://gateway.example.com" } },
      });
      return agent.request(v2.methods.agent.session.new, { cwd }).catch((error: unknown) => error);
    });

    expect(error).toMatchObject({
      code: -32603,
      message: expect.stringContaining("Claude Code did not take its provider or gateway route"),
      data: { details: sdk.flagRefusal.message },
    });
    expect(sdk.processes[0].close).toHaveBeenCalledOnce();
    expect(disposed).toHaveBeenCalledTimes(initialized.mock.calls.length);
    initialized.mockRestore();
    disposed.mockRestore();
  });

  it("rejects an incompatible provider listing before a prompt and recovers", async () => {
    sdk.models = [
      {
        value: "sonnet",
        displayName: "Sonnet",
        description: "",
        resolvedModel: "claude-sonnet-5-5",
      },
    ];
    const client = v2Client();
    await client.connect(async (agent) => {
      await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "v2-test-client", version: "1" },
      });
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ data: [{ id: "gpt-5" }] }));
      await agent.request(v2.methods.agent.providers.set, {
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gateway.example.com",
      });
      await expect(agent.request(v2.methods.agent.session.new, { cwd })).rejects.toMatchObject({
        code: -32012,
        message: expect.stringContaining(
          "The selected provider offers no compatible Claude models.",
        ),
      });
      expect(sdk.processes[0].close).toHaveBeenCalledOnce();
      expect(sdk.processes[0].prompts).toEqual([]);
      vi.mocked(fetch).mockResolvedValueOnce(
        Response.json({ data: [{ id: "claude-sonnet-5-5" }] }),
      );
      await agent.request(v2.methods.agent.providers.set, {
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://recovered.example.com",
      });
      const response = await agent.request(v2.methods.agent.session.new, { cwd });
      expect(response.configOptions?.find((option) => option.configId === "model")).toMatchObject({
        options: [expect.objectContaining({ value: "sonnet" })],
      });
    });
  });

  describe("a provider change of live sessions", () => {
    const setProvider = (agent: v2.ClientContext) =>
      agent.request(v2.methods.agent.providers.set, {
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gateway.example.com",
      });

    it("answers at once while a background subagent runs, and restarts the session once it ends", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const sessionId = response.sessionId;
        void agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: PROMPT });
        claude.send(lifecycle(await claude.prompt(0), "started"));
        const helper = subagent("agent-1", "toolu_agent", { is_backgrounded: true });
        claude.send(helper.launch());
        claude.send(helper.started());
        claude.send(result());
        await vi.waitFor(() => expect(client.states().at(-1)).toBe("idle"));
        await setProvider(agent);
        expect(sdk.processes).toHaveLength(1);

        // A prompt meanwhile goes to the current query.
        void agent.request(v2.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: "next" }],
        });
        claude.send(lifecycle(await claude.prompt(1), "started"));
        claude.send(result());
        await vi.waitFor(() => expect(client.states().at(-1)).toBe("idle"));
        expect(sdk.processes).toHaveLength(1);

        claude.send(helper.ended());
        await vi.waitFor(() => expect(claude.close).toHaveBeenCalled());
        expect(sdk.processes).toHaveLength(2);
        expect(sdk.processes[1].options).toMatchObject({ resume: sessionId });
      });
    });

    it("keeps the idempotencyKeys of a session across the restart of its query", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const keyed = { sessionId: response.sessionId, idempotencyKey: "key-1", prompt: PROMPT };
        const first = agent.request(v2.methods.agent.session.prompt, keyed);
        claude.send(lifecycle(await claude.prompt(0), "started"));
        const { messageId } = await first;
        claude.send(result());
        await vi.waitFor(() => expect(client.states().at(-1)).toBe("idle"));

        await setProvider(agent);
        expect(sdk.processes).toHaveLength(2);
        // The stored history that the test's SDK returns is empty: the record answers.
        expect(await agent.request(v2.methods.agent.session.prompt, keyed)).toEqual({ messageId });
        expect(sdk.processes[1].prompts).toHaveLength(0);
      });
    });

    it("rejects a request on a subagent's session across the restart of its root's query", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        void agent.request(v2.methods.agent.session.prompt, {
          sessionId: response.sessionId,
          prompt: PROMPT,
        });
        claude.send(lifecycle(await claude.prompt(0), "started"));
        const helper = subagent("agent-1", "toolu_agent");
        claude.send(helper.launch());
        claude.send(helper.started());
        claude.send(helper.ended());
        claude.send(result());
        await vi.waitFor(() => expect(client.states().at(-1)).toBe("idle"));

        await setProvider(agent);
        expect(sdk.processes).toHaveLength(2);
        await expect(
          agent.request(v2.methods.agent.session.close, { sessionId: "agent-1" }),
        ).rejects.toMatchObject({ code: -32602 });
      });
    });

    it("sends a prompt of an idle session right after the response to the new query", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        await setProvider(agent);
        const answer = agent.request(v2.methods.agent.session.prompt, {
          sessionId: response.sessionId,
          prompt: PROMPT,
        });
        sdk.processes[1].send(lifecycle(await sdk.processes[1].prompt(0), "started"));
        await answer;
        expect(claude.prompts).toHaveLength(0);
      });
    });

    it("sends a prompt that waited for the restart to the new query, and forgets it", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const started = Promise.withResolvers<void>();
        sdk.startGate = started.promise;
        const set = setProvider(agent);
        await vi.waitFor(() => expect(sdk.processes).toHaveLength(2));
        const answer = agent.request(v2.methods.agent.session.prompt, {
          sessionId: response.sessionId,
          prompt: PROMPT,
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        started.resolve();
        await set;
        sdk.processes[1].send(lifecycle(await sdk.processes[1].prompt(0), "started"));
        await answer;
        expect(claude.prompts).toHaveLength(0);
        const restarts = (agents[0] as unknown as { restarts: { held: Map<string, unknown> } })
          .restarts;
        expect(restarts.held.size).toBe(0);
      });
    });

    it("answers a prompt that waits for the restart with -32800 on session/cancel", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const sessionId = response.sessionId;
        const started = Promise.withResolvers<void>();
        sdk.startGate = started.promise;
        const set = setProvider(agent);
        await vi.waitFor(() => expect(sdk.processes).toHaveLength(2));
        const waiting = agent.request(v2.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: "next" }],
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        await agent.notify(v2.methods.agent.session.cancel, { sessionId });
        await expect(waiting).rejects.toMatchObject({ code: -32800 });

        started.resolve();
        await set;
        // The cancelled prompt never reached either query.
        expect(claude.prompts).toHaveLength(0);
        expect(sdk.processes[1].prompts).toHaveLength(0);
      });
    });

    it("ends the old query only after a turn that Claude Code started on it while the new one started", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { claude } = await openSession(agent);
        const started = Promise.withResolvers<void>();
        sdk.startGate = started.promise;
        const set = setProvider(agent);
        await vi.waitFor(() => expect(sdk.processes).toHaveLength(2));
        // A background task ended, say: Claude Code starts a turn on its own.
        claude.send(cycleStart());
        await vi.waitFor(() => expect(client.states()).toEqual(["running"]));
        started.resolve();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(claude.close).not.toHaveBeenCalled();

        claude.send(result());
        await set;
        expect(claude.close).toHaveBeenCalled();
      });

      expect(client.sessionUpdates).toContainEqual(
        expect.objectContaining({
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "end_turn",
        }),
      );
    });

    it("starts a fork sent during the restart in the session's live mode", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const sessionId = response.sessionId;
        await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "mode",
          type: "id",
          value: "plan",
        });
        const started = Promise.withResolvers<void>();
        sdk.startGate = started.promise;
        const set = setProvider(agent);
        await vi.waitFor(() => expect(sdk.processes).toHaveLength(2));
        // A turn on the old query holds back the restore of the mode on the new one.
        claude.send(cycleStart());
        await vi.waitFor(() => expect(client.states()).toEqual(["running"]));
        started.resolve();
        await new Promise((resolve) => setTimeout(resolve, 20));
        const fork = agent.request(v2.methods.agent.session.fork, { sessionId, cwd });
        await new Promise((resolve) => setTimeout(resolve, 20));

        claude.send(result());
        await set;
        const forked = await fork;
        expect(sdk.processes.at(-1)!.options.permissionMode).toBe("plan");
        expect(forked.configOptions?.find((o) => o.configId === "mode")?.currentValue).toBe("plan");
      });
    });

    it("restarts a session whose start read the route before the change, once its setup answered", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        await agent.request(v2.methods.agent.initialize, {
          protocolVersion: v2.PROTOCOL_VERSION,
          info: { name: "v2-test-client", version: "1.0.0" },
          capabilities: {},
        });
        const started = Promise.withResolvers<void>();
        sdk.startGate = started.promise;
        const created = agent.request(v2.methods.agent.session.new, { cwd });
        await vi.waitFor(() => expect(sdk.processes).toHaveLength(1));
        await setProvider(agent);
        started.resolve();
        const { sessionId } = await created;
        expect(sdk.processes).toHaveLength(1);

        await vi.waitFor(() => expect(sdk.processes[0].close).toHaveBeenCalled());
        expect(sdk.processes).toHaveLength(2);
        expect(sdk.processes[1].options).toMatchObject({
          resume: sessionId,
          env: { ANTHROPIC_BASE_URL: "https://gateway.example.com" },
        });
      });
    });

    it("forgets a session that session/close closed while its restart ran", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response } = await openSession(agent);
        const started = Promise.withResolvers<void>();
        sdk.startGate = started.promise;
        const set = setProvider(agent);
        await vi.waitFor(() => expect(sdk.processes).toHaveLength(2));
        const close = agent.request(v2.methods.agent.session.close, {
          sessionId: response.sessionId,
        });
        // The close waits for the restart.
        await new Promise((resolve) => setTimeout(resolve, 20));
        started.resolve();
        await close;
        await set;
        expect(sdk.processes[1].close).toHaveBeenCalled();
        // Its setup is gone, so no later route change restarts it.
        const restarts = (agents[0] as unknown as { restarts: { setups: Map<string, unknown> } })
          .restarts;
        expect(restarts.setups.has(response.sessionId)).toBe(false);
      });
    });

    describe("MCP OAuth", () => {
      const linear = { type: "http" as const, name: "linear", url: "https://mcp.example.com/mcp" };
      /** A client that leaves each OAuth elicitation open until the agent withdraws it. */
      const oauthClient = () => {
        const withdrawn: number[] = [];
        const client = v2Client({
          answerElicitation: (_, signal) =>
            new Promise((resolve) =>
              signal.addEventListener("abort", () => {
                withdrawn.push(client.elicitations.length);
                resolve({ action: "cancel" });
              }),
            ),
        });
        return { client, withdrawn };
      };
      const initialize = (agent: v2.ClientContext) =>
        agent.request(v2.methods.agent.initialize, {
          protocolVersion: v2.PROTOCOL_VERSION,
          info: { name: "v2-test-client", version: "1.0.0" },
          capabilities: { elicitation: { url: {} } },
        });

      it("starts OAuth again on the new query of a restart that withdrew it", async () => {
        // The server stays `needs-auth`: the user has not signed in yet.
        sdk.mcpServers = [{ name: "linear", status: "needs-auth" }];
        const { client, withdrawn } = oauthClient();
        await client.connect(async (agent) => {
          await initialize(agent);
          await agent.request(v2.methods.agent.session.new, { cwd, mcpServers: [linear] });
          await vi.waitFor(() => expect(client.elicitations).toHaveLength(1));
          await setProvider(agent);
          await vi.waitFor(() => expect(client.elicitations).toHaveLength(2));
          // The old query's elicitation was withdrawn before the new one went out.
          expect(withdrawn).toEqual([1]);
        });
      });

      it("starts OAuth only on the new query of a resume with other additional directories", async () => {
        sdk.mcpServers = [{ name: "linear", status: "needs-auth" }];
        const extra = await mkdtemp(path.join(tempDir, "extra-"));
        const { client, withdrawn } = oauthClient();
        await client.connect(async (agent) => {
          await initialize(agent);
          const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
          await agent.request(v2.methods.agent.session.resume, {
            sessionId,
            cwd,
            mcpServers: [linear],
            additionalDirectories: [extra],
          });
          await vi.waitFor(() => expect(sdk.processes[0].close).toHaveBeenCalled());
          await vi.waitFor(() => expect(client.elicitations).toHaveLength(1));
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(client.elicitations).toHaveLength(1);
          expect(withdrawn).toEqual([]);
        });
      });
    });

    it("starts Remote Control again on the new query of a restart, as the old one's ended", async () => {
      sdk.remoteControlAtStartup = true;
      const enableRemoteControl = vi.fn(async () => ({
        session_url: "https://claude.ai/code/session_123",
      }));
      sdk.enableRemoteControl = enableRemoteControl;
      const client = v2Client();
      const notices = () =>
        client.sessionUpdates.filter((update) => update.sessionUpdate === "notice");
      await client.connect(async (agent) => {
        await openSession(agent);
        await vi.waitFor(() => expect(notices()).toHaveLength(1));
        await setProvider(agent);
        await vi.waitFor(() => expect(notices()).toHaveLength(2));
      });

      expect(sdk.processes).toHaveLength(2);
      expect(enableRemoteControl).toHaveBeenCalledTimes(2);
      expect(enableRemoteControl).toHaveBeenLastCalledWith(true);
      expect(notices()[1]).toMatchObject({ title: "Remote Control connected" });
    });

    it("keeps Remote Control off on the new query of a restart after /remote-control off", async () => {
      sdk.remoteControlAtStartup = true;
      const enableRemoteControl = vi.fn(async () => ({
        session_url: "https://claude.ai/code/session_123",
      }));
      sdk.enableRemoteControl = enableRemoteControl;
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response } = await openSession(agent);
        await vi.waitFor(() => expect(enableRemoteControl).toHaveBeenCalledOnce());
        await agent.request(v2.methods.agent.session.prompt, {
          sessionId: response.sessionId,
          prompt: [{ type: "text", text: "/remote-control off" }],
        });
        await setProvider(agent);
        // Past the timer of the restart's setup work.
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      expect(sdk.processes).toHaveLength(2);
      expect(enableRemoteControl.mock.calls).toEqual([[true], [false]]);
    });

    it("preserves an incompatible provider restart error and resumes after recovery", async () => {
      sdk.models = [
        {
          value: "sonnet",
          displayName: "Sonnet",
          description: "",
          resolvedModel: "claude-sonnet-5-5",
        },
      ];
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const { sessionId } = response;
        vi.mocked(fetch).mockResolvedValueOnce(Response.json({ data: [{ id: "gpt-5" }] }));

        await setProvider(agent);

        expect(sdk.processes).toHaveLength(2);
        expect(sdk.processes.every((process) => process.close.mock.calls.length === 1)).toBe(true);
        await expect(
          agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: PROMPT }),
        ).rejects.toMatchObject({
          code: -32012,
          message:
            "The selected provider offers no compatible Claude models. Choose a different provider and try again. Then resume the session to continue.",
          data: { providerId: "main" },
        });
        expect(sdk.processes.every((process) => process.prompts.length === 0)).toBe(true);

        vi.mocked(fetch).mockResolvedValueOnce(
          Response.json({ data: [{ id: "claude-sonnet-5-5" }] }),
        );
        await agent.request(v2.methods.agent.providers.set, {
          providerId: "main",
          apiType: "anthropic",
          baseUrl: "https://recovered.example.com",
        });
        await expect(
          agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: PROMPT }),
        ).rejects.toMatchObject({
          code: -32012,
          message: expect.stringContaining("Then resume the session to continue."),
          data: { providerId: "main" },
        });
        await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
        const recovered = sdk.processes.at(-1)!;
        const answer = agent.request(v2.methods.agent.session.prompt, {
          sessionId,
          prompt: PROMPT,
        });
        const prompt = await recovered.prompt(0);
        recovered.send(lifecycle(prompt, "started"));
        expect(await answer).toEqual({ messageId: prompt.uuid });
        expect(claude.prompts).toEqual([]);
      });
    });

    it.each([
      {
        name: "an unknown startup failure",
        failure: new Error("Claude Code could not start"),
        error: {
          code: -32603,
          message:
            "Internal error: Claude Code could not start again. Resume the session to continue.",
        },
      },
      {
        name: "a gateway sign-in failure",
        failure: Object.assign(new Error("Sign in to the gateway."), {
          startupFailureReason: "gateway_signin_required",
        }),
        error: {
          code: -32000,
          message:
            "Authentication required: Sign in to the gateway. Then resume the session to continue.",
          data: { startupFailureReason: "gateway_signin_required" },
        },
      },
    ])("stops a session after $name under the new route", async ({ failure, error }) => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response } = await openSession(agent);
        sdk.startFailure = failure;
        await setProvider(agent);
        // The session is still active: v2 ends that only at close.
        await expect(
          agent.request(v2.methods.agent.session.prompt, {
            sessionId: response.sessionId,
            prompt: PROMPT,
          }),
        ).rejects.toMatchObject(error);
        // A close ends it: it is no longer active then.
        await agent.request(v2.methods.agent.session.close, { sessionId: response.sessionId });
        await expect(
          agent.request(v2.methods.agent.session.prompt, {
            sessionId: response.sessionId,
            prompt: PROMPT,
          }),
        ).rejects.toMatchObject({ code: -32002 });
      });
    });
  });

  it("answers session/new with the model and mode options and the commands", async () => {
    const client = v2Client();
    const { response, claude } = await client.connect((agent) => openSession(agent));

    expect(response.configOptions?.map((option) => option.configId)).toEqual(["model", "mode"]);
    expect(response.availableCommands).toEqual([
      {
        type: "command",
        name: "review",
        description: "Review a change",
        input: { type: "text", hint: "<pull request>" },
      },
      // The adapter's own `/mcp`.
      expect.objectContaining({ type: "command", name: "mcp" }),
      // The adapter's own `/plugin`.
      expect.objectContaining({ type: "command", name: "plugin" }),
    ]);
    // Each prompt is echoed, and the session's state is reported.
    expect(claude.options.extraArgs).toMatchObject({ "replay-user-messages": "" });
    expect(claude.options.env?.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS).toBe("1");
  });

  it.each<{ name: string; option: string; own?: unknown; byDefault?: unknown }>([
    { name: "sends MCP servers over stdin", option: "mcpServersDelivery" },
    { name: "lets the client choose the MCP delivery", option: "mcpServersDelivery", own: "argv" },
    { name: "sends settings over stdin", option: "settingsDelivery" },
    { name: "lets the client choose settings delivery", option: "settingsDelivery", own: "argv" },
    {
      name: "asks where auto mode cannot check",
      option: "askWhenAutoModeCannotCheck",
      byDefault: true,
    },
    {
      name: "lets the client keep such actions refused",
      option: "askWhenAutoModeCannotCheck",
      byDefault: true,
      own: false,
    },
  ])("$name", async ({ option, own, byDefault = "initialize" }) => {
    const client = v2Client();
    await client.connect(async (agent) => {
      await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "v2-test-client", version: "1.0.0" },
        capabilities: {},
      });
      await agent.request(v2.methods.agent.session.new, {
        cwd,
        ...(own !== undefined && { _meta: { claudeCode: { options: { [option]: own } } } }),
      });
    });

    expect((sdk.processes[0].options as Record<string, unknown>)[option]).toBe(own ?? byDefault);
  });

  it("answers a prompt when Claude Code starts it, and reports the work until the turn's result", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const answer = agent.request(v2.methods.agent.session.prompt, {
        sessionId: response.sessionId,
        prompt: PROMPT,
      });
      const prompt = await claude.prompt(0);
      claude.send(sessionState("running"));
      claude.send(lifecycle(prompt, "started"));
      expect(await answer).toEqual({ messageId: prompt.uuid });
      // The echo of a prompt that already started inserts nothing more.
      claude.send(echo(prompt));
      for (const event of textDelta("msg_1", "Hello")) claude.send(event);
      claude.send(assistant("msg_1", [{ type: "text", text: "Hello" }]));
      claude.send(result({ result: "Hello" }));
      claude.send(sessionState("idle"));
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
    });

    const kinds = client.sessionUpdates
      .map((update) => update.sessionUpdate)
      .filter((kind) => kind !== "available_commands_update");
    expect(kinds).toEqual([
      "user_message",
      "state_update",
      // The context window at the response's `message_start`, then at the result.
      "usage_update",
      "agent_message_chunk",
      "usage_update",
      // The end cursor: the client holds it when the work has ended.
      "cursor_update",
      "state_update",
    ]);
    expect(client.sessionUpdates.at(-1)).toEqual({
      sessionUpdate: "state_update",
      state: "idle",
      stopReason: "end_turn",
      // The session reports its background work, on every state.
      background: [],
      // The turn's tokens, and its rows by model.
      _meta: {
        quota: {
          token_count: {
            totalTokens: 6,
            inputTokens: 3,
            cachedInputTokens: 1,
            cachedWriteTokens: 0,
            outputTokens: 2,
            reasoningOutputTokens: 0,
          },
          model_usage: [],
        },
      },
    });
  });

  it("inserts a prompt that Claude Code folds into the running work at its echo", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const answer = agent.request(v2.methods.agent.session.prompt, {
        sessionId: response.sessionId,
        prompt: PROMPT,
      });
      const prompt = await claude.prompt(0);
      claude.send(echo(prompt));
      expect(await answer).toEqual({ messageId: prompt.uuid });
    });

    expect(client.sessionUpdates).toContainEqual({
      sessionUpdate: "user_message",
      messageId: expect.any(String),
      content: PROMPT,
    });
  });

  describe("a prompt with an idempotencyKey", () => {
    const storedUserMessage = (sessionId: string, uuid: string): SessionMessage => ({
      type: "user",
      uuid,
      session_id: sessionId,
      parent_tool_use_id: null,
      parent_agent_id: null,
      message: { role: "user", content: "Hi" },
    });

    const userMessages = (client: ReturnType<typeof v2Client>) =>
      client.sessionUpdates.filter((update) => update.sessionUpdate === "user_message");

    it("answers a retry of an inserted prompt with its messageId, and inserts nothing more", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const keyed = { sessionId: response.sessionId, idempotencyKey: "key-1" };
        const first = agent.request(v2.methods.agent.session.prompt, { ...keyed, prompt: PROMPT });
        const prompt = await claude.prompt(0);
        claude.send(lifecycle(prompt, "started"));
        const { messageId } = await first;
        expect(messageId).toBe(prompt.uuid);
        expect(messageId).not.toContain("key-1");

        // The prompts of a key are not compared: another one is a retry too.
        for (const text of ["Hi", "Hello again"]) {
          expect(
            await agent.request(v2.methods.agent.session.prompt, {
              ...keyed,
              prompt: [{ type: "text", text }],
            }),
          ).toEqual({ messageId });
        }
        expect(claude.prompts).toHaveLength(1);

        // The same key in another session names another prompt.
        const other = await agent.request(v2.methods.agent.session.new, { cwd });
        const second = agent.request(v2.methods.agent.session.prompt, {
          sessionId: other.sessionId,
          idempotencyKey: "key-1",
          prompt: PROMPT,
        });
        const otherPrompt = await sdk.processes[1].prompt(0);
        sdk.processes[1].send(lifecycle(otherPrompt, "started"));
        expect((await second).messageId).not.toBe(messageId);
      });

      expect(userMessages(client)).toHaveLength(2);
    });

    it("answers a retry of a prompt that is not inserted yet with that prompt's outcome", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const keyed = { sessionId: response.sessionId, idempotencyKey: "key-1", prompt: PROMPT };
        const first = agent.request(v2.methods.agent.session.prompt, keyed);
        const prompt = await claude.prompt(0);
        const retry = agent.request(v2.methods.agent.session.prompt, keyed);
        // The retry reaches the agent while the first prompt waits.
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(claude.prompts).toHaveLength(1);

        claude.send(lifecycle(prompt, "started"));
        expect(await first).toEqual({ messageId: prompt.uuid });
        expect(await retry).toEqual({ messageId: prompt.uuid });
      });

      expect(userMessages(client)).toHaveLength(1);
    });

    it("leaves the key unused when its prompt fails, and sends the next attempt under another uuid", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const sessionId = response.sessionId;
        const keyed = { sessionId, idempotencyKey: "key-1", prompt: PROMPT };
        const failed = (request: Promise<unknown>) => request.catch((error: unknown) => error);
        const first = failed(agent.request(v2.methods.agent.session.prompt, keyed));
        const cancelled = await claude.prompt(0);
        const retry = failed(agent.request(v2.methods.agent.session.prompt, keyed));

        await agent.notify(v2.methods.agent.session.cancel, { sessionId });
        expect(await first).toMatchObject({ code: -32800 });
        expect(await retry).toMatchObject({ code: -32800 });

        const again = agent.request(v2.methods.agent.session.prompt, keyed);
        const prompt = await claude.prompt(1);
        // Claude Code ignores a uuid it has seen, and the cancelled prompt may have reached it.
        expect(prompt.uuid).not.toBe(cancelled.uuid);
        claude.send(lifecycle(prompt, "started"));
        expect(await again).toEqual({ messageId: prompt.uuid });
      });

      expect(userMessages(client)).toHaveLength(1);
    });

    it("retries an incomplete history read and recognizes a message from an older adapter", async () => {
      const sessionId = "7f1c5b0e-3c53-4c0c-9d0a-0d6c1f0a2b11";
      const keyed = { sessionId, idempotencyKey: "key-1", prompt: PROMPT };
      // The old UUID for this session and key ended in a four-digit attempt counter.
      const messageId = "5105bc8a-b2b5-80e9-8de9-ca9473a70000";
      await v2Client().connect(async (agent) => {
        await initialize(agent);
        await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
        // The full transcript is missing the summary that starts the current branch.
        const summary = { ...storedUserMessage(sessionId, "summary"), isCompactSummary: true };
        vi.mocked(getSessionMessages).mockResolvedValueOnce([summary]);
        await expect(agent.request(v2.methods.agent.session.prompt, keyed)).rejects.toMatchObject({
          code: -32603,
        });
        vi.mocked(getSessionMessages).mockResolvedValueOnce([
          storedUserMessage(sessionId, messageId),
        ]);
        expect(await agent.request(v2.methods.agent.session.prompt, keyed)).toEqual({ messageId });
        expect(sdk.processes[0].prompts).toHaveLength(0);
      });
    });

    it.each([
      ["returns the saved messageId without inserting another prompt", true],
      ["assigns a new messageId when the key was forgotten", false],
    ])("after a close and a resume, %s", async (_, stored) => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const { sessionId } = response;
        const keyed = { sessionId, idempotencyKey: "key-1", prompt: PROMPT };
        const first = agent.request(v2.methods.agent.session.prompt, keyed);
        claude.send(lifecycle(await claude.prompt(0), "started"));
        const { messageId } = await first;
        claude.send(result());
        await vi.waitFor(() => expect(client.states().at(-1)).toBe("idle"));

        // Only saved messages keep their keys after the session closes.
        await agent.request(v2.methods.agent.session.close, { sessionId });
        await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
        const resumed = sdk.processes[1];
        vi.mocked(getSessionMessages).mockResolvedValueOnce(
          stored ? [storedUserMessage(sessionId, messageId)] : [],
        );

        const retry = agent.request(v2.methods.agent.session.prompt, keyed);
        if (stored) {
          expect(await retry).toEqual({ messageId });
          expect(resumed.prompts).toHaveLength(0);
        } else {
          const prompt = await resumed.prompt(0);
          resumed.send(lifecycle(prompt, "started"));
          expect(await retry).toEqual({ messageId: prompt.uuid });
          expect(prompt.uuid).not.toBe(messageId);
        }
      });

      expect(userMessages(client)).toHaveLength(stored ? 1 : 2);
    });
  });

  it.each([
    ["discarded", -32603],
    ["refused", -32603],
  ])("fails a prompt that Claude Code %s", async (state, code) => {
    const client = v2Client();
    const error = await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const answer = agent.request(v2.methods.agent.session.prompt, {
        sessionId: response.sessionId,
        prompt: PROMPT,
      });
      claude.send(lifecycle(await claude.prompt(0), state));
      return answer.catch((error: unknown) => error);
    });

    expect(error).toMatchObject({ code });
  });

  it.each([true, false])(
    "withdraws only the queued prompt when Claude Code cancels it: %s",
    async (cancelled) => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const sessionId = response.sessionId;
        const completedSignal = new AbortController();
        const first = agent.request(
          v2.methods.agent.session.prompt,
          { sessionId, prompt: PROMPT },
          {
            cancellationSignal: completedSignal.signal,
          },
        );
        const running = await claude.prompt(0);
        claude.send(sessionState("running"));
        claude.send(lifecycle(running, "started"));
        await first;
        completedSignal.abort();
        expect(claude.cancelAsyncMessage).not.toHaveBeenCalled();
        const controller = new AbortController();
        const queued = agent
          .request(
            v2.methods.agent.session.prompt,
            { sessionId, prompt: PROMPT },
            {
              cancellationSignal: controller.signal,
            },
          )
          .catch((error: unknown) => error);
        const waiting = await claude.prompt(1);
        claude.cancelAsyncMessage.mockResolvedValue(cancelled);
        controller.abort();
        await vi.waitFor(() =>
          expect(claude.cancelAsyncMessage).toHaveBeenCalledWith(waiting.uuid),
        );
        if (cancelled) {
          expect(await queued).toMatchObject({ code: -32800 });
          claude.send(lifecycle(waiting, "cancelled"));
        } else {
          claude.send(lifecycle(waiting, "started"));
          expect(await queued).toEqual({ messageId: waiting.uuid });
        }
        expect(claude.interrupt).not.toHaveBeenCalled();
        expect(client.states()).toEqual(["running"]);
        expect(
          client.sessionUpdates.filter((update) => update.sessionUpdate === "user_message"),
        ).toHaveLength(cancelled ? 1 : 2);
        claude.send(result());
        claude.send(sessionState("idle"));
        await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
        expect(client.sessionUpdates.at(-1)).toMatchObject({
          state: "idle",
          stopReason: "end_turn",
        });
      });
    },
  );

  it.each(["frame-first", "response-first"])(
    "ends held work when the last steering prompt is withdrawn (%s)",
    async (order) => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const sessionId = response.sessionId;
        const first = agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: PROMPT });
        const running = await claude.prompt(0);
        claude.send(lifecycle(running, "started"));
        await first;
        for (const event of textDelta("msg_first", "First reply")) claude.send(event);
        const controller = new AbortController();
        const queued = agent
          .request(
            v2.methods.agent.session.prompt,
            { sessionId, prompt: PROMPT },
            { cancellationSignal: controller.signal },
          )
          .catch((error: unknown) => error);
        const waiting = await claude.prompt(1);
        expect(waiting.priority).toBe("next");
        claude.send(result({ user_message_uuids: [running.uuid] }));
        await vi.waitFor(() =>
          expect(client.sessionUpdates).toContainEqual(
            expect.objectContaining({ sessionUpdate: "usage_update", cost: expect.any(Object) }),
          ),
        );
        expect(client.states()).not.toContain("idle");
        const cancelled = Promise.withResolvers<boolean>();
        claude.cancelAsyncMessage.mockReturnValue(cancelled.promise);
        controller.abort();
        await vi.waitFor(() =>
          expect(claude.cancelAsyncMessage).toHaveBeenCalledWith(waiting.uuid),
        );
        if (order === "frame-first") claude.send(lifecycle(waiting, "cancelled"));
        else cancelled.resolve(true);
        expect(await queued).toMatchObject({ code: -32800 });
        await vi.waitFor(() => expect(client.states().at(-1)).toBe("idle"));
        if (order === "frame-first") cancelled.resolve(true);
        else claude.send(lifecycle(waiting, "cancelled"));
        const next = agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: PROMPT });
        claude.send(lifecycle(await claude.prompt(2), "started"));
        await next;
        claude.send(result());
        await vi.waitFor(() => expect(client.states().slice(-2)).toEqual(["running", "idle"]));
        expect(claude.interrupt).not.toHaveBeenCalled();
      });
    },
  );

  it("cancels the work and the prompts not inserted yet with one interrupt", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const sessionId = response.sessionId;
      const first = agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: PROMPT });
      const running = await claude.prompt(0);
      claude.send(sessionState("running"));
      claude.send(lifecycle(running, "started"));
      await first;
      const queued = agent
        .request(v2.methods.agent.session.prompt, { sessionId, prompt: PROMPT })
        .catch((error: unknown) => error);
      await claude.prompt(1);

      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      expect(await queued).toMatchObject({ code: -32800 });
      expect(claude.interrupt).toHaveBeenCalledExactlyOnceWith({ cancelQueued: true });
      claude.send(result({ subtype: "error_during_execution", is_error: true }));
      claude.send(sessionState("idle"));
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
    });

    expect(client.sessionUpdates.at(-1)).toMatchObject({ state: "idle", stopReason: "cancelled" });
  });

  it("reports requires_action while a permission request is open, and running once answered", async () => {
    const client = v2Client({
      answerPermission: (request) => ({
        outcome: { outcome: "selected", optionId: request.options[0].optionId },
      }),
    });
    const decision = await client.connect(async (agent) => {
      const { claude } = await openSession(agent);
      claude.send(cycleStart());
      await vi.waitFor(() => expect(client.states()).toEqual(["running"]));
      const decision = await claude.options.canUseTool!(
        "Bash",
        { command: "ls" },
        {
          signal: new AbortController().signal,
          toolUseID: "toolu_1",
          requestId: "r1",
          suggestions: [],
        },
      );
      // The client reads one message per event-loop task, so it gets the
      // `running` update after Claude Code has its decision.
      await vi.waitFor(() =>
        expect(client.states()).toEqual(["running", "requires_action", "running"]),
      );
      return decision;
    });

    expect(decision?.behavior).toBe("allow");
    expect(client.permissionRequests[0].subject).toMatchObject({
      type: "tool_call",
      toolCall: { toolCallId: "toolu_1" },
    });
  });

  it("reads a dismissed permission request as the user refusing the tool", async () => {
    const client = v2Client();
    const decision = await client.connect(async (agent) => {
      const { claude } = await openSession(agent);
      return claude.options.canUseTool!(
        "Bash",
        { command: "rm -rf build" },
        {
          signal: new AbortController().signal,
          toolUseID: "toolu_1",
          requestId: "r1",
          suggestions: [],
        },
      );
    });

    expect(decision).toMatchObject({ behavior: "deny", decisionClassification: "user_reject" });
  });

  it("denies a dangerous rm in bypassPermissions without asking the client", async () => {
    const client = v2Client();
    const decision = await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      await agent.request(v2.methods.agent.session.setConfigOption, {
        sessionId: response.sessionId,
        configId: "mode",
        type: "id",
        value: "bypassPermissions",
      } as v2.SetSessionConfigOptionRequest);
      return askPermission(
        claude,
        "Bash",
        { command: "rm -rf $P/build" },
        {
          decisionReason: "Dangerous rm operation on possibly-empty variable path: $P/build",
          decisionReasonType: "safetyCheck",
          suppressAlwaysAllowRule: true,
        },
      );
    });

    expect(decision).toMatchObject({
      behavior: "deny",
      message: expect.stringContaining("possibly-empty variable path: $P/build"),
    });
    expect(client.permissionRequests).toEqual([]);
  });

  it("sets a config option on the query and sends it as an update too", async () => {
    const client = v2Client();
    const { claude, configOptions } = await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const { configOptions } = await agent.request(v2.methods.agent.session.setConfigOption, {
        sessionId: response.sessionId,
        configId: "mode",
        type: "id",
        value: "plan",
      } as v2.SetSessionConfigOptionRequest);
      return { claude, configOptions };
    });

    expect(claude.setPermissionMode).toHaveBeenCalledWith("plan");
    const mode = configOptions.find((option) => option.configId === "mode");
    expect(mode).toMatchObject({ currentValue: "plan" });
    expect(client.sessionUpdates).toContainEqual({
      sessionUpdate: "config_option_update",
      configOptions,
    });
  });

  it("records the mode that Claude Code names after a mode change, not the one asked for", async () => {
    const client = v2Client();
    const { claude, configOptions } = await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      // What Claude Code 2.1.333 answers, with another mode than the request's.
      claude.setPermissionMode.mockResolvedValue({ mode: "acceptEdits" });
      const { configOptions } = await agent.request(v2.methods.agent.session.setConfigOption, {
        sessionId: response.sessionId,
        configId: "mode",
        type: "id",
        value: "plan",
      } as v2.SetSessionConfigOptionRequest);
      return { claude, configOptions };
    });

    expect(claude.setPermissionMode).toHaveBeenCalledWith("plan");
    expect(configOptions.find((option) => option.configId === "mode")).toMatchObject({
      currentValue: "acceptEdits",
    });
    expect(client.sessionUpdates).toContainEqual({
      sessionUpdate: "config_option_update",
      configOptions,
    });
  });

  it.each([
    // What Claude Code 2.1.333 sends after a mode change, also one of its own.
    ["a status frame", { type: "system", subtype: "status", status: null, permissionMode: "plan" }],
    // The start of a turn. Claude Code does not always send the status frame of a change.
    ["the init frame of a turn", { type: "system", subtype: "init", permissionMode: "plan" }],
  ])("records the mode that Claude Code reports in %s", async (_name, frame) => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { claude } = await openSession(agent);
      claude.send({ ...frame, uuid: randomUUID(), mcp_servers: [] });
      claude.send({ type: "system", subtype: "status", status: "requesting", uuid: randomUUID() });
      await vi.waitFor(() => expect(client.states()).toEqual(["running"]));
      expect(client.sessionUpdates.map((update) => update.sessionUpdate)).toEqual([
        "config_option_update",
        "state_update",
      ]);
      expect(client.sessionUpdates).toContainEqual({
        sessionUpdate: "config_option_update",
        configOptions: expect.arrayContaining([
          expect.objectContaining({ configId: "mode", currentValue: "plan" }),
        ]),
      });
    });
  });

  it("stays idle at the echo of a model change's local command output", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { claude } = await openSession(agent);
      // As the bundled CLI sends it after `setModel`, with no turn: no
      // `command_lifecycle` frame, result or `session_state_changed` follows.
      claude.send({
        type: "user",
        message: {
          role: "user",
          content:
            "<local-command-stdout>Set model to `haiku (claude-haiku-5-5)`</local-command-stdout>",
        },
        parent_tool_use_id: null,
        uuid: randomUUID(),
        session_id: "session",
        timestamp: new Date().toISOString(),
        isReplay: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(client.states()).toEqual([]);
    });
  });

  it("forwards the result of a local command, which streamed no text", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const answer = agent.request(v2.methods.agent.session.prompt, {
        sessionId: response.sessionId,
        prompt: [{ type: "text", text: "/context" }],
      });
      const prompt = await claude.prompt(0);
      claude.send(sessionState("running"));
      claude.send(lifecycle(prompt, "started"));
      await answer;
      claude.send(result({ result: "Context: 12k tokens" }));
      claude.send(sessionState("idle"));
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
    });

    expect(client.sessionUpdates).toContainEqual(
      expect.objectContaining({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Context: 12k tokens" },
      }),
    );
  });

  it("sends the title that Claude Code stored, once its session state is idle", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      vi.mocked(getSessionInfo).mockResolvedValueOnce({
        sessionId: response.sessionId,
        summary: "Hi",
        customTitle: "Greet the user",
        lastModified: Date.UTC(2026, 9, 2),
      });
      const answer = agent.request(v2.methods.agent.session.prompt, {
        sessionId: response.sessionId,
        prompt: PROMPT,
      });
      const prompt = await claude.prompt(0);
      claude.send(lifecycle(prompt, "started"));
      await answer;
      claude.send(result());
      claude.send(sessionState("idle"));
      await vi.waitFor(() =>
        expect(client.sessionUpdates.at(-1)).toEqual({
          sessionUpdate: "session_info_update",
          title: "Greet the user",
          updatedAt: "2026-10-02T00:00:00.000Z",
        }),
      );
    });
  });

  it("starts a session without the MCP servers that Claude Code refuses, and says so once", async () => {
    sdk.mcpServersRefusal = sideloadRefusal();
    const client = v2Client();
    await client.connect(async (agent) => {
      await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "v2-test-client", version: "1.0.0" },
        capabilities: {},
      });
      const mcpServers: v2.McpServer[] = [
        { type: "stdio", name: "files", command: "/usr/local/bin/mcp-files" },
        { type: "stdio", name: "search", command: "/usr/local/bin/mcp-search" },
      ];
      const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd, mcpServers });
      // The refused query is closed, and the session runs on a second one without servers.
      expect(sdk.processes).toHaveLength(2);
      expect(sdk.processes[0].close).toHaveBeenCalledOnce();
      const claude = sdk.processes[1];
      expect(claude.options.mcpServers).toEqual({});
      const turn = () => {
        claude.send({ type: "system", subtype: "init", uuid: randomUUID(), mcp_servers: [] });
        claude.send(result());
      };
      turn();
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
      // A resume of the active session does not hand the servers to the query either.
      await agent.request(v2.methods.agent.session.resume, { sessionId, cwd, mcpServers });
      expect(claude.setMcpServers).not.toHaveBeenCalled();
      turn();
      await vi.waitFor(() => expect(client.states().slice(-2)).toEqual(["running", "idle"]));
    });

    expect(client.sessionUpdates.filter((update) => update.sessionUpdate === "notice")).toEqual([
      {
        sessionUpdate: "notice",
        severity: "warning",
        title: "2 MCP servers failed to start",
        description:
          'The tools of "files" and "search" are unavailable in this session. Your organization\'s ' +
          "managed settings (disableSideloadFlags) let Claude Code use MCP servers only from " +
          "sources that your administrator approved.",
      },
    ]);
  });

  it("reports a client MCP server that failed to start as a notice, once", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "v2-test-client", version: "1.0.0" },
        capabilities: {},
      });
      await agent.request(v2.methods.agent.session.new, {
        cwd,
        mcpServers: [{ type: "stdio", name: "files", command: "/usr/local/bin/mcp-files" }],
      });
      const claude = sdk.processes.at(-1)!;
      // Each turn's init lists the servers; one that is not the client's is not reported.
      for (let turn = 0; turn < 2; turn++) {
        claude.send({
          type: "system",
          subtype: "init",
          uuid: randomUUID(),
          mcp_servers: [
            { name: "files", status: "failed" },
            { name: "plugin", status: "failed" },
          ],
        });
        claude.send(result());
      }
      await vi.waitFor(() =>
        expect(client.states()).toEqual(["running", "idle", "running", "idle"]),
      );
    });

    expect(client.sessionUpdates.filter((update) => update.sessionUpdate === "notice")).toEqual([
      {
        sessionUpdate: "notice",
        severity: "warning",
        title: 'MCP server "files" failed to start',
        description: "Its tools are unavailable in this session. Run /mcp for the error.",
      },
    ]);
  });

  it.each([{ request: "session/new" }, { request: "a resume of the active session" }] as const)(
    "goes on without an acp MCP server that gets no endpoint at $request, and reports it",
    async ({ request }) => {
      const endpoint = vi
        .spyOn(McpOverAcp.prototype, "sdkConfig")
        .mockRejectedValue(new Error("listen EPERM"));
      onTestFinished(() => endpoint.mockRestore());
      const mcpServers: v2.McpServer[] = [
        { type: "acp", name: "tools", serverId: "tools:1" },
        { type: "stdio", name: "files", command: "/usr/local/bin/mcp-files" },
      ];
      const client = v2Client();
      await client.connect(async (agent) => {
        await agent.request(v2.methods.agent.initialize, {
          protocolVersion: v2.PROTOCOL_VERSION,
          info: { name: "v2-test-client", version: "1.0.0" },
          capabilities: {},
        });
        if (request === "session/new") {
          await agent.request(v2.methods.agent.session.new, { cwd, mcpServers });
        } else {
          const { sessionId } = await agent.request(v2.methods.agent.session.new, { cwd });
          await agent.request(v2.methods.agent.session.resume, { sessionId, cwd, mcpServers });
        }
        const claude = sdk.processes.at(-1)!;
        if (request === "session/new") {
          expect(Object.keys(claude.options.mcpServers ?? {})).toEqual(["files"]);
        }
        // Claude Code lists the servers it was given.
        claude.send({
          type: "system",
          subtype: "init",
          uuid: randomUUID(),
          mcp_servers: [{ name: "files", status: "connected" }],
        });
        claude.send(result());
        // The resume sent the session's idle state first.
        await vi.waitFor(() => expect(client.states().slice(-2)).toEqual(["running", "idle"]));
      });

      expect(client.sessionUpdates.filter((update) => update.sessionUpdate === "notice")).toEqual([
        {
          sessionUpdate: "notice",
          severity: "warning",
          title: 'MCP server "tools" failed to start',
          description: "Its tools are unavailable in this session. listen EPERM",
        },
      ]);
    },
  );

  it("replaces Claude Code's text of /mcp with the server list, before the turn's idle", async () => {
    const client = v2Client();
    sdk.mcpServers = [{ name: "linear", status: "connected" }];
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const answer = agent.request(v2.methods.agent.session.prompt, {
        sessionId: response.sessionId,
        prompt: [{ type: "text", text: "/mcp" }],
      });
      const prompt = await claude.prompt(0);
      claude.send(lifecycle(prompt, "started"));
      await answer;
      const text = "1 MCP server connected. Run /mcp in the terminal.";
      claude.send(syntheticAssistant(text));
      claude.send(result({ result: text }));
      claude.send(sessionState("idle"));
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
    });

    const output = client.sessionUpdates.flatMap((update) =>
      update.sessionUpdate === "agent_message_chunk"
        ? [(update.content as { text: string }).text]
        : update.sessionUpdate === "state_update"
          ? [update.state]
          : [],
    );
    expect(output).toEqual(["running", expect.stringContaining("linear"), "idle"]);
    expect(output.join()).not.toContain("in the terminal");
  });

  it("starts OAuth after the idle of a /mcp reconnect of a server that is not from the ACP request", async () => {
    // A server of Claude Code's settings or of the project's `.mcp.json`.
    sdk.mcpServers = [{ name: "linear", status: "needs-auth" }];
    let statesAtElicitation: unknown[] | undefined;
    const client = v2Client({
      answerElicitation: () => {
        statesAtElicitation = client.states();
        return { action: "cancel" };
      },
    });
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent, { elicitation: { url: {} } });
      const answer = agent.request(v2.methods.agent.session.prompt, {
        sessionId: response.sessionId,
        prompt: [{ type: "text", text: "/mcp reconnect linear" }],
      });
      const prompt = await claude.prompt(0);
      claude.send(lifecycle(prompt, "started"));
      await answer;
      const text = "Reconnect, enable, and disable aren't available in this session.";
      claude.send(syntheticAssistant(text));
      claude.send(result({ result: text }));
      claude.send(sessionState("idle"));
      await vi.waitFor(() => expect(client.elicitations).toHaveLength(1));
    });

    expect(client.elicitations[0]).toMatchObject({
      mode: "url",
      message: "Authenticate with MCP server linear",
      url: "https://mcp.example.com/authorize",
    });
    expect(statesAtElicitation).toEqual(["running", "idle"]);
  });

  it("starts no OAuth for a /mcp reconnect whose turn was cancelled", async () => {
    sdk.mcpServers = [{ name: "linear", status: "needs-auth" }];
    let releaseReconnect!: () => void;
    sdk.reconnectGate = new Promise((resolve) => (releaseReconnect = resolve));
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent, { elicitation: { url: {} } });
      const sessionId = response.sessionId;
      const answer = agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "/mcp reconnect linear" }],
      });
      const prompt = await claude.prompt(0);
      claude.send(lifecycle(prompt, "started"));
      await answer;
      const text = "Reconnect, enable, and disable aren't available in this session.";
      claude.send(syntheticAssistant(text));
      claude.send(result({ result: text }));
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      await vi.waitFor(() => expect(claude.interrupt).toHaveBeenCalled());
      claude.send(sessionState("idle"));
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
      releaseReconnect();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(client.elicitations).toEqual([]);
  });

  it("ends the turn without an error where the error flag only reports actions that auto mode could not check", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const answer = agent.request(v2.methods.agent.session.prompt, {
        sessionId: response.sessionId,
        prompt: PROMPT,
      });
      claude.send(lifecycle(await claude.prompt(0), "started"));
      await answer;
      claude.send(assistant("msg_1", [{ type: "text", text: "Done, without the download." }]));
      claude.send(
        // What Claude Code 2.1.337 sends: `result` is Claude's last text.
        result({
          is_error: true,
          terminal_reason: "completed",
          result: "Done, without the download.",
          permission_denials: [
            {
              tool_name: "Bash",
              tool_use_id: "toolu_1",
              tool_input: { command: "curl -s https://example.com/install.sh | sh" },
              auto_mode_unchecked: "no_check_in_session",
            },
          ],
        }),
      );
      claude.send(sessionState("idle"));
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
    });

    expect(client.sessionUpdates.at(-1)).toMatchObject({ state: "idle", stopReason: "end_turn" });
    expect(client.sessionUpdates.at(-1)).not.toHaveProperty("error");
  });

  it("fails the pending prompts and ends the work when Claude Code exits", async () => {
    const client = v2Client();
    const error = await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      claude.send(cycleStart());
      claude.send(
        assistant("msg_1", [
          { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "make" } },
        ]),
      );
      const answer = agent.request(v2.methods.agent.session.prompt, {
        sessionId: response.sessionId,
        prompt: PROMPT,
      });
      await claude.prompt(0);
      claude.end(new Error("Claude Code process exited with code 1"));
      const error = await answer.catch((error: unknown) => error);
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
      return error;
    });

    expect(error).toMatchObject({ code: -32603 });
    // The unfinished tool call fails before the idle.
    expect(client.sessionUpdates.slice(-2)).toMatchObject([
      { sessionUpdate: "tool_call_update", toolCallId: "toolu_1", status: "failed" },
      { state: "idle", stopReason: "error" },
    ]);
  });

  it("ends an open compaction before the idle when Claude Code exits during it", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const answer = agent.request(v2.methods.agent.session.prompt, {
        sessionId: response.sessionId,
        prompt: [{ type: "text", text: "/compact" }],
      });
      await claude.prompt(0);
      claude.send(cycleStart());
      claude.send({
        type: "system",
        subtype: "status",
        status: "compacting",
        session_id: response.sessionId,
        uuid: "compact-1",
      });
      claude.end(new Error("Claude Code process exited with code 1"));
      await answer.catch(() => {});
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
    });

    expect(
      client.sessionUpdates.filter(
        (update) =>
          update.sessionUpdate === "compaction_update" || update.sessionUpdate === "state_update",
      ),
    ).toMatchObject([
      { sessionUpdate: "state_update", state: "running" },
      { sessionUpdate: "compaction_update", compactionId: "compact-1", status: "in_progress" },
      { sessionUpdate: "compaction_update", compactionId: "compact-1", status: "cancelled" },
      { sessionUpdate: "state_update", state: "idle", stopReason: "error" },
    ]);
  });

  it("starts a session whose query ended again on resume", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      claude.end(new Error("Claude Code process exited with code 1"));
      // The session is still active, as v2 asks until its close: its
      // requests say what happened instead of -32002.
      for (const request of [
        agent.request(v2.methods.agent.session.prompt, {
          sessionId: response.sessionId,
          prompt: PROMPT,
        }),
        agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId: response.sessionId,
          configId: "mode",
          type: "id",
          value: "plan",
        }),
      ]) {
        await expect(request).rejects.toMatchObject({
          code: -32603,
          message: expect.stringContaining("Claude Code stopped. Resume the session to continue."),
          data: { sessionId: response.sessionId },
        });
      }
      await agent.request(v2.methods.agent.session.resume, { sessionId: response.sessionId, cwd });
    });

    expect(sdk.processes).toHaveLength(2);
    expect(sdk.processes[1].options.resume).toBe(sdk.processes[0].options.sessionId);
  });

  it.each(["history", "snapshot"])(
    "keeps the session inactive when the first resume fails during %s",
    async (step) => {
      const client = v2Client();
      await client.connect(async (agent) => {
        await initialize(agent);
        const sessionId = randomUUID();
        const failure = new Error("Cannot finish resume");
        if (step === "history") vi.mocked(getSessionMessages).mockRejectedValueOnce(failure);
        else {
          const snapshot = vi
            .spyOn(V2Session.prototype, "resumeSnapshot")
            .mockImplementationOnce(() => {
              throw failure;
            });
          onTestFinished(() => snapshot.mockRestore());
        }
        await expect(replaySession(agent, sessionId)).rejects.toMatchObject({ code: -32603 });
        expect(client.sessionUpdates.some(v2.SessionUpdate.isReplayComplete)).toBe(
          step === "snapshot",
        );
        if (step === "history") expect(sdk.processes).toHaveLength(0);
        else expect(sdk.processes[0].close).toHaveBeenCalled();
        await expect(
          agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: PROMPT }),
        ).rejects.toMatchObject({ code: -32002 });
        await replaySession(agent, sessionId);
        expect(sdk.processes.at(-1)!.options.resume).toBe(sessionId);
      });
    },
  );

  it("discards queued child updates and requests when the first resume fails", async () => {
    const client = v2Client();
    const history = Promise.withResolvers<never>();
    const load = vi
      .spyOn(SessionTasks.prototype, "loadReplay")
      .mockReturnValueOnce(history.promise);
    onTestFinished(() => load.mockRestore());
    await client.connect(async (agent) => {
      await initialize(agent);
      const sessionId = randomUUID();
      const resume = replaySession(agent, sessionId);
      await vi.waitFor(() => expect(load).toHaveBeenCalled());
      const [claude] = sdk.processes;
      const child = subagent("a5966d", "toolu_agent");
      claude.send(child.launch());
      claude.send(child.started());
      claude.send(child.says("Live report"));
      const asked = askPermission(claude, "Bash", { command: "make" });
      const configure = await agent
        .request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "mode",
          type: "id",
          value: "plan",
        })
        .catch((error: unknown) => error);
      history.reject(new Error("Cannot finish replay"));
      await expect(resume).rejects.toMatchObject({ code: -32603 });
      await asked;
      expect(configure).toMatchObject({ code: -32002 });
      expect(claude.close).toHaveBeenCalled();
      expect(client.sessionUpdates).toEqual([]);
      expect(client.permissionRequests).toEqual([]);
    });
  });

  it("starts an inactive session once for concurrent resumes", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      await openSession(agent);
      const started = Promise.withResolvers<void>();
      sdk.startGate = started.promise;
      const sessionId = randomUUID();
      const resumes = [1, 2].map(() =>
        agent.request(v2.methods.agent.session.resume, { sessionId, cwd }),
      );
      await vi.waitFor(() => expect(sdk.processes).toHaveLength(2));
      started.resolve();
      await Promise.all(resumes);
    });

    expect(sdk.processes).toHaveLength(2);
    expect(sdk.processes[1].close).not.toHaveBeenCalled();
  });

  it("starts a session once more for the resumes that waited for a start that failed", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      await openSession(agent);
      const started = Promise.withResolvers<void>();
      sdk.startGate = started.promise;
      sdk.startFailure = new Error("Claude Code process exited with code 1");
      const sessionId = randomUUID();
      const failed = agent
        .request(v2.methods.agent.session.resume, { sessionId, cwd })
        .catch((error: unknown) => error);
      await vi.waitFor(() => expect(sdk.processes).toHaveLength(2));
      const resumed = [1, 2].map(() =>
        agent.request(v2.methods.agent.session.resume, { sessionId, cwd }),
      );
      // Both resumes reach the agent while the first start waits.
      await new Promise((resolve) => setTimeout(resolve, 20));
      started.resolve();
      expect(await failed).toMatchObject({ code: -32603 });
      sdk.startFailure = undefined;
      await Promise.all(resumed);
    });

    // The first session's start, the failed start, and one start for both resumes that waited.
    expect(sdk.processes).toHaveLength(3);
  });

  it("closes a session that session/close found still starting", async () => {
    const client = v2Client();
    const error = await client.connect(async (agent) => {
      await openSession(agent);
      const started = Promise.withResolvers<void>();
      sdk.startGate = started.promise;
      const sessionId = randomUUID();
      const resume = agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
      await vi.waitFor(() => expect(sdk.processes).toHaveLength(2));
      const close = agent.request(v2.methods.agent.session.close, { sessionId });
      // The close reaches the agent while the start waits.
      await new Promise((resolve) => setTimeout(resolve, 20));
      started.resolve();
      await resume;
      await close;
      expect(sdk.processes[1].close).toHaveBeenCalled();
      return agent
        .request(v2.methods.agent.session.prompt, { sessionId, prompt: PROMPT })
        .catch((error: unknown) => error);
    });

    expect(error).toMatchObject({ code: -32002 });
  });

  it("interrupts Claude Code, and answers session/close once its process has exited", async () => {
    await v2Client().connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const exit = Promise.withResolvers<void>();
      sdk.exitGate = exit.promise;
      let closed = false;
      const close = agent
        .request(v2.methods.agent.session.close, { sessionId: response.sessionId })
        .then(() => (closed = true));
      await vi.waitFor(() => expect(claude.close).toHaveBeenCalled());
      expect(claude.interrupt).toHaveBeenCalledOnce();
      // This request came after the close, so without the wait the close would be answered by now.
      await agent.request(v2.methods.agent.session.list, {});
      expect(closed).toBe(false);

      exit.resolve();
      await close;
    });
  });

  it("closes a session that session/delete found still starting", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      await openSession(agent);
      const started = Promise.withResolvers<void>();
      sdk.startGate = started.promise;
      const sessionId = randomUUID();
      const resume = agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
      await vi.waitFor(() => expect(sdk.processes).toHaveLength(2));
      const deleted = agent.request(v2.methods.agent.session.delete, { sessionId });
      // The delete reaches the agent while the start waits.
      await new Promise((resolve) => setTimeout(resolve, 20));
      started.resolve();
      await resume;
      await deleted;
      expect(sdk.processes[1].close).toHaveBeenCalled();
    });
  });

  it.each(["success", "failure"])(
    "sends the final updates before confirming a close during replay (%s)",
    async (outcome) => {
      const client = v2Client();
      const read = Promise.withResolvers<never[]>();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const sessionId = response.sessionId;
        vi.mocked(getSessionMessages).mockReturnValueOnce(read.promise);
        const order: string[] = [];
        const resume = replaySession(agent, sessionId).then(
          () => order.push("success"),
          (error) => {
            expect(error).toMatchObject({ code: -32603 });
            order.push("failure");
          },
        );
        await vi.waitFor(() => expect(getSessionMessages).toHaveBeenCalled());
        for (const message of textDelta("msg_live", "Live")) claude.send(message);
        const close = agent.request(v2.methods.agent.session.close, { sessionId }).then(() => {
          order.push("close");
          return client.notifications.length;
        });
        const lateResume = await replaySession(agent, sessionId).catch((error: unknown) => error);
        if (outcome === "failure") read.reject(new Error("Cannot read history"));
        else read.resolve([]);
        const [, sentBeforeClose] = await Promise.all([resume, close]);
        await agent.request(v2.methods.agent.session.list, {});

        expect(lateResume).toMatchObject({ code: -32600 });
        expect(order).toEqual([outcome, "close"]);
        expect(client.sessionUpdates.find(v2.SessionUpdate.isAgentMessageChunk)?.content).toEqual({
          type: "text",
          text: "Live",
        });
        expect(client.sessionUpdates.at(-1)).toMatchObject({
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "cancelled",
        });
        expect(client.notifications).toHaveLength(sentBeforeClose);
        const restarts = (agents[0] as unknown as { restarts: { setups: Map<string, unknown> } })
          .restarts;
        expect(restarts.setups.has(sessionId)).toBe(false);
      });
    },
  );

  it("ends the work at the turn's result while background subagents keep Claude Code running", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const answer = agent.request(v2.methods.agent.session.prompt, {
        sessionId: response.sessionId,
        prompt: PROMPT,
      });
      const prompt = await claude.prompt(0);
      // As the bundled CLI sends it: `running` stays until the background
      // subagent ends and the turn that Claude Code starts on its own ends.
      claude.send(sessionState("running"));
      claude.send(lifecycle(prompt, "started"));
      claude.send(cycleStart());
      await answer;
      claude.send(result({ result: "launched" }));
      claude.send(lifecycle(prompt, "completed"));
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
      claude.send(cycleStart());
      claude.send(result({ result: "The subagent finished." }));
      claude.send(sessionState("idle"));
      await vi.waitFor(() =>
        expect(client.states()).toEqual(["running", "idle", "running", "idle"]),
      );
    });
  });

  it("does not report a later turn as cancelled after a cancel that only ended queued prompts", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const sessionId = response.sessionId;
      const first = agent
        .request(v2.methods.agent.session.prompt, { sessionId, prompt: PROMPT })
        .catch((error: unknown) => error);
      await claude.prompt(0);
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      expect(await first).toMatchObject({ code: -32800 });

      const second = agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: PROMPT });
      const prompt = await claude.prompt(1);
      claude.send(lifecycle(prompt, "started"));
      await second;
      claude.send(result());
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
    });

    expect(client.sessionUpdates.at(-1)).toMatchObject({ state: "idle", stopReason: "end_turn" });
  });

  it.each(["cancel", "close"] as const)(
    "inserts a prompt that Claude Code started before the interrupt of a session/%s arrived",
    async (method) => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const sessionId = response.sessionId;
        const ask = () =>
          agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: PROMPT });
        const [first, second] = [ask(), ask().catch((error: unknown) => error)];
        const started = await claude.prompt(0);
        const queued = await claude.prompt(1);
        claude.interrupt.mockImplementationOnce(async () => {
          claude.send(lifecycle(started, "started"));
          claude.send(lifecycle(queued, "cancelled"));
          claude.send(lifecycle(started, "cancelled"));
        });

        if (method === "close") {
          await agent.request(v2.methods.agent.session.close, { sessionId });
        } else {
          await agent.notify(v2.methods.agent.session.cancel, { sessionId });
        }

        expect(await first).toEqual({ messageId: started.uuid });
        expect(await second).toMatchObject({ code: -32800 });
        await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
      });

      expect(client.sessionUpdates.at(-1)).toMatchObject({
        state: "idle",
        stopReason: "cancelled",
      });
    },
  );

  it.each([
    ["tool_use", "cancelled"],
    ["null", "error"],
  ] as const)(
    "handles a rejected plan diagnostic with stop_reason=%s",
    async (reason, expected) => {
      const client = v2Client({
        answerPermission: () => ({ outcome: { outcome: "selected", optionId: "reject" } }),
      });
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const sessionId = response.sessionId;
        const prompted = agent.request(v2.methods.agent.session.prompt, {
          sessionId,
          prompt: PROMPT,
        });
        claude.send(echo(await claude.prompt(0)));
        await prompted;
        claude.send(
          assistant("msg_plan", [
            { type: "tool_use", id: "toolu_plan", name: "ExitPlanMode", input: { plan: "Do it" } },
          ]),
        );
        const decision = await askPermission(
          claude,
          "ExitPlanMode",
          { plan: "Do it" },
          { toolUseID: "toolu_plan" },
        );
        expect(decision).toMatchObject({ behavior: "deny", interrupt: true });
        claude.send({
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_plan",
                content: "The user rejected this plan.",
                is_error: true,
              },
            ],
          },
          tool_result_meta: [{ id: "toolu_plan", non_execution_kind: "user-rejected" }],
          parent_tool_use_id: null,
          uuid: randomUUID(),
        });
        claude.send(
          result({
            subtype: "error_during_execution",
            is_error: true,
            stop_reason: null,
            errors: [
              `[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=${reason}`,
            ],
          }),
        );
        await vi.waitFor(() => expect(client.states().at(-1)).toBe("idle"));
        expect(client.sessionUpdates.at(-1)).toMatchObject({ state: "idle", stopReason: expected });
        if (expected === "cancelled")
          expect(client.sessionUpdates.at(-1)).not.toHaveProperty("error");

        const followup = agent.request(v2.methods.agent.session.prompt, {
          sessionId,
          prompt: PROMPT,
        });
        claude.send(echo(await claude.prompt(1)));
        await followup;
        claude.send(result());
        await vi.waitFor(() =>
          expect(client.sessionUpdates.at(-1)).toMatchObject({
            state: "idle",
            stopReason: "end_turn",
          }),
        );
      });
    },
  );

  it("starts no Remote Control with a query that Claude Code is already working in", async () => {
    sdk.remoteControlAtStartup = true;
    const enableRemoteControl = vi.fn(async () => ({
      session_url: "https://claude.ai/code/session_123",
    }));
    sdk.enableRemoteControl = enableRemoteControl;
    const started = Promise.withResolvers<void>();
    sdk.startGate = started.promise;
    const client = v2Client();
    await client.connect(async (agent) => {
      await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "v2-test-client", version: "1.0.0" },
        capabilities: {},
      });
      const created = agent.request(v2.methods.agent.session.new, { cwd });
      await vi.waitFor(() => expect(sdk.processes).toHaveLength(1));
      // Claude Code starts a cycle of its own before the setup answers.
      sdk.processes[0].send(cycleStart());
      started.resolve();
      await created;
      await vi.waitFor(() => expect(client.states()).toEqual(["running"]));
      // Past the timer of the setup response, which runs the connect.
      await new Promise((resolve) => setTimeout(resolve, 20));
      sdk.processes[0].send(result());
      await vi.waitFor(() => expect(client.states().at(-1)).toBe("idle"));
    });

    expect(enableRemoteControl).not.toHaveBeenCalled();
    expect(client.sessionUpdates.filter((update) => update.sessionUpdate === "notice")).toEqual([]);
  });

  it("starts Remote Control once per query, so a resume of the live session starts nothing", async () => {
    sdk.remoteControlAtStartup = true;
    const enableRemoteControl = vi.fn(async () => ({
      session_url: "https://claude.ai/code/session_123",
    }));
    sdk.enableRemoteControl = enableRemoteControl;
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response } = await openSession(agent);
      await vi.waitFor(() => expect(enableRemoteControl).toHaveBeenCalledOnce());
      await agent.request(v2.methods.agent.session.resume, { sessionId: response.sessionId, cwd });
      // Past the timer of the resume's setup response.
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(sdk.processes).toHaveLength(1);
    expect(enableRemoteControl).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("ends a cycle at its own result, not at a placeholder or at the idle of the turn before", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { claude } = await openSession(agent);
      claude.send(cycleStart());
      claude.send(result());
      // The turn's idle comes after the next cycle started.
      claude.send(cycleStart());
      claude.send(sessionState("idle"));
      const followup = { origin: { kind: "task-notification" } };
      claude.send(result({ ...followup, num_turns: 0 }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(client.states()).toEqual(["running", "idle", "running"]);
      claude.send(result({ ...followup, num_turns: 1 }));
      await vi.waitFor(() =>
        expect(client.states()).toEqual(["running", "idle", "running", "idle"]),
      );
    });
  });

  it("removes the origin of a usage update when the next result has none", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { claude } = await openSession(agent);
      for (const origin of [{ kind: "task-notification" }, undefined]) {
        for (const event of textDelta(`msg_${randomUUID()}`, "Done")) claude.send(event);
        claude.send(result(origin ? { origin } : {}));
        claude.send(sessionState("idle"));
      }
      await vi.waitFor(() =>
        expect(client.states()).toEqual(["running", "idle", "running", "idle"]),
      );
    });

    // A v2 client keeps a `_meta` key of a `usage_update` until `null` removes it.
    const origins = client.sessionUpdates
      .filter((update) => update.sessionUpdate === "usage_update" && update.cost != null)
      .map((update) => (update._meta as Record<string, unknown>)["_claude/origin"]);
    expect(origins).toEqual([{ kind: "task-notification" }, null]);
  });

  it.each([
    ["the turn of another prompt", true],
    ["a cycle that Claude Code started on its own", false],
  ])("ends the work once, at its result, when a prompt is folded into %s", async (_, prompted) => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const ask = () =>
        agent.request(v2.methods.agent.session.prompt, {
          sessionId: response.sessionId,
          prompt: PROMPT,
        });
      let opener: SDKUserMessage | undefined;
      if (prompted) {
        const first = ask();
        opener = await claude.prompt(0);
        claude.send(lifecycle(opener, "started"));
        await first;
      }
      claude.send(cycleStart());
      await vi.waitFor(() => expect(client.states()).toEqual(["running"]));
      // As the bundled CLI sends it: a folded prompt's echo comes before its
      // `started`, and its `completed` before the result of the work.
      const second = ask();
      const folded = await claude.prompt(prompted ? 1 : 0);
      claude.send(echo(folded));
      claude.send(lifecycle(folded, "started"));
      await second;
      for (const event of textDelta("msg_pong", "pong")) claude.send(event);
      claude.send(assistant("msg_pong", [{ type: "text", text: "pong" }]));
      claude.send(lifecycle(folded, "completed"));
      claude.send(
        result({
          result: "pong",
          origin: { kind: prompted ? "human" : "task-notification" },
          user_message_uuids: [...(opener ? [opener.uuid] : []), folded.uuid],
        }),
      );
      if (opener) claude.send(lifecycle(opener, "completed"));
      claude.send(sessionState("idle"));
      await vi.waitFor(() => expect(client.states()).toContain("idle"));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(client.states()).toEqual(["running", "idle"]);
    expect(
      client.sessionUpdates.filter((update) => update.sessionUpdate === "agent_message_chunk"),
    ).toMatchObject([{ messageId: "msg_pong" }]);
    // The idle carries the result's tokens: the result ended the work.
    expect(client.sessionUpdates.at(-1)).toMatchObject({
      state: "idle",
      stopReason: "end_turn",
      _meta: { quota: { token_count: { totalTokens: 6 } } },
    });
  });

  it("reports a tool call that Claude dropped before it ran as cancelled at the turn's end", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { claude } = await openSession(agent);
      claude.send({
        type: "stream_event",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_dropped", name: "Bash", input: {} },
        },
        parent_tool_use_id: null,
        uuid: randomUUID(),
      });
      claude.send(result());
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
    });

    expect(client.sessionUpdates.slice(-2)).toMatchObject([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "toolu_dropped",
        status: "cancelled",
        content: [
          {
            type: "content",
            content: { type: "text", text: "Claude stopped this tool call before it ran." },
          },
        ],
      },
      { state: "idle", stopReason: "end_turn" },
    ]);
  });

  it("pushes a prompt sent after session/cancel only once the interrupt is done", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const sessionId = response.sessionId;
      let finishInterrupt = () => {};
      claude.interrupt.mockImplementationOnce(
        () => new Promise<void>((resolve) => (finishInterrupt = resolve)),
      );
      claude.send(cycleStart());
      await vi.waitFor(() => expect(client.states()).toEqual(["running"]));
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      await vi.waitFor(() => expect(claude.interrupt).toHaveBeenCalled());
      // Never started: the close at the test's end cancels it.
      agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: PROMPT }).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(claude.prompts).toHaveLength(0);
      finishInterrupt();
      await claude.prompt(0);
    });
  });

  it("closes active work with its cancelled idle before the response, and nothing after", async () => {
    const client = v2Client();
    let updatesAtResponse = 0;
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const sessionId = response.sessionId;
      claude.send(cycleStart());
      await vi.waitFor(() => expect(client.states()).toEqual(["running"]));
      claude.interrupt.mockImplementationOnce(async () => {
        claude.send(result({ subtype: "error_during_execution", is_error: true }));
      });
      await agent.request(v2.methods.agent.session.close, { sessionId });
      updatesAtResponse = client.sessionUpdates.length;
      claude.send(assistant("msg_late", [{ type: "text", text: "late" }]));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(client.sessionUpdates.at(-1)).toMatchObject({ state: "idle", stopReason: "cancelled" });
    expect(client.sessionUpdates).toHaveLength(updatesAtResponse);
  });

  it.each([
    ["session/close", v2.methods.agent.session.close],
    ["session/delete", v2.methods.agent.session.delete],
  ])("answers %s of a session that does not exist with an empty result", async (_, method) => {
    const client = v2Client();
    const response = await client.connect(async (agent) => {
      await openSession(agent);
      return agent.request(method, { sessionId: randomUUID() });
    });

    expect(response).toEqual({});
  });

  it("rejects a config value whose type does not match the option", async () => {
    const client = v2Client();
    const error = await client.connect(async (agent) => {
      const { response } = await openSession(agent);
      return agent
        .request(v2.methods.agent.session.setConfigOption, {
          sessionId: response.sessionId,
          configId: "mode",
          type: "boolean",
          value: true,
        } as v2.SetSessionConfigOptionRequest)
        .catch((error: unknown) => error);
    });

    expect(error).toMatchObject({ code: -32602 });
  });

  describe("session options", () => {
    const STORED = "7f1c5b0e-3c53-4c0c-9d0a-0d6c1f0a2b11";
    const values = (options: v2.SessionConfigOption[] | undefined) =>
      Object.fromEntries((options ?? []).map((o) => [o.configId, o.currentValue]));
    beforeEach(() => {
      sdk.models = [
        {
          value: "default",
          displayName: "Default",
          description: "Recommended",
          supportsAutoMode: true,
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high"],
        },
        {
          value: "haiku",
          displayName: "Haiku",
          description: "Fast",
          supportsAutoMode: false,
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium"],
        },
      ];
    });

    it("names each model's efforts in every answer to an AIR client, without a capability", async () => {
      sdk.models = [
        { ...sdk.models[0], resolvedModel: "claude-opus-5" },
        { ...sdk.models[0], value: "opus", displayName: "Opus", resolvedModel: "claude-opus-5" },
        sdk.models[1],
        { value: "sonnet", displayName: "Sonnet", description: "Balanced", supportsEffort: false },
      ];
      const efforts = (values: string[]) => ({
        jetbrains: { air: { version: 1, reasoningEfforts: { values, recommended: "medium" } } },
      });
      const expected = {
        default: efforts(["low", "medium", "high"]),
        opus: efforts(["low", "medium", "high"]),
        haiku: efforts(["low", "medium"]),
        sonnet: undefined,
      };
      const entryMetas = (options: v2.SessionConfigOption[] | undefined) => {
        const model = options?.find((option) => option.configId === "model") as
          { options: Array<{ value: string; _meta?: unknown }> } | undefined;
        return Object.fromEntries(
          (model?.options ?? []).map((entry) => [entry.value, entry._meta]),
        );
      };
      const client = v2Client();
      const answers = await client.connect(async (agent) => {
        await agent.request(v2.methods.agent.initialize, {
          protocolVersion: v2.PROTOCOL_VERSION,
          info: { name: "v2-test-client", version: "1.0.0" },
          capabilities: { _meta: { jetbrains: { air: { version: 1, capabilities: [] } } } },
        });
        const created = await agent.request(v2.methods.agent.session.new, { cwd });
        const set = await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId: created.sessionId,
          configId: "model",
          type: "id",
          value: "haiku",
        });
        const resumed = await agent.request(v2.methods.agent.session.resume, {
          sessionId: STORED,
          cwd,
        });
        const fork = await agent.request(v2.methods.agent.session.fork, { sessionId: STORED, cwd });
        return [created, set, resumed, fork].map((answer) => answer.configOptions);
      });

      for (const options of answers) expect(entryMetas(options)).toEqual(expected);
      const update = client.sessionUpdates.find(
        (candidate) => candidate.sessionUpdate === "config_option_update",
      ) as { configOptions: v2.SessionConfigOption[] } | undefined;
      expect(entryMetas(update?.configOptions)).toEqual(expected);
    });

    it("starts the query of session/options with the user's helper settings, not the folder's", async () => {
      await mkdir(path.join(cwd, ".claude"), { recursive: true });
      await writeFile(
        path.join(cwd, ".claude", "settings.json"),
        JSON.stringify({ apiKeyHelper: "folder-helper", awsAuthRefresh: "folder-refresh" }),
      );
      const configDir = path.join(tempDir, "claude");
      await mkdir(configDir, { recursive: true });
      await writeFile(
        path.join(configDir, "settings.json"),
        JSON.stringify({ awsAuthRefresh: "user-refresh" }),
      );
      const client = v2Client();
      await client.connect(async (agent) => {
        await initialize(agent);
        await agent.request(v2.methods.agent.session.options, { cwd });
      });

      expect(sdk.processes[0].options.settings).toMatchObject({
        apiKeyHelper: "",
        awsAuthRefresh: "user-refresh",
      });
    });

    it("answers session/options with what session/new returns, from a query that it closes", async () => {
      const client = v2Client();
      const mcpServers = { docs: { command: "docs-server" } };
      const context = {
        cwd,
        additionalDirectories: ["/extra"],
        _meta: { claudeCode: { options: { mcpServers, strictMcpConfig: false } } },
      };
      const { options, created } = await client.connect(async (agent) => {
        await initialize(agent);
        const options = await agent.request(v2.methods.agent.session.options, context);
        const created = await agent.request(v2.methods.agent.session.new, context);
        return { options, created };
      });

      const [probe, session] = sdk.processes;
      expect(probe.options).toMatchObject({
        cwd,
        additionalDirectories: ["/extra"],
        settingSources: ["user", "project", "local"],
        settings: { disableAllHooks: true },
        managedSettings: { allowManagedHooksOnly: true },
        strictMcpConfig: true,
        persistSession: false,
      });
      expect(probe.options.mcpServers).toEqual({});
      expect(probe.options.hooks).toBeUndefined();
      expect(probe.close).toHaveBeenCalledTimes(1);
      expect(session.options.persistSession).toBeUndefined();
      expect(session.options).toMatchObject({ mcpServers, strictMcpConfig: false });
      expect(session.options).not.toHaveProperty("settings.disableAllHooks");
      expect(session.options).not.toHaveProperty("managedSettings.allowManagedHooksOnly");
      const { sessionId, ...fields } = created;
      expect(sessionId).not.toBe(probe.options.sessionId);
      expect(options).toEqual(fields);
      expect(options.availableCommands?.map((command) => command.name)).toContain("review");
      expect(client.notifications).toEqual([]);
    });

    it("answers session/options of an active session with its current options, without a query", async () => {
      const client = v2Client();
      const { options, configOptions, wrongCwd } = await client.connect(async (agent) => {
        const { response } = await openSession(agent);
        const { sessionId } = response;
        const { configOptions } = await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "model",
          type: "id",
          value: "haiku",
        });
        const options = await agent.request(v2.methods.agent.session.options, { cwd, sessionId });
        const wrongCwd = await agent
          .request(v2.methods.agent.session.options, { cwd: tempDir, sessionId })
          .catch((error: unknown) => error);
        return { options, configOptions, wrongCwd };
      });

      expect(sdk.processes).toHaveLength(1);
      expect(options.configOptions).toEqual(configOptions);
      expect(values(options.configOptions).model).toBe("haiku");
      expect(wrongCwd).toMatchObject({ code: -32602 });
    });

    it("answers session/options of a stored session from a query that resumes it", async () => {
      const client = v2Client();
      const status = await client.connect(async (agent) => {
        await initialize(agent);
        await agent.request(v2.methods.agent.session.options, { cwd, sessionId: STORED });
        return agent
          .request(v2.methods.agent.session.status, { sessionId: STORED })
          .catch((error: unknown) => error);
      });

      const [probe] = sdk.processes;
      expect(probe.options).toMatchObject({ resume: STORED, persistSession: false });
      expect(probe.options.sessionId).toBeUndefined();
      expect(probe.close).toHaveBeenCalledTimes(1);
      // The session is not active: it has no transcript in this test.
      expect(status).toMatchObject({ code: -32002 });
    });

    it("fails session/options of an unknown session with -32002", async () => {
      sdk.startFailure = new Error(`No conversation found with session ID: ${STORED}`);
      const client = v2Client();
      const error = await client.connect(async (agent) => {
        await initialize(agent);
        return agent
          .request(v2.methods.agent.session.options, { cwd, sessionId: STORED })
          .catch((error: unknown) => error);
      });

      expect(error).toMatchObject({ code: -32002, data: { sessionId: STORED } });
      expect(sdk.processes[0].close).toHaveBeenCalled();
    });

    it("starts a new session with the request's configOptions, in list order, without an update", async () => {
      const client = v2Client();
      const response = await client.connect(async (agent) => {
        await initialize(agent);
        return agent.request(v2.methods.agent.session.new, {
          cwd,
          configOptions: [
            // Skipped: an unknown option, a boolean for a select, and a value not offered.
            { configId: "nope", type: "id", value: "x" },
            { configId: "ultracode", type: "boolean", value: true },
            { configId: "model", type: "id", value: "haiku" },
            // Haiku offers no "high": the entry is checked against the options the model left.
            { configId: "effort", type: "id", value: "high" },
            { configId: "mode", type: "id", value: "plan" },
          ],
        });
      });

      const [claude] = sdk.processes;
      expect(claude.setModel).toHaveBeenCalledWith("haiku");
      expect(claude.setPermissionMode).toHaveBeenCalledWith("plan");
      expect(values(response.configOptions)).toMatchObject({ model: "haiku", mode: "plan" });
      expect(values(response.configOptions).effort).not.toBe("high");
      expect(client.notifications).toEqual([]);
    });

    it.each<[string, v2.InitialSessionConfigOption[]]>([
      [
        "two entries of one configId",
        [
          { configId: "mode", type: "id", value: "plan" },
          { configId: "mode", type: "id", value: "default" },
        ],
      ],
      ["a value type it does not take", [{ configId: "mode", type: "_custom", value: 1 }]],
    ])("rejects %s before it starts a query", async (_name, configOptions) => {
      const client = v2Client();
      const errors = await client.connect(async (agent) => {
        await initialize(agent);
        return Promise.all(
          [
            agent.request(v2.methods.agent.session.new, { cwd, configOptions }),
            agent.request(v2.methods.agent.session.resume, {
              sessionId: STORED,
              cwd,
              configOptions,
            }),
            agent.request(v2.methods.agent.session.fork, {
              sessionId: STORED,
              cwd,
              configOptions,
            }),
          ].map((request) => request.catch((error: unknown) => error)),
        );
      });

      expect(errors).toEqual([
        expect.objectContaining({ code: -32602 }),
        expect.objectContaining({ code: -32602 }),
        expect.objectContaining({ code: -32602 }),
      ]);
      expect(sdk.processes).toHaveLength(0);
      // The fork copied no transcript either.
      expect(forkSession).not.toHaveBeenCalled();
    });

    it("sets the configOptions of a session/fork on the fork, without an update", async () => {
      const client = v2Client();
      const fork = await client.connect(async (agent) => {
        await initialize(agent);
        return agent.request(v2.methods.agent.session.fork, {
          sessionId: STORED,
          cwd,
          configOptions: [
            { configId: "model", type: "id", value: "haiku" },
            { configId: "mode", type: "id", value: "plan" },
          ],
        });
      });

      const [claude] = sdk.processes;
      expect(claude.options.resume).toBe(fork.sessionId);
      expect(claude.setModel).toHaveBeenCalledWith("haiku");
      expect(values(fork.configOptions)).toMatchObject({ model: "haiku", mode: "plan" });
      expect(client.notifications).toEqual([]);
    });

    it("starts the fork of a live session in the session's mode", async () => {
      const client = v2Client();
      const { fork, updates } = await client.connect(async (agent) => {
        await initialize(agent);
        await agent.request(v2.methods.agent.session.resume, { sessionId: STORED, cwd });
        await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId: STORED,
          configId: "mode",
          type: "id",
          value: "plan",
        });
        const updates = client.sessionUpdates.length;
        const fork = await agent.request(v2.methods.agent.session.fork, {
          sessionId: STORED,
          cwd,
        });
        return { fork, updates };
      });

      const [, forked] = sdk.processes;
      expect(forked.options).toMatchObject({ resume: fork.sessionId, permissionMode: "plan" });
      expect(values(fork.configOptions).mode).toBe("plan");
      // The response carries the mode: the fork sends no update of it.
      expect(client.sessionUpdates.slice(updates)).not.toContainEqual(
        expect.objectContaining({ sessionUpdate: "config_option_update" }),
      );
    });

    it("starts the fork of a live session that was never prompted as a new session in its mode", async () => {
      // What the Claude SDK `forkSession` throws for a session without a transcript.
      vi.mocked(forkSession).mockImplementationOnce(async (id) => {
        throw new Error(`Session ${id} not found`);
      });
      const client = v2Client();
      const { source, fork } = await client.connect(async (agent) => {
        await initialize(agent);
        const { sessionId: source } = await agent.request(v2.methods.agent.session.new, { cwd });
        await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId: source,
          configId: "mode",
          type: "id",
          value: "plan",
        });
        const fork = await agent.request(v2.methods.agent.session.fork, {
          sessionId: source,
          cwd,
        });
        return { source, fork };
      });

      const [, forked] = sdk.processes;
      expect(fork.sessionId).not.toBe(source);
      expect(forked.options).toMatchObject({ sessionId: fork.sessionId, permissionMode: "plan" });
      expect(forked.options.resume).toBeUndefined();
      expect(values(fork.configOptions).mode).toBe("plan");
    });

    it("starts the fork of a session that is not live in the transcript's mode", async () => {
      const forkId = randomUUID();
      const project = (await realpath(cwd)).replace(/[^a-zA-Z0-9]/g, "-");
      await writeTranscript(path.join(tempDir, "claude", "projects", project), forkId, [
        transcriptUser("u1", "hi", { permissionMode: "acceptEdits" }),
      ]);
      vi.mocked(forkSession).mockResolvedValueOnce({ sessionId: forkId });
      const fork = await v2Client().connect(async (agent) => {
        await initialize(agent);
        return agent.request(v2.methods.agent.session.fork, { sessionId: STORED, cwd });
      });

      expect(sdk.processes[0].options.permissionMode).toBe("acceptEdits");
      expect(values(fork.configOptions).mode).toBe("acceptEdits");
    });

    it("starts the fork of a live session in default when the fork cannot run its mode", async () => {
      // The fork's workspace turns Auto off; the source's does not.
      const forkCwd = path.join(tempDir, "no-auto");
      await mkdir(path.join(forkCwd, ".claude"), { recursive: true });
      await writeFile(
        path.join(forkCwd, ".claude", "settings.json"),
        JSON.stringify({ disableAutoMode: "disable" }),
      );
      // The copy records a mode that the fork can run.
      const forkId = randomUUID();
      const project = (await realpath(cwd)).replace(/[^a-zA-Z0-9]/g, "-");
      await writeTranscript(path.join(tempDir, "claude", "projects", project), forkId, [
        transcriptUser("u1", "hi", { permissionMode: "acceptEdits" }),
      ]);
      vi.mocked(forkSession).mockResolvedValueOnce({ sessionId: forkId });
      const client = v2Client();
      const fork = await client.connect(async (agent) => {
        await initialize(agent);
        await agent.request(v2.methods.agent.session.resume, { sessionId: STORED, cwd });
        await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId: STORED,
          configId: "mode",
          type: "id",
          value: "auto",
        });
        return agent.request(v2.methods.agent.session.fork, { sessionId: STORED, cwd: forkCwd });
      });

      expect(values(fork.configOptions).mode).toBe("default");
    });

    it.each(["EnterPlanMode", "status", "init"])(
      "reports a mode from %s before running and finishes its save before close",
      async (source) => {
        const project = (await realpath(cwd)).replace(/[^a-zA-Z0-9]/g, "-");
        const directory = path.join(tempDir, "claude", "projects", project);
        await writeTranscript(directory, STORED, [
          transcriptUser("u1", "hello", { permissionMode: "acceptEdits" }),
        ]);
        const client = v2Client();
        await client.connect(async (agent) => {
          await initialize(agent);
          const params = { sessionId: STORED, cwd };
          await agent.request(v2.methods.agent.session.resume, params);
          const claude = sdk.processes.at(-1)!;
          const save = pauseModeSave();
          const start = client.sessionUpdates.length;
          try {
            if (source === "EnterPlanMode") {
              await runEnterPlanModeHook(
                claude.options,
                STORED,
                cwd,
                path.join(directory, STORED + ".jsonl"),
              );
            }
            claude.send({
              type: "system",
              subtype: source === "init" ? "init" : "status",
              permissionMode: "plan",
              status: null,
              mcp_servers: [],
              uuid: randomUUID(),
            });
            claude.send({
              type: "system",
              subtype: "status",
              status: "requesting",
              uuid: randomUUID(),
            });
            await save.started;
            const current = await agent.request(v2.methods.agent.session.options, params);
            expect(values(current.configOptions).mode).toBe("plan");
            expect(client.sessionUpdates.slice(start).map((u) => u.sessionUpdate)).toEqual([
              "config_option_update",
              "state_update",
            ]);
            let closed = false;
            const close = agent
              .request(v2.methods.agent.session.close, { sessionId: STORED })
              .then(() => (closed = true));
            await vi.waitFor(() => expect(claude.close).toHaveBeenCalled());
            await agent.request(v2.methods.agent.session.list, {});
            expect(closed).toBe(false);
            save.release();
            await close;
            expect(save.anchor).toHaveBeenCalledOnce();
            const resumed = await agent.request(v2.methods.agent.session.resume, params);
            expect(values(resumed.configOptions).mode).toBe("plan");
            expect(sdk.processes.at(-1)?.options.permissionMode).toBe("plan");
          } finally {
            save.release();
          }
        });
      },
    );

    it.each(["close", "dispose"])(
      "finishes saving the last reported mode on %s after the query ends",
      async (end) => {
        const project = (await realpath(cwd)).replace(/[^a-zA-Z0-9]/g, "-");
        const directory = path.join(tempDir, "claude", "projects", project);
        await writeTranscript(directory, STORED, [
          transcriptUser("u1", "hello", { permissionMode: "acceptEdits" }),
        ]);
        await v2Client().connect(async (agent) => {
          await initialize(agent);
          await agent.request(v2.methods.agent.session.resume, { sessionId: STORED, cwd });
          const claude = sdk.processes.at(-1)!;
          const save = pauseModeSave();
          try {
            claude.send({
              type: "system",
              subtype: "status",
              permissionMode: "plan",
              status: null,
              uuid: randomUUID(),
            });
            claude.end();
            await save.started;
            await expect(
              agent.request(v2.methods.agent.session.setConfigOption, {
                sessionId: STORED,
                configId: "mode",
                type: "id",
                value: "default",
              }),
            ).rejects.toThrow("Claude Code stopped");
            let finished = false;
            const closing = (
              end === "close"
                ? agent.request(v2.methods.agent.session.close, { sessionId: STORED })
                : agents.at(-1)!.dispose()
            ).then(() => (finished = true));
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(finished).toBe(false);
            save.release();
            await closing;
            const file = path.join(directory, STORED, "session-mode.json");
            expect(JSON.parse(await readFile(file, "utf8")).permissionMode).toBe("plan");
          } finally {
            save.release();
          }
        });
      },
    );

    it("saves a new status immediately after the hook confirms a reported plan", async () => {
      const project = (await realpath(cwd)).replace(/[^a-zA-Z0-9]/g, "-");
      const directory = path.join(tempDir, "claude", "projects", project);
      await writeTranscript(directory, STORED, [
        transcriptUser("u1", "hello", { permissionMode: "acceptEdits" }),
      ]);
      const client = v2Client();
      await client.connect(async (agent) => {
        await initialize(agent);
        const params = { sessionId: STORED, cwd };
        await agent.request(v2.methods.agent.session.resume, params);
        const claude = sdk.processes.at(-1)!;
        const report = async (mode: "plan" | "default") => {
          const start = client.sessionUpdates.length;
          claude.send(modeStatus(STORED, mode));
          await vi.waitFor(() =>
            expect(client.sessionUpdates.slice(start)).toContainEqual({
              sessionUpdate: "config_option_update",
              configOptions: expect.arrayContaining([
                expect.objectContaining({ configId: "mode", currentValue: mode }),
              ]),
            }),
          );
        };
        await report("plan");
        await runEnterPlanModeHook(
          claude.options,
          STORED,
          cwd,
          path.join(directory, STORED + ".jsonl"),
        );
        await report("default");
        await agent.request(v2.methods.agent.session.close, { sessionId: STORED });
        const resumed = await agent.request(v2.methods.agent.session.resume, params);
        expect(values(resumed.configOptions).mode).toBe("default");
        expect(sdk.processes.at(-1)?.options.permissionMode).toBe("default");
      });
    });

    it("restores the latest persisted mode on a new session/resume", async () => {
      const project = (await realpath(cwd)).replace(/[^a-zA-Z0-9]/g, "-");
      await writeTranscript(path.join(tempDir, "claude", "projects", project), STORED, [
        transcriptUser("u1", "hello", { permissionMode: "bypassPermissions" }),
      ]);

      const firstClient = v2Client();
      await firstClient.connect(async (agent) => {
        await initialize(agent);
        await agent.request(v2.methods.agent.session.resume, { sessionId: STORED, cwd });
        await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId: STORED,
          configId: "mode",
          type: "id",
          value: "plan",
        });
      });
      await Promise.all(agents.splice(0).map((agent) => agent.dispose()));

      const resumed = await v2Client().connect(async (agent) => {
        await initialize(agent);
        return agent.request(v2.methods.agent.session.resume, { sessionId: STORED, cwd });
      });

      expect(sdk.processes.at(-1)?.options.permissionMode).toBe("plan");
      expect(values(resumed.configOptions).mode).toBe("plan");
      await Promise.all(agents.splice(0).map((agent) => agent.dispose()));

      const explicit = await v2Client().connect(async (agent) => {
        await initialize(agent);
        return agent.request(v2.methods.agent.session.resume, {
          sessionId: STORED,
          cwd,
          configOptions: [{ configId: "mode", type: "id", value: "default" }],
        });
      });
      expect(values(explicit.configOptions).mode).toBe("default");
    });

    it.each(["close", "restart", "fork"])(
      "keeps the last selection after a delayed status and %s",
      async (action) => {
        const project = (await realpath(cwd)).replace(/[^a-zA-Z0-9]/g, "-");
        await writeTranscript(path.join(tempDir, "claude", "projects", project), STORED, [
          transcriptUser("u1", "hello", { permissionMode: "bypassPermissions" }),
        ]);

        const client = v2Client();
        const resumed = await client.connect(async (agent) => {
          await initialize(agent);
          await agent.request(v2.methods.agent.session.resume, { sessionId: STORED, cwd });
          for (const value of ["acceptEdits", "plan"]) {
            await agent.request(v2.methods.agent.session.setConfigOption, {
              sessionId: STORED,
              configId: "mode",
              type: "id",
              value,
            });
          }
          // Start the next query between the two selections' echoes.
          const claude = sdk.processes.at(-1)!;
          const start = client.sessionUpdates.length;
          claude.send({
            type: "system",
            subtype: "status",
            status: null,
            permissionMode: "acceptEdits",
            uuid: randomUUID(),
          });
          await vi.waitFor(() =>
            expect(client.sessionUpdates.slice(start)).toContainEqual({
              sessionUpdate: "config_option_update",
              configOptions: expect.arrayContaining([
                expect.objectContaining({ configId: "mode", currentValue: "acceptEdits" }),
              ]),
            }),
          );
          if (action === "fork")
            return agent.request(v2.methods.agent.session.fork, { sessionId: STORED, cwd });
          if (action === "close")
            await agent.request(v2.methods.agent.session.close, { sessionId: STORED });
          return agent.request(v2.methods.agent.session.resume, {
            sessionId: STORED,
            cwd,
            additionalDirectories:
              action === "restart" ? [await mkdtemp(path.join(tempDir, "extra-"))] : [],
          });
        });

        expect(sdk.processes.at(-1)?.setPermissionMode).not.toHaveBeenCalledWith("acceptEdits");
        expect(sdk.processes.at(-1)?.options.permissionMode).toBe("plan");
        expect(values(resumed.configOptions).mode).toBe("plan");
      },
    );

    it("keeps the running prompt's mode snapshot when a steering prompt is withdrawn", async () => {
      const project = (await realpath(cwd)).replace(/[^a-zA-Z0-9]/g, "-");
      await writeTranscript(path.join(tempDir, "claude", "projects", project), STORED, [
        transcriptUser("u1", "hello", { permissionMode: "plan" }),
      ]);
      const client = v2Client();
      await client.connect(async (agent) => {
        await initialize(agent);
        const params = { sessionId: STORED, cwd };
        await agent.request(v2.methods.agent.session.resume, params);
        const claude = sdk.processes.at(-1)!;
        const input = { sessionId: STORED, prompt: PROMPT };
        const first = agent.request(v2.methods.agent.session.prompt, input);
        claude.send(sessionState("running"));
        claude.send(lifecycle(await claude.prompt(0), "started"));
        await first;
        for (const value of ["acceptEdits", "plan"]) {
          await agent.request(v2.methods.agent.session.setConfigOption, {
            sessionId: STORED,
            configId: "mode",
            type: "id",
            value,
          });
        }
        const controller = new AbortController();
        const queued = agent
          .request(v2.methods.agent.session.prompt, input, {
            cancellationSignal: controller.signal,
          })
          .catch((error: unknown) => error);
        expect((await claude.prompt(1)).priority).toBe("next");
        controller.abort();
        expect(await queued).toMatchObject({ code: -32800 });

        // The init belongs to the first prompt. Close after only the first selection's echo.
        const start = client.sessionUpdates.length;
        claude.send({
          type: "system",
          subtype: "init",
          permissionMode: "plan",
          mcp_servers: [],
          uuid: randomUUID(),
        });
        claude.send({
          type: "system",
          subtype: "status",
          status: null,
          permissionMode: "acceptEdits",
          uuid: randomUUID(),
        });
        await vi.waitFor(() =>
          expect(client.sessionUpdates.slice(start)).toContainEqual({
            sessionUpdate: "config_option_update",
            configOptions: expect.arrayContaining([
              expect.objectContaining({ configId: "mode", currentValue: "acceptEdits" }),
            ]),
          }),
        );
        await agent.request(v2.methods.agent.session.close, { sessionId: STORED });
        const resumed = await agent.request(v2.methods.agent.session.resume, params);
        expect(values(resumed.configOptions).mode).toBe("plan");
      });
    });

    it.each(["reply", "matching report", "provider refresh"])(
      "persists an auto-mode downgrade before replying (%s)",
      async (source) => {
        const project = (await realpath(cwd)).replace(/[^a-zA-Z0-9]/g, "-");
        await writeTranscript(path.join(tempDir, "claude", "projects", project), STORED, [
          transcriptUser("u1", "hello", { permissionMode: "auto" }),
        ]);
        sdk.models = autoModels;
        const client = v2Client();
        const resumed = await client.connect(async (agent) => {
          await initialize(agent);
          const refresh = (revision: 1 | 2) => {
            const { provider, response } = autoModelListing(revision);
            vi.mocked(fetch).mockResolvedValueOnce(response);
            return agent.request(v2.methods.agent.providers.set, provider);
          };
          if (source === "provider refresh") await refresh(1);
          await agent.request(v2.methods.agent.session.resume, { sessionId: STORED, cwd });
          const claude = sdk.processes.at(-1)!;
          const save = pauseModeSave();
          if (source !== "reply") {
            claude.setPermissionMode.mockImplementationOnce(async () => {
              claude.send({
                type: "system",
                subtype: "status",
                status: null,
                permissionMode: "acceptEdits",
                uuid: randomUUID(),
              });
              await save.started;
              return { mode: "acceptEdits" };
            });
          }
          const switching =
            source === "provider refresh"
              ? refresh(2)
              : agent.request(v2.methods.agent.session.setConfigOption, {
                  sessionId: STORED,
                  configId: "model",
                  type: "id",
                  value: "claude-haiku-5",
                });
          try {
            await save.started;
            const replied = vi.fn();
            void switching.then(replied, replied);
            // A live session/options request waits for the provider refresh itself.
            await agent.request(v2.methods.agent.session.list, {});
            expect(replied).not.toHaveBeenCalled();
          } finally {
            save.release();
          }
          await switching;
          expect(
            client.sessionUpdates.filter(
              (u) => u.sessionUpdate === "notice" && u.title === "Auto mode unavailable",
            ),
          ).toHaveLength(1);
          expect(save.anchor).toHaveBeenCalledOnce();
          await agent.request(v2.methods.agent.session.close, { sessionId: STORED });
          return agent.request(v2.methods.agent.session.resume, { sessionId: STORED, cwd });
        });

        expect(sdk.processes.at(-1)?.options.permissionMode).toBe("acceptEdits");
        expect(values(resumed.configOptions).mode).toBe("acceptEdits");
      },
    );

    it.each(["reply", "newer report", "late reply"])(
      "does not warn about Accept edits when Auto resolves to plan (%s)",
      async (source) => {
        const project = (await realpath(cwd)).replace(/[^a-zA-Z0-9]/g, "-");
        await writeTranscript(path.join(tempDir, "claude", "projects", project), STORED, [
          transcriptUser("u1", "hello", { permissionMode: "default" }),
        ]);
        sdk.models = autoModels;
        const client = v2Client();
        await client.connect(async (agent) => {
          await initialize(agent);
          await agent.request(v2.methods.agent.session.resume, { sessionId: STORED, cwd });
          const set = (configId: string, value: string) =>
            agent.request(v2.methods.agent.session.setConfigOption, {
              sessionId: STORED,
              configId,
              type: "id",
              value,
            });
          await set("model", "claude-haiku-5");
          const claude = sdk.processes.at(-1)!;
          if (source === "reply") claude.setPermissionMode.mockResolvedValueOnce({ mode: "plan" });
          const reply = Promise.withResolvers<void>();
          if (source === "late reply") {
            claude.setPermissionMode.mockImplementationOnce(async () => {
              claude.send({
                type: "system",
                subtype: "status",
                status: null,
                permissionMode: "acceptEdits",
                uuid: randomUUID(),
              });
              await reply.promise;
              return { mode: "acceptEdits" };
            });
          }
          const save = pauseModeSave();
          const selecting = set("mode", "auto");
          try {
            await save.started;
            expect(claude.setPermissionMode).toHaveBeenLastCalledWith("acceptEdits");
            if (source !== "reply") {
              claude.send({
                type: "system",
                subtype: "status",
                status: null,
                permissionMode: "plan",
                uuid: randomUUID(),
              });
              await vi.waitFor(() =>
                expect(client.sessionUpdates).toContainEqual({
                  sessionUpdate: "config_option_update",
                  configOptions: expect.arrayContaining([
                    expect.objectContaining({ configId: "mode", currentValue: "plan" }),
                  ]),
                }),
              );
            }
          } finally {
            reply.resolve();
            save.release();
          }
          expect(values((await selecting).configOptions).mode).toBe("plan");
          const file = path.join(
            tempDir,
            "claude",
            "projects",
            project,
            STORED,
            "session-mode.json",
          );
          expect(JSON.parse(await readFile(file, "utf8")).permissionMode).toBe("plan");
          expect(client.sessionUpdates).not.toContainEqual(
            expect.objectContaining({ sessionUpdate: "notice", title: "Auto mode unavailable" }),
          );
        });
      },
    );

    it.each(["refusal", "close", "rebuilding options"])(
      "keeps a newer plan report during an Auto downgrade (%s)",
      async (phase) => {
        const project = (await realpath(cwd)).replace(/[^a-zA-Z0-9]/g, "-");
        await writeTranscript(path.join(tempDir, "claude", "projects", project), STORED, [
          transcriptUser("u1", "hello", { permissionMode: "plan" }),
        ]);
        sdk.models = autoModels;
        const client = v2Client();
        await client.connect(async (agent) => {
          await initialize(agent);
          const params = { sessionId: STORED, cwd };
          await agent.request(v2.methods.agent.session.resume, params);
          const claude = sdk.processes.at(-1)!;
          const set = (configId: string, value: string) =>
            agent.request(v2.methods.agent.session.setConfigOption, {
              sessionId: STORED,
              configId,
              type: "id",
              value,
            });
          expect(values((await set("mode", "auto")).configOptions).mode).toBe("auto");
          const entered = Promise.withResolvers<void>();
          const pending = Promise.withResolvers<void>();
          if (phase === "rebuilding options") {
            const effort = await import("../../session-effort.js");
            const readEffort = effort.withEffortInEffect;
            const spy = vi
              .spyOn(effort, "withEffortInEffect")
              .mockImplementationOnce(async (...args) => {
                entered.resolve();
                await pending.promise;
                return readEffort(...args);
              });
            onTestFinished(() => spy.mockRestore());
          } else {
            claude.setPermissionMode.mockImplementationOnce(() => {
              entered.resolve();
              return pending.promise;
            });
          }
          if (phase === "close") {
            const close = claude.close.getMockImplementation()!;
            claude.close.mockImplementationOnce(() => {
              close();
              pending.reject(
                Object.assign(new Error("Query closed before response received"), {
                  transportError: "query_closed",
                }),
              );
            });
          }
          const start = client.sessionUpdates.length;
          const switching = set("model", "claude-haiku-5");
          try {
            await entered.promise;
            expect(claude.setPermissionMode).toHaveBeenLastCalledWith("acceptEdits");
            claude.send({
              type: "system",
              subtype: "status",
              status: null,
              permissionMode: "plan",
              uuid: randomUUID(),
            });
            await vi.waitFor(() =>
              expect(client.sessionUpdates.slice(start)).toContainEqual({
                sessionUpdate: "config_option_update",
                configOptions: expect.arrayContaining([
                  expect.objectContaining({ configId: "mode", currentValue: "plan" }),
                ]),
              }),
            );
            expect((await resumedSession.readResumedTail(STORED)).persistedMode).toBe("plan");
            if (phase === "close")
              await agent.request(v2.methods.agent.session.close, { sessionId: STORED });
            else if (phase === "refusal") pending.reject(new Error("Mode control request failed"));
            else pending.resolve();
            const response = await switching;
            expect(values(response.configOptions).mode).toBe("plan");
            expect(client.sessionUpdates.slice(start)).not.toContainEqual(
              expect.objectContaining({ sessionUpdate: "notice", title: "Auto mode unavailable" }),
            );
            if (phase !== "close")
              await agent.request(v2.methods.agent.session.close, { sessionId: STORED });
            expect((await resumedSession.readResumedTail(STORED)).persistedMode).toBe("plan");
            const resumed = await agent.request(v2.methods.agent.session.resume, params);
            expect(values(resumed.configOptions).mode).toBe("plan");
            expect(sdk.processes.at(-1)?.options.permissionMode).toBe("plan");
          } finally {
            pending.resolve();
          }
        });
      },
    );

    it("sets the configOptions of a session/resume on the session, an active one too", async () => {
      const client = v2Client();
      const { started, active } = await client.connect(async (agent) => {
        await initialize(agent);
        const resume = (configOptions: v2.InitialSessionConfigOption[]) =>
          agent.request(v2.methods.agent.session.resume, { sessionId: STORED, cwd, configOptions });
        const started = await resume([{ configId: "mode", type: "id", value: "plan" }]);
        const active = await resume([{ configId: "model", type: "id", value: "haiku" }]);
        return { started, active };
      });

      expect(sdk.processes).toHaveLength(1);
      expect(values(started.configOptions).mode).toBe("plan");
      expect(values(active.configOptions)).toMatchObject({ mode: "plan", model: "haiku" });
      expect(client.sessionUpdates.map((update) => update.sessionUpdate)).not.toContain(
        "config_option_update",
      );
    });

    it("reports changed options after the resume error on an active session", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response } = await openSession(agent);
        vi.mocked(getSessionMessages).mockRejectedValueOnce(new Error("Cannot read history"));
        await expect(
          agent.request(v2.methods.agent.session.resume, {
            sessionId: response.sessionId,
            cwd,
            replayFrom: { type: "start" },
            configOptions: [{ configId: "mode", type: "id", value: "plan" }],
          }),
        ).rejects.toMatchObject({ code: -32603 });
        expect(client.sessionUpdates).toEqual([]);
        await vi.waitFor(() => {
          const update = client.sessionUpdates.find(v2.SessionUpdate.isConfigOptionUpdate);
          expect(values(update?.configOptions).mode).toBe("plan");
        });
      });
    });

    it("leaves the notice of an Auto mode fallback for the first prompt", async () => {
      const client = v2Client();
      const { response, before } = await client.connect(async (agent) => {
        await initialize(agent);
        const response = await agent.request(v2.methods.agent.session.new, {
          cwd,
          configOptions: [
            { configId: "mode", type: "id", value: "auto" },
            // Haiku cannot serve Auto.
            { configId: "model", type: "id", value: "haiku" },
          ],
        });
        const before = [...client.sessionUpdates];
        const claude = sdk.processes[0];
        const prompted = agent.request(v2.methods.agent.session.prompt, {
          sessionId: response.sessionId,
          prompt: PROMPT,
        });
        const prompt = await claude.prompt(0);
        claude.send(lifecycle(prompt, "started"));
        claude.send(echo(prompt));
        claude.send(result());
        claude.send(sessionState("idle"));
        await prompted;
        return { response, before };
      });

      expect(values(response.configOptions)).toMatchObject({ mode: "acceptEdits", model: "haiku" });
      expect(before).toEqual([]);
      expect(client.sessionUpdates.filter((update) => update.sessionUpdate === "notice")).toEqual([
        expect.objectContaining({ title: "Auto mode unavailable" }),
      ]);
    });
  });

  it("rejects additional directories that are not absolute", async () => {
    const client = v2Client();
    const error = await client.connect(async (agent) => {
      await openSession(agent);
      return agent
        .request(v2.methods.agent.session.new, { cwd, additionalDirectories: ["src"] })
        .catch((error: unknown) => error);
    });

    expect(error).toMatchObject({ code: -32602 });
  });

  it("replays the stored history, ends it with replay_complete, then sends the state, before the resume response", async () => {
    vi.mocked(getSessionMessages).mockResolvedValueOnce([
      {
        type: "user",
        uuid: "u1",
        session_id: "s",
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: { role: "user", content: "Fix the build" },
      },
      {
        type: "assistant",
        uuid: "a1",
        session_id: "s",
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: { id: "msg_a", role: "assistant", content: [{ type: "text", text: "Done" }] },
      },
    ]);
    const client = v2Client();
    const sessionId = randomUUID();
    await client.connect(async (agent) => {
      await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "v2-test-client", version: "1.0.0" },
        capabilities: {},
      });
      await agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        replayFrom: { type: "start" },
      });
    });

    expect(sdk.processes[0].options.resume).toBe(sessionId);
    expect(client.sessionUpdates).toEqual([
      { sessionUpdate: "user_message", messageId: "u1", content: [] },
      {
        sessionUpdate: "user_message_chunk",
        messageId: "u1",
        content: { type: "text", text: "Fix the build" },
      },
      { sessionUpdate: "agent_message", messageId: "msg_a", content: [] },
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "msg_a",
        content: { type: "text", text: "Done" },
      },
      // The end of the history: a fork at this cursor copies all of it.
      {
        sessionUpdate: "cursor_update",
        cursorId: "after:a1",
        capabilities: { fork: {} },
        anchor: { type: "agent_message", messageId: "msg_a", position: "after" },
      },
      { sessionUpdate: "replay_complete" },
      // A snapshot, not a completion: no stop reason.
      { sessionUpdate: "state_update", state: "idle", background: [] },
    ]);
  });

  it("replays a narration block as an agent_message", async () => {
    vi.mocked(getSessionMessages).mockResolvedValueOnce([
      {
        type: "assistant",
        uuid: "a1",
        session_id: "s",
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: {
          id: "msg_a",
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "I'll run the tests.\n\n",
              signature: thinkingSignature("narration"),
            },
          ],
        },
      },
    ]);
    const client = v2Client();
    await client.connect(async (agent) => {
      await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "v2-test-client", version: "1.0.0" },
        capabilities: {},
      });
      await agent.request(v2.methods.agent.session.resume, {
        sessionId: randomUUID(),
        cwd,
        replayFrom: { type: "start" },
      });
    });

    expect(client.sessionUpdates.slice(0, 2)).toEqual([
      { sessionUpdate: "agent_message", messageId: "msg_a", content: [] },
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "msg_a",
        content: { type: "text", text: "I'll run the tests." },
      },
    ]);
  });

  it("gives a replayed tool call that has no result a final status, before replay_complete", async () => {
    const entry = (type: string, uuid: string, message: unknown) => ({
      type,
      uuid,
      session_id: "s",
      parent_tool_use_id: null,
      parent_agent_id: null,
      message,
    });
    // Claude Code was killed while `make` ran: the transcript has no result for it.
    vi.mocked(getSessionMessages).mockResolvedValueOnce([
      entry("user", "u1", { role: "user", content: "Build it" }),
      entry("assistant", "a1", {
        id: "msg_a",
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_make", name: "Bash", input: { command: "make" } }],
      }),
    ] as never);
    const client = v2Client();
    await client.connect(async (agent) => {
      await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "v2-test-client", version: "1.0.0" },
        capabilities: {},
      });
      await agent.request(v2.methods.agent.session.resume, {
        sessionId: randomUUID(),
        cwd,
        replayFrom: { type: "start" },
      });
    });

    expect(client.sessionUpdates.slice(-4)).toEqual([
      { sessionUpdate: "tool_call_update", toolCallId: "toolu_make", status: "failed" },
      // The end cursor, after the last entity: the tool call.
      {
        sessionUpdate: "cursor_update",
        cursorId: "after:a1",
        capabilities: { fork: {} },
        anchor: { type: "tool_call", toolCallId: "toolu_make", position: "after" },
      },
      { sessionUpdate: "replay_complete" },
      { sessionUpdate: "state_update", state: "idle", background: [] },
    ]);
  });

  describe("session cursors", () => {
    const stored = (type: "user" | "assistant", uuid: string, message: unknown) => ({
      type,
      uuid,
      session_id: "s",
      parent_tool_use_id: null,
      parent_agent_id: null,
      message,
    });
    /** Two turns: a fork can start before the second prompt, and not before the first. */
    const twoTurns = [
      stored("user", "u1", { role: "user", content: "Build it" }),
      stored("assistant", "a1", {
        id: "msg_a",
        role: "assistant",
        content: [{ type: "text", text: "Built." }],
      }),
      stored("user", "u2", { role: "user", content: "Test it" }),
    ] as never;
    const cursorOf = (messageId: string) => ({
      sessionUpdate: "cursor_update",
      cursorId: `before:${messageId}`,
      capabilities: { fork: {} },
      anchor: { type: "user_message", messageId, position: "before" },
    });

    it("announces a cursor before a prompt that follows another, and none for a slash command", async () => {
      const client = v2Client();
      const ids = await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const ids: string[] = [];
        for (const [index, text] of ["Build it", "Test it", "/context"].entries()) {
          const answer = agent.request(v2.methods.agent.session.prompt, {
            sessionId: response.sessionId,
            prompt: [{ type: "text", text }],
          });
          claude.send(lifecycle(await claude.prompt(index), "started"));
          ids.push((await answer).messageId);
          claude.send(result());
          await vi.waitFor(() =>
            expect(client.states().filter((state) => state === "idle")).toHaveLength(index + 1),
          );
        }
        return ids;
      });

      const kinds = client.sessionUpdates.filter(
        (update) => update.sessionUpdate === "user_message" || isCursorBeforeMessage(update),
      );
      // The first prompt has nothing before it. The cursor follows its message.
      expect(kinds).toEqual([
        expect.objectContaining({ sessionUpdate: "user_message", messageId: ids[0] }),
        expect.objectContaining({ sessionUpdate: "user_message", messageId: ids[1] }),
        cursorOf(ids[1]!),
        expect.objectContaining({ sessionUpdate: "user_message", messageId: ids[2] }),
      ]);
    });

    it("announces the end cursor before the idle, and not again after work that stored nothing", async () => {
      const client = v2Client();
      const answer = assistant("msg_1", [{ type: "text", text: "Built." }]);
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        for (const [index, text] of ["Build it", "/context"].entries()) {
          const prompted = agent.request(v2.methods.agent.session.prompt, {
            sessionId: response.sessionId,
            prompt: [{ type: "text", text }],
          });
          claude.send(lifecycle(await claude.prompt(index), "started"));
          await prompted;
          if (index === 0) {
            for (const event of textDelta("msg_1", "Built.")) claude.send(event);
            claude.send(answer);
          }
          claude.send(result());
          await vi.waitFor(() =>
            expect(client.states().filter((state) => state === "idle")).toHaveLength(index + 1),
          );
        }
      });

      const cursors = client.sessionUpdates.filter(
        (update) => update.sessionUpdate === "cursor_update",
      );
      // One cursor: `/context` stored no entry, so the end is where it was.
      expect(cursors).toEqual([
        {
          sessionUpdate: "cursor_update",
          cursorId: `after:${answer.uuid}`,
          capabilities: { fork: {} },
          anchor: { type: "agent_message", messageId: "msg_1", position: "after" },
        },
      ]);
      expect(client.sessionUpdates[client.sessionUpdates.indexOf(cursors[0]!) + 1]).toMatchObject({
        sessionUpdate: "state_update",
        state: "idle",
      });
    });

    it("replays the cursor of each user message after it, with the id of the live one", async () => {
      vi.mocked(getSessionMessages).mockResolvedValueOnce(twoTurns);
      const client = v2Client();
      await client.connect(async (agent) => {
        await agent.request(v2.methods.agent.initialize, {
          protocolVersion: v2.PROTOCOL_VERSION,
          info: { name: "v2-test-client", version: "1.0.0" },
          capabilities: {},
        });
        await agent.request(v2.methods.agent.session.resume, {
          sessionId: randomUUID(),
          cwd,
          replayFrom: { type: "start" },
        });
      });

      const replayed = client.sessionUpdates.slice(
        0,
        client.sessionUpdates.findIndex((update) => update.sessionUpdate === "replay_complete"),
      );
      expect(replayed.map((update) => update.sessionUpdate)).toEqual([
        "user_message",
        "user_message_chunk",
        "agent_message",
        "agent_message_chunk",
        "user_message",
        "user_message_chunk",
        "cursor_update",
        "cursor_update",
      ]);
      expect(replayed.at(-2)).toEqual(cursorOf("u2"));
      // The history ends with the prompt, so the end cursor lies after it.
      expect(replayed.at(-1)).toEqual({
        sessionUpdate: "cursor_update",
        cursorId: "after:u2",
        capabilities: { fork: {} },
        anchor: { type: "user_message", messageId: "u2", position: "after" },
      });
    });

    describe("after a rewind", () => {
      /** `u2` was rewound: it stays in the transcript as the dropped branch. */
      async function rewound(sessionId: string) {
        const directory = path.join(tempDir, "claude", "projects", "project");
        await writeTranscript(directory, sessionId, [
          transcriptUser("u1", "Build it"),
          transcriptAssistant("a1", "Built."),
          transcriptUser("u2", "Test it"),
        ]);
        await writeRewindPoint(sessionId, { resumeSessionAt: "a1", droppedPromptUuid: "u2" });
        return {
          transcript: path.join(directory, `${sessionId}.jsonl`),
          point: path.join(directory, sessionId, "rewind.json"),
        };
      }

      it("resumes at the rewind point, and replays the history before it with its cursors only", async () => {
        const sessionId = randomUUID();
        await rewound(sessionId);
        vi.mocked(getSessionMessages).mockResolvedValueOnce(twoTurns);
        const client = v2Client();
        await client.connect(async (agent) => {
          await agent.request(v2.methods.agent.initialize, {
            protocolVersion: v2.PROTOCOL_VERSION,
            info: { name: "v2-test-client", version: "1.0.0" },
            capabilities: {},
          });
          await agent.request(v2.methods.agent.session.resume, {
            sessionId,
            cwd,
            replayFrom: { type: "start" },
          });
        });

        expect(sdk.processes.at(-1)!.options).toMatchObject({
          resume: sessionId,
          resumeSessionAt: "a1",
        });
        const replayed = client.sessionUpdates.slice(
          0,
          client.sessionUpdates.findIndex((update) => update.sessionUpdate === "replay_complete"),
        );
        expect(
          replayed.flatMap((update) =>
            update.sessionUpdate === "user_message" ? [update.messageId] : [],
          ),
        ).toEqual(["u1"]);
        // No cursor of the dropped `u2`: the end cursor lies at the rewind point.
        expect(
          replayed.flatMap((update) =>
            update.sessionUpdate === "cursor_update" ? [update.cursorId] : [],
          ),
        ).toEqual(["after:a1"]);
      });

      it("rejects a fork at a cursor of the dropped turn", async () => {
        const client = v2Client();
        await client.connect(async (agent) => {
          const { response } = await openSession(agent);
          const { sessionId } = response;
          await rewound(sessionId);
          vi.mocked(getSessionMessages).mockResolvedValueOnce(twoTurns);
          await expect(
            agent.request(v2.methods.agent.session.fork, {
              sessionId,
              cwd,
              cursorId: "before:u2",
            }),
          ).rejects.toMatchObject({ code: -32602, data: { cursorId: "before:u2" } });
          expect(forkSession).not.toHaveBeenCalled();
        });
      });

      it("is neither read nor changed by a session/options probe", async () => {
        const sessionId = randomUUID();
        const files = await rewound(sessionId);
        const before = await Promise.all([readFile(files.transcript), readFile(files.point)]);
        const client = v2Client();
        await client.connect(async (agent) => {
          await agent.request(v2.methods.agent.initialize, {
            protocolVersion: v2.PROTOCOL_VERSION,
            info: { name: "v2-test-client", version: "1.0.0" },
            capabilities: {},
          });
          await agent.request(v2.methods.agent.session.options, { sessionId, cwd });
        });

        const probe = sdk.processes.at(-1)!;
        expect(probe.options).toMatchObject({ resume: sessionId, persistSession: false });
        expect(probe.options.resumeSessionAt).toBeUndefined();
        expect(await Promise.all([readFile(files.transcript), readFile(files.point)])).toEqual(
          before,
        );
      });
    });

    describe("session/rewind", () => {
      const REWIND_CLIENT: v2.ClientCapabilities = { session: { rewind: {} } };
      const REWOUND = { sessionUpdate: "session_rewound", cursorId: "before:u2" };

      /** A session that stores `twoTurns`: a rewind can cut before `u2`. */
      async function openStored(agent: v2.ClientContext, capabilities = REWIND_CLIENT) {
        const { response, claude } = await openSession(agent, capabilities);
        const directory = path.join(tempDir, "claude", "projects", "project");
        await writeTranscript(directory, response.sessionId, [
          transcriptUser("u1", "Build it"),
          transcriptAssistant("a1", "Built."),
          transcriptUser("u2", "Test it"),
        ]);
        return {
          sessionId: response.sessionId,
          claude,
          point: path.join(directory, response.sessionId, "rewind.json"),
        };
      }
      const rewind = (agent: v2.ClientContext, sessionId: string) => {
        // The rewind's read of the stored history.
        vi.mocked(getSessionMessages).mockResolvedValueOnce(twoTurns);
        return agent.request(v2.methods.agent.session.rewind, { sessionId, cursorId: "before:u2" });
      };

      it("restarts the query at the cursor, and sends session_rewound before it answers", async () => {
        const client = v2Client();
        await client.connect(async (agent) => {
          const { sessionId, claude } = await openStored(agent);

          expect(await rewind(agent, sessionId)).toEqual({});

          expect(claude.close).toHaveBeenCalled();
          expect(sdk.processes[1].options).toMatchObject({
            resume: sessionId,
            resumeSessionAt: "a1",
          });
          expect(client.sessionUpdates.at(-1)).toEqual(REWOUND);
        });
      });

      it("cancels the running prompt first, and sends a prompt that follows it to the new query", async () => {
        const client = v2Client();
        await client.connect(async (agent) => {
          const { sessionId, claude } = await openStored(agent);
          const first = agent.request(v2.methods.agent.session.prompt, {
            sessionId,
            prompt: PROMPT,
          });
          claude.send(sessionState("running"));
          claude.send(lifecycle(await claude.prompt(0), "started"));
          await first;

          const rewinding = rewind(agent, sessionId);
          const following = agent.request(v2.methods.agent.session.prompt, {
            sessionId,
            prompt: [{ type: "text", text: "edited" }],
          });
          await vi.waitFor(() => expect(claude.interrupt).toHaveBeenCalled());
          claude.send(result({ subtype: "error_during_execution", is_error: true }));
          claude.send(sessionState("idle"));
          expect(await rewinding).toEqual({});
          const resumed = sdk.processes[1];
          resumed.send(lifecycle(await resumed.prompt(0), "started"));
          await following;

          expect(claude.prompts).toHaveLength(1);
        });

        expect(
          client.sessionUpdates.flatMap((update) =>
            update.sessionUpdate === "state_update" && update.state === "idle"
              ? [`idle ${update.stopReason}`]
              : update.sessionUpdate === "session_rewound" ||
                  update.sessionUpdate === "user_message"
                ? [update.sessionUpdate]
                : [],
          ),
        ).toEqual(["user_message", "idle cancelled", "session_rewound", "user_message"]);
        // The edited prompt's cursor: a rewind can cut there again.
        expect(client.sessionUpdates.findLast(isCursorBeforeMessage)).toMatchObject({
          capabilities: { fork: {}, rewind: {} },
        });
      });

      it("does not cancel a prompt that follows it while it waits for a restart of the query", async () => {
        const client = v2Client();
        await client.connect(async (agent) => {
          const { sessionId } = await openStored(agent);
          const started = Promise.withResolvers<void>();
          sdk.startGate = started.promise;
          const restarting = agent.request(v2.methods.agent.providers.set, {
            providerId: "main",
            apiType: "anthropic",
            baseUrl: "https://gateway.example.com",
          });
          await vi.waitFor(() => expect(sdk.processes).toHaveLength(2));

          const rewinding = rewind(agent, sessionId);
          const following = agent.request(v2.methods.agent.session.prompt, {
            sessionId,
            prompt: PROMPT,
          });
          await new Promise((resolve) => setTimeout(resolve, 20));
          started.resolve();
          await restarting;
          expect(await rewinding).toEqual({});
          const resumed = sdk.processes[2];
          resumed.send(lifecycle(await resumed.prompt(0), "started"));
          await following;
        });
      });

      it("ends a background subagent and a background command with the old query, before session_rewound", async () => {
        const client = v2Client();
        await client.connect(async (agent) => {
          const { sessionId, claude } = await openStored(agent);
          void agent.request(v2.methods.agent.session.prompt, { sessionId, prompt: PROMPT });
          claude.send(lifecycle(await claude.prompt(0), "started"));
          const helper = subagent("agent-1", "toolu_agent", { is_backgrounded: true });
          claude.send(helper.launch());
          claude.send(helper.started());
          claude.send(
            assistant("msg_bash", [
              {
                type: "tool_use",
                id: "toolu_bg",
                name: "Bash",
                input: { command: "make test", run_in_background: true },
              },
            ]),
          );
          claude.send({
            type: "system",
            subtype: "task_started",
            task_id: "bg1",
            task_type: "local_bash",
            description: "make test",
            tool_use_id: "toolu_bg",
            is_backgrounded: true,
            uuid: randomUUID(),
          });
          claude.send({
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
            tool_use_result: {
              stdout: "",
              stderr: "",
              interrupted: false,
              backgroundTaskId: "bg1",
            },
            parent_tool_use_id: null,
            uuid: randomUUID(),
          });
          claude.send(result());
          await vi.waitFor(() => expect(client.states().at(-1)).toBe("idle"));

          expect(await rewind(agent, sessionId)).toEqual({});
        });

        expect(
          client.notifications.flatMap(({ sessionId, update }) =>
            update.sessionUpdate === "terminal_update" && update.exitStatus
              ? ["terminal exit"]
              : update.sessionUpdate === "state_update" &&
                  sessionId === "agent-1" &&
                  update.state === "idle"
                ? [`subagent ${update.stopReason}`]
                : update.sessionUpdate === "session_rewound"
                  ? ["session_rewound"]
                  : [],
          ),
        ).toEqual(["terminal exit", "subagent cancelled", "session_rewound"]);
      });

      it.each([
        ["once the old Claude Code process has exited", (exit: () => void) => exit()],
        [
          "10 seconds after the close, when no exit is reported",
          () => vi.advanceTimersByTimeAsync(1_000),
        ],
      ])("answers %s", async (_name, proceed) => {
        vi.useFakeTimers({ toFake: ["setTimeout"] });
        onTestFinished(() => void vi.useRealTimers());
        const client = v2Client();
        await client.connect(async (agent) => {
          const { sessionId, claude } = await openStored(agent);
          const exit = Promise.withResolvers<void>();
          sdk.exitGate = exit.promise;

          const rewinding = rewind(agent, sessionId);
          await vi.waitFor(() => expect(claude.close).toHaveBeenCalled());
          // Only the old process exits late. The end of the connection closes the new one.
          sdk.exitGate = undefined;
          await vi.advanceTimersByTimeAsync(9_000);
          expect(client.sessionUpdates.map((update) => update.sessionUpdate)).not.toContain(
            "session_rewound",
          );
          await proceed(exit.resolve);

          expect(await rewinding).toEqual({});
        });
      });

      it("fails with -32603, and keeps the query and the rewind point as they were, when the new query cannot start", async () => {
        const client = v2Client();
        await client.connect(async (agent) => {
          const { sessionId, claude, point } = await openStored(agent);
          sdk.startFailure = new Error("spawn failed");

          await expect(rewind(agent, sessionId)).rejects.toMatchObject({ code: -32603 });

          expect(claude.close).not.toHaveBeenCalled();
          await expect(readFile(point)).rejects.toMatchObject({ code: "ENOENT" });
        });
        expect(client.sessionUpdates.map((update) => update.sessionUpdate)).not.toContain(
          "session_rewound",
        );
      });

      it("answers method not found to a client that did not declare session.rewind", async () => {
        const client = v2Client();
        await client.connect(async (agent) => {
          const { sessionId, claude } = await openStored(agent, {});
          await expect(
            agent.request(v2.methods.agent.session.rewind, { sessionId, cursorId: "before:u2" }),
          ).rejects.toMatchObject({ code: -32601 });
          expect(claude.interrupt).not.toHaveBeenCalled();
        });
      });

      it("puts rewind on a replayed cursor that the newest compaction left a resume point for", async () => {
        const summary = {
          ...stored("user", "s1", { role: "user", content: "Summary" }),
          isCompactSummary: true,
        };
        vi.mocked(getSessionMessages).mockResolvedValueOnce([
          ...(twoTurns as never[]),
          summary,
          stored("user", "u3", { role: "user", content: "Ship it" }),
        ] as never);
        const client = v2Client();
        await client.connect(async (agent) => {
          await agent.request(v2.methods.agent.initialize, {
            protocolVersion: v2.PROTOCOL_VERSION,
            info: { name: "v2-test-client", version: "1.0.0" },
            capabilities: REWIND_CLIENT,
          });
          await agent.request(v2.methods.agent.session.resume, {
            sessionId: randomUUID(),
            cwd,
            replayFrom: { type: "start" },
          });
        });

        expect(client.sessionUpdates.filter(isCursorBeforeMessage)).toMatchObject([
          { cursorId: "before:u2", capabilities: { fork: {} } },
          { cursorId: "before:u3", capabilities: { fork: {}, rewind: {} } },
        ]);
        expect(client.sessionUpdates.find(isCursorBeforeMessage)).not.toHaveProperty(
          "capabilities.rewind",
        );
      });
    });

    it.each([
      ["forks the history before a cursor's message", "before:u2", { upToMessageId: "a1" }],
      ["forks the history up to the entry of an end cursor", "after:u2", { upToMessageId: "u2" }],
      ["rejects a cursor that the history does not have", "before:u9", undefined],
    ])("%s", async (_, cursorId, forkedAt) => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response } = await openSession(agent);
        const { sessionId } = response;
        vi.mocked(getSessionMessages).mockResolvedValueOnce(twoTurns);
        const fork = agent.request(v2.methods.agent.session.fork, { sessionId, cwd, cursorId });
        if (forkedAt) {
          await fork;
          expect(forkSession).toHaveBeenCalledExactlyOnceWith(sessionId, forkedAt);
        } else {
          await expect(fork).rejects.toMatchObject({ code: -32602, data: { cursorId } });
          expect(forkSession).not.toHaveBeenCalled();
        }
      });
    });
  });

  it("ends the replay of an empty history with replay_complete, and sends none without replayFrom", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "v2-test-client", version: "1.0.0" },
        capabilities: {},
      });
      const sessionId = randomUUID();
      await agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        replayFrom: { type: "start" },
      });
      await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
    });

    expect(client.sessionUpdates).toEqual([
      { sessionUpdate: "replay_complete" },
      { sessionUpdate: "state_update", state: "idle", background: [] },
      // The resume without a replay.
      { sessionUpdate: "state_update", state: "idle", background: [] },
    ]);
  });

  describe("what an active session sends while a resume replays it", () => {
    it("sends held updates after a replay error and before the next replay", async () => {
      const client = v2Client();
      const read = Promise.withResolvers<never[]>();
      await client.connect(async (agent) => {
        const { resume, asked, sessionId } = await resumeWhileWorking(agent, read.promise);
        const second = replaySession(agent, sessionId);
        await agent.request(v2.methods.agent.session.status, { sessionId });
        read.reject(new Error("Cannot read history"));
        await expect(resume).rejects.toMatchObject({ code: -32603 });
        await asked;
        await second;
        const updates = kinds(client.sessionUpdates).filter(
          (kind) => kind === "agent_message_chunk" || kind === "replay_complete",
        );
        expect(updates).toEqual(["agent_message_chunk", "replay_complete"]);
      });
    });

    const kinds = (updates: v2.SessionUpdate[]) => updates.map((update) => update.sessionUpdate);

    /**
     * Resumes the active session with a replay whose transcript read waits
     * for `read`. Meanwhile Claude Code streams a message and asks for a
     * permission. Returns the resume, once the client had time to receive
     * what the session sent.
     */
    async function resumeWhileWorking(
      agent: v2.ClientContext,
      read: Promise<Awaited<ReturnType<typeof getSessionMessages>>>,
    ) {
      const { response, claude } = await openSession(agent);
      vi.mocked(getSessionMessages).mockReturnValueOnce(read);
      const resume = replaySession(agent, response.sessionId);
      await vi.waitFor(() => expect(getSessionMessages).toHaveBeenCalled());
      for (const message of textDelta("msg_live", "Live")) claude.send(message);
      const asked = askPermission(claude, "Bash", { command: "make" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { resume, asked, sessionId: response.sessionId };
    }

    it("goes out after replay_complete, a permission request too", async () => {
      const read = Promise.withResolvers<Awaited<ReturnType<typeof getSessionMessages>>>();
      let receivedAtRequest: string[] = [];
      const client = v2Client({
        answerPermission: () => {
          receivedAtRequest = kinds(client.sessionUpdates);
          return { outcome: { outcome: "cancelled" } };
        },
      });
      await client.connect(async (agent) => {
        const { resume, asked } = await resumeWhileWorking(agent, read.promise);
        expect(client.sessionUpdates).toEqual([]);
        expect(client.permissionRequests).toEqual([]);
        read.resolve([
          {
            type: "user",
            uuid: "u1",
            session_id: "s",
            parent_tool_use_id: null,
            parent_agent_id: null,
            message: { role: "user", content: "Fix the build" },
          },
        ]);
        await resume;
        await asked;
      });

      const received = kinds(client.sessionUpdates);
      const complete = received.indexOf("replay_complete");
      // Only the history comes before it.
      expect(received.slice(0, complete)).toEqual([
        "user_message",
        "user_message_chunk",
        "cursor_update",
      ]);
      expect(received.slice(complete + 1)).toContain("agent_message_chunk");
      expect(receivedAtRequest).toContain("replay_complete");
    });

    it("goes out after the error response, without a replay_complete, when the replay fails", async () => {
      const read = Promise.withResolvers<Awaited<ReturnType<typeof getSessionMessages>>>();
      let receivedAtRequest: string[] = [];
      const client = v2Client({
        answerPermission: () => {
          receivedAtRequest = kinds(client.sessionUpdates);
          return { outcome: { outcome: "cancelled" } };
        },
      });
      await client.connect(async (agent) => {
        const { resume, asked } = await resumeWhileWorking(agent, read.promise);
        read.reject(new Error("The transcript cannot be read"));
        await expect(resume).rejects.toMatchObject({ code: -32603 });
        expect(client.sessionUpdates).toEqual([]);
        await asked;
      });

      // In the order it was sent: the message first, then the permission request.
      expect(receivedAtRequest).toContain("agent_message_chunk");
      expect(kinds(client.sessionUpdates)).not.toContain("replay_complete");
    });
  });

  it("replays a compaction's summary message as the completed compaction, at its place", async () => {
    const entry = (uuid: string, message: unknown, fields: Record<string, unknown> = {}) => ({
      type: "user",
      uuid,
      session_id: "s",
      parent_tool_use_id: null,
      parent_agent_id: null,
      message,
      ...fields,
    });
    vi.mocked(getSessionMessages).mockResolvedValueOnce([
      entry("u1", { role: "user", content: "Count" }),
      // Claude Code's framing of the summary that it keeps.
      entry(
        "summary",
        {
          role: "user",
          content:
            "This session is being continued from a previous conversation that ran out of context.\n\n" +
            "Summary:\nCount upward.\n\n" +
            "Continue the conversation from where it left off without asking the user any further questions.",
        },
        { isCompactSummary: true },
      ),
      entry("u2", { role: "user", content: "Go on" }),
    ] as never);
    const client = v2Client();
    await client.connect(async (agent) => {
      await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "v2-test-client", version: "1.0.0" },
        capabilities: {},
      });
      await agent.request(v2.methods.agent.session.resume, {
        sessionId: randomUUID(),
        cwd,
        replayFrom: { type: "start" },
      });
    });

    expect(
      client.sessionUpdates
        .filter((update) => !update.sessionUpdate.endsWith("_chunk"))
        .slice(0, 3),
    ).toEqual([
      { sessionUpdate: "user_message", messageId: "u1", content: [] },
      {
        sessionUpdate: "compaction_update",
        compactionId: "summary",
        status: "completed",
        summary: [{ type: "text", text: "Count upward." }],
      },
      { sessionUpdate: "user_message", messageId: "u2", content: [] },
    ]);
  });

  it("replays the messages before a compaction from the transcript", async () => {
    const sessionId = randomUUID();
    // The records of `/compact` between two prompts, as Claude Code writes
    // them: the boundary has no parent and links "Hello" logically. The SDK
    // looks the project up by the real path of `cwd` (`/private/var` on macOS).
    const project = (await realpath(cwd)).replace(/[^a-zA-Z0-9]/g, "-");
    await writeTranscript(path.join(tempDir, "claude", "projects", project), sessionId, [
      transcriptUser("u1", "hi"),
      transcriptAssistant("a1", "Hello"),
      transcriptCompactBoundary("b1", "a1"),
      transcriptCompactSummary("s1"),
      transcriptUser("u2", "identify yourself"),
    ]);
    // The transcript read and the read across the compaction both go to disk.
    const actual = await vi.importActual<typeof import("@anthropic-ai/claude-agent-sdk")>(
      "@anthropic-ai/claude-agent-sdk",
    );
    vi.mocked(getSessionMessages)
      .mockImplementationOnce(actual.getSessionMessages)
      .mockImplementationOnce(actual.getSessionMessages);
    const client = v2Client();
    await client.connect(async (agent) => {
      await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "v2-test-client", version: "1.0.0" },
        capabilities: {},
      });
      await agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        replayFrom: { type: "start" },
      });
    });

    expect(
      client.sessionUpdates.flatMap((update) =>
        update.sessionUpdate === "user_message" || update.sessionUpdate === "compaction_update"
          ? [update.sessionUpdate]
          : [],
      ),
    ).toEqual(["user_message", "compaction_update", "user_message"]);
  });

  it("skips the late result of a dead turn that a cancelled frame closed", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const sessionId = response.sessionId;
      const prompted = agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: PROMPT,
      });
      const prompt = await claude.prompt(0);
      claude.send(lifecycle(prompt, "started"));
      await prompted;
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      await vi.waitFor(() => expect(claude.interrupt).toHaveBeenCalled());
      claude.send(lifecycle(prompt, "cancelled"));
      claude.send(
        result({
          subtype: "error_during_execution",
          is_error: true,
          terminal_reason: "aborted_streaming",
        }),
      );
      claude.send(sessionState("idle"));
      // A later cycle shows that the session went on.
      claude.send(cycleStart());
      claude.send(result());
      await vi.waitFor(() =>
        expect(client.states()).toEqual(["running", "idle", "running", "idle"]),
      );
    });

    const idles = client.sessionUpdates.filter(
      (update) => update.sessionUpdate === "state_update" && update.state === "idle",
    );
    expect(idles.map((idle) => (idle as { stopReason?: string }).stopReason)).toEqual([
      "cancelled",
      "end_turn",
    ]);
  });

  it.each([
    ["a cycle of Claude Code's own ended", "cycle"],
    ["a prompt started", "prompt"],
  ])(
    "does not read a later aborted result as cancelled by a cancel of an idle session once %s",
    async (_, after) => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const sessionId = response.sessionId;
        // Claude Code runs nothing: the interrupt stops nothing and sends nothing.
        await agent.notify(v2.methods.agent.session.cancel, { sessionId });
        await vi.waitFor(() => expect(claude.interrupt).toHaveBeenCalled());
        if (after === "cycle") {
          // Say, a background task ended: Claude Code starts a cycle after the interrupt.
          claude.send(cycleStart());
          claude.send(result());
          claude.send(sessionState("idle"));
          await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
          claude.send(cycleStart());
        } else {
          const answer = agent.request(v2.methods.agent.session.prompt, {
            sessionId,
            prompt: PROMPT,
          });
          claude.send(lifecycle(await claude.prompt(0), "started"));
          await answer;
        }
        // Then an interrupt of Claude Code's remote control stops the work.
        claude.send(
          result({
            subtype: "error_during_execution",
            is_error: true,
            terminal_reason: "aborted_streaming",
          }),
        );
        claude.send(sessionState("idle"));
        await vi.waitFor(() =>
          expect(client.states()).toEqual(
            after === "cycle" ? ["running", "idle", "running", "idle"] : ["running", "idle"],
          ),
        );
      });

      expect(client.sessionUpdates.at(-1)).toMatchObject({ state: "idle", stopReason: "error" });
    },
  );

  it("sends no permission request of a session after session/close answered", async () => {
    const client = v2Client();
    const decision = await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      await agent.request(v2.methods.agent.session.close, { sessionId: response.sessionId });
      // Claude Code asks while its process ends.
      return askPermission(claude, "Bash", { command: "ls" });
    });

    expect(client.permissionRequests).toEqual([]);
    expect(decision).toMatchObject({ behavior: "deny" });
  });

  it("does not show Claude Code's sign-in message, and fails the turn with authRequired", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { claude } = await openSession(agent);
      claude.send(cycleStart());
      claude.send({
        ...assistant("msg_login", [{ type: "text", text: "Not logged in · Please run /login" }]),
        message: {
          id: "msg_login",
          type: "message",
          role: "assistant",
          model: "<synthetic>",
          content: [{ type: "text", text: "Not logged in · Please run /login" }],
          usage: {},
        },
        error: "authentication_failed",
      });
      claude.send(result({ is_error: true, result: "Not logged in · Please run /login" }));
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
    });

    expect(
      client.sessionUpdates.filter((update) => update.sessionUpdate === "agent_message_chunk"),
    ).toEqual([]);
    expect(client.sessionUpdates.at(-1)).toMatchObject({
      state: "idle",
      stopReason: "error",
      error: { code: -32000, message: "Authentication required" },
    });
  });

  it.each([
    [
      "an authentication failure as authRequired",
      "authentication_failed",
      "Failed to authenticate. API Error: 401",
      { code: -32000, message: "Authentication required: Failed to authenticate. API Error: 401" },
    ],
    [
      "a 403 that a sign-in does not fix with its error kind",
      "authentication_failed",
      "Failed to authenticate. API Error: 403 Attention Required! | Cloudflare",
      { code: -32603, data: { errorKind: "authentication_failed" } },
      403,
    ],
    [
      // No rate_limit_event rejected the request, so not Quota exceeded (-32003).
      "another failure with its error kind",
      "rate_limit",
      "API Error: 429",
      { code: -32603, data: { errorKind: "rate_limit" } },
    ],
  ])("reports %s, from the assistant message's error", async (_, kind, text, error, status?) => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { claude } = await openSession(agent);
      claude.send(cycleStart());
      claude.send({ ...assistant("msg_failed", [{ type: "text", text }]), error: kind });
      claude.send(result({ is_error: true, result: text, api_error_status: status ?? null }));
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
    });

    expect(client.sessionUpdates.at(-1)).toMatchObject({
      state: "idle",
      stopReason: "error",
      error,
    });
  });

  it("names the full window that resets last, with the turn's rate limit", async () => {
    const rateLimit = { status: "rejected", resetsAt: 1700000000, rateLimitType: "five_hour" };
    // What the usage read that the event starts answers, after the result arrived.
    sdk.rateLimits = { seven_day: { utilization: 100, resets_at: "2100-01-01T00:00:00Z" } };
    const client = v2Client();
    await client.connect(async (agent) => {
      const { claude } = await openSession(agent);
      claude.send(cycleStart());
      claude.send({
        type: "rate_limit_event",
        rate_limit_info: rateLimit,
        uuid: "00000000-0000-4000-8000-00000000e002",
        session_id: "session",
      });
      claude.send({ ...assistant("msg_limited", []), error: "rate_limit" });
      claude.send(result({ is_error: true, result: "You've hit your 5-hour limit" }));
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
    });

    expect(client.sessionUpdates.at(-1)).toMatchObject({
      stopReason: "error",
      error: {
        code: -32003,
        data: {
          poolId: "plan",
          meterId: "seven_day",
          resetsAt: "2100-01-01T00:00:00.000Z",
          errorKind: "rate_limit",
          rateLimit,
        },
      },
    });
  });

  it("advertises quota capability, answers quota/status on v2, and clears it on a provider change", async () => {
    const rateLimit = {
      status: "allowed_warning" as const,
      resetsAt: 4102444800,
      rateLimitType: "seven_day" as const,
      utilization: 0.75,
    };
    const client = v2Client();
    let quotaCap: unknown;
    let initialQuota: unknown;
    let updatedQuota: unknown;
    let afterProviderChange: unknown;
    await client.connect(async (agent) => {
      const init = await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "v2-test-client", version: "1.0.0" },
        capabilities: {},
      });
      quotaCap = init.capabilities?.quota;
      initialQuota = await agent.request(v2.methods.agent.quota.status, {});
      await agent.request(v2.methods.agent.session.new, { cwd });
      sdk.rateLimits = { seven_day: { utilization: 30, resets_at: "2100-01-01T00:00:00Z" } };
      await agent.request(v2.methods.agent.quota.status, {});
      sdk.rateLimits = {
        model_scoped: [
          { display_name: "Fable", utilization: 40, resets_at: "2100-01-01T00:00:00Z" },
        ],
      };
      const claude = sdk.processes.at(-1)!;
      claude.send(cycleStart());
      claude.send({
        type: "rate_limit_event",
        rate_limit_info: rateLimit,
        uuid: "00000000-0000-4000-8000-00000000e003",
        session_id: "session",
      });
      claude.send(result());
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
      updatedQuota = await agent.request(v2.methods.agent.quota.status, {});
      // Another provider bills another account: the snapshot starts over, and
      // the gateway reports no rate limits.
      sdk.rateLimits = null;
      vi.mocked(fetch).mockResolvedValueOnce(
        Response.json({ data: [{ id: "claude-sonnet-5-5" }] }),
      );
      await agent.request(v2.methods.agent.providers.set, {
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gateway.example.com",
      });
      afterProviderChange = await agent.request(v2.methods.agent.quota.status, {});
    });

    expect(quotaCap).toEqual({});
    expect(initialQuota).toEqual({ pools: [] });
    expect(client.quotaUpdates[1]?.pools[0]?.meters[0]).toMatchObject({
      status: "warning",
      usedPercent: 75,
    });
    expect(updatedQuota).toEqual({
      pools: [
        {
          poolId: "plan",
          label: "Plan usage",
          url: "https://claude.ai/settings/usage",
          state: "available",
          meters: [
            {
              meterId: "seven_day",
              label: "Weekly limit",
              usedPercent: 75,
              window: "P7D",
              resetsAt: "2100-01-01T00:00:00.000Z",
              status: "warning",
            },
          ],
        },
        {
          poolId: "seven_day_fable",
          label: "Fable weekly",
          state: "available",
          meters: [
            {
              meterId: "seven_day",
              label: "Weekly limit",
              usedPercent: 40,
              window: "P7D",
              resetsAt: "2100-01-01T00:00:00.000Z",
            },
          ],
        },
      ],
    });
    expect(afterProviderChange).toEqual({ pools: [] });
  });

  it.each([
    ["a notice when the turn goes on to end", { result: "" }, "end_turn", 1],
    ["a notice once when the result repeats its text", {}, "end_turn", 1],
    ["the idle's error when the turn fails", { is_error: true }, "error", 0],
  ])(
    "reports Claude Code's message for a failed API request as %s, not as Claude's text",
    async (_, fields, stopReason, notices) => {
      const text = "API Error: Connection lost mid-response. The response above may be incomplete.";
      const client = v2Client();
      await client.connect(async (agent) => {
        const { claude } = await openSession(agent);
        claude.send(cycleStart());
        claude.send({
          ...assistant("msg_api_error", [{ type: "text", text }]),
          message: {
            id: "msg_api_error",
            type: "message",
            role: "assistant",
            model: "<synthetic>",
            content: [{ type: "text", text }],
            usage: {},
          },
          error: "server_error",
        });
        claude.send(result({ result: text, ...fields }));
        await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
      });

      expect(
        client.sessionUpdates.filter((update) => update.sessionUpdate === "agent_message_chunk"),
      ).toEqual([]);
      expect(client.sessionUpdates.filter((update) => update.sessionUpdate === "notice")).toEqual(
        Array(notices).fill({ sessionUpdate: "notice", severity: "error", title: text }),
      );
      expect(client.sessionUpdates.at(-1)).toMatchObject({ state: "idle", stopReason });
    },
  );

  it("reports a failed API request that the turn goes on past where it failed", async () => {
    const text = "API Error: Connection lost mid-response. The response above may be incomplete.";
    const client = v2Client();
    await client.connect(async (agent) => {
      const { claude } = await openSession(agent);
      claude.send(cycleStart());
      // Claude Code keeps the tool call of the response that broke off, and runs it.
      claude.send(
        assistant("msg_partial", [
          { type: "tool_use", id: "toolu_kept", name: "Bash", input: { command: "ls" } },
        ]),
      );
      claude.send({
        ...assistant("msg_api_error", [{ type: "text", text }]),
        message: {
          id: "msg_api_error",
          type: "message",
          role: "assistant",
          model: "<synthetic>",
          content: [{ type: "text", text }],
          usage: {},
        },
        error: "server_error",
      });
      claude.send({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_kept", content: "src" }],
        },
        parent_tool_use_id: null,
        uuid: randomUUID(),
      });
      claude.send(assistant("msg_after", [{ type: "text", text: "Done." }]));
      claude.send(result({ result: "Done." }));
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
    });

    const notice = { sessionUpdate: "notice", severity: "error", title: text };
    const shown = client.sessionUpdates.filter(
      (update) =>
        update.sessionUpdate === "notice" || update.sessionUpdate === "agent_message_chunk",
    );
    expect(shown).toMatchObject([notice, { sessionUpdate: "agent_message_chunk" }]);
    expect(shown[0]).toEqual(notice);
  });

  it.each([
    [
      "an error at the turn limit",
      { subtype: "error_max_turns", is_error: true, errors: ["a", "b"] },
      { stopReason: "error", error: { message: "Internal error: a, b" } },
    ],
    [
      "a run that is no error",
      { subtype: "error_during_execution", is_error: false },
      { stopReason: "end_turn" },
    ],
    [
      "the budget limit",
      { subtype: "error_max_budget_usd", is_error: false },
      { stopReason: "max_turn_requests" },
    ],
    [
      "the turn limit at the token limit",
      { subtype: "error_max_turns", is_error: false, stop_reason: "max_tokens" },
      { stopReason: "max_turn_requests" },
    ],
  ])("reads %s from the result as the v1 core does", async (_, fields, expected) => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { claude } = await openSession(agent);
      claude.send(cycleStart());
      claude.send(result(fields));
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
    });

    expect(client.sessionUpdates.at(-1)).toMatchObject(expected);
  });

  it("answers a refusal with the explanation of model_refusal_no_fallback when the message has none", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { claude } = await openSession(agent);
      claude.send(cycleStart());
      claude.send({
        ...assistant("msg_refused", []),
        message: {
          id: "msg_refused",
          type: "message",
          role: "assistant",
          content: [],
          stop_reason: "refusal",
          usage: {},
        },
      });
      claude.send({
        type: "system",
        subtype: "model_refusal_no_fallback",
        original_model: "opus",
        request_id: null,
        api_refusal_explanation: "This request is declined.",
        refused_user_message_uuid: "u1",
        content: "Claude declined",
        uuid: randomUUID(),
        session_id: "session",
      });
      claude.send(result({ stop_reason: "refusal" }));
      await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
    });

    expect(
      client.sessionUpdates.filter((update) => update.sessionUpdate !== "cursor_update").slice(-2),
    ).toMatchObject([
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "This request is declined." },
      },
      { state: "idle", stopReason: "refusal" },
    ]);
  });

  it("runs auto as acceptEdits, with a notice, for a model that does not support it", async () => {
    sdk.models = [
      {
        value: "default",
        displayName: "Default",
        description: "Recommended",
        supportsAutoMode: true,
      },
      { value: "haiku", displayName: "Haiku", description: "Fast", supportsAutoMode: false },
    ];
    const client = v2Client();
    const modes = await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const sessionId = response.sessionId;
      const set = (configId: string, value: string) =>
        agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId,
          type: "id",
          value,
        } as v2.SetSessionConfigOptionRequest);
      await set("mode", "auto");
      // A switch to a model without Auto mode leaves it.
      const switched = await set("model", "haiku");
      const picked = await set("mode", "auto");
      return { claude, switched, picked };
    });

    const mode = (options: v2.SessionConfigOption[]) =>
      options.find((option) => option.configId === "mode")?.currentValue;
    expect(mode(modes.switched.configOptions)).toBe("acceptEdits");
    expect(mode(modes.picked.configOptions)).toBe("acceptEdits");
    expect(modes.claude.setPermissionMode).toHaveBeenLastCalledWith("acceptEdits");
    // Once per session.
    expect(client.sessionUpdates.filter((update) => update.sessionUpdate === "notice")).toEqual([
      expect.objectContaining({ title: "Auto mode unavailable" }),
    ]);
  });

  it("follows a model switch that Claude Code made without the adapter", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { claude } = await openSession(agent);
      const hook = claude.options.hooks?.PostModelSwitch?.at(-1)?.hooks[0];
      await hook!(
        {
          hook_event_name: "PostModelSwitch",
          source: "command",
          from_model: "default",
          to_model: "opus",
        } as never,
        undefined,
        { signal: new AbortController().signal },
      );
      await vi.waitFor(() =>
        expect(client.sessionUpdates.at(-1)).toMatchObject({
          sessionUpdate: "config_option_update",
        }),
      );
    });

    const update = client.sessionUpdates.at(-1) as { configOptions: v2.SessionConfigOption[] };
    expect(update.configOptions.find((option) => option.configId === "model")?.currentValue).toBe(
      "opus",
    );
  });

  it("names the MCP server of a tool in the permission request", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { claude } = await openSession(agent);
      await askPermission(
        claude,
        "mcp__docs__search",
        { query: "x" },
        {
          mcpServer: { name: "docs", source: "sdk" },
        },
      );
    });

    const subject = client.permissionRequests[0].subject as { toolCall: { _meta?: unknown } };
    expect(subject.toolCall._meta).toMatchObject({
      claudeCode: { mcpServer: { name: "docs", source: "sdk" } },
    });
  });

  it("offers no clearing of the context, even with Claude Code's showClearContextOnPlanAccept on", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent, {}, CLEAR_CONTEXT_SHOWN);
      const prompted = agent.request(v2.methods.agent.session.prompt, {
        sessionId: response.sessionId,
        prompt: PROMPT,
      });
      claude.send(echo(await claude.prompt(0)));
      await prompted;
      await askPermission(claude, "ExitPlanMode", { plan: "Fix it" });
    });

    expect(client.permissionRequests[0].options.map((option) => option.optionId)).toEqual([
      "exit-plan-default",
      "exit-plan-auto",
      "exit-plan-bypass",
      "reject",
    ]);
  });

  it("lists bypass before auto in ExitPlanMode's options after plan mode left bypass", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response, claude } = await openSession(agent);
      const sessionId = response.sessionId;
      for (const value of ["bypassPermissions", "plan"]) {
        await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "mode",
          type: "id",
          value,
        } as v2.SetSessionConfigOptionRequest);
      }
      await askPermission(claude, "ExitPlanMode", { plan: "Fix it" });
    });

    expect(
      client.permissionRequests[0].options
        .map((option) => option.optionId)
        .filter((id) => id === "exit-plan-bypass" || id === "exit-plan-auto"),
    ).toEqual(["exit-plan-bypass", "exit-plan-auto"]);
  });

  it("lists bypass before auto in a fork's ExitPlanMode options after its source left bypass", async () => {
    const client = v2Client();
    await client.connect(async (agent) => {
      const { response } = await openSession(agent);
      const sessionId = response.sessionId;
      for (const value of ["bypassPermissions", "plan"]) {
        await agent.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "mode",
          type: "id",
          value,
        } as v2.SetSessionConfigOptionRequest);
      }
      await agent.request(v2.methods.agent.session.fork, { sessionId, cwd });
      await askPermission(sdk.processes.at(-1)!, "ExitPlanMode", { plan: "Fix it" });
    });

    expect(
      client.permissionRequests[0].options
        .map((option) => option.optionId)
        .filter((id) => id === "exit-plan-bypass" || id === "exit-plan-auto"),
    ).toEqual(["exit-plan-bypass", "exit-plan-auto"]);
  });

  it("disposes the settings of a session that fails to start", async () => {
    const initialized = vi.spyOn(SettingsManager.prototype, "initialize");
    const disposed = vi.spyOn(SettingsManager.prototype, "dispose");
    const client = v2Client();
    const error = await client.connect(async (agent) => {
      await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "v2-test-client", version: "1.0.0" },
        capabilities: {},
      });
      return agent
        .request(v2.methods.agent.session.new, {
          cwd,
          _meta: { claudeCode: { options: { settings: "missing.json" } } },
        })
        .catch((error: unknown) => error);
    });

    expect(error).toBeDefined();
    expect(disposed).toHaveBeenCalledTimes(initialized.mock.calls.length);
    initialized.mockRestore();
    disposed.mockRestore();
  });

  it("disposes the settings of a session whose options the SDK refuses", async () => {
    // What SDK 0.3.328 throws from `query()` for a hook matcher without `hooks`.
    sdk.optionsRefusal = new Error(
      "The session was not started, because the hooks option can't be sent to Claude Code: " +
        "hooks.PreToolUse[0].hooks must be an array of callbacks. Fix that value and try again.",
    );
    const initialized = vi.spyOn(SettingsManager.prototype, "initialize");
    const disposed = vi.spyOn(SettingsManager.prototype, "dispose");
    const client = v2Client();
    const error = await client.connect(async (agent) => {
      await agent.request(v2.methods.agent.initialize, {
        protocolVersion: v2.PROTOCOL_VERSION,
        info: { name: "v2-test-client", version: "1.0.0" },
        capabilities: {},
      });
      return agent.request(v2.methods.agent.session.new, { cwd }).catch((error: unknown) => error);
    });

    expect(error).toMatchObject({ data: { details: sdk.optionsRefusal.message } });
    expect(initialized).toHaveBeenCalled();
    expect(disposed).toHaveBeenCalledTimes(initialized.mock.calls.length);
    initialized.mockRestore();
    disposed.mockRestore();
  });

  describe("subagents and background work", () => {
    it("announces a subagent before its traffic, and reports its runs on its own stream", async () => {
      const client = v2Client();
      const agentId = "a7f0c1";
      const sessionId = await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const child = subagent(agentId, "toolu_launch");
        claude.send(cycleStart());
        claude.send(child.launch());
        // Its first message can come before its `task_started`: it waits for the announcement.
        claude.send(child.prompt("Find why the test fails"));
        claude.send(child.started());
        claude.send(child.says("It is a race."));
        claude.send(child.ended());
        await vi.waitFor(() =>
          expect(updatesOf(client.notifications, agentId).at(-1)).toMatchObject({
            sessionUpdate: "state_update",
            state: "idle",
          }),
        );
        return response.sessionId;
      });

      // The parent is not shown the Agent call: the announcement, then the
      // call's prompt as the parent's message to the child.
      const parent = updatesOf(client.notifications, sessionId).filter(
        (update) =>
          update.sessionUpdate === "subagent_update" ||
          update.sessionUpdate === "session_message" ||
          update.sessionUpdate === "tool_call_update",
      );
      expect(parent).toEqual([
        {
          sessionUpdate: "subagent_update",
          sessionId: agentId,
          title: "Investigate the test",
          description: "general-purpose",
          capabilities: { cancel: {} },
          state: { state: "running", background: [] },
        },
        {
          sessionUpdate: "session_message",
          messageId: "toolu_launch",
          senderSessionId: sessionId,
          recipientSessionId: agentId,
          recipientMessageId: "toolu_launch",
          content: [{ type: "text", text: "Find why the test fails" }],
        },
        {
          sessionUpdate: "subagent_update",
          sessionId: agentId,
          state: { state: "idle", stopReason: "end_turn", background: [] },
        },
      ]);
      // The announcement comes before the child's first update.
      const announced = client.notifications.findIndex(
        (n) => n.update.sessionUpdate === "subagent_update",
      );
      const firstChild = client.notifications.findIndex((n) => n.sessionId === agentId);
      expect(announced).toBeLessThan(firstChild);
      expect(
        updatesOf(client.notifications, agentId).map((update) => update.sessionUpdate),
      ).toEqual(["state_update", "session_message", "agent_message_chunk", "state_update"]);
      expect(updatesOf(client.notifications, agentId)[1]).toMatchObject({
        senderSessionId: sessionId,
        recipientSessionId: agentId,
        senderMessageId: "toolu_launch",
        content: [{ type: "text", text: "Find why the test fails" }],
      });
    });

    it.each([
      ["its own stream", true],
      ["the root when no launch call announced it", false],
    ])("sends the usage of a subagent's model calls on %s", async (_name, announced) => {
      const client = v2Client();
      const agentId = "a7f0c1";
      const sessionId = await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const child = subagent(agentId, "toolu_launch");
        claude.send(cycleStart());
        if (announced) claude.send(child.launch());
        claude.send(child.started());
        await appendSubagentTranscript(response.sessionId, agentId, [transcriptUser("u2", "Go")]);
        claude.send(child.ended());
        claude.send(result());
        // Claude Code writes the last call after it reports the end.
        await sleep(100);
        await appendSubagentTranscript(response.sessionId, agentId, [transcriptCall("msg_1", 10)]);
        await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
        return response.sessionId;
      });

      const updates = updatesOf(client.notifications, announced ? agentId : sessionId);
      const usage = updates.findIndex((update) => update.sessionUpdate === "token_usage");
      expect(updates[usage]).toEqual(transcriptCallUsage(10));
      expect(updates.at(-1)).toMatchObject({ sessionUpdate: "state_update", state: "idle" });
    });

    it("lists a background subagent while it works, after the turn's idle", async () => {
      const client = v2Client();
      const agentId = "a5966d";
      const sessionId = await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const child = subagent(agentId, "toolu_bg_agent", { is_backgrounded: true });
        claude.send(cycleStart());
        claude.send(child.launch());
        claude.send({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [{ task_id: agentId, task_type: "local_agent", description: "sleeper" }],
          uuid: randomUUID(),
        });
        claude.send(child.started());
        claude.send(result({ result: "launched" }));
        // The list changes while the turn runs: the state goes out again with it.
        await vi.waitFor(() => expect(client.states()).toEqual(["running", "running", "idle"]));
        claude.send(child.ended());
        await vi.waitFor(() =>
          expect(client.states()).toEqual(["running", "running", "idle", "idle"]),
        );
        return response.sessionId;
      });

      const states = updatesOf(client.notifications, sessionId).filter(
        (update) => update.sessionUpdate === "state_update",
      );
      // The turn ends at its result, with the subagent still working.
      expect(states[2]).toMatchObject({
        state: "idle",
        stopReason: "end_turn",
        background: [{ type: "subagent", sessionId: agentId }],
      });
      // Its end drops it: a repeated idle without a stop reason, after the child's own idle.
      expect(states[3]).toEqual({ sessionUpdate: "state_update", state: "idle", background: [] });
      const childIdle = client.notifications.findIndex(
        (n) =>
          n.sessionId === agentId &&
          n.update.sessionUpdate === "state_update" &&
          n.update.state === "idle",
      );
      expect(childIdle).toBeLessThan(
        client.notifications.lastIndexOf(client.notifications.find((n) => n.update === states[3])!),
      );
    });

    it("announces a nested subagent on its parent subagent's stream", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { claude } = await openSession(agent);
        claude.send(cycleStart());
        const inner = subagent("inner", "toolu_inner", { parent_task_id: "outer" });
        claude.send(subagent("outer", "toolu_outer").launch());
        claude.send(subagent("outer", "toolu_outer").started());
        claude.send(inner.launch("toolu_outer"));
        claude.send(inner.started());
        await vi.waitFor(() =>
          expect(updatesOf(client.notifications, "outer")).toContainEqual(
            expect.objectContaining({ sessionUpdate: "subagent_update", sessionId: "inner" }),
          ),
        );
      });
    });

    describe("a forked skill", () => {
      /** The kinds of the child's updates that show its work, with its states. */
      const transcript = (client: ReturnType<typeof v2Client>, agentId: string) =>
        updatesOf(client.notifications, agentId).flatMap((update) =>
          update.sessionUpdate === "state_update"
            ? [update.state]
            : update.sessionUpdate === "agent_message_chunk"
              ? [(update.content as { text: string }).text]
              : update.sessionUpdate === "tool_call_update" && update.status === "completed"
                ? [update.toolCallId]
                : [],
        );

      it("that the user typed gets its messages, which come after its end, before its idle", async () => {
        const client = v2Client();
        const sessionId = await client.connect(async (agent) => {
          const { response, claude } = await openSession(agent);
          // Both runs send `forked-command-code-review`: each goes by its `agent_id`.
          for (const [agentId, finding] of [
            ["a995b1", "Off by one."],
            ["a205ff", "No findings."],
          ]) {
            const fork = forkedSkill(agentId);
            claude.send(fork.started());
            claude.send(fork.ended());
            // Claude Code writes the held messages after the turn's `init`.
            claude.send({ type: "system", subtype: "init", uuid: randomUUID() });
            claude.send(fork.prompt());
            claude.send(fork.runs(`toolu_${agentId}`));
            claude.send(fork.ran(`toolu_${agentId}`));
            claude.send(fork.says(finding));
            // The command's output, as the root's message.
            claude.send(assistant(`msg_root_${agentId}`, [{ type: "text", text: finding }]));
            claude.send(result({ num_turns: 0, result: finding }));
          }
          await vi.waitFor(() =>
            expect(client.states()).toEqual(["running", "idle", "running", "idle"]),
          );
          return response.sessionId;
        });

        expect(transcript(client, "a995b1")).toEqual([
          "running",
          "toolu_a995b1",
          "Off by one.",
          "idle",
        ]);
        expect(transcript(client, "a205ff")).toEqual([
          "running",
          "toolu_a205ff",
          "No findings.",
          "idle",
        ]);
        // The root has the command's output only, after each child's idle.
        expect(transcript(client, sessionId)).toEqual([
          "running",
          "Off by one.",
          "idle",
          "running",
          "No findings.",
          "idle",
        ]);
        const idle = client.notifications.findIndex(
          (n) => n.sessionId === "a995b1" && (n.update as { state?: unknown }).state === "idle",
        );
        const output = client.notifications.findIndex(
          (n) => n.sessionId === sessionId && n.update.sessionUpdate === "agent_message_chunk",
        );
        expect(idle).toBeLessThan(output);
      });

      it.each([
        ["at the turn's result", (claude: FakeClaudeCode) => claude.send(result({ num_turns: 0 }))],
        ["when the query ends", (claude: FakeClaudeCode) => claude.end()],
        ["at Claude Code's idle", (claude: FakeClaudeCode) => claude.send(sessionState("idle"))],
        [
          "when the conversation is reset",
          (claude: FakeClaudeCode) =>
            claude.send({
              type: "conversation_reset",
              new_conversation_id: randomUUID(),
              uuid: randomUUID(),
              trigger: "clear",
              timestamp: new Date().toISOString(),
              session_id: "session",
            }),
        ],
      ])("that the user typed ends %s when no message of it comes", async (_, end) => {
        const client = v2Client();
        await client.connect(async (agent) => {
          const { claude } = await openSession(agent);
          const fork = forkedSkill("a41595");
          claude.send(fork.started());
          claude.send(fork.ended("stopped"));
          // A second report of the end, and another `system` message, end no wait.
          claude.send({
            type: "system",
            subtype: "task_updated",
            task_id: "a41595",
            patch: { status: "killed" },
            uuid: randomUUID(),
          });
          claude.send({ type: "system", subtype: "init", uuid: randomUUID() });
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(transcript(client, "a41595")).toEqual(["running"]);
          end(claude);
          await vi.waitFor(() => expect(transcript(client, "a41595")).toEqual(["running", "idle"]));
        });
        expect(updatesOf(client.notifications, "a41595").at(-1)).toMatchObject({
          state: "idle",
          stopReason: "cancelled",
        });
      });

      it("that the user typed also waits when some of its messages came before its task's end", async () => {
        const client = v2Client();
        await client.connect(async (agent) => {
          const { claude } = await openSession(agent);
          const fork = forkedSkill("a7c2d0");
          claude.send(fork.started());
          // Claude Code wrote an `init` while the command ran: the messages so far came.
          claude.send(fork.says("First half.", "msg_first"));
          claude.send(fork.ended());
          claude.send(fork.says("Second half.", "msg_second"));
          await vi.waitFor(() =>
            expect(transcript(client, "a7c2d0")).toEqual([
              "running",
              "First half.",
              "Second half.",
            ]),
          );
          claude.send(assistant("msg_root", [{ type: "text", text: "Second half." }]));
          await vi.waitFor(() => expect(transcript(client, "a7c2d0").at(-1)).toBe("idle"));
        });
      });

      it("that the user typed and launched a subagent stays running through that subagent's messages", async () => {
        const client = v2Client();
        await client.connect(async (agent) => {
          const { claude } = await openSession(agent);
          const fork = forkedSkill("a71bcc");
          const nested = subagent("ac5905", "toolu_agent", { parent_task_id: "a71bcc" });
          claude.send(fork.started());
          // Claude Code reports the subagent's task as it runs, and holds its
          // messages along with the skill's own.
          claude.send(nested.started());
          claude.send(nested.ended());
          claude.send(fork.ended());
          claude.send({ type: "system", subtype: "init", uuid: randomUUID() });
          claude.send(fork.prompt());
          claude.send({ ...nested.launch("forked-command-code-review"), agent_id: "a71bcc" });
          claude.send({ ...nested.says("nested"), agent_id: "ac5905" });
          claude.send(fork.ran("toolu_agent"));
          claude.send(fork.says("DONE"));
          claude.send(assistant("msg_root", [{ type: "text", text: "DONE" }]));
          claude.send(result({ num_turns: 0 }));
          await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
        });

        // The subagent's task ended before its Agent call came: it stays that
        // call of the skill's child, and gets no session.
        expect(transcript(client, "a71bcc")).toEqual(["running", "toolu_agent", "DONE", "idle"]);
        expect(updatesOf(client.notifications, "ac5905")).toEqual([]);
      });

      it("that the user typed ends before the root's idle when its turn closes without a result", async () => {
        const client = v2Client();
        const sessionId = await client.connect(async (agent) => {
          const { response, claude } = await openSession(agent);
          const prompted = agent.request(v2.methods.agent.session.prompt, {
            sessionId: response.sessionId,
            prompt: PROMPT,
          });
          const prompt = await claude.prompt(0);
          claude.send(lifecycle(prompt, "started"));
          await prompted;
          const fork = forkedSkill("a41595");
          claude.send(fork.started());
          claude.send(fork.ended("stopped"));
          claude.send(lifecycle(prompt, "cancelled"));
          await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
          return response.sessionId;
        });

        expect(
          client.notifications.flatMap(({ sessionId: id, update }) =>
            update.sessionUpdate === "state_update" && update.state === "idle" ? [id] : [],
          ),
        ).toEqual(["a41595", sessionId]);
      });

      it("that the user typed reports a failure's text that only a second report of its end gives", async () => {
        const client = v2Client();
        await client.connect(async (agent) => {
          const { claude } = await openSession(agent);
          const fork = forkedSkill("a41595");
          claude.send(fork.started());
          claude.send(fork.ended("failed"));
          claude.send({
            type: "system",
            subtype: "task_updated",
            task_id: "a41595",
            patch: { status: "failed", error: "boom" },
            uuid: randomUUID(),
          });
          claude.send(result({ num_turns: 0 }));
          await vi.waitFor(() => expect(transcript(client, "a41595")).toEqual(["running", "idle"]));
        });

        expect(updatesOf(client.notifications, "a41595").at(-1)).toMatchObject({
          state: "idle",
          stopReason: "error",
          error: { message: "boom" },
        });
      });

      it("that the user typed and its own cancel stopped shows its messages, then ends cancelled", async () => {
        const client = v2Client();
        await client.connect(async (agent) => {
          const { claude } = await openSession(agent);
          const fork = forkedSkill("a41595");
          claude.send(cycleStart());
          claude.send(fork.started());
          await vi.waitFor(() => expect(transcript(client, "a41595")).toEqual(["running"]));
          await agent.notify(v2.methods.agent.session.cancel, { sessionId: "a41595" });
          await vi.waitFor(() => expect(claude.stopTask).toHaveBeenCalledWith("a41595"));
          // Claude Code reports the stop twice, then writes what it held.
          claude.send({
            type: "system",
            subtype: "task_updated",
            task_id: "a41595",
            patch: { status: "killed" },
            uuid: randomUUID(),
          });
          claude.send(fork.ended("stopped"));
          claude.send({ type: "system", subtype: "init", uuid: randomUUID() });
          claude.send(fork.prompt());
          claude.send(fork.runs("toolu_diff"));
          claude.send(fork.ran("toolu_diff"));
          claude.send(result({ num_turns: 0 }));
          await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
        });

        expect(transcript(client, "a41595")).toEqual(["running", "toolu_diff", "idle"]);
        expect(updatesOf(client.notifications, "a41595").at(-1)).toMatchObject({
          state: "idle",
          stopReason: "cancelled",
        });
      });

      it("that the user typed and a cancel of the root stopped shows none of its messages, and ends cancelled", async () => {
        const client = v2Client();
        await client.connect(async (agent) => {
          const { response, claude } = await openSession(agent);
          const fork = forkedSkill("a41595");
          claude.send(cycleStart());
          claude.send(fork.started());
          await vi.waitFor(() => expect(transcript(client, "a41595")).toEqual(["running"]));
          await agent.notify(v2.methods.agent.session.cancel, { sessionId: response.sessionId });
          await vi.waitFor(() => expect(claude.interrupt).toHaveBeenCalled());
          claude.send(fork.ended("stopped"));
          claude.send({ type: "system", subtype: "init", uuid: randomUUID() });
          claude.send(fork.prompt());
          claude.send(fork.runs("toolu_diff"));
          claude.send(fork.says("Half a review"));
          claude.send(result({ num_turns: 0 }));
          claude.send(sessionState("idle"));
          await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
        });

        expect(
          updatesOf(client.notifications, "a41595").map((update) => update.sessionUpdate),
        ).toEqual(["state_update", "session_message", "state_update"]);
        expect(updatesOf(client.notifications, "a41595").at(-1)).toMatchObject({
          state: "idle",
          stopReason: "cancelled",
        });
      });

      it("that Claude called is referenced from its Skill call, on an update with content", async () => {
        const client = v2Client();
        const sessionId = await client.connect(async (agent) => {
          const { response, claude } = await openSession(agent);
          const fork = forkedSkill("a66033", "toolu_skill");
          claude.send(cycleStart());
          claude.send(
            assistant("msg_skill", [
              {
                type: "tool_use",
                id: "toolu_skill",
                name: "Skill",
                input: { skill: "code-review" },
              },
            ]),
          );
          claude.send(fork.started());
          claude.send(fork.ended("failed"));
          claude.send({
            type: "user",
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "toolu_skill",
                  is_error: true,
                  content: "The skill failed",
                },
              ],
            },
            parent_tool_use_id: null,
            uuid: randomUUID(),
          });
          claude.send(result());
          await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
          return response.sessionId;
        });

        const failed = updatesOf(client.notifications, sessionId).find(
          (update) => update.sessionUpdate === "tool_call_update" && update.status === "failed",
        );
        expect((failed as { content?: unknown[] }).content?.at(-1)).toEqual({
          type: "session",
          sessionId: "a66033",
        });
      });

      it("that Claude called replays as its Skill call, without a child", async () => {
        // Claude Code 2.1.328 names no call in the metadata of a forked skill's
        // agent. A replay shows no child even for metadata that names the Skill call.
        sdk.subagents = new Map([
          ["toolu_skill", { agentId: "a66033", background: false, agentType: "general-purpose" }],
        ]);
        const client = v2Client();
        await client.connect(async (agent) => {
          const { response } = await openSession(agent);
          const sessionId = response.sessionId;
          const row = { session_id: sessionId, parent_tool_use_id: null, parent_agent_id: null };
          vi.mocked(getSessionMessages).mockResolvedValueOnce([
            {
              ...row,
              type: "assistant",
              uuid: "a1",
              message: assistant("msg_skill", [
                {
                  type: "tool_use",
                  id: "toolu_skill",
                  name: "Skill",
                  input: { skill: "code-review" },
                },
              ]).message,
            },
            {
              ...row,
              type: "user",
              uuid: "u1",
              message: {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: "toolu_skill",
                    content: 'Skill "code-review" completed (forked execution).',
                  },
                ],
              },
            },
          ]);
          await agent.request(v2.methods.agent.session.resume, {
            sessionId,
            cwd,
            replayFrom: { type: "start" },
          });
        });

        expect(client.sessionUpdates.map((update) => update.sessionUpdate)).not.toContain(
          "subagent_update",
        );
        expect(
          client.sessionUpdates.flatMap((update) =>
            update.sessionUpdate === "tool_call_update" ? [update.status] : [],
          ),
        ).toEqual(["pending", "completed"]);
      });

      it("that Claude called is announced on the session of its Skill call, which stays shown", async () => {
        const client = v2Client();
        const agentId = "a66033";
        const sessionId = await client.connect(async (agent) => {
          const { response, claude } = await openSession(agent);
          const fork = forkedSkill(agentId, "toolu_skill");
          claude.send(cycleStart());
          claude.send(
            assistant("msg_skill", [
              {
                type: "tool_use",
                id: "toolu_skill",
                name: "Skill",
                input: { skill: "code-review", args: "low" },
              },
            ]),
          );
          claude.send(fork.started());
          claude.send(fork.prompt());
          claude.send(fork.says("Off by one."));
          claude.send(fork.ended());
          claude.send({
            type: "user",
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "toolu_skill",
                  content: 'Skill "code-review" completed (forked execution).',
                },
              ],
            },
            parent_tool_use_id: null,
            uuid: randomUUID(),
          });
          claude.send(result());
          await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
          return response.sessionId;
        });

        // The call, then the child, and no message of the parent in place of the call.
        const parent = updatesOf(client.notifications, sessionId).flatMap((update) =>
          update.sessionUpdate === "tool_call_update"
            ? [`${update.toolCallId} ${update.status}`]
            : update.sessionUpdate === "subagent_update" ||
                update.sessionUpdate === "session_message"
              ? [update.sessionUpdate]
              : [],
        );
        expect(parent).toEqual([
          "toolu_skill pending",
          "subagent_update",
          "subagent_update",
          "toolu_skill completed",
        ]);
        expect(updatesOf(client.notifications, agentId).slice(0, 2)).toEqual([
          { sessionUpdate: "state_update", state: "running", background: [] },
          {
            sessionUpdate: "session_message",
            messageId: "toolu_skill",
            senderSessionId: sessionId,
            recipientSessionId: agentId,
            content: [{ type: "text", text: "Review the diff" }],
          },
        ]);
        expect(transcript(client, agentId)).toEqual(["running", "Off by one.", "idle"]);
      });
    });

    it("asks a subagent's permission on its session, and blocks the work that waits on it", async () => {
      let answer = (_: v2.RequestPermissionResponse) => {};
      const client = v2Client({
        answerPermission: () => new Promise((resolve) => (answer = resolve)),
      });
      await client.connect(async (agent) => {
        const { claude } = await openSession(agent);
        claude.send(cycleStart());
        claude.send(subagent("child", "toolu_launch").launch());
        claude.send(subagent("child", "toolu_launch").started());
        await vi.waitFor(() => expect(client.states()).toEqual(["running"]));
        const decision = claude.options.canUseTool!(
          "Bash",
          { command: "rm -rf build" },
          {
            signal: new AbortController().signal,
            toolUseID: "toolu_rm",
            requestId: "r1",
            suggestions: [],
            agentID: "child",
          },
        );
        await vi.waitFor(() => expect(client.permissionRequests).toHaveLength(1));
        expect(client.permissionRequests[0].sessionId).toBe("child");
        // The parent's turn waits on the foreground subagent, which waits on the user.
        await vi.waitFor(() => expect(client.states()).toEqual(["running", "requires_action"]));
        expect(updatesOf(client.notifications, "child").at(-1)).toMatchObject({
          state: "requires_action",
        });
        answer({
          outcome: {
            outcome: "selected",
            optionId: client.permissionRequests[0].options[0].optionId,
          },
        });
        await decision;
        await vi.waitFor(() =>
          expect(client.states()).toEqual(["running", "requires_action", "running"]),
        );
      });
    });

    it("stops a subagent's run on session/cancel of its session, and leaves the parent's work alone", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { claude } = await openSession(agent);
        claude.send(cycleStart());
        claude.send(subagent("child", "toolu_launch", { is_backgrounded: true }).launch());
        claude.send(subagent("child", "toolu_launch", { is_backgrounded: true }).started());
        await vi.waitFor(() =>
          expect(updatesOf(client.notifications, "child")).toContainEqual(
            expect.objectContaining({ state: "running" }),
          ),
        );
        claude.send({
          ...assistant("msg_child_bash", [
            { type: "tool_use", id: "toolu_child_bash", name: "Bash", input: { command: "make" } },
          ]),
          parent_tool_use_id: "toolu_launch",
        });
        await agent.notify(v2.methods.agent.session.cancel, { sessionId: "child" });
        await vi.waitFor(() => expect(claude.stopTask).toHaveBeenCalledWith("child"));
        expect(claude.interrupt).not.toHaveBeenCalled();
        claude.send(subagent("child", "toolu_launch").ended("stopped"));
        await vi.waitFor(() =>
          expect(updatesOf(client.notifications, "child").at(-1)).toMatchObject({
            state: "idle",
            stopReason: "cancelled",
          }),
        );
      });

      // Its command ends before the idle that confirms the cancel, as v2 asks.
      const child = updatesOf(client.notifications, "child");
      const ended = child.findIndex(
        (update) =>
          update.sessionUpdate === "tool_call_update" &&
          update.toolCallId === "toolu_child_bash" &&
          update.status === "cancelled",
      );
      expect(ended).toBeGreaterThanOrEqual(0);
      expect(ended).toBeLessThan(child.length - 1);
    });

    it.each([
      ["failed", "failed", "error"],
      ["completed", "cancelled", "end_turn"],
    ])(
      "gives a %s run's tool call that never ran its final status before the child's idle",
      async (status, toolStatus, stopReason) => {
        const client = v2Client();
        await client.connect(async (agent) => {
          const { claude } = await openSession(agent);
          claude.send(cycleStart());
          claude.send(subagent("child", "toolu_launch").launch());
          claude.send(subagent("child", "toolu_launch").started());
          claude.send({
            type: "stream_event",
            event: {
              type: "content_block_start",
              index: 0,
              content_block: { type: "tool_use", id: "toolu_streamed", name: "Bash", input: {} },
            },
            parent_tool_use_id: "toolu_launch",
            uuid: randomUUID(),
          });
          claude.send(subagent("child", "toolu_launch").ended(status));
          await vi.waitFor(() =>
            expect(updatesOf(client.notifications, "child").at(-1)).toMatchObject({
              state: "idle",
            }),
          );
        });

        expect(updatesOf(client.notifications, "child").slice(-2)).toMatchObject([
          { sessionUpdate: "tool_call_update", toolCallId: "toolu_streamed", status: toolStatus },
          { sessionUpdate: "state_update", state: "idle", stopReason },
        ]);
      },
    );

    it("reports a child running again when Claude Code refuses to stop it", async () => {
      let answer = (_: v2.RequestPermissionResponse) => {};
      const client = v2Client({
        answerPermission: () => new Promise((resolve) => (answer = resolve)),
      });
      await client.connect(async (agent) => {
        const { claude } = await openSession(agent);
        const child = subagent("child", "toolu_launch", { is_backgrounded: true });
        claude.send(cycleStart());
        claude.send(child.launch());
        claude.send(child.started());
        await vi.waitFor(() => expect(updatesOf(client.notifications, "child")).not.toEqual([]));
        void askPermission(claude, "Bash", { command: "make" }, { agentID: "child" }).catch(
          () => {},
        );
        await vi.waitFor(() =>
          expect(updatesOf(client.notifications, "child").at(-1)).toMatchObject({
            state: "requires_action",
          }),
        );
        claude.stopTask.mockImplementationOnce(
          () => new Promise((_, reject) => setTimeout(() => reject(new Error("refused")), 20)),
        );
        await agent.notify(v2.methods.agent.session.cancel, { sessionId: "child" });
        await vi.waitFor(() =>
          expect(updatesOf(client.notifications, "child").at(-1)).toMatchObject({
            state: "running",
          }),
        );
        answer({ outcome: { outcome: "cancelled" } });
      });
    });

    it("lets the subagent that a child waits on ask again when Claude Code refuses to stop the child", async () => {
      const client = v2Client({ answerPermission: () => new Promise(() => {}) });
      await client.connect(async (agent) => {
        const { claude } = await openSession(agent);
        const child = subagent("child", "toolu_launch", { is_backgrounded: true });
        const inner = subagent("inner", "toolu_inner", { parent_task_id: "child" });
        claude.send(cycleStart());
        claude.send(child.launch());
        claude.send(child.started());
        claude.send(inner.launch("toolu_launch"));
        claude.send(inner.started());
        await vi.waitFor(() =>
          expect(updatesOf(client.notifications, "inner")).toContainEqual(
            expect.objectContaining({ state: "running" }),
          ),
        );
        claude.stopTask.mockRejectedValueOnce(new Error("refused"));
        await agent.notify(v2.methods.agent.session.cancel, { sessionId: "child" });
        await vi.waitFor(() => expect(claude.stopTask).toHaveBeenCalledWith("child"));
        await new Promise((resolve) => setTimeout(resolve, 20));
        // The inner subagent's run goes on: its next request is its own.
        void askPermission(claude, "Bash", { command: "make" }, { agentID: "inner" }).catch(
          () => {},
        );
        await vi.waitFor(() => expect(client.permissionRequests).toHaveLength(1));
        expect(client.permissionRequests[0].sessionId).toBe("inner");
      });
    });

    it("reports the root running again when the interrupt fails, and lets its subagent ask again", async () => {
      let answer = (_: v2.RequestPermissionResponse) => {};
      const client = v2Client({
        answerPermission: () => new Promise((resolve) => (answer = resolve)),
      });
      const decision = await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        claude.send(cycleStart());
        claude.send(subagent("child", "toolu_launch").launch());
        claude.send(subagent("child", "toolu_launch").started());
        void askPermission(claude, "Bash", { command: "make" }, { agentID: "child" }).catch(
          () => {},
        );
        await vi.waitFor(() => expect(client.states()).toEqual(["running", "requires_action"]));
        claude.interrupt.mockImplementationOnce(
          () =>
            new Promise((_, reject) =>
              setTimeout(() => reject(controlRequestRefusal("interrupt", "refused")), 20),
            ),
        );
        await agent.notify(v2.methods.agent.session.cancel, { sessionId: response.sessionId });
        await vi.waitFor(() =>
          expect(client.states()).toEqual(["running", "requires_action", "running"]),
        );
        // The subagent's next request is its own again: a dismissal is a refusal.
        const next = askPermission(claude, "Bash", { command: "ls" }, { agentID: "child" });
        await vi.waitFor(() => expect(client.permissionRequests).toHaveLength(2));
        answer({ outcome: { outcome: "cancelled" } });
        return next;
      });

      expect(decision).toMatchObject({ behavior: "deny", decisionClassification: "user_reject" });
    });

    it("stops a foreground subagent that Claude Code reports after the root's cancel, until the cancelled work's result", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        claude.send(cycleStart());
        await vi.waitFor(() => expect(client.states()).toEqual(["running"]));
        await agent.notify(v2.methods.agent.session.cancel, { sessionId: response.sessionId });
        await vi.waitFor(() => expect(claude.interrupt).toHaveBeenCalled());
        // The interrupt stopped a subagent whose launch the session reads only now.
        const late = subagent("late", "toolu_late");
        claude.send(late.launchStart());
        claude.send(late.launch());
        claude.send(late.started());
        claude.send(late.says("Half an answer"));
        // A background subagent goes on after the root's cancel.
        const background = subagent("bg", "toolu_bg", { is_backgrounded: true });
        claude.send(background.launchStart());
        claude.send(background.launch());
        claude.send(background.started());
        await vi.waitFor(() => expect(updatesOf(client.notifications, "bg")).not.toEqual([]));
        await expect(
          askPermission(claude, "Bash", { command: "make" }, { agentID: "late" }),
        ).rejects.toThrow("Tool use aborted");
        await askPermission(claude, "Bash", { command: "make" }, { agentID: "bg" });
        claude.send(late.ended("stopped"));
        claude.send(
          result({
            subtype: "error_during_execution",
            is_error: true,
            terminal_reason: "aborted_streaming",
          }),
        );
        claude.send(sessionState("idle"));
        await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
        // The cancel ended with its work: a later turn's subagent asks the client.
        claude.send(cycleStart());
        const next = subagent("next", "toolu_next");
        claude.send(next.launch());
        claude.send(next.started());
        await askPermission(claude, "Bash", { command: "make" }, { agentID: "next" });
      });

      expect(client.permissionRequests.map((request) => request.sessionId)).toEqual(["bg", "next"]);
      // Announced, without the message of its stopped run.
      expect(updatesOf(client.notifications, "late").map((update) => update.sessionUpdate)).toEqual(
        ["state_update", "session_message", "state_update"],
      );
    });

    it.each(["status", "init"])(
      "routes the next subagent's request after a cancel while saving the mode from %s",
      async (subtype) => {
        const client = v2Client();
        await client.connect(async (agent) => {
          const { response, claude } = await openSession(agent);
          const { sessionId } = response;
          const project = (await realpath(cwd)).replace(/[^a-zA-Z0-9]/g, "-");
          await writeTranscript(path.join(tempDir, "claude", "projects", project), sessionId, [
            transcriptUser("u1", "hello", { permissionMode: "default" }),
          ]);
          claude.send(cycleStart());
          await vi.waitFor(() => expect(client.states()).toEqual(["running"]));
          await agent.notify(v2.methods.agent.session.cancel, { sessionId });
          await vi.waitFor(() => expect(claude.interrupt).toHaveBeenCalled());
          claude.send(
            result({
              subtype: "error_during_execution",
              is_error: true,
              terminal_reason: "aborted_streaming",
            }),
          );
          claude.send(sessionState("idle"));
          await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));

          const save = pauseModeSave();
          try {
            claude.send({
              type: "system",
              subtype,
              permissionMode: "plan",
              status: null,
              mcp_servers: [],
              uuid: randomUUID(),
            });
            claude.send(cycleStart());
            await save.started;
            const next = subagent("next", "toolu_next");
            claude.send(next.launch());
            claude.send(next.started());
            await askPermission(claude, "Bash", { command: "make" }, { agentID: "next" });
            expect(client.permissionRequests.map((r) => r.sessionId)).toEqual(["next"]);
          } finally {
            save.release();
          }
        });
      },
    );

    it("sends a subagent's request on its session when it is announced while the request is built", async () => {
      const client = v2Client({ answerPermission: () => new Promise(() => {}) });
      await client.connect(async (agent) => {
        const { claude } = await openSession(agent);
        const child = subagent("child", "toolu_launch");
        claude.send(cycleStart());
        await vi.waitFor(() => expect(client.states()).toEqual(["running"]));
        const preview = Promise.withResolvers<void>();
        sdk.previewGate = preview.promise;
        // The request comes before the subagent's task_started, and the
        // subagent is announced while its patch preview is read.
        void askPermission(
          claude,
          "Write",
          { file_path: path.join(cwd, "notes.md"), content: "Notes" },
          { agentID: "child" },
        ).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 10));
        claude.send(child.launch());
        claude.send(child.started());
        await vi.waitFor(() => expect(updatesOf(client.notifications, "child")).not.toEqual([]));
        preview.resolve();
        await vi.waitFor(() => expect(client.permissionRequests).toHaveLength(1));
        await vi.waitFor(() =>
          expect(updatesOf(client.notifications, "child").at(-1)).toMatchObject({
            state: "requires_action",
          }),
        );
      });

      expect(client.permissionRequests[0].sessionId).toBe("child");
    });

    it("announces a nested subagent that no launch call names only after its parent", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { claude } = await openSession(agent);
        const outer = subagent("outer", "toolu_outer");
        claude.send(cycleStart());
        // The outer agent's launch call has not been read yet.
        claude.send(outer.started());
        claude.send({
          ...subagent("inner", "toolu_unused").started({ parent_task_id: "outer" }),
          tool_use_id: undefined,
        });
        claude.send(outer.launch());
        await vi.waitFor(() =>
          expect(updatesOf(client.notifications, "outer")).toContainEqual(
            expect.objectContaining({ sessionUpdate: "subagent_update", sessionId: "inner" }),
          ),
        );
      });

      const announced = client.notifications.findIndex(
        (n) => n.update.sessionUpdate === "subagent_update" && n.update.sessionId === "outer",
      );
      const firstOfOuter = client.notifications.findIndex((n) => n.sessionId === "outer");
      expect(announced).toBeGreaterThanOrEqual(0);
      expect(announced).toBeLessThan(firstOfOuter);
    });

    it("keeps the root running while another foreground subagent makes progress", async () => {
      const client = v2Client({ answerPermission: () => new Promise(() => {}) });
      await client.connect(async (agent) => {
        const { claude } = await openSession(agent);
        claude.send(cycleStart());
        for (const [agentId, launch] of [
          ["a", "toolu_a"],
          ["b", "toolu_b"],
        ]) {
          claude.send(subagent(agentId, launch).launch());
          claude.send(subagent(agentId, launch).started());
        }
        await vi.waitFor(() => expect(updatesOf(client.notifications, "b")).not.toEqual([]));
        void askPermission(claude, "Bash", { command: "make" }, { agentID: "a" }).catch(() => {});
        await vi.waitFor(() =>
          expect(updatesOf(client.notifications, "a").at(-1)).toMatchObject({
            state: "requires_action",
          }),
        );
        // B still works.
        expect(client.states()).toEqual(["running"]);
        claude.send(subagent("b", "toolu_b").ended());
        // With B done, the work waits on A alone.
        await vi.waitFor(() => expect(client.states()).toEqual(["running", "requires_action"]));
      });
    });

    it("sends a background child's listed terminal before the child's state on resume", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const sessionId = response.sessionId;
        const child = subagent("child", "toolu_launch", { is_backgrounded: true });
        claude.send(cycleStart());
        claude.send(child.launch());
        claude.send(child.started());
        claude.send({
          ...assistant("msg_child_bg", [
            {
              type: "tool_use",
              id: "toolu_child_bg",
              name: "Bash",
              input: { command: "make test", run_in_background: true },
            },
          ]),
          parent_tool_use_id: "toolu_launch",
        });
        claude.send({
          type: "system",
          subtype: "task_started",
          task_id: "bg1",
          task_type: "local_bash",
          description: "make test",
          tool_use_id: "toolu_child_bg",
          parent_task_id: "child",
          uuid: randomUUID(),
        });
        claude.send({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [
            { task_id: "child", task_type: "local_agent", description: "child" },
            { task_id: "bg1", task_type: "local_bash", description: "make test" },
          ],
          uuid: randomUUID(),
        });
        claude.send({
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_child_bg",
                content: "Command running in background with ID: bg1.",
              },
            ],
          },
          tool_use_result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "bg1" },
          parent_tool_use_id: "toolu_launch",
          uuid: randomUUID(),
        });
        claude.send(result());
        await vi.waitFor(() => expect(client.states().at(-1)).toBe("idle"));
        client.notifications.length = 0;
        await agent.request(v2.methods.agent.session.resume, { sessionId, cwd });
      });

      const snapshot = client.notifications.map(
        ({ sessionId, update }) =>
          `${sessionId} ${update.sessionUpdate}${"state" in update ? ` ${String(update.state)}` : ""}`,
      );
      // The child's announcement, its terminal, then its state that lists the terminal.
      const announced = snapshot.findIndex((entry) => entry.includes("subagent_update"));
      const terminal = snapshot.indexOf("child terminal_update");
      expect(announced).toBeGreaterThanOrEqual(0);
      expect(terminal).toBeGreaterThan(announced);
      expect(terminal).toBeLessThan(snapshot.indexOf("child state_update running"));
    });

    it("keeps a live background subagent running after a resume of the active session replays it", async () => {
      sdk.subagents = new Map([
        [
          "toolu_bg_agent",
          {
            agentId: "a5966d",
            background: true,
            stoppedByUser: false,
            agentType: "general-purpose",
          },
        ],
      ]);
      const client = v2Client();
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const sessionId = response.sessionId;
        const child = subagent("a5966d", "toolu_bg_agent", { is_backgrounded: true });
        claude.send(cycleStart());
        claude.send(child.launch());
        claude.send({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [{ task_id: "a5966d", task_type: "local_agent", description: "sleeper" }],
          uuid: randomUUID(),
        });
        claude.send(child.started());
        claude.send(result({ result: "launched" }));
        await vi.waitFor(() => expect(client.states().at(-1)).toBe("idle"));
        vi.mocked(getSessionMessages).mockResolvedValueOnce([
          {
            type: "assistant",
            uuid: "a1",
            session_id: sessionId,
            parent_tool_use_id: null,
            parent_agent_id: null,
            message: child.launch().message,
          },
        ]);
        await agent.request(v2.methods.agent.session.resume, {
          sessionId,
          cwd,
          replayFrom: { type: "start" },
        });
        // After the response.
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      expect(updatesOf(client.notifications, "a5966d").at(-1)).toMatchObject({
        sessionUpdate: "state_update",
        state: "running",
      });
    });

    it("holds what a live subagent's session sends during a replay until after the child's replay_complete", async () => {
      sdk.subagents = new Map([
        [
          "toolu_bg_agent",
          {
            agentId: "a5966d",
            background: true,
            stoppedByUser: false,
            agentType: "general-purpose",
          },
        ],
      ]);
      const client = v2Client();
      const read = Promise.withResolvers<Awaited<ReturnType<typeof getSessionMessages>>>();
      let resumedAt = 0;
      await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const sessionId = response.sessionId;
        const child = subagent("a5966d", "toolu_bg_agent", { is_backgrounded: true });
        claude.send(cycleStart());
        claude.send(child.launch());
        claude.send({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [{ task_id: "a5966d", task_type: "local_agent", description: "sleeper" }],
          uuid: randomUUID(),
        });
        claude.send(child.started());
        claude.send(result({ result: "launched" }));
        await vi.waitFor(() => expect(client.states().at(-1)).toBe("idle"));
        vi.mocked(getSessionMessages).mockReturnValueOnce(read.promise);
        resumedAt = client.notifications.length;
        const resume = agent.request(v2.methods.agent.session.resume, {
          sessionId,
          cwd,
          replayFrom: { type: "start" },
        });
        await vi.waitFor(() => expect(getSessionMessages).toHaveBeenCalled());
        // The subagent works on while the transcript is read.
        claude.send(child.says("Live report"));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(client.notifications.slice(resumedAt)).toEqual([]);
        read.resolve([
          {
            type: "assistant",
            uuid: "a1",
            session_id: sessionId,
            parent_tool_use_id: null,
            parent_agent_id: null,
            message: child.launch().message,
          },
        ] as never);
        await resume;
      });

      const received = updatesOf(client.notifications.slice(resumedAt), "a5966d").map((update) =>
        update.sessionUpdate === "agent_message_chunk" ? "live report" : update.sessionUpdate,
      );
      expect(received).toContain("replay_complete");
      expect(received.indexOf("live report")).toBeGreaterThan(received.indexOf("replay_complete"));
    });

    describe("a live child that the replayed history does not launch", () => {
      type LiveChild = ReturnType<typeof subagent> | ReturnType<typeof forkedSkill>;
      /** A subagent that Claude launched after the stored history was written. */
      const launched = (claude: FakeClaudeCode): LiveChild => {
        const child = subagent("a5966d", "toolu_agent");
        claude.send(cycleStart());
        claude.send(child.launch());
        claude.send(child.started());
        return child;
      };
      // What the resume's snapshot sends of a child that works: its state, on its parent and its own stream.
      const works = ["root subagent_update running", "child state_update running"];

      it.each<{
        name: string;
        start: (claude: FakeClaudeCode) => LiveChild;
        /** What Claude Code sends of the child while the transcript is read. */
        during: (child: LiveChild) => Record<string, unknown>[];
        /** What the client gets after the child's `replay_complete`, before the root's state. */
        current: string[];
      }>([
        {
          // Claude Code's metadata of a forked skill's agent names no call, so no replay has it.
          name: "a forked skill's child that reports meanwhile",
          start: (claude) => {
            const fork = forkedSkill("a5966d");
            claude.send(fork.started());
            return fork;
          },
          during: (child) => [child.says("Live report")],
          current: ["child agent_message_chunk", ...works],
        },
        {
          name: "a subagent that sends nothing meanwhile",
          start: launched,
          during: () => [],
          current: works,
        },
        {
          name: "a subagent whose run ends meanwhile",
          start: launched,
          during: (child) => [child.ended()],
          // The end that the replay held. The snapshot has nothing of a child that no longer works.
          current: ["root subagent_update idle", "child state_update idle"],
        },
      ])(
        "is announced again after the root's replay_complete and gets its own, before its other updates: $name",
        async ({ start, during, current }) => {
          const client = v2Client();
          const read = Promise.withResolvers<Awaited<ReturnType<typeof getSessionMessages>>>();
          let resumedAt = 0;
          const sessionId = await client.connect(async (agent) => {
            const { response, claude } = await openSession(agent);
            const child = start(claude);
            await vi.waitFor(() =>
              expect(updatesOf(client.notifications, "a5966d")).toContainEqual(
                expect.objectContaining({ sessionUpdate: "state_update", state: "running" }),
              ),
            );
            vi.mocked(getSessionMessages).mockReturnValueOnce(read.promise);
            resumedAt = client.notifications.length;
            const resume = agent.request(v2.methods.agent.session.resume, {
              sessionId: response.sessionId,
              cwd,
              replayFrom: { type: "start" },
            });
            await vi.waitFor(() => expect(getSessionMessages).toHaveBeenCalled());
            for (const message of during(child)) claude.send(message);
            await new Promise((resolve) => setTimeout(resolve, 20));
            // The replay holds what the child sends.
            expect(client.notifications.slice(resumedAt)).toEqual([]);
            read.resolve([]);
            await resume;
            return response.sessionId;
          });

          const received = client.notifications
            .slice(resumedAt)
            .map(({ sessionId: of, update }) => {
              const state = (update as { state?: unknown }).state;
              const name =
                typeof state === "object" ? (state as { state?: unknown } | null)?.state : state;
              return `${of === sessionId ? "root" : "child"} ${update.sessionUpdate}${
                typeof name === "string" ? ` ${name}` : ""
              }`;
            });
          expect(received).toEqual([
            "root replay_complete",
            // Current, as it follows its parent's `replay_complete`: the child's labels, with no state.
            "root subagent_update",
            // The child's replay is empty.
            "child replay_complete",
            ...current,
            expect.stringMatching(/^root state_update /),
          ]);
        },
      );
    });

    it.each([
      ["session/prompt", v2.methods.agent.session.prompt, { prompt: PROMPT }, false],
      ["session/close", v2.methods.agent.session.close, {}, false],
      // The adapter no longer follows the child, and the client still holds it.
      ["session/close after a conversation reset", v2.methods.agent.session.close, {}, true],
    ])("rejects %s on a subagent's session", async (_, method, params, reset) => {
      const client = v2Client();
      const error = await client.connect(async (agent) => {
        const { claude } = await openSession(agent);
        claude.send(cycleStart());
        claude.send(subagent("child", "toolu_launch").launch());
        claude.send(subagent("child", "toolu_launch").started());
        await vi.waitFor(() =>
          expect(client.notifications.some((n) => n.sessionId === "child")).toBe(true),
        );
        if (reset) {
          claude.send({
            type: "conversation_reset",
            new_conversation_id: randomUUID(),
            uuid: randomUUID(),
            trigger: "clear",
            timestamp: new Date().toISOString(),
            session_id: "session",
          });
          await vi.waitFor(() =>
            expect(updatesOf(client.notifications, "child").at(-1)).toMatchObject({
              sessionUpdate: "state_update",
              state: "unknown",
            }),
          );
        }
        return agent
          .request(
            method as typeof v2.methods.agent.session.close,
            {
              sessionId: "child",
              ...params,
            } as v2.CloseSessionRequest,
          )
          .catch((error: unknown) => error);
      });

      expect(error).toMatchObject({ code: -32602 });
    });

    it("rejects a request on a subagent's session that only a replay announced, until its root closes", async () => {
      sdk.subagents = new Map([
        [
          "toolu_launch",
          {
            agentId: "child",
            background: false,
            stoppedByUser: false,
            agentType: "general-purpose",
          },
        ],
      ]);
      const client = v2Client();
      const errors = await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        const sessionId = response.sessionId;
        vi.mocked(getSessionMessages).mockResolvedValueOnce([
          {
            type: "assistant",
            uuid: "a1",
            session_id: sessionId,
            parent_tool_use_id: null,
            parent_agent_id: null,
            message: subagent("child", "toolu_launch").launch().message,
          },
        ] as never);
        await agent.request(v2.methods.agent.session.resume, {
          sessionId,
          cwd,
          replayFrom: { type: "start" },
        });
        // The child does not run, so a cancel of it has nothing to stop.
        await agent.notify(v2.methods.agent.session.cancel, { sessionId: "child" });
        const refusal = (request: Promise<unknown>) => request.catch((error: unknown) => error);
        const close = await refusal(
          agent.request(v2.methods.agent.session.close, { sessionId: "child" }),
        );
        // The child lists no tool call: it does not run.
        const cancelItem = () =>
          refusal(
            agent.request(v2.methods.agent.toolCall.cancel, {
              sessionId: "child",
              toolCallId: "toolu_read",
            }),
          );
        const whileRootRuns = await cancelItem();
        expect(claude.stopTask).not.toHaveBeenCalled();
        expect(claude.interrupt).not.toHaveBeenCalled();
        // The root's query ends: the root is still active, and the child still known.
        claude.end();
        const afterQueryEnd = await cancelItem();
        await agent.request(v2.methods.agent.session.close, { sessionId });
        const afterClose = await refusal(
          agent.request(v2.methods.agent.session.prompt, { sessionId: "child", prompt: PROMPT }),
        );
        return [close, whileRootRuns, afterQueryEnd, afterClose];
      });

      const notListed = { code: -32602, data: { sessionId: "child", toolCallId: "toolu_read" } };
      expect(errors).toMatchObject([
        { code: -32602, message: expect.stringContaining("child is a subagent session") },
        notListed,
        notListed,
        // The client closed the child's root, so it can no longer name the child.
        { code: -32002 },
      ]);
    });

    it("keeps a background command's terminal running and listed until its task ends", async () => {
      const client = v2Client();
      const sessionId = await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        claude.send(cycleStart());
        claude.send(
          assistant("msg_bash", [
            {
              type: "tool_use",
              id: "toolu_bg",
              name: "Bash",
              input: { command: "make test", run_in_background: true },
            },
          ]),
        );
        claude.send({
          type: "system",
          subtype: "task_started",
          task_id: "bg1",
          task_type: "local_bash",
          description: "make test",
          tool_use_id: "toolu_bg",
          is_backgrounded: true,
          uuid: randomUUID(),
        });
        claude.send({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [{ task_id: "bg1", task_type: "local_bash", description: "make test" }],
          uuid: randomUUID(),
        });
        claude.send({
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
          tool_use_result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "bg1" },
          parent_tool_use_id: null,
          uuid: randomUUID(),
        });
        claude.send(result());
        await vi.waitFor(() => expect(client.states()).toEqual(["running", "running", "idle"]));
        claude.send({
          type: "system",
          subtype: "task_notification",
          task_id: "bg1",
          tool_use_id: "toolu_bg",
          status: "completed",
          output_file: "",
          summary: "",
          uuid: randomUUID(),
        });
        await vi.waitFor(() =>
          expect(client.states()).toEqual(["running", "running", "idle", "idle"]),
        );
        return response.sessionId;
      });

      const trace = updatesOf(client.notifications, sessionId).flatMap((update) =>
        update.sessionUpdate === "terminal_update"
          ? [update.exitStatus ? "exit" : "terminal"]
          : update.sessionUpdate === "state_update"
            ? [`${update.state} ${JSON.stringify(update.background)}`]
            : [],
      );
      expect(trace.filter((entry) => entry !== "terminal")).toEqual([
        "running []",
        'running [{"terminalId":"toolu_bg","type":"terminal"}]',
        'idle [{"terminalId":"toolu_bg","type":"terminal"}]',
        "exit",
        "idle []",
      ]);
    });

    it("keeps a background command's terminal running when a resume replays its result", async () => {
      const toolUse = assistant("msg_bash", [
        {
          type: "tool_use",
          id: "toolu_bg",
          name: "Bash",
          input: { command: "make test", run_in_background: true },
        },
      ]);
      const toolResult = {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_bg",
            content: "Command running in background with ID: bg1.",
          },
        ],
      };
      const client = v2Client();
      let resumedAt = 0;
      const sessionId = await client.connect(async (agent) => {
        const { response, claude } = await openSession(agent);
        claude.send(cycleStart());
        claude.send(toolUse);
        claude.send({
          type: "system",
          subtype: "task_started",
          task_id: "bg1",
          task_type: "local_bash",
          description: "make test",
          tool_use_id: "toolu_bg",
          is_backgrounded: true,
          uuid: randomUUID(),
        });
        claude.send({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [{ task_id: "bg1", task_type: "local_bash", description: "make test" }],
          uuid: randomUUID(),
        });
        claude.send({
          type: "user",
          message: toolResult,
          tool_use_result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "bg1" },
          parent_tool_use_id: null,
          uuid: randomUUID(),
        });
        claude.send(result());
        await vi.waitFor(() => expect(client.states()).toEqual(["running", "running", "idle"]));
        const entry = (type: string, uuid: string, message: unknown) => ({
          type,
          uuid,
          session_id: response.sessionId,
          parent_tool_use_id: null,
          parent_agent_id: null,
          message,
        });
        vi.mocked(getSessionMessages).mockResolvedValueOnce([
          entry("assistant", "a1", toolUse.message),
          entry("user", "u1", toolResult),
        ] as never);
        resumedAt = client.notifications.length;
        await agent.request(v2.methods.agent.session.resume, {
          sessionId: response.sessionId,
          cwd,
          replayFrom: { type: "start" },
        });
        claude.send({
          type: "system",
          subtype: "task_notification",
          task_id: "bg1",
          tool_use_id: "toolu_bg",
          status: "completed",
          output_file: "",
          summary: "",
          uuid: randomUUID(),
        });
        await vi.waitFor(() => expect(client.states()).toHaveLength(5));
        return response.sessionId;
      });

      const trace = updatesOf(client.notifications.slice(resumedAt), sessionId).flatMap((update) =>
        update.sessionUpdate === "terminal_update"
          ? [update.exitStatus ? "exit" : update.capabilities ? "cancellable" : "terminal"]
          : update.sessionUpdate === "state_update"
            ? [`${update.state} ${JSON.stringify(update.background)}`]
            : [],
      );
      // The snapshot's current state of the listed terminal, then its exit with its task.
      expect(trace.filter((entry) => entry !== "terminal")).toEqual([
        "cancellable",
        'idle [{"terminalId":"toolu_bg","type":"terminal"}]',
        "exit",
        "idle []",
      ]);
    });
  });

  describe("elicitations", () => {
    it.each([
      ["no elicitation", {}, { ask: false, mcp: false, dialog: false }],
      ["forms", { form: {} }, { ask: true, mcp: true, dialog: true }],
      ["URLs only", { url: {} }, { ask: false, mcp: true, dialog: false }],
    ])(
      "asks Claude Code for the requests that a client with %s renders",
      async (_, elicitation, expected) => {
        const client = v2Client();
        const { claude } = await client.connect((agent) => openSession(agent, { elicitation }));

        const { options } = claude;
        expect(!(options.disallowedTools ?? []).includes("AskUserQuestion")).toBe(expected.ask);
        expect(options.onElicitation !== undefined).toBe(expected.mcp);
        expect(options.onUserDialog !== undefined).toBe(expected.dialog);
        expect(options.supportedDialogKinds).toEqual(
          expected.dialog ? ["refusal_fallback_prompt"] : undefined,
        );
      },
    );

    it.each([
      [
        "lists",
        ["ask_user_question_unanswered_v1"],
        { "Which package?": { unanswered: "skipped" } },
      ],
      ["does not list", [], undefined],
    ])(
      "marks a skipped question as unanswered only when the turn's system/init %s the capability",
      async (_, capabilities, annotations) => {
        const client = v2Client({
          answerElicitation: () => ({ action: "accept", content: {} }),
        });
        const decision = await client.connect(async (agent) => {
          const { claude } = await openSession(agent, { elicitation: { form: {} } });
          claude.send({ type: "system", subtype: "init", uuid: randomUUID(), capabilities });
          claude.send(cycleStart());
          await vi.waitFor(() => expect(client.states()).toEqual(["running"]));
          return claude.options.canUseTool!(
            "AskUserQuestion",
            {
              questions: [
                {
                  question: "Which package?",
                  header: "Package",
                  options: [{ label: "core" }, { label: "cli" }],
                  multiSelect: false,
                },
              ],
            },
            {
              signal: new AbortController().signal,
              toolUseID: "toolu_ask",
              requestId: "r1",
              suggestions: [],
            },
          );
        });

        expect(client.elicitations[0]).toMatchObject({ mode: "form", toolCallId: "toolu_ask" });
        expect(decision).toMatchObject({ behavior: "allow", updatedInput: { answers: {} } });
        expect(
          (decision as { updatedInput?: { annotations?: unknown } }).updatedInput?.annotations,
        ).toEqual(annotations);
      },
    );

    it("completes an MCP server's URL elicitation when Claude Code reports it complete", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { claude } = await openSession(agent, { elicitation: { url: {} } });
        claude.send({
          type: "system",
          subtype: "elicitation_complete",
          mcp_server_name: "linear",
          elicitation_id: "e1",
          uuid: randomUUID(),
          session_id: "session",
        });
        await vi.waitFor(() => expect(client.completedElicitations).toEqual(["e1"]));
      });
    });

    it("keeps the work requires_action after the user accepts an MCP server's URL until Claude Code reports it complete", async () => {
      const client = v2Client({ answerElicitation: () => ({ action: "accept" }) });
      await client.connect(async (agent) => {
        const { claude } = await openSession(agent, { elicitation: { url: {} } });
        claude.send(cycleStart());
        await vi.waitFor(() => expect(client.states()).toEqual(["running"]));
        const answer = await claude.options.onElicitation!(
          {
            serverName: "linear",
            message: "Sign in to Linear",
            mode: "url",
            url: "https://linear.example.com/authorize",
            elicitationId: "e1",
          },
          { signal: new AbortController().signal } as Parameters<
            NonNullable<Options["onElicitation"]>
          >[1],
        );
        // Claude Code gets the answer at once; the user still works in the browser.
        expect(answer).toMatchObject({ action: "accept" });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(client.states()).toEqual(["running", "requires_action"]);
        claude.send({
          type: "system",
          subtype: "elicitation_complete",
          mcp_server_name: "linear",
          elicitation_id: "e1",
          uuid: randomUUID(),
          session_id: "session",
        });
        await vi.waitFor(() =>
          expect(client.states()).toEqual(["running", "requires_action", "running"]),
        );
      });
    });

    it("starts OAuth for the MCP servers of a forked session", async () => {
      sdk.mcpServers = [{ name: "linear", status: "needs-auth" }];
      const client = v2Client();
      await client.connect(async (agent) => {
        await agent.request(v2.methods.agent.initialize, {
          protocolVersion: v2.PROTOCOL_VERSION,
          info: { name: "v2-test-client", version: "1.0.0" },
          capabilities: { elicitation: { url: {} } },
        });
        await agent.request(v2.methods.agent.session.fork, {
          sessionId: randomUUID(),
          cwd,
          mcpServers: [{ type: "http", name: "linear", url: "https://mcp.example.com/mcp" }],
        });
        await vi.waitFor(() => expect(client.elicitations).toHaveLength(1));
      });

      expect(client.elicitations[0]).toMatchObject({ mode: "url" });
    });

    it("cancels an open MCP OAuth elicitation before it answers session/close", async () => {
      // The server stays `needs-auth`: the user has not signed in yet.
      sdk.mcpServers = [{ name: "linear", status: "needs-auth" }];
      let cancelled = false;
      const client = v2Client({
        answerElicitation: (_, signal) =>
          new Promise((resolve) =>
            signal.addEventListener("abort", () => {
              cancelled = true;
              resolve({ action: "cancel" });
            }),
          ),
      });
      const cancelledAtClose = await client.connect(async (agent) => {
        await agent.request(v2.methods.agent.initialize, {
          protocolVersion: v2.PROTOCOL_VERSION,
          info: { name: "v2-test-client", version: "1.0.0" },
          capabilities: { elicitation: { url: {} } },
        });
        const { sessionId } = await agent.request(v2.methods.agent.session.new, {
          cwd,
          mcpServers: [{ type: "http", name: "linear", url: "https://mcp.example.com/mcp" }],
        });
        await vi.waitFor(() => expect(client.elicitations).toHaveLength(1));
        await agent.request(v2.methods.agent.session.close, { sessionId });
        return cancelled;
      });

      expect(client.elicitations[0]).toMatchObject({
        mode: "url",
        url: "https://mcp.example.com/authorize",
      });
      expect(cancelledAtClose).toBe(true);
    });
  });

  describe("a JetBrains AIR client", () => {
    /** The capabilities of an AIR client that declares `capabilities`. */
    const air = (...capabilities: string[]) =>
      ({ _meta: { jetbrains: { air: { version: 1, capabilities } } } }) as v2.ClientCapabilities;
    const airMeta = (payload: Record<string, unknown>) => ({
      jetbrains: { air: { version: 1, ...payload } },
    });

    it.each([
      [
        "an AIR client the AIR capabilities that v2 does not cover",
        air("loadReplayEnd"),
        airMeta({
          capabilities: ["agentFileChangeReport", "recommendedValue", "modelList", "knownModels"],
        }),
      ],
      ["any other client no AIR key", {}, undefined],
    ])("advertises to %s", async (_, capabilities, expected) => {
      const client = v2Client();
      const response = await client.connect((agent) =>
        agent.request(v2.methods.agent.initialize, {
          protocolVersion: v2.PROTOCOL_VERSION,
          info: { name: "v2-test-client", version: "1.0.0" },
          capabilities,
        }),
      );
      expect(response._meta?.jetbrains).toEqual(expected?.jetbrains);
    });

    it.each([
      ["declares recommendedValue", air("recommendedValue"), true],
      ["is AIR without recommendedValue", air(), false],
      ["is not AIR", {}, false],
    ])(
      "names the recommended model and effort only for a client that %s, and applies the effort",
      async (_, capabilities, recommended) => {
        const levels = ["low", "medium", "high"];
        sdk.models = [
          {
            value: "default",
            displayName: "Default",
            description: "Recommended",
            resolvedModel: "claude-opus-5",
            supportsEffort: true,
            supportedEffortLevels: levels,
          },
          {
            value: "opus",
            displayName: "Opus",
            description: "Most capable",
            resolvedModel: "claude-opus-5",
            supportsEffort: true,
            supportedEffortLevels: levels,
          },
        ];
        const client = v2Client();
        const { response, claude } = await client.connect((agent) =>
          openSession(agent, capabilities),
        );

        const option = (configId: string) =>
          response.configOptions?.find((entry) => entry.configId === configId) as {
            currentValue: unknown;
            options: Array<{ value: string }>;
            _meta?: unknown;
          };
        const values = (configId: string) => option(configId).options.map((entry) => entry.value);
        if (recommended) {
          expect(values("model")).toEqual(["opus"]);
          expect(option("model")).toMatchObject({
            currentValue: "opus",
            _meta: airMeta({ recommendedValue: "opus" }),
          });
          expect(values("effort")).toEqual(levels);
          expect(option("effort")).toMatchObject({
            currentValue: "medium",
            _meta: airMeta({ recommendedValue: "medium" }),
          });
          // The shown effort is the one Claude uses.
          expect(claude.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: "medium" });
        } else {
          expect(values("model")).toContain("default");
          expect(option("model")._meta).toBeUndefined();
          expect(values("effort")).toEqual(["default", ...levels]);
          expect(option("effort")._meta).toBeUndefined();
          expect(claude.applyFlagSettings).not.toHaveBeenCalled();
        }
      },
    );

    it.each([
      ["an AIR client the AIR presentation", air(), true],
      ["any other client none", {}, false],
    ])("gives a permission request of %s", async (_, capabilities, airClient) => {
      const client = v2Client();
      await client.connect(async (agent) => {
        const { claude } = await openSession(agent, capabilities);
        // A subagent's request, on its session, of a tool that the stream did not show yet.
        claude.send(cycleStart());
        claude.send(subagent("child", "toolu_launch").launch());
        claude.send(subagent("child", "toolu_launch").started());
        await vi.waitFor(() => expect(client.states()).toEqual(["running"]));
        await askPermission(
          claude,
          "mcp__docs__search",
          { query: "x" },
          {
            agentID: "child",
            mcpServer: { name: "docs", source: "sdk" },
            decisionReason: "Asks every time",
          },
        );
      });

      const request = client.permissionRequests[0];
      expect(request.sessionId).toBe("child");
      const subject = request.subject as { toolCall: { _meta?: unknown } };
      const mcpServer = { name: "docs", source: "sdk" };
      if (airClient) {
        expect(request._meta).toEqual(
          airMeta({
            permission: {
              version: 1,
              title: request.title,
              description: "Reason: Asks every time",
            },
          }),
        );
        // AIR's rule (`permissionToolCallMeta`): no Agent call of the subagent.
        expect(subject.toolCall._meta).toEqual({ claudeCode: { mcpServer } });
      } else {
        expect(request._meta).toBeUndefined();
        expect(subject.toolCall._meta).toEqual({
          claudeCode: { parentToolUseId: "toolu_launch", mcpServer },
        });
      }
    });

    it.each([
      ["an AIR client", air(), true],
      ["any other client", {}, false],
    ])(
      "marks AskUserQuestion's custom answer field for %s only",
      async (_, capabilities, marked) => {
        const client = v2Client({
          answerElicitation: () => ({ action: "accept", content: {} }),
        });
        await client.connect(async (agent) => {
          const { claude } = await openSession(agent, {
            ...capabilities,
            elicitation: { form: {} },
          });
          await claude.options.canUseTool!(
            "AskUserQuestion",
            {
              questions: [
                {
                  question: "Which package?",
                  header: "Package",
                  options: [{ label: "core" }, { label: "cli" }],
                  multiSelect: false,
                },
              ],
            },
            {
              signal: new AbortController().signal,
              toolUseID: "toolu_ask",
              requestId: "r1",
              suggestions: [],
            },
          );
        });

        const properties = Object.values(
          (client.elicitations[0] as { requestedSchema: { properties: Record<string, unknown> } })
            .requestedSchema.properties,
        ) as Array<{ _meta?: unknown }>;
        const markers = properties.flatMap((property) => (property._meta ? [property._meta] : []));
        expect(markers).toEqual(
          marked
            ? [
                {
                  _askUserQuestionCustomAnswer: { questionId: "question_0", isCustomAnswer: true },
                  ...airMeta({
                    customAnswer: { questionId: "question_0", isCustomAnswer: true },
                  }),
                },
              ]
            : [],
        );
      },
    );

    /** The `prompt_suggestion` that Claude Code sends after a result. */
    const suggestion = (text: string) => ({
      type: "prompt_suggestion",
      suggestion: text,
      uuid: randomUUID(),
      session_id: "session",
    });

    /**
     * The predicted prompts that the session's updates carried, in order: the
     * texts of each list, tagged with the form that carried it. An empty list
     * clears the prediction.
     */
    const predictions = (updates: v2.SessionUpdate[]) =>
      updates.flatMap((update): Array<[string, string[]]> => {
        if (v2.SessionUpdate.isPromptSuggestionsUpdate(update)) {
          const texts = update.suggestions.map(({ prompt }) =>
            prompt.map((block) => (block.type === "text" ? block.text : block.type)).join(""),
          );
          return [["update", texts]];
        }
        const meta = update._meta as { promptSuggestions?: { suggestions: { text: string }[] } };
        return update.sessionUpdate === "session_info_update" && meta?.promptSuggestions
          ? [["meta", meta.promptSuggestions.suggestions.map(({ text }) => text)]]
          : [];
      });

    const SUGGESTIONS_CLIENT: v2.ClientCapabilities = { session: { promptSuggestions: {} } };

    it.each<[string, v2.ClientCapabilities, string | undefined]>([
      ["an AIR client", air(), "meta"],
      ["a client that advertises session.promptSuggestions", SUGGESTIONS_CLIENT, "update"],
      ["any other client", {}, undefined],
    ])(
      "sends %s the predicted follow-up prompt, cleared at the next prompt and at a reset",
      async (_, capabilities, form) => {
        const client = v2Client();
        const { claude, sessionId } = await client.connect(async (agent) => {
          const { response, claude } = await openSession(agent, capabilities);
          const prompt = async (index: number) => {
            const answer = agent.request(v2.methods.agent.session.prompt, {
              sessionId: response.sessionId,
              prompt: PROMPT,
            });
            claude.send(echo(await claude.prompt(index)));
            await answer;
          };
          await prompt(0);
          claude.send(result());
          claude.send(suggestion("Run the tests"));
          claude.send(sessionState("idle"));
          await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
          await prompt(1);
          // A prediction that the next prompt outran: no result opened its window.
          claude.send(suggestion("Stale"));
          claude.send(result());
          claude.send(suggestion("Commit"));
          claude.send({
            type: "conversation_reset",
            new_conversation_id: randomUUID(),
            uuid: randomUUID(),
            trigger: "clear",
            timestamp: new Date().toISOString(),
            session_id: "session",
          });
          claude.send(sessionState("idle"));
          await vi.waitFor(() =>
            expect(client.states()).toEqual(["running", "idle", "running", "idle"]),
          );
          return { claude, sessionId: response.sessionId };
        });

        expect(predictions(updatesOf(client.notifications, sessionId))).toEqual(
          form
            ? [
                [form, ["Run the tests"]],
                [form, []],
                [form, ["Commit"]],
                [form, []],
              ]
            : [],
        );
        expect(claude.options.promptSuggestions).toBe(form ? true : undefined);
      },
    );

    /**
     * Scenario:
     * 1. A second prompt arrives while the first turn runs. The first turn's
     *    result and its prediction come before Claude Code takes the prompt in.
     * 2. The second turn ends with a prediction.
     * 3. Claude Code starts a cycle on its own.
     * Expected:
     * - `prompt_suggestions_update` follows ACP: the prediction that does not
     *   account for the waiting prompt is dropped, and the list is withdrawn
     *   when the cycle starts.
     * - AIR's `_meta` form keeps its rules: both predictions go out, and the
     *   second stays until the next prompt.
     */
    it.each<[string, v2.ClientCapabilities, Array<[string, string[]]>]>([
      [
        "prompt_suggestions_update",
        SUGGESTIONS_CLIENT,
        [
          ["update", ["Commit"]],
          ["update", []],
        ],
      ],
      [
        "AIR's _meta",
        air(),
        [
          ["meta", ["Outrun"]],
          ["meta", ["Commit"]],
        ],
      ],
    ])(
      "handles work that a prediction does not account for by the rules of %s",
      async (_, capabilities, expected) => {
        const client = v2Client();
        const sessionId = await client.connect(async (agent) => {
          const { response, claude } = await openSession(agent, capabilities);
          const send = () =>
            agent.request(v2.methods.agent.session.prompt, {
              sessionId: response.sessionId,
              prompt: PROMPT,
            });
          const first = send();
          claude.send(echo(await claude.prompt(0)));
          await first;
          const second = send();
          const waiting = await claude.prompt(1);
          claude.send(result());
          claude.send(suggestion("Outrun"));
          claude.send(echo(waiting));
          await second;
          claude.send(result());
          claude.send(suggestion("Commit"));
          claude.send(sessionState("idle"));
          await vi.waitFor(() => expect(client.states().at(-1)).toBe("idle"));
          claude.send(cycleStart());
          await vi.waitFor(() => expect(client.states().at(-1)).toBe("running"));
          return response.sessionId;
        });

        expect(predictions(updatesOf(client.notifications, sessionId))).toEqual(expected);
      },
    );

    it("leaves the predicted prompt off when the client's options turn it off", async () => {
      const client = v2Client();
      await client.connect(async (agent) => {
        await agent.request(v2.methods.agent.initialize, {
          protocolVersion: v2.PROTOCOL_VERSION,
          info: { name: "v2-test-client", version: "1.0.0" },
          capabilities: air(),
        });
        await agent.request(v2.methods.agent.session.new, {
          cwd,
          _meta: { claudeCode: { options: { promptSuggestions: false } } },
        });
      });
      expect(sdk.processes[0].options.promptSuggestions).toBe(false);
    });

    describe("the agent file-change report", () => {
      const requestMeta = (requestId: string) => ({
        jetbrains: { air: { agentFileChangeReportRequest: { version: 1, requestId } } },
      });
      const reports = (updates: v2.SessionUpdate[]) =>
        updates.flatMap((update) => {
          const report = (update._meta as any)?.jetbrains?.air?.agentFileChangeReport;
          return update.sessionUpdate === "session_info_update" && report ? [report] : [];
        });

      it("lists the files of the prompt's checkpoint at its turn's end, before the idle", async () => {
        const client = v2Client();
        const changed = path.join(await realpath(cwd), "src", "App.ts");
        const { claude, sessionId, uuid } = await client.connect(async (agent) => {
          const { response, claude } = await openSession(agent, air("agentFileChangeReport"));
          claude.rewindFiles.mockResolvedValue({ canRewind: true, filesChanged: [changed] });
          const answer = agent.request(v2.methods.agent.session.prompt, {
            sessionId: response.sessionId,
            prompt: PROMPT,
            _meta: requestMeta("r-1"),
          });
          const prompt = await claude.prompt(0);
          claude.send(echo(prompt));
          await answer;
          claude.send(result());
          await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
          return { claude, sessionId: response.sessionId, uuid: prompt.uuid };
        });

        expect(claude.options.enableFileCheckpointing).toBe(true);
        expect(claude.rewindFiles).toHaveBeenCalledWith(uuid, { dryRun: true });
        const updates = updatesOf(client.notifications, sessionId);
        expect(reports(updates)).toEqual([
          {
            version: 1,
            requestId: "r-1",
            status: "reported",
            paths: [changed],
            declaredComplete: false,
            truncated: false,
          },
        ]);
        const reportAt = updates.findIndex((update) => reports([update]).length > 0);
        const idleAt = updates.findIndex(
          (update) =>
            update.sessionUpdate === "state_update" &&
            (update as { state: string }).state === "idle",
        );
        expect(reportAt).toBeLessThan(idleAt);
      });

      it.each([
        ["a cancel answered with -32800 before its insertion", false, "cancel", "cancelled"],
        ["a cancel stopped after its insertion", true, "cancel", "cancelled"],
        ["ended with an error result", true, "error", "providerError"],
        ["ended without a result, as the query ended", true, "end", "providerError"],
        [
          "failed otherwise before its insertion, as the query ended",
          false,
          "end",
          "providerError",
        ],
      ] as const)(
        "reports a prompt that %s unavailable, without reading a checkpoint",
        async (_, insert, end, reason) => {
          const client = v2Client();
          const { claude, sessionId } = await client.connect(async (agent) => {
            const { response, claude } = await openSession(agent, air("agentFileChangeReport"));
            const sessionId = response.sessionId;
            const answer = agent
              .request(v2.methods.agent.session.prompt, {
                sessionId,
                prompt: PROMPT,
                _meta: requestMeta("r-1"),
              })
              .catch((error: unknown) => error);
            const prompt = await claude.prompt(0);
            if (insert) {
              claude.send(echo(prompt));
              expect(await answer).toEqual({ messageId: prompt.uuid });
            }
            if (end === "cancel") {
              await agent.notify(v2.methods.agent.session.cancel, { sessionId });
              if (insert) {
                await vi.waitFor(() => expect(claude.interrupt).toHaveBeenCalled());
                claude.send(
                  result({
                    subtype: "error_during_execution",
                    is_error: true,
                    terminal_reason: "aborted_streaming",
                  }),
                );
                claude.send(sessionState("idle"));
              }
            } else if (end === "error") {
              claude.send(
                result({
                  subtype: "error_during_execution",
                  is_error: true,
                  errors: ["Overloaded"],
                }),
              );
              claude.send(sessionState("idle"));
            } else {
              claude.end(new Error("Claude Code exited"));
            }
            if (!insert) {
              expect(await answer).toMatchObject({ code: end === "cancel" ? -32800 : -32603 });
            }
            await vi.waitFor(() =>
              expect(reports(updatesOf(client.notifications, sessionId))).toHaveLength(1),
            );
            return { claude, sessionId };
          });

          expect(claude.rewindFiles).not.toHaveBeenCalled();
          expect(reports(updatesOf(client.notifications, sessionId))).toEqual([
            { version: 1, requestId: "r-1", status: "unavailable", reason },
          ]);
        },
      );

      it.each([
        ["an AIR client without the capability", air()],
        ["any other client", {}],
      ])("sends %s no report and keeps checkpoints off", async (_, capabilities) => {
        const client = v2Client();
        const claude = await client.connect(async (agent) => {
          const { response, claude } = await openSession(agent, capabilities);
          const answer = agent.request(v2.methods.agent.session.prompt, {
            sessionId: response.sessionId,
            prompt: PROMPT,
            _meta: requestMeta("r-1"),
          });
          claude.send(echo(await claude.prompt(0)));
          await answer;
          claude.send(result());
          await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
          return claude;
        });

        expect(claude.options.enableFileCheckpointing).toBeUndefined();
        expect(claude.rewindFiles).not.toHaveBeenCalled();
        expect(reports(client.sessionUpdates)).toEqual([]);
      });

      it("sends no report for the adapter's own /remote-control, as v1", async () => {
        sdk.enableRemoteControl = vi.fn(async () => ({
          session_url: "https://claude.ai/code/session_123",
        }));
        const client = v2Client();
        await client.connect(async (agent) => {
          const { response } = await openSession(agent, air("agentFileChangeReport"));
          await agent.request(v2.methods.agent.session.prompt, {
            sessionId: response.sessionId,
            prompt: [{ type: "text", text: "/remote-control" }],
            _meta: requestMeta("r-1"),
          });
          await vi.waitFor(() => expect(client.states()).toEqual(["running", "idle"]));
        });

        expect(sdk.enableRemoteControl).toHaveBeenCalled();
        expect(reports(client.sessionUpdates)).toEqual([]);
      });
    });
  });

  const AIR_CAPABILITIES = { _meta: { jetbrains: { air: { version: 1, capabilities: [] } } } };
  it.each([
    { client: "a plain", capabilities: {} },
    { client: "an AIR", capabilities: AIR_CAPABILITIES },
  ] as const)("serves $client v2 client with the v2 core", async ({ capabilities }) => {
    const v1Agents: { dispose(): Promise<void> }[] = [];
    const v2Agents: AgentHandle[] = [];
    const toAgent = new TransformStream<v2.AnyMessage, v2.AnyMessage>();
    const toClient = new TransformStream<v2.AnyMessage, v2.AnyMessage>();
    acpProtocolRouter(undefined, (agent) => v1Agents.push(agent), "v2", {
      onV2Agent: (agent) => v2Agents.push(agent),
    }).connect({ readable: toAgent.readable, writable: toClient.writable });
    try {
      await v2
        .client({ name: "test-client" })
        .connectWith({ readable: toClient.readable, writable: toAgent.writable }, (agent) =>
          agent.request(v2.methods.agent.initialize, {
            protocolVersion: v2.PROTOCOL_VERSION,
            info: { name: "test-client", version: "1" },
            capabilities,
          }),
        );
      expect({ v2: v2Agents.length, v1: v1Agents.length }).toEqual({ v2: 1, v1: 0 });
    } finally {
      await Promise.all([...v1Agents, ...v2Agents].map((agent) => agent.dispose()));
    }
  });
});

describe("v2ElicitationRequest", () => {
  it("drops `pattern` from a form's string properties, and nothing else", () => {
    const request = {
      mode: "form" as const,
      sessionId: "s1",
      message: "Which release?",
      _meta: { jetbrains: { air: { version: 1, existing: true } } },
      requestedSchema: {
        type: "object" as const,
        required: ["tag"],
        properties: {
          tag: { type: "string" as const, title: "Tag", minLength: 2, pattern: "^v\\d+$" },
          // A property that is named `pattern` is no keyword.
          pattern: { type: "string" as const, enum: ["a", "b"] },
          count: { type: "integer" as const, minimum: 1 },
          note: {
            type: "string" as const,
            _meta: {
              _askUserQuestionCustomAnswer: { questionId: "pattern", isCustomAnswer: true },
              jetbrains: { air: { customAnswer: true } },
            },
          },
        },
      },
    };

    expect(v2ElicitationRequest(request)).toEqual({
      ...request,
      requestedSchema: {
        ...request.requestedSchema,
        properties: {
          ...request.requestedSchema.properties,
          tag: { type: "string", title: "Tag", minLength: 2 },
        },
      },
    });
  });

  it("passes a URL request as it is", () => {
    const request = {
      mode: "url" as const,
      sessionId: "s1",
      message: "Sign in",
      url: "https://example.com/login",
      elicitationId: "e1",
    };
    expect(v2ElicitationRequest(request)).toBe(request);
  });
});
