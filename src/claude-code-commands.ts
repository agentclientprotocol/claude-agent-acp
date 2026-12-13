/**
 * Which of Claude Code's slash commands an ACP client is offered. The command
 * list (`getAvailableSlashCommands`) and the dispatch of the adapter's own
 * commands (`adapterCommand`) apply the same rule, so the adapter stands in for
 * a command exactly when the client sees the adapter's entry.
 */
import type { SlashCommand } from "@anthropic-ai/claude-agent-sdk";

/**
 * Claude Code's own commands (rows marked `builtin`) that the list leaves out.
 * A command of the same name from the user, a project, a plugin or an MCP
 * server is still listed, and a typed `/name` still goes to Claude Code.
 * Claude Code marks its rows `builtin` since 2.1.277: with an older CLI in
 * `CLAUDE_CODE_EXECUTABLE`, these stay listed.
 */
const HIDDEN_BUILT_IN_COMMANDS: ReadonlySet<string> = new Set([
  // Starts a new Claude Code session ("the old one stays in /resume"), so the
  // ACP session ID no longer names the conversation (#705, #906). A client
  // opens a new session instead; `adapterCommand` refuses a typed `/clear`.
  "clear",
  // Hidden from Claude Code's own menu, but `supportedCommands()` returns them:
  // the removed `/agents` wizard, two workflow handoffs of server-launched
  // sessions, a heap dump to the Desktop, the old name of `/usage-credits` and
  // two actions that `/design` also offers.
  "agents",
  "__remote-workflow",
  "workflow-launch-exec",
  "heapdump",
  "extra-usage",
  "design-consent",
  "design-revoke",
  // The interface of a host app's setup wizard. Without the wizard's flags it
  // answers with a JSON usage error.
  "auto-mode-setup",
  // A new session answers "Fast mode is not available in the Agent SDK". The
  // session's `fast` config option turns fast mode on.
  "fast",
  // The commands that Claude Code names in `terminal_slash_commands` (see
  // `offeredToClient`). That list comes only with the first turn's
  // `system`/init frame, so without these the list sent on `session/new`
  // would still have them.
  "color",
  "doctor",
  "focus",
  "reload-plugins",
]);

/** Whether the client is offered Claude Code's command `command`. Not one of
 *  {@link HIDDEN_BUILT_IN_COMMANDS}, and not a command whose UI is Claude
 *  Code's own terminal: `terminalCommands` holds the raw names that
 *  `system`/init tagged that way. */
export function offeredToClient(
  command: SlashCommand,
  terminalCommands: readonly string[] | undefined,
): boolean {
  return (
    !terminalCommands?.includes(command.name) &&
    !(command.builtin && HIDDEN_BUILT_IN_COMMANDS.has(command.name))
  );
}

/** Whether Claude Code offers the client a slash command named `name`. The
 *  adapter serves its own command of that name only when this is false, so it
 *  never shadows a command the client sees: the user's own, or one of Claude
 *  Code's. */
export function claudeCodeOffersCommand(
  commands: readonly SlashCommand[],
  terminalCommands: readonly string[] | undefined,
  name: string,
): boolean {
  return commands.some(
    (command) => command.name === name && offeredToClient(command, terminalCommands),
  );
}
