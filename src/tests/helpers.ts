/**
 * Shared test doubles. Deliberately vitest-free so `vi.mock` async factories
 * can `await import("./helpers.js")` without ordering hazards; tests supply
 * their own vi.fn spies via `overrides`.
 */

import {
  RequestError,
  type ClientCapabilities,
  type InitializeRequest,
} from "@agentclientprotocol/sdk/unstable";
import type {
  HookCallbackMatcher,
  ModelInfo,
  Options,
  PermissionMode,
  SDKControlGetUsageResponse,
  Settings,
} from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { request } from "node:http";
import path from "node:path";

/** The context-usage report the base mock query returns: a 200K window, as
 *  Claude Code reports for `claude-sonnet-4-5`. It differs from the agent's
 *  DEFAULT_CONTEXT_WINDOW, so a test can tell a window that was read from the
 *  default. */
export const DEFAULT_CONTEXT_USAGE = { totalTokens: 0, rawMaxTokens: 200000 };

export function modeStatus(sessionId: string, permissionMode: PermissionMode) {
  return {
    type: "system",
    subtype: "status",
    permissionMode,
    status: null,
    session_id: sessionId,
    uuid: randomUUID(),
  } as const;
}

export async function runEnterPlanModeHook(
  options: Options,
  sessionId: string,
  cwd: string,
  transcript: string,
) {
  const hook = options.hooks!.PostToolUse!.at(-1)!.hooks.at(-1)!;
  await hook(
    {
      hook_event_name: "PostToolUse",
      tool_name: "EnterPlanMode",
      tool_use_id: "toolu_plan",
      tool_input: {},
      tool_response: {},
      session_id: sessionId,
      cwd,
      transcript_path: transcript,
    },
    "toolu_plan",
    { signal: new AbortController().signal },
  );
}

export const autoModels = [
  {
    value: "claude-opus-5",
    displayName: "Opus 5",
    description: "Supports auto",
    supportsAutoMode: true,
  },
  {
    value: "claude-haiku-5",
    displayName: "Haiku 5",
    description: "No auto",
    supportsAutoMode: false,
  },
];

/** The same provider drops its only Auto-capable model on the second refresh. */
export function autoModelListing(revision: 1 | 2) {
  const models =
    revision === 1 ? autoModels : autoModels.filter((model) => !model.supportsAutoMode);
  return {
    response: Response.json({ data: models.map(({ value }) => ({ id: value })) }),
    provider: {
      providerId: "main",
      apiType: "anthropic" as const,
      baseUrl: "https://gateway.example.com",
      _meta: { jetbrains: { air: { modelList: { revision } } } },
    },
  };
}

/** The catalog names of the models that the fake Claude Code of {@link catalogRows} knows. */
const CATALOG: Record<string, string> = {
  "anthropic/claude-opus-5.5": "Opus 5.5",
  "us.anthropic.claude-opus-5-5-v1:0": "Opus 5.5",
  "claude-sonnet-5-5-20260101": "Sonnet 5.5",
  "anthropic/claude-opus-4.8": "Opus 4.8",
  "claude-opus-4-8": "Opus 4.8",
  "anthropic/claude-sonnet-4.6": "Sonnet 4.6",
  "anthropic/claude-sonnet-5": "Sonnet 5",
  "claude-fable-4": "Fable 4",
  "claude-opus-4-6[1m]": "Opus 4.6 (1M context)",
};

/**
 * The models that the fake Claude Code of {@link catalogRows} gives no row: a
 * retired model, and the 1M aliases, which an account without 1M rows does
 * not have.
 */
const NO_ROW = new Set(["claude-3-5-haiku", "opus[1m]", "sonnet[1m]"]);

/**
 * The built-in rows of the real Claude Code for an account without 1M rows:
 * an alias name, and the catalog name at the start of the description.
 */
const BUILT_IN_ROWS: ModelInfo[] = [
  {
    value: "default",
    resolvedModel: "claude-opus-5-5",
    displayName: "Default (recommended)",
    description: "Use the default model (currently Opus 5.5) · $4/$20 per Mtok",
  },
  {
    value: "opus",
    resolvedModel: "claude-opus-5-5",
    displayName: "Opus",
    description: "Opus 5.5 · Best for everyday, complex tasks · $4/$20 per Mtok",
  },
  {
    value: "fable",
    resolvedModel: "claude-fable-5-2",
    displayName: "Fable",
    description:
      "Fable 5.2 · Most capable for your hardest and longest-running tasks · $8/$40 per Mtok",
  },
  {
    value: "sonnet",
    resolvedModel: "claude-sonnet-5-5",
    displayName: "Sonnet",
    description: "Sonnet 5.5 · Efficient for routine tasks · $2/$10 per Mtok",
  },
  {
    value: "haiku",
    resolvedModel: "claude-haiku-5-5",
    displayName: "Haiku",
    description:
      "Haiku 5.5 · Fastest for quick answers · $0.10/$0.50 per Mtok ($0.50/$2.50 for prompts over 100k)",
  },
];

