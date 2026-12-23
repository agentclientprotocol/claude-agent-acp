/**
 * Claude Code's tasks of one root session, as ACP v2 reports them: its
 * subagents as child sessions (the subagents RFD), and the work that runs in
 * the background as the `background` list of each session's states.
 *
 * Claude Code reports each task with `task_started`, then `task_updated`
 * patches, and its end with `task_notification` (or a terminal `task_updated`
 * patch, the only one it promises per transition). `background_tasks_changed`
 * is its live set of background tasks. From those:
 *
 * - A subagent (`local_agent`) is a child session whose id is its agent id,
 *   the same session for every delegation to it (a SendMessage resume starts
 *   it again under the same `task_id`). It is announced on the session that
 *   made the Agent or Task call that launched it, once both its `task_started`
 *   and that call came, with `subagent_update`, before any of its traffic.
 *   Its messages carry the `parent_tool_use_id` of that call, also after a
 *   resume, and go to its stream; those that come before the announcement
 *   wait for it. A child that ends before it is announced stays unexposed.
 *   Each run of it is the child's foreground work: `running` from its start
 *   to its end, on its stream and mirrored on the parent's `subagent_update`.
 * - A forked skill (`context: fork`, such as `/code-review`) runs as a
 *   subagent that no Agent or Task call launched. One that Claude called
 *   with the Skill tool is announced on the session that made the call, which
 *   stays shown. One that the user typed has no call: it is announced on the
 *   root, and its messages name it by `agent_id` only, under an id that no
 *   call has (`forked-command-code-review`). Claude Code (2.1.328) holds
 *   those until after the task's end, so the child's end waits for them (see
 *   {@link SessionTasks.taskEnded}).
 * - The parent is not shown the Agent call of an announced child: the call's
 *   prompt is the parent's outgoing `session_message` and the child's
 *   incoming one, and a foreground child's answer is its reply to the parent.
 *   The call of a child that was never exposed is shown with its final
 *   status. A SendMessage call whose message reaches an announced child,
 *   and a child's SubagentHandback call, are session messages too.
 * - The work waits on a subagent that is not `is_backgrounded`, and on the
 *   ones that it waits on: their requests block it (`requires_action`), and
 *   a cancel of it withdraws them. A subagent in the background is listed in
 *   its parent's `background` while it works.
 * - A command that went to the background is its display terminal, kept
 *   running from its Bash result until its task ends, with its output read
 *   from the file Claude Code writes it to.
 * - A task that a tool call started, such as a `Monitor` or `Workflow` call,
 *   is that tool call, kept `in_progress` (or `paused`) until the task ends.
 *   A workflow's `task_progress` shows on its call (`workflowCard`).
 * - Any other background task, such as one that a hook started, gets a tool
 *   call that the adapter starts for it (`task_<taskId>`), as v2 lists
 *   background work only by an entity the client knows. A Monitor or Workflow
 *   call, or a call whose `task_started` came before its result, stays its
 *   task's entity also when the task joins the live set after the result (see
 *   `toolResults` and `levelChanged`).
 *
 * Claude Code's interrupt spares background tasks (`perTaskStopAffordance`),
 * so `session/cancel` leaves listed work running, as v2 asks. A session
 * started without it reports no lists.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { RequestError, type SessionModeState } from "@agentclientprotocol/sdk/unstable";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type {
  HookInput,
  SDKMessage,
  SDKUserMessage,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { Logger } from "../logger.js";
import type { AcpSessionNotification } from "../acp-subagents.js";
import { backgroundBashTaskFromToolResult, taskProgressFields } from "../async-tasks.js";
import {
  BackgroundOutputTail,
  type BackgroundOutput,
  foregroundCommandToolCall,
  isCommandTool,
  type TaskOutput,
  TaskOutputPoll,
} from "../background-output.js";
import {
  childModelOption,
  endsMessageWait,
  endWaitsForMessages,
  HANDBACK_TOOL,
  handbackMessage,
  handbackReportText,
  isNativeSubagentControlTool,
  launchReply,
  linkedSessionMessages,
  mergeSubagentIdentity,
  responseModelEntry,
  resumedNativeSubagentId,
  rfdLabels,
  sendMessageResume,
  subagentIdentity,
  targetAgentId,
  unexposedControlFallback,
  withSessionReference,
  type HistoricalSubagent,
  type SubagentIdentity,
  type SubagentModels,
} from "../native-subagents.js";
import { readSubagentMessages, subagentLineage } from "../subagent-history.js";
import {
  streamedTerminals,
  withRunningToolCall,
  withStreamedTerminal,
} from "../tool-calls/background.js";
import { ClientCapabilities } from "../tool-calls/client-capabilities.js";
import { AcpToolCallRenderer } from "../tool-calls/renderer.js";
import type { BackgroundItem, V2Background, WorkStateName } from "./background.js";
import type { V2UpdateTranslator } from "./update-translator.js";
import {
  type WorkflowAgent,
  type WorkflowCardProgress,
  type WorkflowSnapshot,
  workflowCard,
  workflowSnapshot,
} from "../workflow-progress.js";
import { childTaskState } from "../tools.js";
import { ChildConfigurations } from "./child-config.js";
import { SessionOutput } from "./stream.js";
import { REPLAY_COMPLETE } from "./setup.js";
import { WorkflowTranscripts } from "./workflow-transcript.js";
import { SubagentReplay } from "./subagent-replay.js";

/** What the tasks need of their root session. */
export interface TaskHost {
  readonly sessionId: string;
  readonly cwd: string;
  readonly logger: Logger;
  readonly translator: V2UpdateTranslator;
  readonly background: V2Background;
  /**
   * Whether the session reports its background work: only when Claude Code's
   * interrupt spares background tasks (`perTaskStopAffordance`).
   */
  readonly reportsBackground: boolean;
  /** Sends an update of the root session or one of its children. */
  send(notification: v2.UpdateSessionNotification): void;
  /** The root session's foreground state now. */
  rootState(): WorkStateName;
  /** Task work or requests changed, which can affect foreground state and restart admission. */
  foregroundRequestsChanged(): void;
  /** The entries of the root session's `model` option, for a child's `model`. */
  models(): SubagentModels;
  /** The root session's modes, for a child's `mode`. */
  modes(): SessionModeState["availableModes"];
  stopTask(taskId: string): Promise<void>;
  /**
   * The reader of the end of a shell task's output (Claude Code's
   * `get_task_output`), or undefined when the query does not have the control.
   */
  taskOutput(): ((taskId: string) => Promise<TaskOutput>) | undefined;
}

/** The work that waits for an input request. */
export type RequestContext = { type: "session" } | { type: "tool_call"; toolCallId: string };

/** Where a permission request or elicitation goes: the root session or a child. */
export interface RequestTarget {
  readonly sessionId: string;
  readonly cwd: string;
  /** The output of the session, which holds its tool calls. */
  readonly output: SessionOutput;
  /** For a subagent's request: the Agent or Task call that launched the subagent. */
  readonly parentToolUseId?: string;
  /** Whether a cancel stops the work that the request belongs to. */
  cancelling(): boolean;
  requestPermission(
    request: v2.RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<v2.RequestPermissionResponse>;
  /**
   * Runs `send` as an open request of the target (`requires_action`) until it
   * settles. Its signal aborts with `signal`, or when a cancel or close
   * withdraws the target's requests.
   */
  openRequest<T>(
    signal: AbortSignal,
    send: (signal: AbortSignal) => Promise<T>,
    context?: RequestContext,
  ): Promise<T>;
}

type ChildState = "idle" | "running" | "requires_action" | "unknown";

type IdleOutcome =
  | { stopReason: "end_turn" }
  | { stopReason: "cancelled" }
  | { stopReason: "error"; error?: { code: number; message: string } };

/** An Agent or Task call, which launches or resumes a subagent. */
type Launch = {
  toolUseId: string;
  /** The output of the session that made the call. */
  output: SessionOutput;
  identity: SubagentIdentity | undefined;
  /** The call's first report, for the call of a child that is never exposed. */
  initial: AcpSessionNotification | undefined;
  /** Whether the call reached its final status. */
  ended: boolean;
};

/** A live subagent task, as the work that waits on it needs it. */
type AgentTask = { parentTaskId: string | undefined; background: boolean };

type Child = {
  /** Workflow workers have an agent id but no task id that stopTask can target. */
  workflowTaskId?: string;
  /** The child's session id: its agent id. */
  sessionId: string;
  /** The session that made its launch call, once it is announced. */
  parentSessionId: string;
  /** The Agent call of its current run, whose id its messages carry. */
  launchToolUseId: string | undefined;
  /** What `task_started` said of it, or the subagent history of a restored child. */
  task: { name?: string; description?: string; prompt?: string; subagentType?: string };
  announced: boolean;
  /**
   * The subagent that launched it, when that one is not announced yet and no
   * launch call names the parent: it is announced right after that parent.
   */
  awaitedParent: string | undefined;
  /** Its messages that came before its announcement. */
  pending: SDKMessage[];
  /** Whether a message of it came. */
  heard: boolean;
  title: string | undefined;
  description: string | undefined;
  /** Whether a run of it is going on: its foreground work. */
  working: boolean;
  /**
   * Whether the adapter stopped following it while a run of it went on (see
   * `conversationReset`): its state is `unknown`.
   */
  unobservable: boolean;
  /** The state its stream was told last. */
  reportedState: ChildState | undefined;
  /** How its last run ended. */
  outcome: IdleOutcome | undefined;
  openRequests: number;
  /** The working directory it was announced with, when not its parent's. */
  cwd: string | undefined;
  /** Its output, once it is announced. */
  output: SessionOutput | undefined;
  /** The ids of the messages delegated to it. */
  promptIds: Set<string>;
  /** The calls that delegated to it, whose runs ended: a late SendMessage result resumes nothing. */
  endedRuns: Set<string>;
  /** The calls that delegated to it, whose runs handed back a report: their results are no reply. */
  handedBack: Set<string>;
  /** Its tool calls that ended with a stop of its run: Claude Code's later results are dropped. */
  stopped: Set<string>;
};

type TaskToolCall = {
  toolCallId: string;
  output: SessionOutput;
  toolUse?: { name: string; input: unknown };
  title?: string;
  paused: boolean;
  /** The level did not name the call's task yet: the task can join it later. */
  unleveled?: boolean;
  /** The last progress card sent, including its references to announced sessions. */
  sentWorkflowCard?: string;
};

type ObservedWorkflow = {
  call: TaskToolCall;
  workers: Map<string, Child>;
  slots: Map<number, Child>;
  progress?: WorkflowCardProgress;
};

type ToolResultBlock = { type: "tool_result"; tool_use_id: string; is_error?: boolean };

type ToolCallUpdate = Extract<
  AcpSessionNotification["update"],
  { sessionUpdate: "tool_call" | "tool_call_update" }
>;

/** A task of `background_tasks_changed`, with the latest progress of a workflow. */
type LevelTask = {
  ambient: boolean;
  taskType: string;
  description: string;
  parentTaskId?: string;
  progress?: WorkflowCardProgress;
  /** A conversation reset detached this still-running workflow from its original parent. */
  workersForgotten?: boolean;
};

/** What `task_started` said of a task that is not a subagent. */
type StartedTask = { toolUseId?: string; parentTaskId?: string; taskType?: string };

/** The tools whose structured result names the task that the call started. */
const TASK_TOOLS = new Set(["Monitor", "Workflow"]);

/**
 * Whether the call of `toolUseName` is the entity of `task` in the list, rather
 * than the display terminal of a command. Claude Code reports a Monitor's task
 * as `local_bash`, like a shell command's: a command is its terminal, while the
 * call of a tool that starts a task is that task.
 */
function keepsTaskCall(toolUseName: string, taskType: string | undefined): boolean {
  if (taskType === "local_agent") return false;
  if (taskType === "local_bash" && !TASK_TOOLS.has(toolUseName)) return false;
  return true;
}

/** The most messages that wait for the announcement of one child. */
const MAX_PENDING_MESSAGES = 256;

/** The most children not announced yet whose hooks wait for them. */
const MAX_PENDING_HOOKS = 64;

const FINAL_STATUSES = new Set<unknown>(["completed", "failed", "cancelled"]);

const V2_RENDERER = new AcpToolCallRenderer(ClientCapabilities.from(undefined, { v2: true }));

export class SessionTasks {
  /** The subagents, by agent id. */
  private readonly children = new Map<string, Child>();
  /** The session that owns each Workflow call, through its final notification,
   * and the last worker observed in each slot (a retry gets a new agent id). */
  private readonly workflowTranscripts: WorkflowTranscripts;
  private readonly workflows = new Map<string, ObservedWorkflow>();
  /** The child of each Agent call that launched or resumed one. */
  private readonly childByToolUse = new Map<string, Child>();
  /** The Agent and Task calls, by tool use id. */
  private readonly launches = new Map<string, Launch>();
  /** The messages of a launch whose child has not started, by launch id. */
  private readonly pendingByLaunch = new Map<string, SDKMessage[]>();
  /** The live subagent tasks, by agent id, announced or not. */
  private readonly agents = new Map<string, AgentTask>();
  /**
   * The ends of the runs that wait for their messages (see {@link taskEnded}),
   * by agent id.
   */
  private readonly heldEnds = new Map<string, IdleOutcome>();
  /** The open permission requests of each subagent, by agent id. */
  private readonly agentRequests = new Map<string, Set<AbortController>>();
  /** The subagents whose runs a cancel stops, by agent id, until their runs end. */
  private readonly cancelledAgents = new Set<string>();
  /** The subagents that the root's last cancel stopped (see {@link foregroundCancelFailed}). */
  private readonly foregroundCancelled = new Set<string>();
  /**
   * Whether the root's cancel is in effect: from {@link cancelForeground}
   * until {@link foregroundCancelEnded} or {@link foregroundCancelFailed}.
   */
  private rootCancelling = false;
  /** Set when the root session closes: no request goes to the client after it. */
  private closed = false;
  /** The session that made each SendMessage call: the sender of a resumed child's prompt. */
  private readonly senderByToolUse = new Map<string, string>();
  /** The other tasks that `task_started` reported, until they end. */
  private readonly started = new Map<string, StartedTask>();
  /** Claude Code's live background tasks, from its last `background_tasks_changed`. */
  private level = new Map<string, LevelTask>();
  /** The terminals of the commands that went to the background, by task id. */
  private readonly terminals = new Map<
    string,
    {
      toolCallId: string;
      output: SessionOutput;
      tail?: BackgroundOutputTail;
      ending?: boolean;
      /** Whether Claude Code's live background task set held its task. */
      leveled?: boolean;
    }
  >();
  /**
   * The output polls of the commands that run in the foreground, by tool call
   * id. A poll stays here after its task ended, stopped, until the command's
   * tool result asks whether its terminal got output.
   */
  private readonly foreground = new Map<string, TaskOutputPoll>();
  /**
   * The tool calls whose tasks go on in the background, by task id. A call
   * that the adapter started for its task (see {@link adoptTasks}) has the
   * task's description as its `title` instead of a tool use.
   */
  private readonly toolCalls = new Map<string, TaskToolCall>();
  /** The tool calls that returned: their tasks no longer hold their work. */
  private readonly returned = new Set<string>();
  /**
   * The tasks that already ended, by task id. A task can end before the call
   * that started it returns: remembering the end keeps that call from being
   * kept in progress for a task no later level can name.
   */
  private readonly endedTasks = new Set<string>();
  /** What a subagent's hooks reported before the child was announced, by agent id. */
  private readonly startedHooks = new Map<string, { cwd?: string; agentType?: string }>();
  /** The children's configurations (see `child-config.ts`). */
  readonly configs: ChildConfigurations;
  /**
   * The SendMessage calls, which the client is not shown until their final
   * update, with their first report and the session that made them. A message
   * that reaches an announced child replaces its call.
   */
  private readonly hiddenSendMessages = new Map<
    string,
    { initial: AcpSessionNotification; sender: string; delivered: boolean }
  >();
  /**
   * The SendMessage calls that a permission request showed before their tool
   * use streamed: the client holds them, so they stay shown until their final
   * update, as on v1 (its `eagerToolCallSessions`).
   */
  private readonly shownSendMessages = new Set<string>();
  /**
   * The SubagentHandback calls of announced children, which the client is not
   * shown until their final update, with their first report, the report from
   * their input, and the call that delegated the run.
   */
  private readonly handbacks = new Map<
    string,
    { initial: AcpSessionNotification; message?: string; delegationId?: string }
  >();
  /**
   * The agent that each TaskStop or SendMessage call names (`targetAgentId`),
   * until the call's final update.
   */
  private readonly targetByToolCall = new Map<string, string>();
  /** The restore of a subagent from the session's history, while it reads it (see {@link restore}). */
  private restoring: Promise<void> | undefined;

