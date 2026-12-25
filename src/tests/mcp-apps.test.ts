import type { Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  mcpAppUpdates,
  mcpResourcesRead,
  mcpToolsCall,
  mcpToolsList,
  parseMcpToolsCall,
} from "../mcp-apps.js";

const PAGE = { ui: { resourceUri: "ui://chart/page.html", visibility: ["app"] } };
const CHARTS = { name: "my charts", status: "connected", tools: [{ name: "draw", _meta: PAGE }] };
const logger = { log: vi.fn(), error: vi.fn() };

function query(parts: object): Query {
  return parts as Query;
}

describe("requests of a page", () => {
  it("lists a server's tools under their MCP names, once it is connected", async () => {
    const draw = { name: "draw", annotations: { readOnly: true }, _meta: PAGE };
    const mcpServerStatus = vi
      .fn()
      .mockResolvedValueOnce([{ name: "my charts", status: "pending" }])
      .mockResolvedValue([{ name: "my charts", status: "connected", tools: [draw] }]);
    // The server's name as its tools' names have it.
    const charts = { sessionId: "s", server: "my_charts" };
    expect(await mcpToolsList(query({ mcpServerStatus }), charts)).toEqual({
      tools: [{ name: "draw", annotations: { readOnlyHint: true }, ui: PAGE.ui }],
    });
    await expect(
      mcpToolsList(query({ mcpServerStatus }), { ...charts, server: "other" }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it("reads only a page, and reports the server's failure", async () => {
    const readMcpResource = vi.fn().mockRejectedValue(new Error("Server not connected"));
    const source = query({ readMcpResource, mcpServerStatus: async () => [CHARTS] });
    const request = { sessionId: "s", server: "my_charts" };
    await expect(
      mcpResourcesRead(source, { ...request, uri: "file:///etc/passwd" }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(readMcpResource).not.toHaveBeenCalled();
    await expect(
      mcpResourcesRead(source, { ...request, uri: "ui://chart/page.html" }),
    ).rejects.toMatchObject({ code: -32603, message: expect.stringContaining("not connected") });
    expect(readMcpResource).toHaveBeenCalledWith("my charts", "ui://chart/page.html");
  });

  it("keeps a page's call from Claude, and checks its permission only where it can", async () => {
    const response = { content: [], structuredContent: { points: [1] } };
    const request = vi.fn().mockResolvedValue({ response });
    const capable = (...capabilities: string[]) =>
      query({ request, initializationResult: async () => ({ capabilities }) });
    const call = parseMcpToolsCall({
      sessionId: "s",
      server: "my charts",
      name: "draw",
      arguments: { title: "x" },
      checkPermissions: true,
    });
    await expect(
      mcpToolsCall(capable("mcp_call_result_not_for_model_v1"), call),
    ).rejects.toMatchObject({ code: -32600 });
    expect(request).not.toHaveBeenCalled();

    const current = capable("mcp_call_result_not_for_model_v1", "mcp_call_check_permissions_v1");
    expect(await mcpToolsCall(current, call)).toEqual(response);
    expect(request).toHaveBeenCalledWith({
      subtype: "mcp_call",
      tool: "mcp__my_charts__draw",
      arguments: { title: "x" },
      result_not_for_model: true,
      soft_error_result: true,
      check_permissions: true,
    });
    expect(() => parseMcpToolsCall({ ...call, checkPermissions: "no" })).toThrow("checkPerm");
  });

  it("goes through the mod of a background session, with an image as MCP has it", async () => {
    const source = { type: "base64", media_type: "image/png", data: "AA" };
    const mcpCall = vi.fn().mockResolvedValue({ content: [{ type: "image", source }] });
    const capabilities = ["mcp_call_result_not_for_model_v1", "mcp_call_check_permissions_v1"];
    const tools = [{ name: "draw" }, { name: "redraw", _meta: { ui: { visibility: ["app"] } } }];
    const session = query({
      mcpCall,
      initializationResult: async () => ({ capabilities }),
      mcpServerStatus: async () => [{ name: "my charts", status: "connected", tools }],
    });
    const call = { sessionId: "s", server: "my charts", name: "draw", checkPermissions: true };
    expect(await mcpToolsCall(session, call)).toEqual({
      content: [{ type: "image", data: "AA", mimeType: "image/png" }],
    });
    const check = { tool: "mcp__my_charts__draw", pagesOnly: false };
    expect(mcpCall).toHaveBeenCalledWith("my charts", "draw", {}, check);
    await mcpToolsCall(session, { ...call, name: "redraw" });
    const pageCheck = { tool: "mcp__my_charts__redraw", pagesOnly: true };
    expect(mcpCall).toHaveBeenLastCalledWith("my charts", "redraw", {}, pageCheck);
  });
});

describe("the page of a tool call", () => {
  // The shapes that Claude Code 2.1.340 gives for an MCP result.
  const result = (block: object, tool_use_result: unknown, parent: string | null = null) =>
    ({
      type: "user",
      parent_tool_use_id: parent,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", ...block }] },
      tool_use_result,
    }) as unknown as SDKUserMessage;
  const updates = (message: SDKUserMessage, servers: object[] | Promise<never> = [CHARTS]) =>
    mcpAppUpdates(
      query({ mcpServerStatus: async () => servers }),
      message,
      { t: { name: "mcp__my_charts__draw" } },
      logger,
    );
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AA" } };

  const text = (value: string) => [{ type: "text", text: value }];
  const structured = { structuredContent: { n: 3 }, _meta: { k: "v" } };

  it.each([
    [{ content: "3" }, { content: "3", ...structured }, { content: text("3"), ...structured }],
    [
      { content: [image] },
      [image],
      { content: [{ type: "image", data: "AA", mimeType: "image/png" }] },
    ],
    [{ content: "boom", is_error: true }, "Error: boom", { content: text("boom"), isError: true }],
    [{ content: "x".repeat(1_000_001) }, undefined, undefined],
  ])("carries the result as MCP has it, unless it is too long", async (block, output, expected) => {
    const [update] = (await updates(result(block, output)))!;
    expect(update).toMatchObject({ sessionUpdate: "tool_call_update", toolCallId: "t" });
    expect(update._meta.mcpApp).toEqual({
      version: 1,
      server: "my charts",
      tool: "draw",
      resourceUri: "ui://chart/page.html",
      toolResult: expected,
    });
  });

  it("is not given for a subagent, an unclear name, or a failed status", async () => {
    expect(updates(result({ content: "" }, "", "parent"))).toBeUndefined();
    expect(
      await updates(result({ content: "" }, ""), [CHARTS, { ...CHARTS, name: "my_charts" }]),
    ).toEqual([]);
    expect(await updates(result({ content: "" }, ""), Promise.reject(new Error("closed")))).toEqual(
      [],
    );
  });
});
