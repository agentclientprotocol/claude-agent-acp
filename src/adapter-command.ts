/**
 * The commands the adapter serves itself instead of passing to Claude Code
 * (`/remote-control` and `/plugin`), and the one it refuses (`/clear`), in one
 * place so that the command list and the dispatch in the v1 and v2 cores apply
 * the same rule.
 */
import {
  type AvailableCommand,
  type PromptRequest,
  RequestError,
} from "@agentclientprotocol/sdk/unstable";
import type { Query, SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import { claudeCliPath, isRemoteSession } from "./claude-cli.js";
import { claudeCodeOffersCommand } from "./claude-code-commands.js";
import type { NewSessionMeta } from "./new-session-meta.js";
import { promptToClaude } from "./prompt-to-claude.js";
import {
  parsePluginCommand,
  pluginCommandMarkdown,
  PLUGIN_AVAILABLE_COMMAND,
  PLUGIN_COMMAND_NAME,
  runPluginCommand,
} from "./plugin-command.js";
import {
  adapterRemoteControlCommand,
  parseRemoteControlCommand,
  REMOTE_CONTROL_COMMAND_NAME,
  type RemoteControlCommand,
  runRemoteControlCommand,
  supportsRemoteControl,
} from "./remote-control.js";

type PromptContent = PromptRequest["prompt"];

export interface AdapterCommand {
  readonly name: typeof REMOTE_CONTROL_COMMAND_NAME | typeof PLUGIN_COMMAND_NAME;
  /** The `RequestError` text while Claude is working. */
  readonly busyMessage: string;
  /** The `RequestError` text while another adapter command runs. */
  readonly inFlightMessage: string;
  /** What `/remote-control` was asked to do. A core records it before the
   *  command runs, so that a restart of the query keeps what the user chose
   *  (see `RemoteControlAtStartup.commandRan`). */
  readonly remoteControl?: RemoteControlCommand;
  /** Returns the reply text. A failure is in the text: this never throws. */
  run(signal: AbortSignal): Promise<string>;
}

export interface AdapterCommandContext {
  cwd: string;
  env: Record<string, string | undefined>;
  /** The session runs Claude Code remotely (`sdk-url`). */
  remoteSession: boolean;
  query: () => Query | undefined;
  logError: (message: string) => void;
}

/** The session's client options (`_meta.claudeCode.options`) that decide where
 *  an adapter command runs: the CLI's `env`, and whether Claude Code is remote. */
export function sessionAdapterOptions(creationParams: { _meta?: unknown } | undefined): {
  env: Record<string, string | undefined>;
  remoteSession: boolean;
} {
  const options = (creationParams?._meta as NewSessionMeta | undefined)?.claudeCode?.options;
  return {
    env: { ...process.env, ...options?.env },
    remoteSession: isRemoteSession(options?.extraArgs),
  };
}

const REMOTE_CONTROL_ENTRY: AvailableCommand = {
  name: REMOTE_CONTROL_COMMAND_NAME,
  description:
    "Continue this session from claude.ai/code or the Claude mobile app; `off` disconnects",
  input: { hint: "[session name | off]" },
};

/** A cheap synchronous check for the cores, before any await: the prompt has
 *  the form of an adapter command. Whether the adapter serves it is
 *  {@link adapterCommand}'s decision. */
export function mayBeAdapterCommand(prompt: PromptContent): boolean {
  return (
    parseRemoteControlCommand(prompt) !== null ||
    parsePluginCommand(prompt) !== null ||
    typedClearCommand(prompt) !== undefined
  );
}

/** The adapter command of `prompt` that the adapter runs, or `null` for a
 *  prompt that goes to Claude Code. Throws for a `/clear` that would run
 *  Claude Code's own command (see {@link typedClearCommand}). */
export async function adapterCommand(
  prompt: PromptContent,
  query: Query,
  terminalCommands: readonly string[] | undefined,
  context: AdapterCommandContext,
): Promise<AdapterCommand | null> {
  const clear = typedClearCommand(prompt);
  // The user's own command of that name runs instead of Claude Code's.
  if (clear && !claudeCodeOffersCommand(await query.supportedCommands(), terminalCommands, clear)) {
    throw RequestError.invalidRequest(
      undefined,
      `/${clear} would start a new conversation that this session can't follow. Start a new session to clear the context.`,
    );
  }

  const remoteControl = await adapterRemoteControlCommand(prompt, query, terminalCommands);
  if (remoteControl) {
    return {
      name: REMOTE_CONTROL_COMMAND_NAME,
      busyMessage:
        "Remote Control can't be changed while Claude is working. Try again when the turn ends.",
      inFlightMessage: "Remote Control is already being changed. Try again in a moment.",
      remoteControl: remoteControl.command,
      run: () =>
        runRemoteControlCommand(remoteControl.query, remoteControl.command, context.logError),
    };
  }

  const command = parsePluginCommand(prompt);
  // A session with `sdk-url` runs Claude Code on another machine; the CLI that
  // the adapter would start here changes the plugins of this machine instead.
  if (!command || context.remoteSession) return null;
  const typed = typedCommandName(prompt);
  if (claudeCodeOffersCommand(await query.supportedCommands(), terminalCommands, typed)) {
    return null;
  }
  return {
    name: PLUGIN_COMMAND_NAME,
    busyMessage: "/plugin can't run while Claude is working. Try again when the turn ends.",
    inFlightMessage: "Another command is still running. Try again in a moment.",
    run: async (signal) =>
      pluginCommandMarkdown(
        await runPluginCommand(command, {
          cliPath: claudeCliPath,
          cwd: context.cwd,
          env: context.env,
          signal,
          query: context.query,
          logError: context.logError,
        }),
      ),
  };
}

/**
 * The name typed for Claude Code's `/clear` or one of its aliases (2.1.341
 * lists `reset` and `new`), or `undefined`. `/clear` mounts a new Claude Code
 * conversation, but the ACP session ID still names the old one, so a
 * `session/load` after a restart resumes the conversation from before the
 * clear (#906).
 *
 * Claude Code runs a message as a command when its last block is text that
 * starts with `/name`: not after leading whitespace, and case-sensitively.
 * So this reads the message that the prompt becomes, which ends with the
 * text of any embedded resource.
 */
function typedClearCommand(prompt: PromptContent): string | undefined {
  const { content } = promptToClaude({ sessionId: "", prompt }).message;
  const last = Array.isArray(content) ? content.at(-1) : undefined;
  return last?.type === "text" ? /^\/(clear|reset|new)(?!\S)/.exec(last.text)?.[1] : undefined;
}

/** The name the user typed: `plugin`, `plugins` or `marketplace`. */
function typedCommandName(prompt: PromptContent): string {
  const text = prompt[0]?.type === "text" ? prompt[0].text : "";
  return /^\/([^\s]+)/.exec(text.trim())?.[1] ?? PLUGIN_COMMAND_NAME;
}

/** The entries of `available_commands_update` that the adapter serves,
 *  without those that Claude Code offers under the same name. */
export function adapterAvailableCommands(
  commands: readonly SlashCommand[],
  terminalCommands: readonly string[] | undefined,
  query: Query | undefined,
  { remoteSession }: { remoteSession: boolean },
): AvailableCommand[] {
  const entries: AvailableCommand[] = [];
  if (query && supportsRemoteControl(query)) entries.push(REMOTE_CONTROL_ENTRY);
  if (!remoteSession) entries.push(PLUGIN_AVAILABLE_COMMAND);
  return entries.filter(
    (entry) => !claudeCodeOffersCommand(commands, terminalCommands, entry.name),
  );
}
