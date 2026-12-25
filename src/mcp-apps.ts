/**
 * MCP Apps (SEP-1865) of a session's MCP servers, for a client that renders the
 * page that a tool declares (see `docs/mcp-apps.md`). Claude Code holds the
 * connection to each server, so the client asks here for what the page needs:
 * the page itself, the calls that the page makes, and which tools it may call.
 */
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type { McpServerStatus, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { PageCheck } from "./background-session/query.js";
import type { Logger } from "./logger.js";
import { unregisterHookCallback } from "./tools.js";
import { raceTimeoutAndAbort } from "./utils.js";

const MCP_RESOURCES_READ_METHOD = "_session/mcp/resources/read";
const MCP_TOOLS_CALL_METHOD = "_session/mcp/tools/call";
const MCP_TOOLS_LIST_METHOD = "_session/mcp/tools/list";

/** Under the `_meta` of the agent's capabilities: the methods that it serves. */
export const MCP_APPS_CAPABILITY = {
  mcpApps: {
    version: 1,
    resourcesRead: MCP_RESOURCES_READ_METHOD,
    toolsCall: MCP_TOOLS_CALL_METHOD,
    toolsList: MCP_TOOLS_LIST_METHOD,
  },
} as const;

export type McpToolsListRequest = { sessionId: string; server: string };
export type McpResourcesReadRequest = { sessionId: string; server: string; uri: string };
export type McpToolsCallRequest = {
  sessionId: string;
  server: string;
  name: string;
  arguments?: Record<string, unknown>;
  /** Decide the call as Claude's own call to the tool is decided. */
  checkPermissions?: boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether the client takes `_meta.mcpApp` on a tool call. */
export function clientTakesMcpApps(
  capabilities: { _meta?: Record<string, unknown> | null } | null | undefined,
): boolean {
  const declared = capabilities?._meta?.mcpApps;
  return isRecord(declared) && typeof declared.version === "number" && declared.version >= 1;
}

function parse<T>(...strings: (keyof T & string)[]) {
  return (value: unknown): T => {
    if (!isRecord(value)) throw RequestError.invalidParams(undefined, "params must be an object");
    for (const name of strings)
      if (typeof value[name] !== "string" || !value[name])
        throw RequestError.invalidParams(undefined, `${name} must be a non-empty string`);
    if (value.arguments !== undefined && !isRecord(value.arguments))
      throw RequestError.invalidParams(undefined, "arguments must be an object");
    if (value.checkPermissions !== undefined && typeof value.checkPermissions !== "boolean")
      throw RequestError.invalidParams(undefined, "checkPermissions must be a boolean");
    return value as T;
  };
}
const parseMcpToolsList = parse<McpToolsListRequest>("sessionId", "server");
const parseMcpResourcesRead = parse<McpResourcesReadRequest>("sessionId", "server", "uri");
export const parseMcpToolsCall = parse<McpToolsCallRequest>("sessionId", "server", "name");

/** Claude Code's name for a server's tool, `mcp__<server>__<tool>`. */
const inToolName = (server: string) => server.replace(/[^a-zA-Z0-9_-]/g, "_");
const claudeToolName = (server: string, tool: string) => `mcp__${inToolName(server)}__${tool}`;

/**
 * The server with this name, or with this name in its tools' names: a client
 * can know a server from a tool call before `_meta.mcpApp` names it.
 */
async function serverNamed(query: Query, name: string) {
  const servers = await query.mcpServerStatus();
  const alike = servers.filter((server) => inToolName(server.name) === name);
  return servers.find((s) => s.name === name) ?? (alike.length === 1 ? alike[0] : undefined);
}

/** How long to wait for the server's connection, as after a resume, or for its status. */
const STATUS_WAIT_MS = 5_000;

/** What a tool declares of its page, also by the older `ui/resourceUri` alone. */
function uiOf(meta: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (isRecord(meta?.ui)) return meta.ui;
  const resourceUri = meta?.["ui/resourceUri"];
  return resourceUri === undefined ? undefined : { resourceUri };
}

async function toolsOf(query: Query, server: string) {
  const until = Date.now() + STATUS_WAIT_MS;
  let found = await serverNamed(query, server);
  while (found?.status === "pending" && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    found = await serverNamed(query, server);
  }
  if (found?.status !== "connected")
    throw RequestError.invalidParams({ server }, `No connected MCP server named ${server}`);
  return found.tools ?? [];
}

/** The tools of one server, with what the client needs to decide on a page's call. */
export async function mcpToolsList(query: Query, { server }: McpToolsListRequest) {
  const tools = (await toolsOf(query, server)).map(({ name, description, annotations, _meta }) => ({
    name,
    description,
    annotations: {
      readOnlyHint: annotations?.readOnly,
      destructiveHint: annotations?.destructive,
      openWorldHint: annotations?.openWorld,
    },
    ui: uiOf(_meta),
  }));
  return { tools };
}

/** The page: untrusted third-party HTML, which the client renders sandboxed. */
export async function mcpResourcesRead(query: Query, { server, uri }: McpResourcesReadRequest) {
  if (!uri.startsWith("ui://"))
    throw RequestError.invalidParams({ uri }, "Only a ui:// resource can be read");
  return failing(async () =>
    query.readMcpResource((await serverNamed(query, server))?.name ?? server, uri),
  );
}

/**
 * Matches every tool but the MCP ones, for the adapter's own PostToolUse hooks:
 * Claude Code takes `structuredContent`, `_meta` and `isError` from the result
 * of a checked call when such a hook runs for its tool, even one that changes
 * nothing.
 */
export const NOT_MCP_TOOLS = "^(?!mcp__).*$";

/** The page's own `tools/call`. Its result goes to the page and not to Claude. */
export async function mcpToolsCall(query: Query, request: McpToolsCallRequest) {
  const { server, name, arguments: args = {}, checkPermissions = false } = request;
  const { mcpCall, request: control } = query as unknown as {
    /** Of a background session (see `background-session/query.ts`). */
    mcpCall?(
      server: string,
      tool: string,
      args: object,
      check?: PageCheck,
    ): Promise<Record<string, unknown>>;
    /** The SDK's control request, which has no typed method for `mcp_call`. */
    request(body: object): Promise<{ response: Record<string, unknown> }>;
  };
  // Claude Code ignores a member that it does not know, and would run the tool unchecked.
  const { capabilities } = (await failing(() => query.initializationResult())) as {
    capabilities?: string[];
  };
  const needed = [
    "mcp_call_result_not_for_model_v1",
    ...(checkPermissions ? ["mcp_call_check_permissions_v1"] : []),
  ];
  if (!needed.every((name) => capabilities?.includes(name)))
    throw RequestError.invalidRequest(
      undefined,
      `This Claude Code cannot ${checkPermissions ? "check" : "make"} a page's tool call. Update it.`,
    );
  return failing(async () => {
    const tool = claudeToolName(server, name);
    if (mcpCall) {
      const pagesOnly = async () => {
        const found = (await toolsOf(query, server)).find((t) => t.name === name);
        const visibility = uiOf(found?._meta)?.visibility;
        return Array.isArray(visibility) && !visibility.includes("model");
      };
      const check = checkPermissions ? { tool, pagesOnly: await pagesOnly() } : undefined;
      const result = await mcpCall(server, name, args, check);
      return { ...result, content: mcpContent(result.content) };
    }
    const { response } = await control.call(query, {
      subtype: "mcp_call",
      tool,
      arguments: args,
      result_not_for_model: true,
      soft_error_result: true,
      ...(checkPermissions ? { check_permissions: true } : {}),
    });
    return response;
  });
}

type RequestApp = {
  onRequest<Request, Response>(
    method: string,
    params: { parse(value: unknown): Request },
    handler: (ctx: { params: Request }) => Promise<Response>,
  ): unknown;
};

/** Serves the three methods on `app`, for the sessions that `queryOf` finds. */
export function onMcpAppsRequests<App extends RequestApp>(
  app: App,
  queryOf: (sessionId: string) => Query,
): App {
  const serve = <Request extends { sessionId: string }, Response>(
    method: string,
    parse: (value: unknown) => Request,
    run: (query: Query, request: Request) => Promise<Response>,
  ) =>
    app.onRequest(method, { parse }, async ({ params }) => run(queryOf(params.sessionId), params));
  serve(MCP_TOOLS_LIST_METHOD, parseMcpToolsList, mcpToolsList);
  serve(MCP_RESOURCES_READ_METHOD, parseMcpResourcesRead, mcpResourcesRead);
  serve(MCP_TOOLS_CALL_METHOD, parseMcpToolsCall, mcpToolsCall);
  return app;
}

async function failing<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw RequestError.internalError(
      undefined,
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** A longer result, as JSON, is left out: the client can have a limit on a frame. */
const MAX_TOOL_RESULT_CHARS = 1_000_000;

type McpAppUpdate = {
  sessionUpdate: "tool_call_update";
  toolCallId: string;
  _meta: Record<string, unknown>;
};

/**
 * Finds the pages of the tools whose results `message` holds, as updates that
 * go out after the results. Call it before the results go out, because they
 * drop their `toolUses`. Undefined when the message has no MCP result of the
 * main agent. A failed status read is logged, and gives no update.
 */
export function mcpAppUpdates(
  query: Query,
  message: SDKUserMessage,
  toolUses: Readonly<Record<string, { name: string }>>,
  logger: Logger,
): Promise<McpAppUpdate[]> | undefined {
  const { content } = message.message;
  if (!Array.isArray(content)) return undefined;
  const results = content.flatMap((block) => {
    const toolName = block.type === "tool_result" ? toolUses[block.tool_use_id]?.name : undefined;
    return block.type === "tool_result" && toolName?.startsWith("mcp__")
      ? [{ block, toolName }]
      : [];
  });
  // No PostToolUse hook comes for them (see `NOT_MCP_TOOLS`).
  for (const { block } of results) unregisterHookCallback(block.tool_use_id);
  if (!results.length || message.parent_tool_use_id !== null) return undefined;
  const updatesOf = (servers: McpServerStatus[]) =>
    results.flatMap(({ block, toolName }): McpAppUpdate[] => {
      const app = appOf(servers, toolName);
      if (!app) return [];
      // `tool_use_result` describes the one result of its message.
      const structured = results.length === content.length ? message.tool_use_result : undefined;
      const toolResult = callToolResult(block, structured);
      const fits = JSON.stringify(toolResult).length <= MAX_TOOL_RESULT_CHARS;
      const mcpApp = { version: 1, ...app, ...(fits ? { toolResult } : {}) };
      return [
        { sessionUpdate: "tool_call_update", toolCallId: block.tool_use_id, _meta: { mcpApp } },
      ];
    });
  const never = new AbortController().signal;
  return raceTimeoutAndAbort(query.mcpServerStatus(), STATUS_WAIT_MS, never).then(
    (status) => {
      if (status.type === "done") return updatesOf(status.value);
      logger.error("The MCP server status did not come: a tool's page is not reported");
      return [];
    },
    (error) => {
      logger.error("The MCP server status failed: a tool's page is not reported", error);
      return [];
    },
  );
}

/** The page of a tool. None when two servers make the same name, as `a` and `a__b` can. */
function appOf(servers: McpServerStatus[], toolName: string) {
  const [match, other] = servers.flatMap(({ name: server, tools = [] }) =>
    tools
      .filter(({ name }) => claudeToolName(server, name) === toolName)
      .map(({ name: tool, _meta }) => ({ server, tool, _meta })),
  );
  if (!match || other) return undefined;
  const { server, tool, _meta } = match;
  const resourceUri = uiOf(_meta)?.resourceUri;
  return typeof resourceUri === "string" ? { server, tool, resourceUri } : undefined;
}

/** Content blocks as MCP has them: Claude Code gives an image as the Anthropic API has it. */
const mcpContent = (content: unknown) =>
  (content as Record<string, unknown>[]).map((item) =>
    item.type === "image" && isRecord(item.source)
      ? { type: "image", data: item.source.data, mimeType: item.source.media_type }
      : item,
  );

type ResultBlock = { content?: unknown; is_error?: boolean };

/** The MCP result that Claude Code turned into `block` and the message's `tool_use_result`. */
function callToolResult({ content: shown, is_error }: ResultBlock, structured: unknown) {
  const { structuredContent, _meta } = isRecord(structured) ? structured : {};
  const content = typeof shown === "string" ? [{ type: "text", text: shown }] : (shown ?? []);
  return {
    content: mcpContent(content),
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    ...(isRecord(_meta) ? { _meta } : {}),
    ...(is_error ? { isError: true } : {}),
  };
}