  constructor(
    private readonly host: TaskHost,
    /** The root session's output, which owns its tool calls. */
    private readonly rootOutput: SessionOutput,
  ) {
    this.workflowTranscripts = new WorkflowTranscripts(
      (id) => readSubagentMessages(host.sessionId, id, { dir: host.cwd }, host.logger),
      (id, error) =>
        host.logger.error(`Failed to report the transcript of Workflow worker ${id}:`, error),
    );
    rootOutput.route = (notification) => this.route(rootOutput, notification, undefined);
    this.configs = new ChildConfigurations({
      modes: () => host.modes(),
      models: () => host.models(),
      announced: (agentId) => this.hasChild(agentId),
    });
    // Every state of a session that reports its background work carries a list.
    if (host.reportsBackground) {
      host.background.changed({ sessionId: host.sessionId, items: [], state: undefined });
    }
  }

  // --- Claude Code's messages ---------------------------------------------

  /** Drain the SDK transcript before a task event can end a worker or remove its background entry. */
  beforeTask(message: SDKMessage): Promise<void> | undefined {
    if (message.type !== "system" || this.closed) return;
    const ids = new Set<string>();
    const finishing = (workflow: ObservedWorkflow | undefined) => {
      for (const worker of workflow?.workers.values() ?? []) {
        if (worker.working) ids.add(worker.sessionId);
      }
    };
    if (message.subtype === "background_tasks_changed") {
      const remaining = new Set(message.tasks.map((task) => task.task_id));
      for (const [id, workflow] of this.workflows) {
        if (!remaining.has(id)) finishing(workflow);
      }
    } else if (
      message.subtype === "task_progress" ||
      message.subtype === "task_updated" ||
      message.subtype === "task_notification"
    ) {
      const workflow = this.workflows.get(message.task_id);
      const task = this.level.get(message.task_id);
      if (task?.workersForgotten || (!workflow && task?.taskType !== "local_workflow")) return;
      const patch = message.subtype === "task_updated" ? message.patch : undefined;
      const final =
        message.subtype === "task_notification" ||
        (patch?.status && ["completed", "failed", "killed"].includes(patch.status));
      if (final) finishing(workflow);
      const source = patch ? (patch as { terminal?: unknown }).terminal : message;
      const snapshot = workflowSnapshot(
        (source as { workflow_progress?: unknown } | undefined)?.workflow_progress,
      );
      for (const agent of snapshot?.agents ?? []) {
        if (!agent.agentId || agent.agentId === this.host.sessionId) continue;
        const known = this.children.get(agent.agentId);
        if (known && known.workflowTaskId !== message.task_id) continue;
        const state = workflowWorkerState(agent);
        if (state && state !== "running" && (!known || known.working || known.unobservable))
          ids.add(agent.agentId);
        if (!known && agent.index !== undefined) {
          const replaced = workflow?.slots.get(agent.index);
          if (replaced?.working) ids.add(replaced.sessionId);
        }
      }
    }
    if (ids.size) return this.workflowTranscripts.final(ids);
  }

  /**
   * Takes a message of the query that concerns the tasks. Returns whether it
   * was a child's, which then goes to the child's stream only.
   */
  handle(message: SDKMessage): boolean {
    this.releaseHeldEnds(message);
    switch (message.type) {
      case "system":
        switch (message.subtype) {
          case "task_started":
            this.taskStarted(message);
            return true;
          case "task_updated":
            this.taskUpdated(message);
            return true;
          case "task_notification":
            this.taskNotification(message);
            return true;
          case "task_progress":
            this.taskProgress(message);
            return true;
          case "background_tasks_changed":
            this.levelChanged(message.tasks);
            return true;
          default:
            return false;
        }
      case "stream_event":
      case "assistant":
      case "user":
      case "tool_progress":
        return this.childMessage(message);
      default:
        return false;
    }
  }

  /**
   * The restore of a subagent that {@link handle} started, once: the session
   * handles its next message after it, so the child's traffic finds it.
   */
  restored(): Promise<void> | undefined {
    const restoring = this.restoring;
    this.restoring = undefined;
    return restoring;
  }

  /**
   * Restores the agent that a SendMessage result of `output` resumed
   * (`resumedAgentId`), when this process does not know it, as the v1 core
   * does (`sendMessageResumed`): Claude Code can resume an agent without a
   * `task_started`. The caller sends the result's updates after it, so the
   * restored child takes the call's message. Undefined when nothing is
   * restored: the agent is known, or no SendMessage call of the session
   * carried the result.
   */
  restoreResumed(output: SessionOutput, message: SDKUserMessage): Promise<void> | undefined {
    const agentId = resumedNativeSubagentId(message.tool_use_result);
    const content = message.message.content;
    if (agentId === undefined || this.children.has(agentId) || !Array.isArray(content)) {
      return undefined;
    }
    const resume = sendMessageResume(
      output.toolUses(),
      agentId,
      content.flatMap((block) => (block.type === "tool_result" ? [block.tool_use_id] : [])),
    );
    if (!resume || !this.senderByToolUse.has(resume.toolUseId)) return undefined;
    return this.restore(agentId, resume.text, resume.toolUseId);
  }

  /**
   * The tool results of the root session, or of a child (`output`): a
   * background command's terminal and a background task's tool call keep
   * running past them.
   */
  toolResults(output: SessionOutput, message: SDKUserMessage): void {
    const content = message.message.content;
    if (!Array.isArray(content)) return;
    const results = content.filter(
      (block) => block.type === "tool_result",
    ) as unknown as ToolResultBlock[];
    for (const { tool_use_id } of results) this.returned.add(tool_use_id);
    const toolUses = output.toolUses();
    // Before the result's own updates: a SendMessage call whose message
    // reached its child is that message.
    this.sendMessageResumed(message, results, toolUses);
    this.handbackResult(output, message, results);

    const command = backgroundBashTaskFromToolResult(
      content,
      message.tool_use_result,
      toolUses,
      (toolUseId) =>
        [...this.started].find(
          ([, task]) => task.toolUseId === toolUseId && task.taskType === "local_bash",
        )?.[0],
    );
    // A fast command can end before its result: then its terminal exits with
    // it, and the result shows what the command wrote.
    const runningTerminal =
      command && this.started.has(command.taskId) ? command.toolCallId : undefined;
    // The output that a foreground command's terminal showed as it ran is
    // replaced by the result's, when the result carries the command's output
    // (see `streamedTerminals`). The output file's tail goes on for a command
    // that went to the background.
    const shown: string[] = [];
    for (const { tool_use_id: toolCallId } of results) {
      const poll = this.foreground.get(toolCallId);
      if (!poll) continue;
      this.foreground.delete(toolCallId);
      if (poll.end()) shown.push(toolCallId);
    }
    const streamed = streamedTerminals(
      shown,
      command?.toolCallId,
      (message as { tool_result_meta?: unknown }).tool_result_meta,
    );
    if (command && runningTerminal) {
      this.terminals.set(command.taskId, {
        toolCallId: command.toolCallId,
        output,
        leveled: this.level.get(command.taskId)?.ambient === false,
      });
    }

    const runningToolCalls = new Set<string>();
    const succeeded = results.filter((block) => block.is_error !== true);
    const structuredTaskId =
      succeeded.length === 1 &&
      typeof message.tool_use_result === "object" &&
      message.tool_use_result !== null &&
      typeof (message.tool_use_result as { taskId?: unknown }).taskId === "string"
        ? (message.tool_use_result as { taskId: string }).taskId
        : undefined;
    // A tool call's task is kept only for a session that lists it.
    for (const { tool_use_id: toolCallId } of this.host.reportsBackground ? succeeded : []) {
      const toolUse = toolUses[toolCallId];
      if (!toolUse || toolUse.name === "Bash" || isNativeSubagentControlTool(toolUse.name)) {
        continue;
      }
      const taskId =
        (TASK_TOOLS.has(toolUse.name) ? structuredTaskId : undefined) ??
        [...this.started].find(([, task]) => task.toolUseId === toolCallId)?.[0];
      if (taskId === undefined) continue;
      const task = this.level.get(taskId);
      // A call outside TASK_TOOLS finds its task only through `this.started`.
      // When task_started gave the task's type, a call that is not its task's
      // entity ends with its result. Otherwise `levelChanged` ends it once a
      // level gives the type.
      if (!keepsTaskCall(toolUse.name, task?.taskType ?? this.started.get(taskId)?.taskType))
        continue;
      if (!task) {
        // A task that already ended ends its call with the result: no later
        // level can name it. Any other task can join the level after this
        // result, so keep the call unleveled until `levelChanged` names it.
        if (this.endedTasks.has(taskId)) continue;
        this.toolCalls.set(taskId, {
          toolCallId,
          output,
          toolUse: { name: toolUse.name, input: toolUse.input },
          paused: false,
          unleveled: true,
        });
        runningToolCalls.add(toolCallId);
        continue;
      }
      this.toolCalls.set(taskId, {
        toolCallId,
        output,
        toolUse: { name: toolUse.name, input: toolUse.input },
        paused: false,
      });
      runningToolCalls.add(toolCallId);
    }

    // The helpers are typed for the SDK's notification; they only rewrite a tool call update.
    type Notification = Parameters<typeof withRunningToolCall>[0];
    output.toolResults(
      message,
      (notification) =>
        withRunningToolCall(
          withStreamedTerminal(notification as Notification, streamed),
          runningToolCalls,
        ) as AcpSessionNotification,
      (toolCallId) => toolCallId === runningTerminal,
    );
    // A workflow can report progress before its launch call returns: it
    // goes on the call after the result's own updates.
    for (const [taskId, toolCall] of this.toolCalls) {
      if (!runningToolCalls.has(toolCall.toolCallId)) continue;
      const progress = this.level.get(taskId)?.progress;
      if (toolCall.toolUse?.name === "Workflow") this.observeWorkflow(taskId, toolCall);
      if (progress) this.reportWorkflowCard(taskId, progress, progress.workflow);
    }
    // After the result's own updates: the output replaces their placeholder.
    if (command && runningTerminal) {
      this.followOutput(command.taskId, command.outputFilePath);
    }
    this.publish();
  }

