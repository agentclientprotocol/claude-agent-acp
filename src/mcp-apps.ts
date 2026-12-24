/**
 * MCP Apps (SEP-1865) of a session's MCP servers, for a client that renders the
 * page that a tool declares (see `docs/mcp-apps.md`). Claude Code holds the
 * connection to each server, so the client asks here for what the page needs:
 * which tools have one, the page itself, and the calls that the page makes.
 */
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type { McpServerStatus, Query } from "@anthropic-ai/claude-agent-sdk";

export const MCP_TOOLS_METHOD = "_session/mcp/tools";
export const MCP_READ_RESOURCE_METHOD = "_session/mcp/read_resource";
export const MCP_CALL_TOOL_METHOD = "_session/mcp/call_tool";

/** Under the initialize response's `_meta`: the three methods are served. */
export const MCP_APPS_CAPABILITY = { mcpApps: {} } as const;

export type McpToolsRequest = { sessionId: string };
/** `_meta` holds the tool's MCP Apps members: `ui`, or the older `ui/resourceUri`. */
export type McpToolsResponse = {
  servers: { name: string; tools: { name: string; _meta?: Record<string, unknown> }[] }[];
};
export type McpReadResourceRequest = { sessionId: string; server: string; uri: string };
export type McpCallToolRequest = {
  sessionId: string;
  server: string;
  tool: string;
  arguments?: Record<string, unknown>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parse<T>(...strings: (keyof T & string)[]) {
  return (value: unknown): T => {
    if (!isRecord(value)) throw RequestError.invalidParams(undefined, "params must be an object");
    for (const name of strings)
      if (typeof value[name] !== "string" || !value[name])
        throw RequestError.invalidParams(undefined, `${name} must be a non-empty string`);
    if (value.arguments !== undefined && !isRecord(value.arguments))
      throw RequestError.invalidParams(undefined, "arguments must be an object");
    return value as T;
  };
}
export const parseMcpTools = parse<McpToolsRequest>("sessionId");
export const parseMcpReadResource = parse<McpReadResourceRequest>("sessionId", "server", "uri");
export const parseMcpCallTool = parse<McpCallToolRequest>("sessionId", "server", "tool");

type ToolStatus = NonNullable<McpServerStatus["tools"]>[number] & {
  _meta?: Record<string, unknown>;
};

/** How long the list waits for servers that still connect, as after a resume. */
const CONNECT_WAIT_MS = 5_000;

/**
 * Every tool of each server that has one with a page. A tool without `_meta`
 * is listed too: a page may call it, unless its `ui.visibility` says otherwise.
 */
export async function mcpTools(query: Query): Promise<McpToolsResponse> {
  const until = Date.now() + CONNECT_WAIT_MS;
  let status = await query.mcpServerStatus();
  while (status.some((server) => server.status === "pending") && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    status = await query.mcpServerStatus();
  }
  const servers = status.map(({ name, tools = [] }) => ({
    name,
    tools: (tools as ToolStatus[]).map(({ name: tool, _meta }) =>
      _meta ? { name: tool, _meta } : { name: tool },
    ),
  }));
  return { servers: servers.filter(({ tools }) => tools.some((tool) => tool._meta)) };
}

/** The page: untrusted third-party HTML, which the client renders sandboxed. */
export async function mcpReadResource(query: Query, request: McpReadResourceRequest) {
  if (!request.uri.startsWith("ui://"))
    throw RequestError.invalidParams({ uri: request.uri }, "Only a ui:// resource can be read");
  return failing(() => query.readMcpResource(request.server, request.uri));
}

/** The page's own `tools/call`. Its result goes to the page and not to Claude. */
export async function mcpCallTool(query: Query, request: McpCallToolRequest) {
  const { server, tool, arguments: args = {} } = request;
  const { mcpCall, request: control } = query as unknown as {
    /** Of a background session (see `background-session/query.ts`). */
    mcpCall?(server: string, tool: string, args: object): Promise<Record<string, unknown>>;
    /** The SDK's control request, which has no typed method for `mcp_call`. */
    request(body: object): Promise<{ response: Record<string, unknown> }>;
  };
  return failing(async () => {
    if (mcpCall) return mcpCall(server, tool, args);
    const { response } = await control.call(query, {
      subtype: "mcp_call",
      tool: `mcp__${server.replace(/[^a-zA-Z0-9_-]/g, "_")}__${tool}`,
      arguments: args,
      result_not_for_model: true,
      soft_error_result: true,
    });
    return response;
  });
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