/** The models of the `modelPicker` settings of a start of Claude Code. */
export function pickerModels(options: Options): string[] {
  const settings = options.settings as { modelPicker?: { options: { model: string }[] } };
  return settings?.modelPicker?.options.map((option) => option.model) ?? [];
}

/**
 * The model rows of a fake Claude Code started with `options`, in the shape
 * of the real CLI: the built-in rows, then a row for each picker row of the
 * settings. A picker row of a name that a built-in row other than `default`
 * already has (its `value` or `resolvedModel`) gets no row, and neither do
 * the models of `NO_ROW`. A known model gets its catalog name, an unknown
 * model (`default` too) its own ID. A picker row resolves to its own ID,
 * and `default` to the default model. `builtInRows` replaces the built-in
 * rows of the real CLI, for a test with its own; the first is the default.
 */
export function catalogRows(
  options: Options,
  builtInRows: ModelInfo[] = BUILT_IN_ROWS,
): ModelInfo[] {
  const builtInNames = new Set(
    builtInRows
      .filter((row) => row.value !== "default")
      .flatMap((row) => [row.value, row.resolvedModel ?? row.value]),
  );
  return [
    ...builtInRows,
    ...pickerModels(options)
      .filter((model) => !NO_ROW.has(model) && !builtInNames.has(model))
      .map((model) => ({
        value: model,
        resolvedModel: model === "default" ? builtInRows[0]?.resolvedModel : model,
        displayName: CATALOG[model] ?? model,
        description: `Custom model (${model})`,
      })),
  ];
}

/**
 * What the usage read (`usage_EXPERIMENTAL_…({ skipBehaviors: true })`)
 * answers. `rateLimits` null is an account without plan limits, such as an
 * API key.
 */
export function usageRead(rateLimits: Record<string, unknown> | null): SDKControlGetUsageResponse {
  return {
    session: {
      total_cost_usd: 0,
      total_api_duration_ms: 0,
      total_duration_ms: 0,
      total_lines_added: 0,
      total_lines_removed: 0,
      model_usage: {},
    },
    subscription_type: rateLimits ? "max" : null,
    rate_limits_available: rateLimits !== null,
    rate_limits: rateLimits,
    behaviors: null,
  } as SDKControlGetUsageResponse;
}

/**
 * Base stub for the SDK `query()` return object, covering the surface
 * ClaudeAcpAgent touches unconditionally at session creation. Tests pass
 * `overrides` for the parts they assert on (spies, custom models, rejecting
 * getContextUsage, …).
 *
 * When the agent starts calling a new SDK method on every session, add it
 * here once — the getContextUsage adoption required hand-editing ~10 inline
 * mocks across five files, and any missed copy didn't fail: it silently
 * rerouted that test through the error-fallback branch and re-polluted test
 * output.
 */
export function makeMockQuery(overrides: Record<string, unknown> = {}) {
  return {
    initializationResult: async () => ({ models: [] }),
    setModel: async () => {},
    setPermissionMode: async () => {},
    supportedCommands: async () => [],
    mcpServerStatus: async () => [],
    setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
    applyFlagSettings: async () => {},
    getContextUsage: async () => DEFAULT_CONTEXT_USAGE,
    // No ultracode fields: session creation falls back to settings and the
    // model's effort levels, as with a CLI that does not report them.
    getSettings: async () => ({ applied: {} }),
    close: () => {},
    interrupt: async () => undefined,
    [Symbol.asyncIterator]: async function* () {},
    ...overrides,
  };
}

/**
 * Claude Code's answer to `get_settings`, with the members and `applied`
 * fields that 2.1.333 sends: the merged `effective` settings, a `sources`
 * entry for each tier that holds settings, and what the session runs.
 * `user` is the user settings tier, `policy` the managed one, which wins in
 * `effective`, and `model` the resolved id of the model that the session
 * runs (`claude-sonnet-5-5` for a `claude-sonnet-5-5[1m]` pin).
 * `applied.effort` is the policy's `effortLevel`, else the model's own
 * "medium": Claude Code 2.1.341 does not apply a top-level `effortLevel` of
 * the user settings.
 */