  // --- Subagent sessions ----------------------------------------------------

  /** Reads the subagents that the history `messages` launched, for its replay. */
  loadReplay(messages: SessionMessage[]): Promise<SubagentReplay | undefined> {
    return SubagentReplay.load(this.host, messages, {
      live: {
        working: (sessionId) => this.children.get(sessionId)?.working === true,
        configuration: (sessionId) =>
          this.hasChild(sessionId) ? this.configs.published(sessionId) : undefined,
      },
    });
  }

  /** Whether a subagent still runs, including in the background. */
  hasLiveAgents(): boolean {
    return this.agents.size > 0;
  }

  /** Whether a child awaits permission or an elicitation response. */
  hasOpenRequests(): boolean {
    return this.agentRequests.size > 0;
  }

  /** Whether a child, terminal, tool task, or child request remains. */
  hasLiveWork(): boolean {
    return (
      this.hasLiveAgents() ||
      this.terminals.size > 0 ||
      this.toolCalls.size > 0 ||
      this.hasOpenRequests()
    );
  }

  /** Whether a root tool can progress independently of the waiting requests and delegated work. */
  foregroundToolsCanProgress(waiting: ReadonlySet<string>): boolean {
    const excluded = this.backgroundCalls(this.host.sessionId);
    for (const [toolCallId, child] of this.childByToolUse) {
      if (child.parentSessionId === this.host.sessionId) excluded.add(toolCallId);
    }
    for (const agentId of this.agents.keys()) {
      const toolCallId = this.started.get(agentId)?.toolUseId;
      if (toolCallId) excluded.add(toolCallId);
    }
    return this.rootOutput.hasProgressingTool(waiting, excluded);
  }

  /**
   * Whether `sessionId` is a child session that this root announced in its
   * current conversation. A child that only a replay announced, or one from
   * before a conversation reset, is not: the client still knows those (see
   * `AnnouncedChildren`).
   */
  private hasChild(sessionId: string): boolean {
    return this.children.get(sessionId)?.announced === true;
  }

  /**
   * The child session of the subagent `agentId`, whose stream reports the
   * subagent's tool calls: the one that this root announced in its current
   * conversation (see {@link hasChild}), under the agent's id. Undefined for
   * an agent without one: its `task_started` has not come, which an agent
   * inside a workflow never gets, or its child is not announced.
   */
  childSession(agentId: string): string | undefined {
    return this.hasChild(agentId) ? agentId : undefined;
  }

  /**
   * The session that a permission request of the agent `agentId` goes to:
   * its child session once it is announced, else the root. A request can
   * come before its subagent's `task_started`: it blocks the root's work once
   * that shows the subagent runs in the foreground.
   */
  async target(agentId: string | undefined, root: RequestTarget): Promise<RequestTarget> {
    if (agentId === undefined) return root;
    const child = this.children.get(agentId);
    const announced = child?.announced ? child : undefined;
    return {
      sessionId: announced?.sessionId ?? root.sessionId,
      cwd: announced ? this.cwdOf(announced.sessionId) : root.cwd,
      output: announced?.output ?? root.output,
      ...(child?.launchToolUseId !== undefined ? { parentToolUseId: child.launchToolUseId } : {}),
      cancelling: () => this.cancelledAgents.has(agentId),
      // The request counts on the session it goes to, also when the child is
      // announced while the request is built.
      requestPermission: (request, toolSignal) =>
        this.agentRequest(agentId, announced, toolSignal, async (signal) => {
          try {
            return await this.hostRequest(request, signal);
          } catch (error) {
            if (signal.aborted) return { outcome: { outcome: "cancelled" } };
            throw error;
          }
        }),
      openRequest: (signal, send) => this.agentRequest(agentId, announced, signal, send),
    };
  }

  /**
   * Whether the root's foreground work, through the subagents that it waits
   * on (those it does not run in the background), waits on the user: each of
   * them is blocked. Undefined when it waits on no subagent. A subagent is
   * blocked when each subagent that it waits on is, or, waiting on none, when
   * a request of it is open. So one that still makes progress keeps the work
   * `running`, as v2 asks.
   */
  foregroundBlocked(): boolean | undefined {
    return this.subagentsBlocked(undefined, new Set());
  }

  private subagentsBlocked(parent: string | undefined, seen: Set<string>): boolean | undefined {
    const waited = [...this.agents].flatMap(([agentId, task]) =>
      !task.background && task.parentTaskId === parent && !seen.has(agentId) ? [agentId] : [],
    );
    if (waited.length === 0) return undefined;
    for (const agentId of waited) seen.add(agentId);
    return waited.every(
      (agentId) =>
        this.subagentsBlocked(agentId, seen) ?? (this.agentRequests.get(agentId)?.size ?? 0) > 0,
    );
  }

  /**
   * The root's foreground work is cancelled: so is the work of the subagents
   * that it waits on. Their open requests are withdrawn. Claude Code's
   * interrupt stops their runs, which then end `cancelled`. Until then, of
   * their consolidated messages only the results of the tool calls that the
   * client holds go out, as on the root (see `SessionOutput.cancelled`). A foreground subagent that Claude Code
   * reports after the cancel, until {@link foregroundCancelEnded}, is
   * stopped work too: Claude Code started it before the interrupt, and the
   * session reads its `task_started` only after the cancel.
   */
  cancelForeground(): void {
    this.foregroundCancelled.clear();
    this.rootCancelling = true;
    for (const agentId of this.agents.keys()) this.cancelIfForeground(agentId);
  }

  /**
   * The work that the root's cancel stopped ended: its result, Claude Code's
   * idle, or the start of a later prompt. A subagent that comes after it is
   * the later work's.
   */
  foregroundCancelEnded(): void {
    this.rootCancelling = false;
  }

  /**
   * The interrupt of the root's cancel failed: the subagents that it stopped
   * go on. Their requests were withdrawn, and their later ones are theirs
   * again, not a stopped run's.
   */
  foregroundCancelFailed(): void {
    this.rootCancelling = false;
    this.cancelFailed(this.foregroundCancelled);
    this.foregroundCancelled.clear();
  }

  /**
   * A cancel failed to stop the agents `agentIds` that it withdrew: their
   * runs go on, and their later requests are theirs again. Each reports
   * `running` again, which the withdrawn requests did not.
   */
  private cancelFailed(agentIds: Iterable<string>): void {
    for (const agentId of agentIds) {
      this.cancelledAgents.delete(agentId);
      const child = this.children.get(agentId);
      if (child?.output) child.output.cancelled = false;
      if (child) this.reportChild(child);
    }
  }

  /**
   * The root session closes: every subagent's open request is withdrawn, and
   * a later one never reaches the client.
   */
  withdrawAll(): void {
    this.closed = true;
    this.workflowTranscripts.clear();
    this.stopForeground();
    for (const agentId of this.agentRequests.keys()) this.withdraw(agentId);
  }

  /**
   * `session/cancel` of a child: stops its run, and the work of the subagents
   * that it waits on. Its idle reports `cancelled` once Claude Code reports
   * the task stopped. A child that does not work has nothing to stop.
   */
  async cancelChild(sessionId: string): Promise<void> {
    const child = this.children.get(sessionId);
    if (!child?.announced || !child.working || child.workflowTaskId !== undefined) return;
    // The agents that this cancel stops, and not an earlier one still.
    const withdrawn: string[] = [];
    for (const agentId of this.agents.keys()) {
      if (!this.waitsOn(agentId, sessionId)) continue;
      if (!this.cancelledAgents.has(agentId)) withdrawn.push(agentId);
      this.withdraw(agentId);
    }
    try {
      await this.host.stopTask(child.sessionId);
    } catch (error) {
      // The run ended meanwhile, or Claude Code refused: it reports how it
      // ends, and so do the subagents that it waits on.
      this.cancelFailed(withdrawn);
      this.host.logger.error(`Subagent ${sessionId}: stopping it failed`, error);
    }
  }

  /**
   * Claude Code denied a tool use without asking: on the session of the agent
   * `agent_id` names, where its tool call is.
   */
  permissionDenied(message: Extract<SDKMessage, { subtype: "permission_denied" }>): void {
    const child = message.agent_id !== undefined ? this.children.get(message.agent_id) : undefined;
    if (child?.announced) child.output!.permissionDenied(message, child.launchToolUseId);
    else this.rootOutput.permissionDenied(message);
  }

  /**
   * A permission request on the session of `output` shows the tool call
   * `toolCallId` to the client. A SendMessage call whose tool use has not
   * streamed yet then stays shown: its updates go out, and its message goes
   * to the child only. One that already streamed stays hidden.
   */
  requestShows(output: SessionOutput, toolName: string, toolCallId: string): void {
    if (toolName === "SendMessage" && !output.holds(toolCallId)) {
      this.shownSendMessages.add(toolCallId);
    }
  }

  /**
   * A hook of the subagent `input.agent_id`, as the v1 core reads them
   * (`subagentConfigurationHook`): its `cwd` is the child's working
   * directory, such as its worktree, and its configuration goes to the
   * child's session (see `child-config.ts`). What a hook reports before the
   * child's announcement goes with it.
   */
  subagentHook(input: HookInput): void {
    const agentId = input.agent_id;
    if (agentId === undefined) return;
    const child = this.children.get(agentId);
    if (child?.announced) {
      if (path.isAbsolute(input.cwd)) this.reportCwd(child, input.cwd);
    } else if (this.startedHooks.has(agentId) || this.startedHooks.size < MAX_PENDING_HOOKS) {
      const started = this.startedHooks.get(agentId) ?? {};
      if (path.isAbsolute(input.cwd)) started.cwd = input.cwd;
      if (input.agent_type) started.agentType = input.agent_type;
      this.startedHooks.set(agentId, started);
    }
    if (this.configs.take(agentId, this.configs.hookOptions(input)) && child?.announced) {
      this.publishConfiguration(child, undefined);
    }
  }

  // --- Background work ----------------------------------------------------------

  /**
   * Stops the listed terminal or tool call of `sessionId` (`terminal/cancel`
   * and `tool_call/cancel`). It ends when Claude Code reports its task
   * stopped. Returns false when the session does not list it or its command
   * ended, also while Claude Code tried to stop it.
   */
  async cancelItem(
    sessionId: string,
    target: { terminalId: string } | { toolCallId: string },
  ): Promise<boolean> {
    const taskId = this.listedTask(sessionId, target);
    if (taskId === undefined) return false;
    try {
      await this.host.stopTask(taskId);
    } catch (error) {
      if (this.listedTask(sessionId, target) === undefined) return false;
      throw error;
    }
    return true;
  }

  /**
   * For a resume of the active session that replays: the announcement and
   * the `replay_complete` of each current child that the replay did not
   * announce (`replayed`), parents first. The stored history has no launch of
   * such a child: a forked skill's, whose metadata names no call, or a
   * subagent that Claude launched after the history was written. Its replay
   * is empty, so its `replay_complete` follows its announcement at once.
   *
   * A child is current when it works, when its parent lists it, or when the
   * replay holds something its session sent (`held`), such as the end of a
   * run that ended while the history was read. v2 asks for a child's
   * announcement again on every resume, before any other update of its
   * session, and for a `replay_complete` on every child that is announced
   * before the response. The caller sends these after the root's
   * `replay_complete`, where an announcement is current, and before what the
   * replay held.
   */
  unreplayedChildren(
    replayed: (sessionId: string) => boolean,
    held: ReadonlySet<string>,
  ): v2.UpdateSessionNotification[] {
    const lists = this.lists();
    return this.parentsFirst()
      .filter(
        (child) =>
          !replayed(child.sessionId) &&
          (held.has(child.sessionId) || this.worksOrListed(child, lists)),
      )
      .flatMap((child) => [
        { sessionId: child.parentSessionId, update: this.announcement(child) },
        { sessionId: child.sessionId, update: REPLAY_COMPLETE },
      ]);
  }

  /** Whether `child` works, or its parent's `background` list (of `lists`) names it. */
  private worksOrListed(child: Child, lists: Map<string, BackgroundItem[]>): boolean {
    return (
      child.working ||
      (lists.get(child.parentSessionId) ?? []).some(
        (item) => item.type === "subagent" && item.sessionId === child.sessionId,
      )
    );
  }

