import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "vitest";
import { mcpCallTool, mcpReadResource, mcpTools, parseMcpCallTool } from "../mcp-apps.js";

const PAGE = { ui: { resourceUri: "ui://chart/page.html" } };

function query(parts: object): Query {
  return parts as Query;
}

describe("MCP Apps of a session", () => {
  it("lists the tools of the servers with a page, once they are connected", async () => {
    const pending = [{ name: "charts", status: "pending" }];
    const connected = [
      {
        name: "charts",
        status: "connected",
        tools: [{ name: "draw", description: "Draws", _meta: PAGE }, { name: "points" }],
      },
      { name: "plain", status: "connected", tools: [{ name: "word" }] },
    ];
    const mcpServerStatus = vi.fn().mockResolvedValueOnce(pending).mockResolvedValue(connected);
    expect(await mcpTools(query({ mcpServerStatus }))).toEqual({
      servers: [{ name: "charts", tools: [{ name: "draw", _meta: PAGE }, { name: "points" }] }],
    });
  });

  it("reads only a page, and reports the server's failure", async () => {
    const readMcpResource = vi.fn().mockRejectedValue(new Error("Server not connected"));
    const request = { sessionId: "s", server: "charts" };
    await expect(
      mcpReadResource(query({ readMcpResource }), { ...request, uri: "file:///etc/passwd" }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(readMcpResource).not.toHaveBeenCalled();
    await expect(
      mcpReadResource(query({ readMcpResource }), { ...request, uri: "ui://chart/page.html" }),
    ).rejects.toMatchObject({ code: -32603, message: expect.stringContaining("not connected") });
  });

  it("keeps a page's call and its result from Claude", async () => {
    const response = { content: [], structuredContent: { points: [1] } };
    const request = vi.fn().mockResolvedValue({ response });
    const params = { sessionId: "s", server: "my charts", tool: "draw", arguments: { title: "x" } };
    expect(await mcpCallTool(query({ request }), parseMcpCallTool(params))).toEqual(response);
    expect(request).toHaveBeenCalledWith({
      subtype: "mcp_call",
      tool: "mcp__my_charts__draw",
      arguments: { title: "x" },
      result_not_for_model: true,
      soft_error_result: true,
    });
    expect(() => parseMcpCallTool({ ...params, arguments: [] })).toThrow("arguments");
  });
});
