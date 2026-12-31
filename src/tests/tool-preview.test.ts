import { afterEach, describe, expect, it } from "vitest";
import { previewContent, previewText, toolPreviewLines } from "../tool-calls/preview.js";
import { toolInfoFromToolUse, toolUpdateFromToolResult } from "./tool-render.js";

describe("toolPreviewLines", () => {
  it("reads a non-negative integer", () => {
    expect(toolPreviewLines("0")).toBe(0);
    expect(toolPreviewLines(" 12 ")).toBe(12);
  });

  it("ignores unset and invalid values", () => {
    expect(toolPreviewLines(undefined)).toBeUndefined();
    expect(toolPreviewLines("")).toBeUndefined();
    expect(toolPreviewLines("-1")).toBeUndefined();
    expect(toolPreviewLines("lots")).toBeUndefined();
  });
});

describe("previewText", () => {
  it("returns the text unchanged when no limit is set or it fits", () => {
    expect(previewText("a\nb", undefined)).toBe("a\nb");
    expect(previewText("a\nb", 2)).toBe("a\nb");
  });

  it("cuts plain text and notes the hidden lines", () => {
    expect(previewText("a\nb\nc", 1)).toBe("a\n[2 more lines hidden]");
    expect(previewText("a\nb", 1)).toBe("a\n[1 more line hidden]");
  });

  it("does not count a trailing newline as a line", () => {
    expect(previewText("a\nb\n", 2)).toBe("a\nb\n");
    expect(previewText("a\nb\n", 0)).toBe("[2 lines hidden]");
    expect(previewText("a\r\nb\r\n", 0)).toBe("[2 lines hidden]");
  });

  it("keeps the fence around a cut fenced text", () => {
    expect(previewText("```\na\nb\nc\n```", 2)).toBe("```\na\nb\n[1 more line hidden]\n```");
    expect(previewText("````ts\na\nb\n````", 1)).toBe("````ts\na\n[1 more line hidden]\n````");
  });

  it("drops the fence and shows only a count at 0", () => {
    expect(previewText("```\na\nb\nc\n```", 0)).toBe("[3 lines hidden]");
    expect(previewText("one line", 0)).toBe("[1 line hidden]");
  });
});

describe("previewContent", () => {
  it("cuts text blocks and passes other blocks through", () => {
    const diff = { type: "diff" as const, path: "/a", oldText: "x\ny", newText: "z\nw" };
    const terminal = { type: "terminal" as const, terminalId: "t1" };
    const image = {
      type: "content" as const,
      content: { type: "image" as const, data: "aGk=", mimeType: "image/png" },
    };
    const text = { type: "content" as const, content: { type: "text" as const, text: "a\nb" } };
    expect(previewContent([diff, terminal, image, text], 0)).toEqual([
      diff,
      terminal,
      image,
      { type: "content", content: { type: "text", text: "[2 lines hidden]" } },
    ]);
  });
});

describe("CLAUDE_ACP_TOOL_PREVIEW_LINES in the renderer", () => {
  afterEach(() => {
    delete process.env.CLAUDE_ACP_TOOL_PREVIEW_LINES;
  });

  const mcpUse = { id: "toolu_p1", name: "mcp__server__tool", input: {} };
  const mcpResult = (text: string, isError = false) => ({
    type: "tool_result" as const,
    tool_use_id: "toolu_p1",
    content: text,
    is_error: isError,
  });

  it("cuts the result text of any tool, such as an MCP tool", () => {
    process.env.CLAUDE_ACP_TOOL_PREVIEW_LINES = "1";
    const update = toolUpdateFromToolResult(mcpResult("r1\nr2\nr3"), mcpUse);
    expect(JSON.stringify(update.content)).toContain("[2 more lines hidden]");
    expect(JSON.stringify(update.content)).not.toContain("r3");
  });

  it("keeps error text whole", () => {
    process.env.CLAUDE_ACP_TOOL_PREVIEW_LINES = "0";
    const update = toolUpdateFromToolResult(mcpResult("e1\ne2\ne3", true), mcpUse);
    expect(JSON.stringify(update.content)).toContain("e3");
    expect(JSON.stringify(update.content)).not.toContain("hidden");
  });

  it("cuts Bash output on a client without a terminal, keeping the fence", () => {
    process.env.CLAUDE_ACP_TOOL_PREVIEW_LINES = "1";
    const update = toolUpdateFromToolResult(
      { type: "tool_result", tool_use_id: "toolu_p3", content: "o1\no2\no3\n", is_error: false },
      { id: "toolu_p3", name: "Bash", input: { command: "cat big" } },
    );
    expect(update.content).toEqual([
      {
        type: "content",
        content: { type: "text", text: "```console\no1\n[2 more lines hidden]\n```" },
      },
    ]);
  });

  it("shows only the note for Bash output at 0, without a fence", () => {
    process.env.CLAUDE_ACP_TOOL_PREVIEW_LINES = "0";
    const update = toolUpdateFromToolResult(
      { type: "tool_result", tool_use_id: "toolu_p4", content: "o1\no2\n", is_error: false },
      { id: "toolu_p4", name: "Bash", input: { command: "cat big" } },
    );
    expect(update.content).toEqual([
      { type: "content", content: { type: "text", text: "[2 lines hidden]" } },
    ]);
  });

  it("shows everything when unset", () => {
    const update = toolUpdateFromToolResult(mcpResult("r1\nr2\nr3"), mcpUse);
    expect(JSON.stringify(update.content)).toContain("r3");
  });

  it("cuts the display copy of a tool's input, such as a subagent prompt", () => {
    process.env.CLAUDE_ACP_TOOL_PREVIEW_LINES = "0";
    const info = toolInfoFromToolUse({
      id: "toolu_p2",
      name: "Agent",
      input: { description: "Explore", prompt: "p1\np2\np3\np4" },
    });
    expect(info.title).toBe("Explore");
    expect(info.content).toEqual([
      { type: "content", content: { type: "text", text: "[4 lines hidden]" } },
    ]);
  });
});