  /**
   * The current state of the session's work, for a resume of the active
   * session: each subagent that a session lists, or that works in its
   * foreground, with its labels and state (also on its own stream), and the
   * current update of each item that a session lists. Every item comes
   * before the state that lists it, and a child's announcement before any
   * update of its session, so a child whose list names items is announced
   * first and gets its state after them.
   */
  currentState(): v2.UpdateSessionNotification[] {
    const updates: v2.UpdateSessionNotification[] = [];
    const lists = this.lists();
    // A completed Workflow can still receive its final snapshot after a resume.
    // Reintroduce the sessions that card may reference, and their ancestors.
    const owners = new Set(
      Array.from(this.workflows.values(), (workflow) => workflow.call.output.sessionId),
    );
    const childrenByParent = new Map<string, Child[]>();
    for (const child of this.parentsFirst().reverse()) {
      const { sessionId, parentSessionId, workflowTaskId } = child;
      if (
        !child.working &&
        !owners.has(sessionId) &&
        !childrenByParent.has(sessionId) &&
        !(workflowTaskId !== undefined && this.workflows.has(workflowTaskId)) &&
        !lists
          .get(parentSessionId)
          ?.some((item) => item.type === "subagent" && item.sessionId === sessionId)
      )
        continue;
      const siblings = childrenByParent.get(parentSessionId) ?? [];
      siblings.push(child);
      childrenByParent.set(parentSessionId, siblings);
    }
    const visit = (sessionId: string) => {
      const listed = lists.get(sessionId) ?? [];
      // The map is the inclusion set above: it keeps workflow cards, their
      // workers and the ancestors that own a nested Workflow even when a
      // completed owner is no longer working or listed. Its build order is
      // deepest first, so reverse to announce parents before their children.
      for (const child of childrenByParent.get(sessionId)?.reverse() ?? []) {
        const state = stateObject(
          this.childState(child),
          child.workflowTaskId ? child.outcome : undefined,
        );
        if ((lists.get(child.sessionId) ?? []).length === 0) {
          updates.push(
            this.host.background.stamp({
              sessionId: child.parentSessionId,
              update: { ...this.announcement(child), state },
            }),
          );
          if (childrenByParent.has(child.sessionId)) visit(child.sessionId);
        } else {
          updates.push({ sessionId: child.parentSessionId, update: this.announcement(child) });
          visit(child.sessionId);
          updates.push(
            this.host.background.stamp({
              sessionId: child.parentSessionId,
              update: { sessionUpdate: "subagent_update", sessionId: child.sessionId, state },
            }),
          );
        }
        updates.push(
          this.host.background.stamp({
            sessionId: child.sessionId,
            update: { sessionUpdate: "state_update", ...state } as v2.SessionUpdate,
          }),
        );
      }
      for (const item of listed) {
        if (item.type !== "tool_call") continue;
        const listed = [...this.toolCalls].find(([, t]) => t.toolCallId === item.toolCallId);
        if (!listed) continue;
        const [taskId, toolCall] = listed;
        const update = toolCall.toolUse
          ? V2_RENDERER.toolCall(
              { id: toolCall.toolCallId, ...toolCall.toolUse },
              { cwd: this.cwdOf(sessionId) },
            )
          : taskToolCall(toolCall.toolCallId, toolCall.title);
        const status = toolCall.paused ? "paused" : "in_progress";
        for (const v2Update of this.host.translator.updates(sessionId, {
          ...update,
          ...workflowCard(
            this.level.get(taskId)?.progress,
            this.workflows.get(taskId)?.workers.keys(),
          ),
          status,
        } as AcpSessionNotification["update"])) {
          updates.push({ sessionId, update: v2Update });
        }
      }
      updates.push(...this.host.background.currentItems(sessionId));
    };
    visit(this.host.sessionId);
    return updates;
  }

  /** The tool calls of `sessionId` whose tasks go on in the background: a cancel leaves them. */
  backgroundCalls(sessionId: string): Set<string> {
    return new Set(
      [...this.toolCalls.values()]
        .filter((toolCall) => toolCall.output.sessionId === sessionId)
        .map((toolCall) => toolCall.toolCallId),
    );
  }

  /**
   * The root's turn ends: a run whose end still waited for its messages ends
   * before the root's idle, since the turn waited on it. Such a turn ended
   * without a result, as one that a cancel stopped can.
   */
  turnClosed(): void {
    this.releaseHeldEnds();
  }

  /**
   * Claude Code's query ended: its tasks ended with its process. Terminals
   * exit and background tool calls are cancelled; a child that worked ends
   * `error`, as the root's work does, or `cancelled` when the client's
   * `session/rewind` ended the query. Nothing is reported for `undefined`:
   * the session closes.
   */
  queryEnded(end: { code: number; message: string } | "cancelled" | undefined): void {
    this.workflowTranscripts.clear();
    this.stopForeground();
    this.releaseHeldEnds();
    for (const [taskId, terminal] of this.terminals) {
      terminal.tail?.stop();
      if (end) this.exitTerminal(taskId);
    }
    if (!end) return;
    for (const [taskId] of this.toolCalls) this.endToolCall(taskId, "stopped");
    const outcome: IdleOutcome =
      end === "cancelled" ? { stopReason: "cancelled" } : { stopReason: "error", error: end };
    for (const child of this.children.values()) {
      if (child.announced && child.working) this.endRun(child, outcome);
    }
    this.level = new Map();
    this.publish();
  }

  /**
   * Claude Code mounted a fresh conversation (`conversation_reset`). Every
   * child is forgotten: a later event of one changes nothing, and a child not
   * announced yet stays unexposed. Claude Code's tasks (the live subagents,
   * background commands and other tasks) stay as its task events report them,
   * so a child that works may go on working, unobserved. As on v1
   * (`finishAll`), each such child, deeper ones first, goes `unknown`, as the
   * RFD requires when a child can no longer be observed, on its stream and in
   * its parent's mirror, and loses its `cancel` capability: a forgotten child
   * cannot be stopped. Nothing says that its run or its tool calls ended, so
   * its unfinished tool calls keep their status. A child that is idle keeps
   * its state.
   */
  conversationReset(): void {
    this.releaseHeldEnds();
    this.workflowTranscripts.clear();
    for (const child of [...this.parentsFirst()].reverse()) {
      if (!child.working) continue;
      child.working = false;
      child.unobservable = true;
      this.sendChildState(child, "unknown", { capabilities: null });
    }
    this.publish();
    for (const child of this.children.values()) this.configs.forget(child.sessionId);
    for (const task of this.level.values()) {
      if (task.taskType === "local_workflow") task.workersForgotten = true;
    }
    this.workflows.clear();
    this.children.clear();
    this.childByToolUse.clear();
    this.launches.clear();
    this.pendingByLaunch.clear();
    this.cancelledAgents.clear();
    this.foregroundCancelled.clear();
    this.senderByToolUse.clear();
    this.startedHooks.clear();
    this.hiddenSendMessages.clear();
    this.shownSendMessages.clear();
    this.handbacks.clear();
    this.targetByToolCall.clear();
  }

  /**
   * Publishes the `background` list of each session that changed, deeper
   * sessions first, so a child's own list is current before its parent's
   * list names or drops it.
   */
  publish(): void {
    if (!this.host.reportsBackground) return;
    // A task that needs a tool call of its own gets it first, so the list can name it.
    this.adoptTasks();
    const lists = this.lists();
    for (const child of [...this.parentsFirst()].reverse()) {
      this.sendAll(
        this.host.background.changed({
          sessionId: child.sessionId,
          items: lists.get(child.sessionId) ?? [],
          state: this.childState(child),
          parentSessionId: child.parentSessionId,
        }),
      );
    }
    this.sendAll(
      this.host.background.changed({
        sessionId: this.host.sessionId,
        items: lists.get(this.host.sessionId) ?? [],
        state: this.host.rootState(),
      }),
    );
    this.host.foregroundRequestsChanged();
  }

  // --- Task events ----------------------------------------------------------------

  private taskStarted(message: Extract<SDKMessage, { subtype: "task_started" }>): void {
    const isAgent = message.task_type === "local_agent" || message.subagent_type !== undefined;
    if (!isAgent) {
      this.followForeground(message);
      this.started.set(message.task_id, {
        ...(message.tool_use_id !== undefined ? { toolUseId: message.tool_use_id } : {}),
        ...(message.parent_task_id !== undefined ? { parentTaskId: message.parent_task_id } : {}),
        ...(message.task_type !== undefined ? { taskType: message.task_type } : {}),
      });
      this.publish();
      return;
    }
    // A subagent that Claude Code does not run in the background blocks the
    // work that waits on it, also before it is announced.
    this.agents.set(message.task_id, {
      parentTaskId: message.parent_task_id,
      background: message.is_backgrounded === true,
    });
    const toolUseId = message.tool_use_id ?? undefined;
    const prompt = nonBlank(message.prompt);
    let child = this.children.get(message.task_id);
    if (child) {
      // A resume: the same child, again, under the call that resumed it.
      if (toolUseId !== undefined) {
        this.childByToolUse.set(toolUseId, child);
        child.launchToolUseId = toolUseId;
      }
      this.startRun(child, prompt, toolUseId);
    } else if (toolUseId !== undefined && this.senderByToolUse.has(toolUseId)) {
      // A SendMessage call resumed an agent that this process does not know,
      // such as one from before a restart.
      this.restoring = this.restore(message.task_id, prompt, toolUseId);
      return;
    } else {
      // A child's parent is the subagent that launched it. One Claude Code
      // no longer tracks, such as one from before a restart, cannot be
      // placed: the child stays unexposed, its traffic the root's.
      if (message.parent_task_id !== undefined && !this.children.has(message.parent_task_id)) {
        this.cancelIfForeground(message.task_id);
        this.host.foregroundRequestsChanged();
        return;
      }
      child = this.newChild(message.task_id, toolUseId, {
        ...(nonBlank(message.description) ? { description: message.description } : {}),
        ...(prompt ? { prompt } : {}),
        ...(nonBlank(message.subagent_type) ? { subagentType: message.subagent_type } : {}),
      });
      if (toolUseId !== undefined) {
        this.pendingByLaunch.delete(toolUseId);
        this.childByToolUse.set(toolUseId, child);
        // The call that launched it names the parent: an Agent or Task call,
        // else a call that a session's stream mapped, such as the Skill call
        // of a forked skill. Without a call, it is the parent task.
        const parent = this.launches.get(toolUseId)?.output.sessionId ?? this.callerOf(toolUseId);
        if (parent !== undefined) this.announce(child, parent);
      } else {
        // No session update may carry a session id before its announcement.
        const parent = message.parent_task_id ?? this.host.sessionId;
        if (parent === this.host.sessionId || this.children.get(parent)?.announced) {
          this.announce(child, parent);
        } else {
          child.awaitedParent = parent;
        }
      }
    }
    // After `startRun`, which clears the stop of the resumed child's last run.
    this.cancelIfForeground(message.task_id);
    this.host.foregroundRequestsChanged();
    this.publish();
  }

  private taskUpdated(message: Extract<SDKMessage, { subtype: "task_updated" }>): void {
    const { task_id: taskId, patch } = message;
    const child = this.children.get(taskId);
    const agent = this.agents.get(taskId);
    if (patch.is_backgrounded !== undefined && agent) {
      agent.background = patch.is_backgrounded;
      this.host.foregroundRequestsChanged();
      this.publish();
    }
    if (patch.status === "completed" || patch.status === "failed" || patch.status === "killed") {
      this.finalWorkflowSnapshot(
        taskId,
        (patch as { terminal?: { workflow_progress?: unknown } }).terminal?.workflow_progress,
      );
    }
    switch (patch.status) {
      case "completed":
      case "failed":
        this.taskEnded(taskId, patch.status, patch.error);
        return;
      case "killed":
        this.taskEnded(taskId, "stopped");
        return;
      case "paused":
      case "running":
      case "pending": {
        const paused = patch.status === "paused";
        const toolCall = this.toolCalls.get(taskId);
        if (toolCall && toolCall.paused !== paused) {
          toolCall.paused = paused;
          toolCall.output.toolCallStatus(toolCall.toolCallId, paused ? "paused" : "in_progress");
        }
        // Claude Code can resume a subagent that ended without a new `task_started`.
        if (patch.status === "running" && child && !child.working) {
          this.agents.set(taskId, { parentTaskId: agent?.parentTaskId, background: true });
          this.startRun(child, undefined, undefined);
        }
        return;
      }
      default:
        return;
    }
  }

