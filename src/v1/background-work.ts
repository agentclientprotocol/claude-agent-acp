/**
 * The display terminals of a session's commands, for a client that renders
 * terminals from the terminal extension and is not AIR (AIR shows a command
 * through its async tasks):
 *
 * - A command that went to the background, or that a Monitor watches: its
 *   terminal runs from its tool result until its task ends, and gets the
 *   command's output then.
 * - A command that runs in the foreground: its terminal gets the command's
 *   output with its tool result.
 *
 * A client that appends chunks (`terminal_output_delta`) also gets the output
 * of both as the command runs.
 */
import type { AcpSessionNotification } from "../acp-subagents.js";
import {
  type BackgroundOutput,
  foregroundCommandToolCall,
  isCommandTool,
  readEndedBackgroundOutput,
  supportsTaskOutput,
  TaskOutputPoll,
} from "../background-output.js";
import type { Logger } from "../logger.js";
import { type StreamedTerminals, streamedTerminals } from "../tool-calls/background.js";
import type { ClientCapabilities } from "../tool-calls/client-capabilities.js";

/** The display terminal of a command. */
export interface BackgroundTerminal {
  /** The command's tool call, whose id names the terminal. */
  toolCallId: string;
  /** The subagent tool call that ran the command, if any. */
  parentToolUseId?: string;
}

/** The terminal of a command that went to the background. */
interface RunningTerminal extends BackgroundTerminal {
  /** The file that Claude Code writes the command's output to. A Monitor's result names none. */
  outputFilePath?: string;
  /** The text of the tool result, which the terminal of a Bash command shows until output replaces it. */
  resultText?: string;
  /** Whether the client replaces the terminal's output on `terminal_output`. */
  replacesOutput?: boolean;
}

/** The session's part of what {@link SessionBackgroundWork} reads. */
export interface CommandOwner {
  /** The session's query, which reads a task's output when it has `getTaskOutput`. */
  query: object;
  liveBackgroundTasks: ReadonlyMap<string, { parentToolUseId?: string }>;
  toolUseCache: Record<string, { name: string } | undefined>;
  emittedToolCalls: ReadonlySet<string>;
}

/** How {@link SessionBackgroundWork} sends the output of a running command. */
interface LiveOutput {
  owner: CommandOwner;
  capabilities: ClientCapabilities;
  /** Sends an update of the terminal's tool call, routed as the call's other updates. */
  send: Send;
  logger: Logger;
}

/** The terminals of the commands that one root session, and its subagents, run. */
export class SessionBackgroundWork {
  /** The terminals of the commands that went to the background, by task id. */
  private readonly terminals = new Map<string, RunningTerminal>();
  /**
   * The output polls of the running commands, by tool call id, each with its
   * task. The poll of a command in the foreground stays here after its task
   * ended, stopped, until the command's tool result asks whether its terminal
   * got output.
   */
  private readonly polls = new Map<string, { taskId: string; poll: TaskOutputPoll }>();

  constructor(private readonly sessionId: string) {}

  /**
   * Keeps the display terminal of the command `taskId` running after its tool
   * result, until its task ends. The first output replaces the result's text.
   * That text goes out right after this call, well before the first read.
   */
  terminalStarted(taskId: string, terminal: RunningTerminal, live: LiveOutput): void {
    this.terminals.set(taskId, terminal);
    this.follow(taskId, terminal, live, true);
  }

  /** Whether the command of the call `toolCallId` runs in the background. */
  runs(toolCallId: string): boolean {
    return [...this.terminals.values()].some((terminal) => terminal.toolCallId === toolCallId);
  }

  /** The history was replayed, without the output so far of the commands that run: it goes out again. */
  replayed(): void {
    for (const { poll } of this.polls.values()) poll.restart();
  }

  /**
   * Reads the output of the command `taskId` into its terminal as it runs (see
   * {@link TaskOutputPoll}), until its task ends ({@link taskEnded}).
   *
   * Only for a client that appends chunks (`terminal_output_delta`) and is not
   * AIR. Every other client gets the output once the command ended. A query
   * without `getTaskOutput` reads none. A chunk that cannot be sent is logged:
   * the whole output follows at the end.
   */
  private follow(
    taskId: string,
    terminal: BackgroundTerminal,
    { owner: { query }, capabilities, send, logger }: LiveOutput,
    replaces = false,
  ): void {
    if (!capabilities.terminalOutputDelta || capabilities.air.client) return;
    if (!supportsTaskOutput(query)) return;
    const poll = new TaskOutputPoll(
      () => query.getTaskOutput(taskId),
      (output) =>
        send(terminalOutputUpdate(this.sessionId, terminal, output)).catch((error) => {
          logger.error("Failed to send command output:", error);
        }),
      replaces,
    );
    this.polls.set(terminal.toolCallId, { taskId, poll });
  }

  /**
   * The task `started` began. When it runs a command in the foreground whose
   * terminal the client shows (see {@link foregroundBashTerminal}), follows
   * the command's output (see {@link follow}) until its tool result
   * ({@link finishForeground}) or the end of its task.
   */
  followForeground(
    started: { task_id: string } & Parameters<typeof foregroundBashTerminal>[1],
    live: LiveOutput,
  ): void {
    const terminal = foregroundBashTerminal(live.owner, started);
    if (terminal && !this.polls.has(terminal.toolCallId)) {
      this.follow(started.task_id, terminal, live);
    }
  }

