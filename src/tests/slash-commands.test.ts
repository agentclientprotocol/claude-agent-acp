import type { SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { getAvailableSlashCommands } from "../slash-commands.js";

/** A row of `supportedCommands()` as Claude Code 2.1.337 sends it: `builtin`
 *  on its own commands, absent on a user's, project's, plugin's or MCP server's. */
const row = (name: string, builtin?: true): SlashCommand => ({
  name,
  description: `${name} description`,
  argumentHint: "",
  ...(builtin ? { builtin } : {}),
});

const listed = (commands: SlashCommand[]) =>
  getAvailableSlashCommands(commands).map((command) => command.name);

describe("getAvailableSlashCommands", () => {
  // `mcp` and `plugin` are the adapter's own entries, listed after Claude Code's.
  it.each([
    "clear",
    "agents",
    "__remote-workflow",
    "workflow-launch-exec",
    "heapdump",
    "extra-usage",
    "design-consent",
    "design-revoke",
    "auto-mode-setup",
    "fast",
    "color",
    "doctor",
    "focus",
    "reload-plugins",
  ])("leaves out Claude Code's own /%s", (name) => {
    expect(listed([row(name, true), row("compact", true)])).toEqual(["compact", "mcp", "plugin"]);
  });

  it("lists a user's own command that has the name of a hidden built-in", () => {
    expect(listed([row("clear"), row("fast")])).toEqual(["clear", "fast", "mcp", "plugin"]);
  });
});