  private taskNotification(message: Extract<SDKMessage, { subtype: "task_notification" }>): void {
    const child = this.children.get(message.task_id);
    // The end of an earlier delegation to a resumed child ends nothing: the
    // child and its task belong to the new run.
    const toolUseId = message.tool_use_id ?? undefined;
    if (
      child &&
      toolUseId !== undefined &&
      toolUseId !== child.launchToolUseId &&
      this.childByToolUse.get(toolUseId) === child
    ) {
      return;
    }
    // Recent CLIs can attach final worker states to the notification, after
    // the last task_progress or even after the task left the background list.
    this.finalWorkflowSnapshot(
      message.task_id,
      (message as { workflow_progress?: unknown }).workflow_progress,
    );
    this.taskEnded(message.task_id, message.status);
    for (const child of this.workflows.get(message.task_id)?.workers.values() ?? []) {
      this.workflowTranscripts.forget(child.sessionId);
    }
    this.workflows.delete(message.task_id);
  }

  /**
   * A task's progress report. A workflow's goes on its tool call, as its
   * title and body (`workflowCard`), without changing its status. A report
   * that comes before the call returns waits for the result (see
   * {@link toolResults}), and a report without `workflow_progress` keeps the
   * last phase and agent list. A report that changes nothing on the card
   * sends nothing.
   */
  private taskProgress(message: Extract<SDKMessage, { subtype: "task_progress" }>): void {
    const task = this.level.get(message.task_id);
    if (!task || task.taskType !== "local_workflow") return;
    // The SDK does not type `workflow_progress`; see workflow-progress.ts.
    const workflow = workflowSnapshot(
      (message as { workflow_progress?: unknown }).workflow_progress,
    );
    task.progress = {
      ...task.progress,
      ...taskProgressFields(message),
      ...(workflow ? { workflow } : {}),
    };
    if (this.reportWorkflowCard(message.task_id, task.progress, workflow)) this.publish();
  }

  /** Remember the call's owner even if the task leaves the list before its final snapshot. */
  private observeWorkflow(taskId: string, call: TaskToolCall): void {
    const task = this.level.get(taskId);
    if (task?.taskType !== "local_workflow" || task.workersForgotten || this.workflows.has(taskId))
      return;
    this.workflows.set(taskId, { call, workers: new Map(), slots: new Map() });
  }

  private finalWorkflowSnapshot(taskId: string, rows: unknown): void {
    const workflow = this.workflows.get(taskId);
    const snapshot = workflowSnapshot(rows);
    if (workflow && snapshot) {
      this.reportWorkflowCard(taskId, { ...workflow.progress, workflow: snapshot }, snapshot, true);
    }
  }

  /** Announce children before a replacement tool-card body references them. */
  private reportWorkflowCard(
    taskId: string,
    progress: WorkflowCardProgress,
    snapshot?: WorkflowSnapshot,
    final = false,
  ): boolean {
    const workflow = this.workflows.get(taskId);
    // Only a final snapshot may enrich a call after it ended.
    const call = final ? workflow?.call : this.toolCalls.get(taskId);
    if (!call) return false;
    const afterCard: Array<() => void> = [];
    const changed = !!(
      workflow &&
      snapshot &&
      this.workflowWorkers(taskId, workflow, snapshot, final, afterCard)
    );
    if (workflow) workflow.progress = progress;
    const card = workflowCard(progress, workflow?.workers.keys());
    if (card) {
      const serialized = JSON.stringify(card);
      if (serialized !== call.sentWorkflowCard) {
        call.output.taskToolCallProgress(call.toolCallId, card);
        call.sentWorkflowCard = serialized;
      }
    }
    for (const send of afterCard) send();
    return changed;
  }

  /**
   * Workers have no launch tool_use or independent stopTask target. Their
   * real agent ids and states come from the Workflow's progress entries.
   */
  private workflowWorkers(
    taskId: string,
    workflow: ObservedWorkflow,
    snapshot: WorkflowSnapshot,
    final: boolean,
    afterCard: Array<() => void>,
  ): boolean {
    let changed = false;
    for (const agent of snapshot.agents) {
      const id = agent.agentId;
      const state = workflowWorkerState(agent);
      if (!id || id === this.host.sessionId || !state) continue;
      if (state === "running" && (final || !this.toolCalls.has(taskId))) continue;
      let child = this.children.get(id);
      if (!child) {
        if (agent.index !== undefined) {
          const replaced = workflow.slots.get(agent.index);
          if (replaced) this.loseWorker(replaced);
        }
        child = this.newChild(id, undefined, { name: agent.label });
        child.workflowTaskId = taskId;
        if (agent.index !== undefined) workflow.slots.set(agent.index, child);
        workflow.workers.set(id, child);
        this.open(child, workflow.call.output.sessionId);
      } else if (child.workflowTaskId !== taskId) {
        continue;
      }
      const previous = child.reportedState;
      const output = child.output!;
      const follow = (running: boolean) =>
        this.workflowTranscripts.follow(id, (message) => output.workflowRecord(message), running);
      if (
        previous === undefined &&
        state !== "running" &&
        this.workflowTranscripts.hasMessages(id)
      ) {
        // The first report can already be terminal. Link its session and
        // deliver its recorded work before its idle, without inventing a run.
        this.host.send({ sessionId: child.parentSessionId, update: this.announcement(child) });
        const observed = child;
        afterCard.push(() => {
          follow(false);
          this.endRun(observed, state);
          this.publishConfiguration(observed, undefined);
        });
        changed = true;
        continue;
      }
      if (previous === undefined) afterCard.push(() => follow(state === "running"));
      if (state === "running") {
        // A retry starts a new agent id; an earlier snapshot must not revive one.
        if (child.working) this.reportChild(child);
      } else {
        if (child.unobservable) {
          // A final snapshot can give an outcome after the group left the list.
          child.unobservable = false;
          child.working = true;
        }
        this.endRun(child, state);
      }
      if (previous === undefined) this.publishConfiguration(child, undefined);
      if (previous !== child.reportedState) changed = true;
    }
    return changed;
  }

  /** Losing sight of an attempt or its Workflow does not say how the worker ended. */
  private loseWorker(child: Child): void {
    if (!child.working) return;
    this.workflowTranscripts.stop(child.sessionId);
    child.working = false;
    child.unobservable = true;
    this.reportChild(child);
  }

  /**
   * The task `taskId` ended. Claude Code can report one end twice (a
   * terminal `task_updated` and a `task_notification`), so a second is a
   * no-op, unless it gives the error text of a failure that the first lacked.
   */
  private taskEnded(
    taskId: string,
    status: "completed" | "failed" | "stopped",
    error?: string,
  ): void {
    const child = this.children.get(taskId);
    const foreground = this.agents.get(taskId)?.background === false;
    if (this.agents.delete(taskId)) this.host.foregroundRequestsChanged();
    if (child && !child.announced) {
      this.withdrawChild(child);
    } else if (child) {
      const outcome: IdleOutcome =
        status === "completed"
          ? { stopReason: "end_turn" }
          : status === "stopped"
            ? { stopReason: "cancelled" }
            : {
                stopReason: "error",
                ...(error
                  ? { error: { code: RequestError.internalError().code, message: error } }
                  : {}),
              };
      const held = this.heldEnds.get(taskId);
      if (held) {
        // A second report of an end that waits can give the text of its failure.
        if (
          held.stopReason === "error" &&
          !held.error &&
          outcome.stopReason === "error" &&
          outcome.error
        ) {
          this.heldEnds.set(taskId, outcome);
        }
      } else if (
        child.working &&
        endWaitsForMessages({ launched: child.launchToolUseId !== undefined, foreground })
      ) {
        // The run of a child whose messages Claude Code holds until after
        // its end ends once they came (see `releaseHeldEnds`).
        this.heldEnds.set(taskId, outcome);
      } else {
        this.endRun(child, outcome);
      }
    }
    // A foreground command's output is read no more: a tool call that gets no
    // result, such as one of a reply that Claude Code took back, would
    // otherwise be read until the query ends.
    const commandToolCall = this.started.get(taskId)?.toolUseId;
    if (commandToolCall !== undefined) this.foreground.get(commandToolCall)?.stop();
    this.started.delete(taskId);
    this.endedTasks.add(taskId);
    const terminal = this.terminals.get(taskId);
    if (terminal && !terminal.ending) {
      terminal.ending = true;
      // The rest of the output goes out before the exit, and the list drops
      // the terminal only after its exit.
      void (terminal.tail?.finish() ?? Promise.resolve()).then(() => {
        this.exitTerminal(taskId);
        this.publish();
      });
    }
    for (const worker of this.workflows.get(taskId)?.workers.values() ?? [])
      this.loseWorker(worker);
    if (this.toolCalls.has(taskId)) this.endToolCall(taskId, status);
    this.publish();
  }

  /**
   * Claude Code's live background task set changed. Calls whose task it now
   * names are added to the list, and terminals and tool calls whose tasks it no
   * longer holds ended, without saying how.
   */
  private levelChanged(
    tasks: Array<{
      task_id: string;
      task_type: string;
      description: string;
      parent_task_id?: string;
      ambient?: boolean;
    }>,
  ): void {
    const previous = this.level;
    this.level = new Map(
      tasks.map((task) => [
        task.task_id,
        {
          ambient: task.ambient === true,
          taskType: task.task_type,
          description: task.description,
          ...(task.parent_task_id !== undefined ? { parentTaskId: task.parent_task_id } : {}),
          progress: this.level.get(task.task_id)?.progress,
          workersForgotten: this.level.get(task.task_id)?.workersForgotten,
        },
      ]),
    );
    // A task that left the live set ended, also when no task event said so: a
    // call whose task leaves the level before its result must not be kept.
    for (const taskId of previous.keys()) {
      if (!this.level.has(taskId)) this.endedTasks.add(taskId);
    }
    for (const [taskId, terminal] of this.terminals) {
      if (this.level.get(taskId)?.ambient === false) terminal.leveled = true;
    }
    // A call whose task joined the level after its result is part of that task
    // again: it stays in progress (or paused, as a task update already set it)
    // and the next list names it. When the task is not the call's, the call ends
    // completed, as its result reported it.
    for (const [taskId, call] of this.toolCalls) {
      if (!call.unleveled) continue;
      const task = this.level.get(taskId);
      if (!task) continue;
      call.unleveled = false;
      if (call.toolUse === undefined || !keepsTaskCall(call.toolUse.name, task.taskType)) {
        this.endToolCall(taskId, "completed");
      }
    }
    for (const taskId of [...this.terminals.keys(), ...this.toolCalls.keys()]) {
      // A kept call waits for a later level that names its task.
      if (this.toolCalls.get(taskId)?.unleveled) continue;
      if (!this.level.has(taskId)) this.taskEnded(taskId, "completed");
    }
    this.publish();
  }

  // --- Children ---------------------------------------------------------------------

  /** A new child, not announced, which runs; the messages of its launch that came wait for it. */
  private newChild(
    sessionId: string,
    launchToolUseId: string | undefined,
    task: Child["task"],
  ): Child {
    const pending =
      launchToolUseId !== undefined ? (this.pendingByLaunch.get(launchToolUseId) ?? []) : [];
    const child: Child = {
      sessionId,
      parentSessionId: this.host.sessionId,
      launchToolUseId,
      task,
      announced: false,
      awaitedParent: undefined,
      pending,
      heard: pending.length > 0,
      title: undefined,
      description: undefined,
      working: true,
      unobservable: false,
      reportedState: undefined,
      outcome: undefined,
      openRequests: 0,
      cwd: undefined,
      output: undefined,
      promptIds: new Set(),
      stopped: new Set(),
      endedRuns: new Set(),
      handedBack: new Set(),
    };
    this.children.set(sessionId, child);
    return child;
  }

  /**
   * Restores the agent `agentId`, which the SendMessage call `toolUseId`
   * resumed with `prompt`, as the v1 core does (`NativeSubagentRuntime.restore`):
   * the process does not know it, because it ran before the session was
   * resumed. The session's subagent history (`subagentLineage`) gives the
   * call that launched it and its ancestors. Claude Code sends the resumed
   * run's messages under that launch call's id. Before the agent's traffic,
   * the RFD requires its ancestors, parent before child, so each one that is
   * not announced is, with no state, since nothing says that it runs. Then
   * the agent, running, and the SendMessage call's message to it. The RFD
   * forbids guessing a parent, so an agent that the history cannot place
   * stays unexposed, its traffic the root's.
   */
  private async restore(
    agentId: string,
    prompt: string | undefined,
    toolUseId: string,
  ): Promise<void> {
    const lineage: HistoricalSubagent[] = await subagentLineage(
      this.host.sessionId,
      agentId,
      this.host.logger,
    ).catch((error: unknown) => {
      this.host.logger.error(`Subagent ${agentId}: reading its history failed`, error);
      return [];
    });
    // The session handles no message while the history is read (see `restored`).
    if (this.closed || this.children.has(agentId) || lineage.at(-1)?.agentId !== agentId) {
      this.host.foregroundRequestsChanged();
      return;
    }
    for (const entry of lineage) {
      if (this.children.get(entry.agentId)?.announced) continue;
      const child = this.newChild(entry.agentId, entry.launchId, {
        ...(entry.name ? { name: entry.name } : {}),
        ...(entry.description ? { description: entry.description } : {}),
        ...(entry.agentType ? { subagentType: entry.agentType } : {}),
      });
      this.childByToolUse.set(entry.launchId, child);
      // A hook of the resumed agent may have reported a newer `cwd`.
      if (entry.cwd && this.startedHooks.get(entry.agentId)?.cwd === undefined) {
        this.startedHooks.set(entry.agentId, {
          ...this.startedHooks.get(entry.agentId),
          cwd: entry.cwd,
        });
      }
      const parent = entry.parentAgentId ?? this.host.sessionId;
      if (entry.agentId === agentId) {
        this.announce(child, parent);
      } else {
        child.working = false;
        this.open(child, parent);
        this.host.send({ sessionId: parent, update: this.announcement(child, false) });
      }
    }
    const child = this.children.get(agentId)!;
    this.childByToolUse.set(toolUseId, child);
    child.launchToolUseId = toolUseId;
    this.startRun(child, prompt, toolUseId);
    this.host.foregroundRequestsChanged();
  }