export function cliSettingsReport(
  report: { user?: Settings; policy?: Settings; model?: string } = {},
) {
  const tiers = [
    { source: "userSettings", settings: report.user },
    { source: "policySettings", settings: report.policy },
  ];
  return {
    effective: {
      ...report.user,
      ...report.policy,
      ...((report.user?.permissions || report.policy?.permissions) && {
        permissions: { ...report.user?.permissions, ...report.policy?.permissions },
      }),
    },
    sources: tiers.filter((tier) => tier.settings && Object.keys(tier.settings).length > 0),
    served_settings_state: "ineligible",
    applied: {
      model: report.model ?? "claude-opus-5-5",
      effort: report.policy?.effortLevel ?? "medium",
      advisor: null,
      ultracode: false,
      ultracodeRequested: false,
      ultracodeAvailable: true,
      ultrathinkAvailable: false,
      outsideFileToolReadsBlocked: false,
      outsideFileToolWritesBlocked: false,
      outsideBlocksCountLaunchFoldersOnly: false,
      launchEnvLeftOwnFilesInPlace: true,
      apiProvider: "firstParty",
    },
  };
}

/**
 * The error `initializationResult()` rejects with when Claude Code refuses to
 * start with `CLAUDE_CODE_STARTUP_FAILURE_RESULTS` set, as SDK 0.3.316 builds
 * it from the CLI's error result (same message prefix and fields).
 */
export function startupFailure(reason: string, cliMessage: string): Error {
  return Object.assign(new Error(`Claude Code returned an error result: ${cliMessage}`), {
    telemetryMessage: "Claude Code returned an error result",
    errorClass: "error_result",
    startupFailureReason: reason,
  });
}

/**
 * The {@link startupFailure} of Claude Code 2.1.331 for a start with MCP
 * servers under a managed `disableSideloadFlags`.
 */
export function sideloadRefusal(): Error {
  return startupFailure(
    "sideload_flags_disabled",
    "--mcp-config is disabled by your organization's managed settings (disableSideloadFlags). " +
      "Plugins, custom agents, and MCP servers can only be loaded from sources your administrator has approved. " +
      "Ask your administrator to remove disableSideloadFlags from managed settings, or use an approved marketplace / settings file instead.",
  );
}

/**
 * The error `setModel()` rejects with when Claude Code refuses the switch, as
 * SDK 0.3.325 builds it from the CLI's answer: `errorCode` is the answer's
 * `error_code`, such as `not_found` for "Model 'gpt-4' not found".
 */
export function setModelRefusal(message: string, errorCode: string): Error {
  return controlRequestRefusal("set_model", message, errorCode);
}

/** A CLI control refusal, distinct from an SDK transport or process error. */
export function controlRequestRefusal(subtype: string, message: string, errorCode?: string): Error {
  return Object.assign(new Error(message), {
    telemetryMessage: `Claude Code control request failed (${subtype})`,
    errorClass: "control_request_failed",
    errorCode,
  });
}

/**
 * Declares the client capabilities through `initialize`, as a real client
 * does. The agent reads its capability choices only there.
 */
/**
 * Whether `update` announces the session cursor before a user message, which
 * a fork or a rewind starts at, and not the one at the end of the conversation.
 */
export function isCursorBeforeMessage(update: {
  sessionUpdate?: unknown;
  cursorId?: unknown;
}): boolean {
  return update.sessionUpdate === "cursor_update" && String(update.cursorId).startsWith("before:");
}

export async function initializeClient(
  agent: { initialize(request: InitializeRequest): Promise<unknown> },
  clientCapabilities: ClientCapabilities,
): Promise<void> {
  await agent.initialize({ protocolVersion: 1, clientCapabilities });
}

/**
 * A request to a client that never answers it, as the SDK connection returns
 * it with `stopWaitingOnCancel`: it rejects with `-32800` once `signal`
 * aborts. The real connection also sends `$/cancel_request` then.
 */
export function heldRequest<T>(_params?: unknown, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((_resolve, reject) => {
    const cancel = () => reject(RequestError.requestCancelled(signal?.reason));
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
  });
}