  /**
   * The tool results in `content` came: stops reading the output of each
   * foreground command among them. Returns how the result of each command
   * whose terminal got output as it ran reaches that terminal (see
   * `streamedTerminals`, for `withStreamedTerminal`): `backgrounded` is the
   * command that went to the background, and `toolResultMeta` the
   * `tool_result_meta` of the results' message.
   */
  async finishForeground(
    content: unknown,
    { backgrounded, toolResultMeta }: { backgrounded?: string; toolResultMeta?: unknown } = {},
  ): Promise<StreamedTerminals> {
    const shown: string[] = [];
    for (const block of Array.isArray(content) ? content : []) {
      const toolCallId: unknown = block?.type === "tool_result" ? block.tool_use_id : undefined;
      const followed = typeof toolCallId === "string" ? this.polls.get(toolCallId) : undefined;
      if (!followed || typeof toolCallId !== "string") continue;
      this.polls.delete(toolCallId);
      if (await followed.poll.finish()) shown.push(toolCallId);
    }
    return streamedTerminals(shown, backgrounded, toolResultMeta);
  }

  /** Stops every output poll: the session's query closed. */
  queryClosed(): void {
    for (const { poll } of this.polls.values()) poll.stop();
    this.polls.clear();
  }

  /**
   * The task `taskId` ended. Its command's output is read no more: a tool call
   * that gets no result, such as one of a reply that Claude Code took back,
   * would otherwise be read until the query closes. The terminal of a command
   * that went to the background gets what the command wrote, unless the output
   * file is gone. Then it exits, with no exit code: Claude Code reports none
   * for a command.
   *
   * `outputFilePath` is the file that the task's `task_notification` names. A
   * Monitor's result names none. Claude Code sends that event at each end of a
   * command, after the `task_updated` of one in the background.
   */
  async taskEnded(taskId: string, send: Send, outputFilePath?: string): Promise<void> {
    for (const followed of this.polls.values()) {
      if (followed.taskId === taskId) followed.poll.stop();
    }
    const terminal = this.terminals.get(taskId);
    if (!terminal) return;
    this.terminals.delete(taskId);
    const path = terminal.outputFilePath ?? outputFilePath;
    const output = path && (await readEndedBackgroundOutput(path));
    if (output !== undefined) {
      // A client without `terminal_output_delta` can append a `terminal_output`
      // to the Bash result's text, as Zed does, or replace that text with it.
      const text = terminal.replacesOutput
        ? output
        : `\n${withoutShownLines(output, terminal.resultText ?? "")}`;
      await send(terminalOutputUpdate(this.sessionId, terminal, { text, replaces: true }));
    }
    await send(terminalExit(this.sessionId, terminal));
  }

  /**
   * The session's query ended, and its commands with it: the terminal of each
   * command that went to the background exits (see {@link taskEnded}).
   */
  async queryEnded(send: Send): Promise<void> {
    await Promise.all([...this.terminals.keys()].map((taskId) => this.taskEnded(taskId, send)));
  }
}

type Send = (notification: AcpSessionNotification) => Promise<void>;

/**
 * The display terminal of the foreground command that the task `started`
 * runs (see `foregroundCommandToolCall`), or undefined when it runs none that
 * the client shows: a task of another kind, one of a tool call that the client
 * was not sent, or one of a subagent whose Agent call is not known.
 */
export function foregroundBashTerminal(
  owner: Omit<CommandOwner, "query">,
  started: {
    task_type?: string;
    is_backgrounded?: boolean;
    tool_use_id?: string;
    parent_task_id?: string;
  },
): BackgroundTerminal | undefined {
  const toolCallId = foregroundCommandToolCall(started);
  if (
    toolCallId === undefined ||
    !owner.emittedToolCalls.has(toolCallId) ||
    !isCommandTool(owner.toolUseCache[toolCallId]?.name)
  ) {
    return undefined;
  }
  if (started.parent_task_id === undefined) return { toolCallId };
  // A subagent's command: its updates go under the subagent's Agent call.
  const parentToolUseId = owner.liveBackgroundTasks.get(started.parent_task_id)?.parentToolUseId;
  return parentToolUseId ? { toolCallId, parentToolUseId } : undefined;
}

/**
 * `output` without the lines that `shown` starts with: the Bash result of a
 * command that went to the background at its timeout holds its output so far.
 */
function withoutShownLines(output: string, shown: string): string {
  let same = 0;
  while (same < shown.length && output[same] === shown[same]) same++;
  return output.slice(output.slice(0, same).lastIndexOf("\n") + 1);
}

/** The update that gives the terminal of `terminal` the text `output`. */
function terminalOutputUpdate(
  sessionId: string,
  terminal: BackgroundTerminal,
  output: BackgroundOutput,
): AcpSessionNotification {
  const data = { terminal_id: terminal.toolCallId, data: output.text };
  return {
    sessionId,
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: terminal.toolCallId,
      _meta: {
        ...(terminal.parentToolUseId
          ? { claudeCode: { parentToolUseId: terminal.parentToolUseId } }
          : {}),
        ...(output.replaces ? { terminal_output: data } : { terminal_output_delta: data }),
      },
    },
  };
}

/** The update that exits the terminal of `terminal`, with no exit code. */
function terminalExit(sessionId: string, terminal: BackgroundTerminal): AcpSessionNotification {
  return {
    sessionId,
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: terminal.toolCallId,
      _meta: {
        ...(terminal.parentToolUseId
          ? { claudeCode: { parentToolUseId: terminal.parentToolUseId } }
          : {}),
        terminal_exit: { terminal_id: terminal.toolCallId, exit_code: null, signal: null },
      },
    },
  };
}