  /** The session whose stream mapped the tool call `toolCallId`, if one did. */
  private callerOf(toolCallId: string): string | undefined {
    if (this.rootOutput.holds(toolCallId)) return this.host.sessionId;
    for (const child of this.children.values()) {
      if (child.output?.holds(toolCallId)) return child.sessionId;
    }
    return undefined;
  }

  /**
   * Ends the runs whose ends waited for their messages (see {@link taskEnded}),
   * when `message` ends their wait (see `endsMessageWait`). Without a
   * message, all of them: the root's turn or the query ended, or the
   * conversation was reset.
   */
  private releaseHeldEnds(message?: SDKMessage): void {
    if (this.heldEnds.size === 0) return;
    for (const [agentId, outcome] of [...this.heldEnds]) {
      const child = this.children.get(agentId);
      if (!endsMessageWait(message, child?.heard === true)) continue;
      this.heldEnds.delete(agentId);
      if (child) this.endRun(child, outcome);
      this.publish();
    }
  }

  /**
   * A message of a subagent, by its `parent_tool_use_id`: it goes to the
   * child's stream, or waits for the child's announcement. One whose
   * `parent_tool_use_id` is no Agent or Task call goes by its `agent_id`: a
   * forked skill that the user typed sends `forked-command-<skill>` for every
   * run of the skill. A message of an agent that neither names is the root's.
   */
  private childMessage(message: SDKMessage & { parent_tool_use_id: string | null }): boolean {
    const launchId = message.parent_tool_use_id;
    if (launchId === null) return false;
    const agentId = (message as { agent_id?: unknown }).agent_id;
    const child =
      this.childByToolUse.get(launchId) ??
      (typeof agentId === "string" && !this.launches.has(launchId)
        ? this.children.get(agentId)
        : undefined);
    if (child) child.heard = true;
    if (child?.announced) {
      this.deliver(child, message);
      return true;
    }
    if (!child && !this.launches.has(launchId)) return false;
    const pending = child?.pending ?? this.pendingByLaunch.get(launchId) ?? [];
    if (!child) this.pendingByLaunch.set(launchId, pending);
    if (pending.length < MAX_PENDING_MESSAGES) pending.push(message);
    else this.host.logger.error(`Subagent of ${launchId}: dropping a message before its start`);
    return true;
  }

  /** Sends a message of the announced `child` to its stream. */
  private deliver(child: Child, message: SDKMessage): void {
    const output = child.output!;
    switch (message.type) {
      case "stream_event":
        if (message.event.type === "message_start") {
          this.reportModel(child, message.event.message.model);
        }
        output.streamEvent(message);
        return;
      case "assistant":
        this.reportModel(child, message.message.model);
        output.assistant(message);
        return;
      case "tool_progress":
        output.toolProgress(message);
        return;
      case "user": {
        // Its prompts are the delegations, which go out as session messages.
        // Its other text is Claude Code's, such as "[Request interrupted by
        // user]", which the child's session does not show.
        const content = message.message.content;
        if (Array.isArray(content) && content.some((block) => block.type === "tool_result")) {
          // The session handles its next message after the restore (see `restored`).
          const restoring = this.restoreResumed(output, message);
          if (restoring) this.restoring = restoring.then(() => this.toolResults(output, message));
          else this.toolResults(output, message);
        }
        return;
      }
      default:
        return;
    }
  }

  /**
   * Announces `child` on `parentSessionId`, running, with its parent's
   * labels for it, then sends its prompt as the parent's message to it, and
   * the messages that came before.
   */
  private announce(child: Child, parentSessionId: string): void {
    const identity = this.open(child, parentSessionId);
    child.reportedState = "running";
    const state = stateObject("running", undefined);
    this.host.send({ sessionId: parentSessionId, update: { ...this.announcement(child), state } });
    this.host.send({
      sessionId: child.sessionId,
      update: { sessionUpdate: "state_update", ...state } as v2.SessionUpdate,
    });
    const prompt = child.task.prompt ?? identity?.prompt;
    // The prompt replaces an Agent or Task call in the parent's transcript.
    // Another call that launched the child, such as a Skill call, stays
    // shown there, so the prompt is the child's incoming message only.
    const replacesCall =
      child.launchToolUseId !== undefined && this.launches.has(child.launchToolUseId);
    if (prompt) {
      this.sendPrompt(child, prompt, child.launchToolUseId, parentSessionId, replacesCall);
    }
    // What its hooks reported before, after the prompt.
    this.publishConfiguration(child, undefined);
    const pending = child.pending;
    child.pending = [];
    for (const message of pending) this.deliver(child, message);
    for (const waiting of [...this.children.values()]) {
      if (!waiting.announced && waiting.awaitedParent === child.sessionId) {
        waiting.awaitedParent = undefined;
        this.announce(waiting, child.sessionId);
      }
    }
  }

  /**
   * Makes `child` a session of `parentSessionId`, with its parent's labels
   * for it, its `cwd` and its output. Returns the identity of its launch.
   */
  private open(child: Child, parentSessionId: string): SubagentIdentity | undefined {
    const launch =
      child.launchToolUseId !== undefined ? this.launches.get(child.launchToolUseId) : undefined;
    const identity = launch?.identity;
    const hook = this.startedHooks.get(child.sessionId);
    this.startedHooks.delete(child.sessionId);
    const labels = rfdLabels(
      identity?.name ?? child.task.name,
      identity?.subagentType ?? child.task.subagentType ?? hook?.agentType,
      identity?.description ?? child.task.description,
    );
    child.parentSessionId = parentSessionId;
    child.title = labels.title;
    child.description = labels.description;
    const parentCwd = this.cwdOf(parentSessionId);
    child.cwd = hook?.cwd && !sameDirectory(hook.cwd, parentCwd) ? hook.cwd : undefined;
    const output = new SessionOutput(
      child.sessionId,
      child.cwd ?? parentCwd,
      this.host.translator,
      (update) => this.host.send({ sessionId: child.sessionId, update }),
      this.host.logger,
      { subagent: true, taskState: childTaskState(this.rootOutput.taskState) },
    );
    if (child.workflowTaskId === undefined)
      output.route = (notification) => this.route(output, notification, child);
    child.output = output;
    child.announced = true;
    // Before the messages that waited for the announcement go out.
    this.cancelIfForeground(child.sessionId);
    return identity;
  }

  /**
   * A message delegated to `child`, with the id of the call that sent it. A
   * launch's prompt replaces its call (`linked`): it goes out as the
   * sender's outgoing message and the child's incoming one.
   */
  private sendPrompt(
    child: Child,
    text: string,
    toolUseId: string | undefined,
    sender: string | undefined,
    linked: boolean,
  ): void {
    const messageId = toolUseId ?? `${child.sessionId}:prompt:${child.promptIds.size + 1}`;
    if (child.promptIds.has(messageId)) return;
    child.promptIds.add(messageId);
    if (linked && toolUseId !== undefined && sender !== undefined) {
      const [outgoing, incoming] = linkedSessionMessages(toolUseId, sender, child.sessionId, text);
      this.outputOf(sender)?.emitV1([outgoing!]);
      child.output!.emitV1([incoming!]);
      return;
    }
    child.output!.emitV1([
      {
        sessionId: child.sessionId,
        update: {
          sessionUpdate: "session_message",
          messageId,
          ...(sender !== undefined ? { senderSessionId: sender } : {}),
          recipientSessionId: child.sessionId,
          content: [{ type: "text", text }],
        },
      },
    ]);
  }

  /**
   * Rewrites an update of `output`, the output of the root or of `child`: an
   * update of an Agent or Task call goes out as {@link launchUpdate} says,
   * and Claude Code's late result of a call that the child's stop ended
   * goes nowhere. A tool call that the client is shown and that operates on
   * an announced child of another session gets the RFD's `session` reference
   * (see {@link withTarget}).
   */
  private route(
    output: SessionOutput,
    notification: AcpSessionNotification,
    child: Child | undefined,
  ): AcpSessionNotification[] {
    return this.routed(output, notification, child).map((shown) =>
      this.withTarget(shown, output.sessionId),
    );
  }

  /**
   * `notification`, an update that the client is shown on the session
   * `shownOn`, with a `session` reference when it is of a TaskStop or
   * SendMessage call that names an announced child by its agent id, of a
   * SendMessage call that resumed one and stays shown (see
   * {@link requestShows}), or of the call that launched one and is no Agent
   * or Task call, such as the Skill call of a forked skill, as on v1
   * (`NativeSubagentRuntime.withTarget`).
   */
  private withTarget(
    notification: AcpSessionNotification,
    shownOn: string,
  ): AcpSessionNotification {
    const { update } = notification;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return notification;
    }
    const agentId = this.targetByToolCall.get(update.toolCallId);
    if (FINAL_STATUSES.has(update.status)) this.targetByToolCall.delete(update.toolCallId);
    const child =
      this.childByToolUse.get(update.toolCallId) ??
      (agentId !== undefined ? this.children.get(agentId) : undefined);
    if (!child?.announced || child.sessionId === shownOn) return notification;
    return withSessionReference(notification, child.sessionId);
  }