/**
 * A thinking block's signature, laid out like the ones Claude Code gets from
 * the API: base64 of a protobuf message whose field 2 holds a header in its
 * field 1 and the encrypted part after it. The header's field 8 is the kind:
 * "narration" for the server's summary of the prose between tool calls,
 * "thinking" for the model's reasoning.
 */
export function thinkingSignature(kind: "narration" | "thinking"): string {
  const varint = (value: number): number[] =>
    value < 0x80 ? [value] : [(value & 0x7f) | 0x80, ...varint(value >>> 7)];
  const bytes = (field: number, value: Iterable<number>) => [
    (field << 3) | 2,
    ...varint([...value].length),
    ...value,
  ];
  // 0x08, 0x18 and 0x38 open the number fields 1, 3 and 7.
  const header = [0x08, 36, 0x18, 2, 0x38, 1, ...bytes(8, Buffer.from(kind))];
  const envelope = [...bytes(1, header), ...bytes(5, Buffer.alloc(1500))];
  return Buffer.from([0x08, 4, ...bytes(2, envelope), 0x18, 1]).toString("base64");
}

/** A transcript record of a user message. */
export function transcriptUser(uuid: string, content: string, extra: object = {}) {
  return { type: "user", uuid, message: { role: "user", content }, ...extra };
}

/** A transcript record of an assistant text response. */
export function transcriptAssistant(uuid: string, text: string) {
  return {
    type: "assistant",
    uuid,
    message: {
      id: `msg_${uuid}`,
      role: "assistant",
      model: "claude-opus-5",
      content: [{ type: "text", text }],
    },
  };
}

/** A `compact_boundary` as Claude Code writes it: no parent, and the last
 *  message before it in `logicalParentUuid`. */
export function transcriptCompactBoundary(
  uuid: string,
  logicalParentUuid: string,
  compactMetadata: object = {},
) {
  return {
    type: "system",
    subtype: "compact_boundary",
    uuid,
    parentUuid: null,
    logicalParentUuid,
    compactMetadata: { trigger: "manual", preTokens: 1000, ...compactMetadata },
  };
}

/** The summary message that follows a `compact_boundary`. */
export function transcriptCompactSummary(
  uuid: string,
  content = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n" +
    "Summary:\n1. Primary Request and Intent:\n   Say hi.\n\n" +
    "Continue the conversation from where it left off without asking the user any further questions. Resume directly — do not acknowledge the summary.",
) {
  return transcriptUser(uuid, content, { isCompactSummary: true });
}

/**
 * A prompt and one model reply with parallel Read calls, in the record order
 * of Claude Code 2.1.332. Each tool_use block is a record of its own whose
 * parent is the record before it, and each result has the record of its call
 * as parent:
 *
 * - `results`: two calls, then the result of each call;
 * - `third call`: a third call of the same reply, whose parent is the second result;
 * - `streamed call`: the first result comes while the reply streams a third
 *   call, which then has that result as parent.
 *
 * Each record has its `parentUuid`, for {@link writeTranscript}.
 */
export function parallelToolCallRecords(
  variant: "results" | "third call" | "streamed call" | "skill text",
): Record<string, unknown>[] {
  let clock = 0;
  const at = () => new Date(Date.UTC(2026, 9, 11, 0, 0, clock++)).toISOString();
  const call = (uuid: string, parentUuid: string, id: string) => ({
    type: "assistant",
    uuid,
    parentUuid,
    timestamp: at(),
    message: {
      id: "msg_parallel",
      role: "assistant",
      model: "claude-opus-5",
      content: [{ type: "tool_use", id, name: "Read", input: { file_path: `/work/${id}.txt` } }],
    },
  });
  const result = (uuid: string, parentUuid: string, id: string) => ({
    type: "user",
    uuid,
    parentUuid,
    sourceToolAssistantUUID: parentUuid,
    timestamp: at(),
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content: `Text of ${id}` }],
    },
  });
  const prompt = { ...transcriptUser("p132", "Read the files"), parentUuid: null, timestamp: at() };
  if (variant === "skill text") {
    // Three calls; the third result has a Skill text; a fourth call streams in.
    return [
      prompt,
      call("p133", "p132", "toolu_1"),
      call("p134", "p133", "toolu_2"),
      call("p135", "p134", "toolu_3"),
      result("p136", "p135", "toolu_3"),
      {
        type: "user",
        uuid: "p137",
        parentUuid: "p136",
        isMeta: true,
        timestamp: at(),
        message: { role: "user", content: [{ type: "text", text: "Text of the Skill" }] },
      },
      result("p138", "p134", "toolu_2"),
      call("p139", "p138", "toolu_4"),
      result("p140", "p133", "toolu_1"),
      result("p141", "p139", "toolu_4"),
    ];
  }
  const records: Record<string, unknown>[] = [
    prompt,
    call("p133", "p132", "toolu_1"),
    call("p134", "p133", "toolu_2"),
    result("p135", "p133", "toolu_1"),
  ];
  if (variant === "results") records.push(result("p136", "p134", "toolu_2"));
  if (variant === "third call") {
    records.push(
      result("p136", "p134", "toolu_2"),
      call("p137", "p136", "toolu_3"),
      result("p138", "p137", "toolu_3"),
    );
  }
  if (variant === "streamed call") {
    records.push(
      call("p136", "p135", "toolu_3"),
      result("p137", "p134", "toolu_2"),
      result("p138", "p136", "toolu_3"),
    );
  }
  return records;
}

