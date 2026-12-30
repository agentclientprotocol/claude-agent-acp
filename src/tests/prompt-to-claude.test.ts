import { describe, expect, it } from "vitest";
import { promptToClaude } from "../prompt-to-claude.js";

describe("promptToClaude audience filtering", () => {
  it("excludes user-only annotated content blocks across all block types", () => {
    const userOnly = { audience: ["user" as const] };
    const message = promptToClaude({
      sessionId: "sess-1",
      prompt: [
        { type: "text", text: "Visible default" },
        { type: "text", text: "Private user note", annotations: userOnly },
        {
          type: "image",
          data: "AAAA",
          mimeType: "image/png",
          annotations: userOnly,
        },
        {
          type: "resource_link",
          name: "secret.txt",
          uri: "file:///private/secret.txt",
          annotations: userOnly,
        },
        {
          type: "resource",
          resource: {
            uri: "file:///private/secret.env",
            text: "TOKEN=secret",
          },
          annotations: userOnly,
        },
        {
          type: "text",
          text: "Assistant only",
          annotations: { audience: ["assistant"] },
        },
        {
          type: "text",
          text: "Shared block",
          annotations: { audience: ["user", "assistant"] },
        },
        {
          type: "text",
          text: "Empty audience defaults to visible",
          annotations: { audience: [] },
        },
      ],
    });

    expect(message.message.content).toEqual([
      { type: "text", text: "Visible default" },
      { type: "text", text: "Assistant only" },
      { type: "text", text: "Shared block" },
      { type: "text", text: "Empty audience defaults to visible" },
    ]);
  });

  it("ignores leading user-only text when detecting /mcp slash commands", () => {
    const message = promptToClaude({
      sessionId: "sess-1",
      prompt: [
        {
          type: "text",
          text: "UI banner",
          annotations: { audience: ["user"] },
        },
        {
          type: "text",
          text: "/mcp:myserver:run arg1",
        },
      ],
    });

    expect(message.message.content).toEqual([{ type: "text", text: "/myserver:run (MCP) arg1" }]);
  });
});