  private routed(
    output: SessionOutput,
    notification: AcpSessionNotification,
    child: Child | undefined,
  ): AcpSessionNotification[] {
    const { update } = notification;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return [notification];
    }
    if (child?.stopped.has(update.toolCallId)) return [];
    const toolName = (update._meta?.claudeCode as { toolName?: unknown } | undefined)?.toolName;
    const agentId = targetAgentId(toolName, update.rawInput);
    if (agentId !== undefined) this.targetByToolCall.set(update.toolCallId, agentId);
    if (toolName === "SendMessage") this.senderByToolUse.set(update.toolCallId, output.sessionId);
    const message =
      this.sendMessageUpdate(output, notification, toolName) ??
      (child ? this.handbackUpdate(child, notification, toolName) : undefined);
    if (message) return message;
    let launch = this.launches.get(update.toolCallId);
    if (!launch) {
      if (!isNativeSubagentControlTool(toolName)) return [notification];
      launch = {
        toolUseId: update.toolCallId,
        output,
        identity: undefined,
        initial: undefined,
        ended: false,
      };
      this.launches.set(launch.toolUseId, launch);
    }
    return this.launchUpdate(launch, notification);
  }

  /**
   * An update of an Agent or Task call. Its child, if it started, is
   * announced at the call's first update. The call goes out only once it
   * ends without an announced child. A foreground child's answer, the
   * completed result, is its reply to the parent. The result of a background
   * launch is no answer (see `NativeSubagentRuntime.routeRfdLaunch`).
   */
  private launchUpdate(
    launch: Launch,
    notification: AcpSessionNotification,
  ): AcpSessionNotification[] {
    const update = notification.update as Extract<
      AcpSessionNotification["update"],
      { sessionUpdate: "tool_call" | "tool_call_update" }
    >;
    if (update.sessionUpdate === "tool_call") launch.initial ??= notification;
    const identity = subagentIdentity(update.rawInput);
    if (identity) launch.identity = mergeSubagentIdentity(launch.identity, identity);
    const child = this.childByToolUse.get(launch.toolUseId);
    if (child && !child.announced) this.announce(child, launch.output.sessionId);
    if (!FINAL_STATUSES.has(update.status) || launch.ended) return [];
    launch.ended = true;
    if (child?.announced) {
      // A run that handed back its report has none in its result.
      if (
        update.status !== "completed" ||
        this.agents.get(child.sessionId)?.background ||
        child.handedBack.has(launch.toolUseId)
      ) {
        return [];
      }
      const reply = launchReply(launch.toolUseId, child.sessionId, child.parentSessionId, update);
      return reply ? [reply] : [];
    }
    // No child came, or it ended unexposed: its messages are dropped with it.
    this.pendingByLaunch.delete(launch.toolUseId);
    return [unexposedControlFallback(launch.initial, notification, launch.output.sessionId)];
  }

  /**
   * An update of a SendMessage call, which its message replaces once it
   * reaches an announced child (see {@link startRun}): the sender's outgoing
   * view and the child's incoming one. Claude Code reports that delivery
   * before the call's final update. A call whose message reached no announced
   * child, such as one to the parent, is shown after all, with its final
   * status. Undefined for any other update.
   */
  private sendMessageUpdate(
    output: SessionOutput,
    notification: AcpSessionNotification,
    toolName: unknown,
  ): AcpSessionNotification[] | undefined {
    const update = notification.update as ToolCallUpdate;
    // A call that its permission request showed (see `requestShows`).
    if (this.shownSendMessages.has(update.toolCallId)) {
      if (FINAL_STATUSES.has(update.status)) this.shownSendMessages.delete(update.toolCallId);
      return [notification];
    }
    let call = this.hiddenSendMessages.get(update.toolCallId);
    if (!call) {
      if (update.sessionUpdate !== "tool_call" || toolName !== "SendMessage") return undefined;
      call = { initial: notification, sender: output.sessionId, delivered: false };
      this.hiddenSendMessages.set(update.toolCallId, call);
    }
    if (!FINAL_STATUSES.has(update.status)) return [];
    this.hiddenSendMessages.delete(update.toolCallId);
    if (call.delivered) return [];
    return [unexposedControlFallback(call.initial, notification, call.sender)];
  }

  /**
   * An update of a SubagentHandback call of the announced `child`, which its
   * report replaces: the child's message to its parent, the outgoing view on
   * the child and the incoming one on the parent. Its run's result is then no
   * reply. A call that failed delivered nothing, so the child is shown the
   * call after all. Undefined for any other update.
   */
  private handbackUpdate(
    child: Child,
    notification: AcpSessionNotification,
    toolName: unknown,
  ): AcpSessionNotification[] | undefined {
    const update = notification.update as ToolCallUpdate;
    let handback = this.handbacks.get(update.toolCallId);
    if (!handback) {
      if (toolName !== HANDBACK_TOOL) return undefined;
      const parentToolUseId = (
        update._meta?.claudeCode as { parentToolUseId?: string | null } | undefined
      )?.parentToolUseId;
      const delegationId = parentToolUseId ?? child.launchToolUseId;
      handback = {
        initial: notification,
        ...(delegationId !== undefined ? { delegationId } : {}),
      };
      this.handbacks.set(update.toolCallId, handback);
    }
    handback.message = handbackMessage(update.rawInput) ?? handback.message;
    if (!FINAL_STATUSES.has(update.status)) return [];
    this.handbacks.delete(update.toolCallId);
    if (update.status !== "completed" || !handback.message) {
      return [unexposedControlFallback(handback.initial, notification, child.sessionId)];
    }
    this.publishHandback(
      child,
      handback.delegationId ?? update.toolCallId,
      handback.message,
      update.toolCallId,
    );
    return [];
  }

  /** A launch result carries the report when Claude Code sends no child stream. */
  private handbackResult(
    output: SessionOutput,
    message: SDKUserMessage,
    results: ToolResultBlock[],
  ): void {
    if (results.length !== 1 || results[0]!.is_error) return;
    const text = handbackReportText(message.tool_use_result);
    if (text === undefined) return;
    const launchId = results[0]!.tool_use_id;
    const child = this.childByToolUse.get(launchId);
    if (!child || child.handedBack.has(launchId)) return;
    if (!child.announced) this.announce(child, output.sessionId);
    this.publishHandback(child, launchId, text, `${launchId}:handback`);
  }

  private publishHandback(
    child: Child,
    delegationId: string,
    text: string,
    messageId: string,
  ): void {
    child.handedBack.add(delegationId);
    const [outgoing, incoming] = linkedSessionMessages(
      messageId,
      child.sessionId,
      child.parentSessionId,
      text,
    );
    // Sent in order: each output routes its updates after the preceding ones.
    child.output!.emitV1([outgoing!]);
    this.outputOf(child.parentSessionId)?.emitV1([incoming!]);
  }

  /**
   * A SendMessage result that reports the agent it resumed (`resumedAgentId`):
   * the call is the child's delegation, which it takes unless the run of that
   * call ended already, as on v1 (`sendMessageResumed`). Claude Code
   * can resume a child without a new `task_started`.
   */
  private sendMessageResumed(
    message: SDKUserMessage,
    results: ToolResultBlock[],
    toolUses: ReturnType<SessionOutput["toolUses"]>,
  ): void {
    const agentId = resumedNativeSubagentId(message.tool_use_result);
    const child = agentId !== undefined ? this.children.get(agentId) : undefined;
    if (!child?.announced) return;
    const resume = sendMessageResume(
      toolUses,
      child.sessionId,
      results.map((block) => block.tool_use_id),
    );
    if (resume && child.endedRuns.has(resume.toolUseId)) return;
    if (!this.agents.has(child.sessionId)) {
      this.agents.set(child.sessionId, { parentTaskId: undefined, background: true });
    }
    if (resume) {
      this.childByToolUse.set(resume.toolUseId, child);
      child.launchToolUseId = resume.toolUseId;
    }
    this.startRun(child, resume?.text, resume?.toolUseId);
  }

  /** A child that ended before its announcement stays unexposed, and is forgotten. */
  private withdrawChild(child: Child): void {
    this.children.delete(child.sessionId);
    this.configs.forget(child.sessionId);
    this.startedHooks.delete(child.sessionId);
    for (const [toolUseId, owner] of this.childByToolUse) {
      if (owner === child) this.childByToolUse.delete(toolUseId);
    }
    this.cancelledAgents.delete(child.sessionId);
  }

  /** A new run of the announced `child`, with the prompt that the call `toolUseId` sent it. */
  private startRun(child: Child, prompt: string | undefined, toolUseId: string | undefined): void {
    if (!child.announced) return;
    if (!child.working) {
      child.working = true;
      child.outcome = undefined;
      this.cancelledAgents.delete(child.sessionId);
      this.reportChild(child);
    }
    if (prompt && toolUseId !== undefined) {
      // The message of a SendMessage call that the client is not shown replaces it.
      const call = this.hiddenSendMessages.get(toolUseId);
      this.sendPrompt(
        child,
        prompt,
        toolUseId,
        call?.sender ?? this.senderByToolUse.get(toolUseId),
        call !== undefined,
      );
      if (call) call.delivered = true;
    }
    this.publish();
  }

  /**
   * A run of `child` ended: its unfinished tool calls get their final status,
   * except its background work, then its idle goes out, as v2 asks. A stopped
   * run's end `cancelled`, and a failed run's `failed`. At a completed end, a
   * tool call that Claude dropped before it ran ends `cancelled`, as on the
   * root (see `SessionOutput.closeUnfinished`).
   */
  private endRun(child: Child, outcome: IdleOutcome): void {
    if (!child.working) {
      // A later report of the same failure can give its error text.
      if (
        outcome.stopReason === "error" &&
        outcome.error &&
        child.outcome?.stopReason === "error" &&
        !child.outcome.error
      ) {
        child.outcome = outcome;
        this.sendChildState(child, "idle");
      }
      return;
    }
    const keep = this.backgroundWork(child.sessionId);
    if (outcome.stopReason === "end_turn") {
      child.output!.closeUnfinished(false, keep);
    } else {
      const status = outcome.stopReason === "cancelled" ? "cancelled" : "failed";
      const ended = child.output!.finishUnfinished(status, keep, { exitTerminals: true });
      for (const toolCallId of ended) child.stopped.add(toolCallId);
    }
    child.working = false;
    child.outcome = outcome;
    child.output!.cancelled = false;
    if (child.launchToolUseId !== undefined) child.endedRuns.add(child.launchToolUseId);
    this.reportChild(child);
    this.cancelledAgents.delete(child.sessionId);
  }

  /** The tool calls and terminals of `sessionId` that go on in the background. */
  backgroundWork(sessionId: string): Set<string> {
    const work = this.backgroundCalls(sessionId);
    for (const terminal of this.terminals.values()) {
      if (terminal.output.sessionId === sessionId) work.add(terminal.toolCallId);
    }
    return work;
  }

  /**
   * Rewrites a replayed update of `sessionId`'s background work as the live
   * tool result was (see `toolResult`): a running task's tool call stays
   * `in_progress`. The replayed result of a running command shows the
   * placeholder again, so its output goes out again after the replay.
   */
  replayedBackground(
    sessionId: string,
  ): (notification: AcpSessionNotification) => AcpSessionNotification {
    for (const terminal of this.terminals.values()) {
      if (terminal.output.sessionId === sessionId) terminal.tail?.restart();
    }
    const toolCalls = this.backgroundCalls(sessionId);
    type Notification = Parameters<typeof withRunningToolCall>[0];
    return (notification) =>
      withRunningToolCall(notification as Notification, toolCalls) as AcpSessionNotification;
  }

  private childState(child: Child): ChildState {
    if (child.unobservable) return "unknown";
    if (!child.working) return "idle";
    return child.openRequests > 0 ? "requires_action" : "running";
  }

  /** Sends the child's state on its stream and in its parent's mirror, when it changed. */
  private reportChild(child: Child): void {
    if (!child.announced) return;
    const state = this.childState(child);
    if (state === child.reportedState) return;
    // A cancel withdrew the open requests: the run is stopping, and its idle follows.
    if (
      child.reportedState === "requires_action" &&
      state === "running" &&
      this.cancelledAgents.has(child.sessionId)
    ) {
      return;
    }
    this.sendChildState(child, state);
  }

  private sendChildState(
    child: Child,
    state: ChildState,
    capabilities?: { capabilities: null },
  ): void {
    const first = child.reportedState === undefined;
    child.reportedState = state;
    const snapshot = stateObject(state, state === "idle" ? child.outcome : undefined);
    this.host.send({
      sessionId: child.parentSessionId,
      update: {
        sessionUpdate: "subagent_update",
        sessionId: child.sessionId,
        ...(first && child.workflowTaskId !== undefined ? this.announcement(child) : {}),
        ...capabilities,
        state: snapshot,
      },
    });
    this.host.send({
      sessionId: child.sessionId,
      update: { sessionUpdate: "state_update", ...snapshot } as v2.SessionUpdate,
    });
  }

  /**
   * Runs `send` as an open request of the agent `agentId` (see
   * {@link RequestTarget.openRequest}). While it is open, `announced`, the
   * child session it goes to, is `requires_action`, and the work that waits
   * on the agent is too. After the root closed, or while a cancel stops the
   * agent's run, `send` runs with an aborted signal and the request does not
   * count as open.
   */
  private async agentRequest<T>(
    agentId: string,
    announced: Child | undefined,
    toolSignal: AbortSignal,
    send: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.closed || this.cancelledAgents.has(agentId)) return send(AbortSignal.abort());
    const abort = new AbortController();
    const signal = AbortSignal.any([toolSignal, abort.signal]);
    const requests = this.agentRequests.get(agentId) ?? new Set();
    this.agentRequests.set(agentId, requests);
    requests.add(abort);
    if (announced) {
      announced.openRequests++;
      this.reportChild(announced);
    }
    this.host.foregroundRequestsChanged();
    try {
      return await send(signal);
    } finally {
      requests.delete(abort);
      if (requests.size === 0) this.agentRequests.delete(agentId);
      this.host.foregroundRequestsChanged();
      if (announced) {
        announced.openRequests--;
        this.reportChild(announced);
      }
    }
  }

  /** Set by the session: sends a permission request to the client. */
  hostRequest!: (
    request: v2.RequestPermissionRequest,
    signal: AbortSignal,
  ) => Promise<v2.RequestPermissionResponse>;

  /**
   * While the root's cancel is in effect, the agent `agentId`, when the root
   * waits on it, is stopped with the root's work (see {@link cancelForeground}).
   */
  private cancelIfForeground(agentId: string): void {
    if (!this.rootCancelling || !this.waitsOn(agentId, undefined)) return;
    this.withdraw(agentId);
    this.foregroundCancelled.add(agentId);
    const output = this.children.get(agentId)?.output;
    if (output) output.cancelled = true;
  }

  /** Withdraws the open requests of the agent `agentId`, whose run a cancel stops. */
  private withdraw(agentId: string): void {
    this.cancelledAgents.add(agentId);
    for (const abort of this.agentRequests.get(agentId) ?? []) abort.abort();
  }

  /**
   * Whether the work of `sessionId` (the root when undefined) waits on the
   * agent `agentId`: the agent is that session's, or each agent from it up to
   * that session runs in the foreground of its parent.
   */
  private waitsOn(agentId: string, sessionId: string | undefined): boolean {
    const seen = new Set<string>();
    for (let id: string | undefined = agentId; id !== undefined && !seen.has(id);) {
      if (id === sessionId) return true;
      seen.add(id);
      const task = this.agents.get(id);
      if (!task || task.background) return false;
      id = task.parentTaskId;
    }
    return sessionId === undefined;
  }

  /**
   * Reports the model of a child response as the entry of the root's `model`
   * option that matches it, else as the id, in the child's configuration.
   * The child gets no model before its first response, and the client gets
   * its configuration again only when it changes.
   */
  private reportModel(child: Child, model: string | undefined): void {
    const entry = responseModelEntry(model, this.host.models());
    if (!entry || !this.configs.take(child.sessionId, [childModelOption(entry)])) return;
    this.publishConfiguration(
      child,
      child.launchToolUseId !== undefined
        ? { claudeCode: { parentToolUseId: child.launchToolUseId } }
        : undefined,
    );
  }

  /** Sends the configuration of the announced `child`, when the client does not hold it. */
  private publishConfiguration(child: Child, meta: Record<string, unknown> | undefined): void {
    const configOptions = this.configs.unsent(child.sessionId);
    if (!configOptions) return;
    child.output!.emitV1([
      {
        sessionId: child.sessionId,
        update: {
          sessionUpdate: "config_option_update",
          configOptions,
          ...(meta ? { _meta: meta } : {}),
        },
      },
    ]);
  }

  private reportCwd(child: Child, cwd: string): void {
    const parentCwd = this.cwdOf(child.parentSessionId);
    const next = sameDirectory(cwd, parentCwd) ? undefined : cwd;
    if (next === child.cwd) return;
    child.cwd = next;
    this.host.send({
      sessionId: child.parentSessionId,
      update: { sessionUpdate: "subagent_update", sessionId: child.sessionId, cwd: next ?? null },
    });
  }

  /** The working directory of the root or of an announced child. */
  private cwdOf(sessionId: string): string {
    const child = this.children.get(sessionId);
    if (!child?.announced) return this.host.cwd;
    return child.cwd ?? this.cwdOf(child.parentSessionId);
  }

  private outputOf(sessionId: string): SessionOutput | undefined {
    if (sessionId === this.host.sessionId) return this.rootOutput;
    return this.children.get(sessionId)?.output;
  }

  /**
   * The announcement of `child`, with its `cancel` capability unless
   * `cancellable` is false: a restored ancestor, which nothing says runs.
   */
  private announcement(
    child: Child,
    cancellable = true,
  ): Extract<v2.SessionUpdate, { sessionUpdate: "subagent_update" }> {
    return {
      sessionUpdate: "subagent_update",
      sessionId: child.sessionId,
      ...(child.title !== undefined ? { title: child.title } : {}),
      ...(child.description !== undefined ? { description: child.description } : {}),
      ...(child.cwd !== undefined ? { cwd: child.cwd } : {}),
      // `session/cancel` of the child stops its run (`stopTask`).
      ...(cancellable && child.workflowTaskId === undefined
        ? { capabilities: { cancel: {} } }
        : {}),
    };
  }

  /** The announced children, each after its parent. */
  private parentsFirst(): Child[] {
    const ordered: Child[] = [];
    const visit = (sessionId: string) => {
      for (const child of this.children.values()) {
        if (!child.announced || child.parentSessionId !== sessionId) continue;
        ordered.push(child);
        visit(child.sessionId);
      }
    };
    visit(this.host.sessionId);
    return ordered;
  }

  // --- Lists ------------------------------------------------------------------------

  /**
   * The `background` list of each session, from Claude Code's live background
   * tasks: its background terminals, tool calls and other tasks, and its
   * children that work in the background or have background work of their
   * own. A child that foreground work waits for is not listed, also when it
   * has background work of its own: `session/cancel` stops it, and a listed
   * item goes on after a cancel. Claude Code marks its housekeeping
   * `ambient`, which is left out, except a task that a tool call started. A
   * task that a tool call started is part of that call until the call
   * returns, and is not listed.
   */
  private lists(): Map<string, BackgroundItem[]> {
    const lists = new Map<string, BackgroundItem[]>([[this.host.sessionId, []]]);
    const children = this.parentsFirst();
    for (const child of children) lists.set(child.sessionId, []);
    for (const [taskId, task] of this.level) {
      const toolCall = this.toolCalls.get(taskId);
      if (toolCall) {
        lists
          .get(toolCall.output.sessionId)
          ?.push({ type: "tool_call", toolCallId: toolCall.toolCallId });
        continue;
      }
      if (task.ambient) continue;
      const terminal = this.terminals.get(taskId);
      if (terminal) {
        lists
          .get(terminal.output.sessionId)
          ?.push({ type: "terminal", terminalId: terminal.toolCallId });
        continue;
      }
      // Any other task is listed by the tool call that `adoptTasks` starts
      // for it, or is not background work. A subagent is listed below, as
      // its session.
    }
    // A terminal whose task left the level is listed until its exit, which
    // waits for the rest of its output.
    for (const [taskId, terminal] of this.terminals) {
      if (terminal.ending && terminal.leveled && !this.level.has(taskId)) {
        lists
          .get(terminal.output.sessionId)
          ?.push({ type: "terminal", terminalId: terminal.toolCallId });
      }
    }
    // Deeper children first: a child's own list is whole before its parent's reads it.
    for (const child of [...children].reverse()) {
      const task = this.level.get(child.workflowTaskId ?? child.sessionId);
      const inBackground = child.working && task !== undefined && !task.ambient;
      const waitedFor = child.working && this.agents.get(child.sessionId)?.background === false;
      if (inBackground || (!waitedFor && (lists.get(child.sessionId)?.length ?? 0) > 0)) {
        lists.get(child.parentSessionId)?.push({ type: "subagent", sessionId: child.sessionId });
      }
    }
    return lists;
  }

  /**
   * Starts a tool call for each live task that no terminal or tool call
   * stands for yet: v2 lists background work only by an entity the client
   * knows. Such a task is one that no tool call started, such as one a hook
   * started, or one whose tool call returned, with its final status, before
   * the task started. The call (`task_<taskId>`) has the task's description
   * as its title, is `in_progress`, and ends with the task. A task of an
   * announced subagent gets its call on the subagent's session. Ambient
   * tasks are housekeeping and get no call. {@link publish} calls it before
   * each list it publishes, so the call comes before the first list that
   * names it, as v2 requires.
   */
  private adoptTasks(): void {
    for (const [taskId, task] of this.level) {
      if (task.ambient || this.toolCalls.has(taskId) || this.terminals.has(taskId)) continue;
      // A command without a terminal yet is one that foreground work waits on.
      // A subagent is listed as its session.
      if (task.taskType === "local_bash" || task.taskType === "local_agent") continue;
      // A task usually joins the level before its `task_started` and the tool
      // call that starts it returns, but not always: a call that arrived before
      // its task joined the level is kept unleveled (see `toolResults`).
      const started = this.started.get(taskId);
      if (!started || (started.toolUseId && !this.returned.has(started.toolUseId))) continue;
      const parent = task.parentTaskId ? this.children.get(task.parentTaskId) : undefined;
      const output = (parent?.announced ? parent.output : undefined) ?? this.rootOutput;
      const toolCallId = `task_${taskId}`;
      const call = { toolCallId, output, title: task.description, paused: false };
      this.toolCalls.set(taskId, call);
      output.taskToolCall(taskToolCall(toolCallId, task.description));
      // A parent task id can name a child we have not announced. Its fallback
      // card on the root does not make the root the workers' parent.
      if (task.taskType === "local_workflow" && (!task.parentTaskId || parent?.announced)) {
        this.observeWorkflow(taskId, call);
        if (task.progress) this.reportWorkflowCard(taskId, task.progress, task.progress.workflow);
      }
    }
  }

  /**
   * The task of the terminal or tool call `target` that `sessionId` lists.
   * None for a terminal whose command ended: it is listed until the rest of
   * its output went out, and there is nothing left to stop.
   */
  private listedTask(
    sessionId: string,
    target: { terminalId: string } | { toolCallId: string },
  ): string | undefined {
    if (!this.host.reportsBackground) return undefined;
    const listed = this.lists().get(sessionId) ?? [];
    return "terminalId" in target
      ? listed.some((item) => item.type === "terminal" && item.terminalId === target.terminalId)
        ? [...this.terminals].find(([, t]) => t.toolCallId === target.terminalId && !t.ending)?.[0]
        : undefined
      : listed.some((item) => item.type === "tool_call" && item.toolCallId === target.toolCallId)
        ? [...this.toolCalls].find(([, t]) => t.toolCallId === target.toolCallId)?.[0]
        : undefined;
  }

  /**
   * Starts reading the output of the foreground command that the task
   * `started` runs (see `foregroundCommandToolCall`) into its terminal, until
   * its tool result or the end of its task (see {@link TaskOutputPoll}). A
   * subagent's command goes to the subagent's session, and gets no poll
   * before that session is announced.
   */
  private followForeground(started: Extract<SDKMessage, { subtype: "task_started" }>): void {
    const read = this.host.taskOutput();
    const toolCallId = foregroundCommandToolCall(started);
    if (!read || toolCallId === undefined || this.foreground.has(toolCallId)) return;
    const parent =
      started.parent_task_id === undefined ? undefined : this.children.get(started.parent_task_id);
    const output = started.parent_task_id === undefined ? this.rootOutput : parent?.output;
    if (!output?.holds(toolCallId) || !isCommandTool(output.toolUses()[toolCallId]?.name)) return;
    const taskId = started.task_id;
    this.foreground.set(
      toolCallId,
      new TaskOutputPoll(
        () => read(taskId),
        async (text) => output.emitV1([terminalOutput(output.sessionId, toolCallId, text)]),
      ),
    );
  }

  /** Stops the output polls of the foreground commands: the query or the session ended. */
  private stopForeground(): void {
    for (const poll of this.foreground.values()) poll.stop();
    this.foreground.clear();
  }

  private followOutput(taskId: string, outputFilePath: string | undefined): void {
    const terminal = this.terminals.get(taskId);
    if (!terminal || !outputFilePath || !this.host.reportsBackground) return;
    terminal.tail = new BackgroundOutputTail(outputFilePath, async (output) =>
      terminal.output.emitV1([
        terminalOutput(terminal.output.sessionId, terminal.toolCallId, output),
      ]),
    );
  }

  private exitTerminal(taskId: string): void {
    const terminal = this.terminals.get(taskId);
    if (!terminal) return;
    this.terminals.delete(taskId);
    terminal.output.emitV1([
      {
        sessionId: terminal.output.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: terminal.toolCallId,
          _meta: {
            terminal_exit: { terminal_id: terminal.toolCallId, exit_code: null, signal: null },
          },
        },
      },
    ]);
  }

  private endToolCall(taskId: string, status: "completed" | "failed" | "stopped"): void {
    const toolCall = this.toolCalls.get(taskId);
    if (!toolCall) return;
    this.toolCalls.delete(taskId);
    toolCall.output.toolCallStatus(
      toolCall.toolCallId,
      status === "stopped" ? "cancelled" : status,
    );
  }

  private sendAll(notifications: v2.UpdateSessionNotification[]): void {
    for (const notification of notifications) this.host.send(notification);
  }
}