/** Writes `<directory>/<sessionId>.jsonl` as Claude Code does: each record
 *  links to the record before it, except a record that sets its own
 *  `parentUuid`. */
export async function writeTranscript(
  directory: string,
  sessionId: string,
  records: Record<string, unknown>[],
): Promise<void> {
  await mkdir(directory, { recursive: true });
  let parentUuid: unknown = null;
  const lines = records.map((record) => {
    const line = {
      parentUuid,
      sessionId,
      isSidechain: false,
      timestamp: "2026-10-11T00:00:00.000Z",
      ...record,
    };
    parentUuid = record.uuid;
    return JSON.stringify(line);
  });
  await writeFile(path.join(directory, `${sessionId}.jsonl`), lines.join("\n") + "\n");
}

/**
 * An `assistant` record of a subagent's transcript, written now. Claude Code
 * 2.1.355 writes one per content block, each with the final counts of the call `id`.
 */
export function transcriptCall(id: string, output: number, extra: Record<string, unknown> = {}) {
  return {
    type: "assistant",
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    message: {
      id,
      role: "assistant",
      model: "claude-haiku-5-5",
      content: [{ type: "text", text: "Working" }],
      stop_reason: "end_turn",
      usage: {
        input_tokens: 2,
        output_tokens: output,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 10,
        output_tokens_details: { thinking_tokens: 1 },
      },
    },
    ...extra,
  };
}

/** The `token_usage` update of a {@link transcriptCall}. */
export function transcriptCallUsage(output: number) {
  return {
    sessionUpdate: "token_usage" as const,
    model: "claude-haiku-5-5",
    usage: {
      totalTokens: 112 + output,
      inputTokens: 112,
      outputTokens: output,
      cachedReadTokens: 100,
      cachedWriteTokens: 10,
      thoughtTokens: 1,
    },
  };
}

/**
 * Adds `records` to the transcript of the subagent `agentId`. Appends, like
 * Claude Code, so that a reader never finds a file empty.
 */
export async function appendSubagentTranscript(
  sessionId: string,
  agentId: string,
  records: Record<string, unknown>[],
): Promise<void> {
  const project = path.join(process.env.CLAUDE_CONFIG_DIR!, "projects", "-tmp-proj");
  const file = path.join(project, sessionId, "subagents", `agent-${agentId}.jsonl`);
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(path.join(project, `${sessionId}.jsonl`), '{"type":"user"}\n');
  for (const record of records) await appendFile(file, `${JSON.stringify(record)}\n`);
}

/** The `_meta` of every MCP 2026-07-28 request of Claude Code 2.1.325, as its HTTP client sends it. */
const CLAUDE_CODE_MCP_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": {
    name: "claude-code",
    title: "Claude Code",
    version: "2.1.325",
    description: "Anthropic's agentic coding tool",
    websiteUrl: "https://claude.com/claude-code",
  },
  "io.modelcontextprotocol/clientCapabilities": {
    roots: { listChanged: true },
    elicitation: { form: {}, url: {} },
  },
};

/**
 * Sends the MCP request `method` to the HTTP server of an SDK config, as
 * Claude Code 2.1.325 sends it: one JSON-RPC request in a POST, with the
 * headers that mirror its version, method and tool name. A `tools/call` has
 * the id of its tool use (`toolUseId`) and a progress token in `_meta`.
 * `headers` replace the config's own, which carry the server's bearer token.
 * `abandoned` closes the request's connection, as Claude Code does when it
 * gives a request up. The promise then rejects.
 *
 * Resolves with the HTTP status and the JSON-RPC messages of the response:
 * the one message of a JSON body, or every message of an event stream. It
 * uses `node:http`: the test setup stubs the global `fetch`.
 */