/**
 * The `tool_call` that the adapter starts for a task (see
 * `SessionTasks.adoptTasks`). Claude Code's tool use ids start with `toolu_`,
 * so `task_<taskId>` names no other call.
 */
function taskToolCall(
  toolCallId: string,
  title: string | undefined,
): Extract<ToolCallUpdate, { sessionUpdate: "tool_call" }> {
  return {
    sessionUpdate: "tool_call",
    toolCallId,
    title: title || "Background task",
    kind: "other",
    status: "in_progress",
  };
}

/**
 * Whether two paths name one directory, also through a symlink: a hook's
 * `cwd` is the real path, such as `/private/tmp/project` for `/tmp/project`.
 */
export function sameDirectory(left: string, right: string): boolean {
  const real = (directory: string) => {
    try {
      return fs.realpathSync.native(directory);
    } catch {
      return path.resolve(directory);
    }
  };
  return path.resolve(left) === path.resolve(right) || real(left) === real(right);
}

/** A child's state as a `StateUpdate`: an idle with how its last run ended. */
function stateObject(state: ChildState, outcome: IdleOutcome | undefined): v2.StateUpdate {
  switch (state) {
    case "running":
      return { state: "running" };
    case "requires_action":
      return { state: "requires_action" };
    case "unknown":
      return { state: "unknown" };
    default:
      return { state: "idle", ...(outcome ?? {}) } as v2.StateUpdate;
  }
}

/** A worker's own reported outcome, independent of the outer Workflow task. */
export function workflowWorkerState(agent: WorkflowAgent): "running" | IdleOutcome | undefined {
  switch (agent.state) {
    case "start":
    case "progress":
      return "running";
    case "done":
      return { stopReason: "end_turn" };
    case "error":
      if (agent.skipped || agent.endedWithRun === "stopped") return { stopReason: "cancelled" };
      return {
        stopReason: "error",
        ...(agent.error
          ? { error: { code: RequestError.internalError().code, message: agent.error } }
          : {}),
      };
    default:
      return undefined;
  }
}

function nonBlank(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** The v1 update that gives a background command's terminal its output. */
function terminalOutput(
  sessionId: string,
  terminalId: string,
  output: BackgroundOutput,
): AcpSessionNotification {
  const data = { terminal_id: terminalId, data: output.text };
  return {
    sessionId,
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: terminalId,
      _meta: output.replaces ? { terminal_output: data } : { terminal_output_delta: data },
    },
  };
}