export function claudeCodeMcpRequest(
  config: { url: string; headers?: Record<string, string> },
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> | undefined = config.headers,
  toolUseId = "toolu_01",
  abandoned?: AbortSignal,
): Promise<{ status: number; messages: Array<Record<string, any>> }> {
  const meta =
    method === "tools/call"
      ? { ...CLAUDE_CODE_MCP_META, "claudecode/toolUseId": toolUseId, progressToken: 1 }
      : CLAUDE_CODE_MCP_META;
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method,
    params: { ...params, _meta: meta },
  });
  return new Promise((resolve, reject) => {
    const post = request(
      config.url,
      {
        method: "POST",
        signal: abandoned,
        headers: {
          ...headers,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
          ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const messages = response.headers["content-type"]?.startsWith("text/event-stream")
            ? text
                .split("\n\n")
                .flatMap((event) => event.split("\n").filter((line) => line.startsWith("data: ")))
                .map((line) => JSON.parse(line.slice("data: ".length)))
            : [JSON.parse(text)];
          resolve({ status: response.statusCode ?? 0, messages });
        });
      },
    );
    post.on("error", reject);
    post.end(body);
  });
}

/**
 * The message of the JSON-RPC error (`-33002`) that the HTTP bridge of
 * `@agentclientprotocol/sdk` 2.12.0 answers Claude Code with, when the client
 * rejected the `mcp/message` request with `-32602` and the message
 * `Invalid params: <reason>`. Claude Code 2.1.330 passes it on as it is: as
 * the `error` of a PostToolUseFailure hook, and as the tool's result, which
 * the adapter reports as the output of the failed tool call.
 */
export const mcpRefusalMessage = (reason: string): string =>
  `The MCP server refused this request before running it. Reason: ${reason}. ` +
  "Changing the tool arguments will not help.";

/**
 * Runs the hooks of `event` for the tool use `use` of a tool of an MCP server,
 * as Claude Code 2.1.330 runs them: the hooks of each matcher without a
 * pattern, or whose pattern matches the tool's whole name, with the input
 * that it sends them. A subagent's tool use also names the subagent
 * (`agentId`) and its type (`agentType`), which is `workflow-subagent` for an
 * agent that a workflow runs. `server` is the name that the tool's server was
 * declared with, when the tool's name has another one for it (`my tools` in
 * `mcp__my_tools__echo`).
 */
export async function runMcpToolHooks(
  hooks: Partial<Record<string, HookCallbackMatcher[]>> | undefined,
  event: "PreToolUse" | "PostToolUse" | "PostToolUseFailure",
  use: {
    id: string;
    tool: string;
    server?: string;
    input?: unknown;
    agentId?: string;
    agentType?: string;
  },
): Promise<void> {
  const server = use.server ?? use.tool.split("__")[1];
  const input = {
    session_id: "claude-session",
    transcript_path: "/claude/projects/workspace/claude-session.jsonl",
    cwd: "/workspace",
    prompt_id: "prompt-1",
    permission_mode: "default",
    ...(use.agentId !== undefined
      ? { agent_id: use.agentId, agent_type: use.agentType ?? "general-purpose" }
      : {}),
    effort: { level: "medium" },
    hook_event_name: event,
    tool_name: use.tool,
    tool_input: use.input ?? {},
    ...(event === "PostToolUse" ? { tool_response: [{ type: "text", text: "pong" }] } : {}),
    tool_use_id: use.id,
    // The message of the JSON-RPC error that the MCP server answered with.
    ...(event === "PostToolUseFailure"
      ? { error: mcpRefusalMessage("the tools server needs a sessionId"), is_interrupt: false }
      : {}),
    ...(event !== "PreToolUse" ? { duration_ms: 3 } : {}),
    mcp_server: { name: server, source: "dynamic" },
  };
  for (const matcher of hooks?.[event] ?? []) {
    if (matcher.matcher !== undefined && !new RegExp(`^(?:${matcher.matcher})$`).test(use.tool)) {
      continue;
    }
    for (const hook of matcher.hooks) {
      await hook(input as never, use.id, { signal: new AbortController().signal });
    }
  }
}
