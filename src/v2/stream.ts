/**
 * The output of one Claude Code session, as ACP session updates.
 *
 * {@link SessionOutput} maps the SDK's content messages (stream events,
 * consolidated assistant messages, tool results) through the shared mapping
 * of `sdk-to-acp.ts` (`toAcpNotifications`), whose v1 updates the connection's
 * {@link V2UpdateTranslator} turns into v2 updates. It knows nothing about
 * prompts or turns: the session decides what the output belongs to.
 */
import type {
  ClientCapabilities as AcpClientCapabilities,
  ToolCallContent,
} from "@agentclientprotocol/sdk/unstable";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import type {
  SDKAssistantMessage,
  SDKMemoryRecallMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKPermissionDeniedMessage,
  SDKToolProgressMessage,
  SDKUserMessage,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  isReplayHiddenMetaMessage,
  isSyntheticLoginMessage,
  stripLocalCommandMetadata,
} from "../message-filters.js";
import {
  messageIdForGrouping,
  streamEventToAcpNotifications,
  toAcpNotifications,
  type StreamedToolInputCache,
  type ToolUseCache,
} from "../sdk-to-acp.js";
import type { AcpClient } from "../acp-client.js";
import type { Logger } from "../logger.js";
import type { AcpSessionNotification } from "../acp-subagents.js";
import { MessageEnds, type MessageEnd } from "../message-ends.js";
import { isCompactSummaryMessage, replayCompactSummary } from "../context-compaction.js";
import { ClientCapabilities } from "../tool-calls/client-capabilities.js";
import { ToolCallFieldTracker } from "../tool-calls/field-tracker.js";
import { RetractedToolCalls } from "../tool-calls/retracted.js";
import { UnansweredServerToolCalls } from "../tool-calls/server-tool-calls.js";
import { AcpToolCallRenderer, progressToolCallId, V2_CANCELLED } from "../tool-calls/renderer.js";
import { changedTaskPlanEntries, unregisterHookCallback, type TaskState } from "../tools.js";
import { recordStreamedDelta, unstreamedRemainder, type StreamedBlock } from "../streamed-text.js";
import { forkCursorUpdate, hasForkCursor, withRewindCapability } from "../session-cursors.js";
import { replayClear, type V2UpdateTranslator } from "./update-translator.js";

/** Every v2 client gets the same tool call reports: v2 diffs and display terminals. */
const V2_TOOL_CALL_CAPABILITIES = ClientCapabilities.from(undefined, { v2: true });

/**
 * The v1 capabilities the shared mapping reads. Every v2 client takes
 * `plan_update` with a markdown plan, so an approved ExitPlanMode's plan
 * goes out as one. Every v2 client also gets a session per subagent
 * (`tasks.ts`), so a subagent's TodoWrite checklist is that session's `plan`
 * rather than `plan:<parentToolUseId>` in its parent's session.
 */
const V2_CLIENT_CAPABILITIES = { plan: {}, subagents: {} } as AcpClientCapabilities;

type AssistantContent = SDKAssistantMessage["message"]["content"];
type UserContent = SDKUserMessage["message"]["content"];

/**
 * Rewrites a v1 update of the output before it is translated: the updates it
 * returns go out instead, such as none for the Agent call of a child session
 * (see `tasks.ts`).
 */
export type OutputRoute = (notification: AcpSessionNotification) => AcpSessionNotification[];

/** What a replay asks of the session's subagents (see `subagent-replay.ts`). */
export interface ReplayHooks {
  /** Rewrites each replayed update, as {@link OutputRoute} does live. */
  route: OutputRoute;
  /** A message of the history is about to replay, such as a child's response with its model. */
  replaying?(message: SessionMessage): void;
  /** A message of the history was replayed, such as one that launched subagents. */
  replayed(message: SessionMessage): void;
  /**
   * The part of a user message's content to replay, or `null` for none. A
   * child's prompt replays as a `session_message` instead.
   */
  userContent?(message: SessionMessage, content: unknown): unknown;
}

export class SessionOutput {
  private readonly toolUseCache: ToolUseCache = {};
  private readonly emittedToolCalls = new Set<string>();
  /** What the client holds of each open tool call: an update carries only what changed. */
  private readonly toolCallFields = new ToolCallFieldTracker();
  private readonly streamedToolInputs: StreamedToolInputCache = new Map();
  /** The session's Task* list (TaskCreate, TaskUpdate, TaskList), sent as plan updates. */
  readonly taskState: TaskState;
  /** The text and thinking that streamed as deltas since the last message started or ended. */
  private readonly streamedBlocks: StreamedBlock[] = [];
  /** Where the messages of the root session end, for {@link messageEnd}. */
  private readonly messageEnds = new MessageEnds();
  /** The id of the assistant message that is streaming. */
  private streamingMessageId: string | undefined;
  /** Whether any agent text went out since {@link resetAgentText}. */
  private agentText = false;
  /** During {@link replay}, the messages that it has cleared so far. */
  private replayCleared: Set<string> | undefined;
  /** The open tool calls whose tool use reached a complete assistant message: Claude Code runs them. */
  private readonly dispatched = new Set<string>();
  /** The tool uses of the assistant messages, for {@link closeRetracted}. */
  private readonly retracted = new RetractedToolCalls();
  /** The server tool calls that still wait for their result, for {@link closeUnanswered}. */
  private readonly serverToolCalls = new UnansweredServerToolCalls();
  /**
   * Whether the output comes from work that a `session/cancel` stopped, until
   * its idle. The session's streamed deltas still go out,
   * and of its consolidated messages only the tool results of the calls that
   * the client holds, where an error result ends a run that the cancel
   * aborted (`cancelled`). On the root, this covers the main conversation's
   * messages. A foreground subagent's session sets it at the root's cancel,
   * until its run ends (see `SessionTasks.cancelForeground`).
   */
  cancelled = false;

  /** Whether `message` is of the work that a cancel stopped (see {@link cancelled}). */
  private stoppedWork(message: { parent_tool_use_id: string | null }): boolean {
    return this.cancelled && (this.subagent || message.parent_tool_use_id === null);
  }
  /** During {@link replay}, the replayed tool uses, apart from the live ones. */
  private replayToolUses: ToolUseCache | undefined;
  /** During {@link replay}, what the session's subagents ask of it. */
  private replayHooks: ReplayHooks | undefined;
  /** During {@link replay}, the replayed tool calls without a final status. */
  private replayUnfinished: Set<string> | undefined;
  /** Set by the session's tasks: rewrites the live updates (see {@link OutputRoute}). */
  route: OutputRoute | undefined;
  /** A subagent's own stream carries the launch call's `parent_tool_use_id`. */
  private readonly subagent: boolean;
  private readonly detached: boolean;
  /** The client can rewind the session: a replayed cursor carries `rewind` where the rewind can act. */
  private readonly rewind: boolean;

  constructor(
    readonly sessionId: string,
    private readonly cwd: string,
    private readonly translator: V2UpdateTranslator,
    private readonly send: (update: v2.SessionUpdate) => void,
    private readonly logger: Logger,
    {
      subagent = false,
      detached = false,
      taskState = new Map(),
      rewind = false,
    }: {
      subagent?: boolean;
      detached?: boolean;
      /** A child session's own list (see `childTaskState`). */
      taskState?: TaskState;
      rewind?: boolean;
    } = {},
  ) {
    this.subagent = subagent;
    this.detached = detached;
    this.taskState = taskState;
    this.rewind = rewind;
  }

  /** Tool updates that a hook callback sends outside the stream (an Edit's diff). */
  private readonly hookClient = {
    sessionUpdate: async (notification: AcpSessionNotification) => this.emit([notification]),
  } as unknown as AcpClient;

  /** A partial assistant message: one event of the streaming API response. */
  streamEvent(message: SDKPartialAssistantMessage): void {
    // A subagent's stream goes to its own session (see `tasks.ts`).
    if (message.parent_tool_use_id !== null && !this.subagent) return;
    if (message.event.type === "message_start") {
      this.streamingMessageId = message.event.message.id;
      this.serverToolCalls.replyStarted(
        message.parent_tool_use_id,
        this.streamingMessageId || undefined,
      );
      // A message that never reached its consolidated message, such as one an
      // interrupt cut short, leaves its record behind.
      this.streamedBlocks.length = 0;
    }
    this.messageEnd(this.messageEnds.streamEvent(message));
    recordStreamedDelta(this.streamedBlocks, message.event);
    this.emit(
      streamEventToAcpNotifications(
        message,
        this.sessionId,
        this.toolUseCache,
        this.hookClient,
        this.logger,
        {
          toolCallCapabilities: V2_TOOL_CALL_CAPABILITIES,
          cwd: this.cwd,
          emittedToolCalls: this.emittedToolCalls,
          toolCallFields: this.toolCallFields,
          messageId: this.streamingMessageId,
          streamedToolInputs: this.streamedToolInputs,
        },
      ),
    );
    // After the block that shows them, so a client sees the next step start
    // before the calls it leaves behind end.
    if (message.event.type === "content_block_start") {
      this.closeUnanswered(message.parent_tool_use_id, message.event.content_block);
    }
  }

  /**
   * A consolidated assistant message. Of its text and thinking, only what did
   * not stream as deltas goes out (`unstreamedRemainder`):
   * the tail of a block whose stream was cut short, or the whole message when
   * it never streamed (a gateway without streaming). Its tool uses then get
   * their complete input. A subagent's message on the root session goes
   * without its text, which belongs to the subagent's own session. After a
   * cancel, the stopped work's message is dropped (see {@link cancelled}).
   */
  assistant(message: SDKAssistantMessage): void {
    this.closeRetracted(message);
    this.retracted.sent(message);
    const messageId = messageIdForGrouping(message);
    for (const block of message.message.content) {
      if (block.type === "tool_use") this.dispatched.add(block.id);
    }
    const ownText = message.parent_tool_use_id === null || this.subagent;
    const content = ownText
      ? unstreamedRemainder(message.message.content, this.streamedBlocks)
      : message.message.content.filter(
          (block) => block.type !== "text" && block.type !== "thinking",
        );
    if (ownText) this.streamedBlocks.length = 0;
    if (this.stoppedWork(message)) return;
    this.messageEnd(this.messageEnds.assistant(message));
    for (const block of message.message.content) {
      this.closeUnanswered(message.parent_tool_use_id, block, message.message.id || undefined);
    }
    this.content(content, "assistant", message.parent_tool_use_id, { messageId });
    this.messageEnd(this.messageEnds.completed(message));
  }

  /** Claude Code reports that it asks for a response again (`api_retry`). */
  retried(): void {
    this.messageEnd(this.messageEnds.retried());
  }

  /** Claude Code's result ends the turn. */
  turnEnded(): void {
    this.messageEnds.turnEnded();
  }

  /** Takes back what Claude Code dropped: the message is now the text that it keeps. */
  private messageEnd(ended: MessageEnd | undefined): void {
    if (ended?.end !== "dropped") return;
    const { messageId, keptText } = ended;
    const content: v2.ContentBlock[] = keptText ? [{ type: "text", text: keptText }] : [];
    this.send(
      ended.sessionUpdate === "agent_message_chunk"
        ? { sessionUpdate: "agent_message", messageId, content }
        : { sessionUpdate: "agent_thought", messageId, content },
    );
  }

  /**
   * A user message that Claude Code adds: the results of tool uses. Its other
   * blocks (command output, reminders, a prompt's echo) are not output.
   * `transform` rewrites each update before it goes out, such as a background
   * command's result, whose terminal keeps running.
   */
  toolResults(
    message: SDKUserMessage,
    transform: (notification: AcpSessionNotification) => AcpSessionNotification = (n) => n,
  ): void {
    if (!Array.isArray(message.message.content)) return;
    const all = message.message.content.filter((block) => block.type === "tool_result");
    // After a cancel, only the results of the calls that the client holds (see {@link cancelled}).
    const results = this.stoppedWork(message)
      ? all.filter((block) =>
          this.emittedToolCalls.has((block as { tool_use_id: string }).tool_use_id),
        )
      : all;
    if (results.length === 0) return;
    this.content(
      results,
      "user",
      message.parent_tool_use_id,
      {
        // `tool_use_result` describes the one result of its message.
        toolUseResult: results.length === all.length ? message.tool_use_result : undefined,
        toolResultMeta: (message as { tool_result_meta?: unknown }).tool_result_meta,
        cancelled: this.cancelled,
      },
      transform,
    );
  }

  /**
   * Shows `content`, the exact patch of an Edit or Write, on its tool call
   * before the tool runs (see `file-preview.ts`). The streamed input's diff
   * does not replace the patch. A hook can come before the streamed tool_use,
   * and a workflow's tools run hooks without ever streaming their use or
   * result: the patch then waits for the tool call's first publication (by the
   * stream or a permission request), instead of showing a tool call that would
   * never end.
   */
  preview(toolCallId: string, content: ToolCallContent[]): void {
    if (!this.emittedToolCalls.has(toolCallId)) {
      this.toolCallFields.stagePreview(toolCallId, content);
      return;
    }
    const update = { sessionUpdate: "tool_call_update" as const, toolCallId, content };
    if (!this.toolCallFields.apply(update)) return;
    this.toolCallFields.pinContent(toolCallId, content);
    this.emit([{ sessionId: this.sessionId, update }]);
  }

  /** Whether the stream mapped the tool call `toolCallId`, shown or routed away. */
  holds(toolCallId: string): boolean {
    return this.emittedToolCalls.has(toolCallId);
  }

  /** Whether a dispatched tool still runs outside the waiting and delegated work. */
  hasProgressingTool(waiting: ReadonlySet<string>, excluded: ReadonlySet<string>): boolean {
    for (const toolCallId of this.dispatched) {
      if (
        this.unfinished.has(toolCallId) &&
        !waiting.has(toolCallId) &&
        !excluded.has(toolCallId)
      ) {
        return true;
      }
    }
    return false;
  }

  /** The tool uses of the session's tool calls, by id. */
  toolUses(): Readonly<ToolUseCache> {
    return this.toolUseCache;
  }

  /** Sends v1-shaped updates of the session, as the shared mapping makes them. */
  emitV1(notifications: AcpSessionNotification[]): void {
    this.emit(notifications);
  }

  /**
   * A tool's progress beat, on the tool call it reports on (see
   * {@link progressToolCallId}, which also says which beats are dropped).
   */
  toolProgress(message: SDKToolProgressMessage): void {
    const toolCallId = progressToolCallId(message, this.emittedToolCalls);
    if (toolCallId === undefined) return;
    // A subagent's beat, on its own session, names the Agent call that runs
    // it. A tool call is never its own parent.
    const parentToolUseId =
      this.subagent && message.parent_tool_use_id !== toolCallId
        ? (message.parent_tool_use_id ?? undefined)
        : undefined;
    const beat = new AcpToolCallRenderer(V2_TOOL_CALL_CAPABILITIES).progress({
      toolCallId,
      toolName: message.tool_name,
      parentToolUseId,
      elapsedTimeSeconds: message.elapsed_time_seconds,
      subagentType: message.subagent_type,
      subagentRetry: message.subagent_retry,
    });
    if (this.toolCallFields.apply(beat)) this.emit([{ sessionId: this.sessionId, update: beat }]);
  }

  /** Claude Code recalled memories: a completed read tool call. */
  memoryRecall(message: SDKMemoryRecallMessage): void {
    this.emit([
      {
        sessionId: this.sessionId,
        update: new AcpToolCallRenderer(V2_TOOL_CALL_CAPABILITIES).memoryRecall(message),
      },
    ]);
  }

  /** The Task* list changed outside a tool result (the TaskCreated and TaskCompleted hooks). */
  taskPlanChanged(): void {
    const entries = changedTaskPlanEntries(this.taskState, false);
    if (entries)
      this.emit([{ sessionId: this.sessionId, update: { sessionUpdate: "plan", entries } }]);
  }

  /**
   * The tool call of a permission request that the stream never shows, such
   * as SandboxNetworkAccess's, before the request: the client holds it, and
   * {@link toolCallStatus} ends it once the request is answered, as on v1
   * (`ensureToolCallEmitted`).
   */
  permissionToolCall(toolName: string, toolCallId: string, input: unknown): void {
    if (this.emittedToolCalls.has(toolCallId)) return;
    this.emittedToolCalls.add(toolCallId);
    const update = new AcpToolCallRenderer(V2_TOOL_CALL_CAPABILITIES).toolCall(
      { id: toolCallId, name: toolName, input },
      { cwd: this.cwd },
    );
    this.toolCallFields.apply(update);
    this.emit([{ sessionId: this.sessionId, update }]);
  }

  /**
   * The tool call that the adapter starts for a background task that no tool
   * call stands for (see `SessionTasks.adoptTasks`). It ends with the task.
   */
  taskToolCall(
    update: Extract<AcpSessionNotification["update"], { sessionUpdate: "tool_call" }>,
  ): void {
    this.emittedToolCalls.add(update.toolCallId);
    this.toolCallFields.apply(update);
    this.emit([{ sessionId: this.sessionId, update }]);
  }

  /** A workflow's latest progress on its tool call, as its title and body (`workflowCard`). */
  taskToolCallProgress(
    toolCallId: string,
    card: { title: string; content: ToolCallContent[] },
  ): void {
    this.emit([
      {
        sessionId: this.sessionId,
        update: { sessionUpdate: "tool_call_update", toolCallId, ...card },
      },
    ]);
  }

  /**
   * Claude Code denied a tool use without asking (a rule, the classifier or
   * the mode): its tool call fails with the reason. A tool
   * call that the client does not hold, such as dropped work's, is left out.
   */
  permissionDenied(message: SDKPermissionDeniedMessage, parentToolUseId?: string): void {
    // Its PostToolUse hook never runs.
    unregisterHookCallback(message.tool_use_id);
    if (!this.emittedToolCalls.has(message.tool_use_id)) return;
    const denied = new AcpToolCallRenderer(V2_TOOL_CALL_CAPABILITIES).permissionDenied({
      toolCallId: message.tool_use_id,
      toolName: message.tool_name,
      ...(parentToolUseId !== undefined ? { parentToolUseId } : {}),
      decisionReasonType: message.decision_reason_type,
      decisionReason: message.decision_reason,
      message: message.message,
    });
    // A denial is final, so it replaces a pinned approval patch.
    if (this.toolCallFields.apply(denied, { replacePinnedContent: true })) {
      this.emit([{ sessionId: this.sessionId, update: denied }]);
    }
  }

  /** Sets the status of a tool call, such as a background task's when it ends. */
  toolCallStatus(toolCallId: string, status: "in_progress" | "paused" | ToolCallFinalStatus): void {
    if (FINAL_STATUSES.has(status)) this.unfinished.delete(toolCallId);
    this.send({ sessionUpdate: "tool_call_update", toolCallId, status } as v2.SessionUpdate);
  }

  /**
   * Replays the stored history of the session: its prompts, Claude's
   * messages and its tool calls, as the live session sent them. Subagent
   * transcripts are left out, as live. The client may hold the replayed
   * messages already, so each message is cleared before its first chunk.
   * `hooks` replays the subagents' own histories to their sessions. Each
   * user message of the root session that a fork can start before gets its
   * session cursor right after it (see `session-cursors.ts`).
   *
   * A replayed tool call that the history gives no result, such as one that
   * ran when Claude Code was killed, ends `failed` after the replay, as v2
   * asks of replayed work that no longer runs. The calls that the live
   * session holds open, and those in `live` (its background work), go on.
   * A detached read keeps a tool call without a result pending, since the
   * connection does not own the writer or know whether the call ended.
   * `running` rewrites the replayed results of that background work as live,
   * so that they do not end it (see `SessionTasks.replayedBackground`).
   */
  replay(
    messages: SessionMessage[],
    hooks?: ReplayHooks,
    live: ReadonlySet<string> = new Set(),
    running?: (notification: AcpSessionNotification) => AcpSessionNotification,
  ): void {
    this.replayCleared = new Set();
    this.replayHooks = hooks;
    const unfinished = (this.replayUnfinished = this.detached ? undefined : new Set<string>());
    // Claude Code resumes a conversation from its newest compaction on, so a
    // rewind can end with no entry before that summary.
    const resumable = messages.findLastIndex(isCompactSummaryMessage);
    try {
      for (const [index, message] of messages.entries()) {
        if (message.parent_tool_use_id !== null || isReplayHiddenMetaMessage(message)) continue;
        // Claude Code's sign-in message, which the live session did not show either.
        if (message.type === "assistant" && isSyntheticLoginMessage(message.message)) continue;
        // A compaction's summary message replays as the completed compaction.
        // `emit` sends at once, before the call returns, so the update keeps
        // its place among the replayed messages.
        if (isCompactSummaryMessage(message) && message.uuid) {
          void replayCompactSummary(message, async (n) => this.emit([n]), {
            sessionId: this.sessionId,
          });
          continue;
        }
        hooks?.replaying?.(message);
        const inner = message.message as { id?: string; content?: unknown };
        if (message.type === "assistant" && Array.isArray(inner.content)) {
          this.content(inner.content as AssistantContent, "assistant", null, {
            messageId: inner.id ?? message.uuid,
            replay: true,
          });
        } else if (message.type === "user" && inner.content !== undefined) {
          // `null`: the message was command metadata alone.
          let content = stripLocalCommandMetadata(inner.content);
          if (content !== null && hooks?.userContent) content = hooks.userContent(message, content);
          if (content === null) continue;
          this.content(
            content as UserContent,
            "user",
            null,
            { messageId: message.uuid, replay: true },
            running,
          );
          // The client cannot fork a subagent's session, so a child gets no cursors.
          if (!this.subagent && hasForkCursor(messages, index)) {
            const cursor = forkCursorUpdate(message.uuid);
            this.send(this.rewind && index > resumable ? withRewindCapability(cursor) : cursor);
          }
        }
        hooks?.replayed(message);
      }
    } finally {
      this.replayCleared = undefined;
      this.replayToolUses = undefined;
      this.replayHooks = undefined;
      this.replayUnfinished = undefined;
    }
    if (!unfinished) return;
    for (const toolCallId of unfinished) {
      if (this.unfinished.has(toolCallId) || live.has(toolCallId)) continue;
      this.send({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
    }
  }

  /** Agent text that is not a model message, such as a local command's result. */
  agentMessage(text: string, messageId: string): void {
    this.content(text, "assistant", null, { messageId });
  }

  /**
   * A user message that this session did not send, such as one typed in
   * another client over Remote Control: rendered as a replayed one is,
   * without its command metadata.
   */
  userMessage(content: unknown, messageId: string): void {
    const shown = stripLocalCommandMetadata(content);
    if (shown !== null) this.content(shown as UserContent, "user", null, { messageId });
  }

  /** Whether agent text went out since the last {@link resetAgentText}. */
  hasAgentText(): boolean {
    return this.agentText;
  }

  resetAgentText(): void {
    this.agentText = false;
  }

  private content(
    content: Parameters<typeof toAcpNotifications>[0],
    role: "assistant" | "user",
    parentToolUseId: string | null,
    options: {
      messageId?: string;
      toolUseResult?: unknown;
      toolResultMeta?: unknown;
      cancelled?: boolean;
      replay?: boolean;
    },
    transform: (notification: AcpSessionNotification) => AcpSessionNotification = (n) => n,
  ): void {
    // A replay renders the history on its own: each
    // replayed tool call goes out whole, whatever the live session sent.
    const live = !options.replay;
    this.emit(
      toAcpNotifications(
        content,
        role,
        this.sessionId,
        live ? this.toolUseCache : (this.replayToolUses ??= {}),
        this.hookClient,
        this.logger,
        {
          clientCapabilities: V2_CLIENT_CAPABILITIES,
          toolCallCapabilities: V2_TOOL_CALL_CAPABILITIES,
          cwd: this.cwd,
          ...(live
            ? { emittedToolCalls: this.emittedToolCalls, toolCallFields: this.toolCallFields }
            : {}),
          taskState: this.taskState,
          parentToolUseId,
          // A replayed tool use runs no hook that could report its result.
          registerHooks: !options.replay,
          ...options,
        },
      ).map(transform),
    );
  }

  /**
   * Gives each tool call that has no final status yet the final `status`,
   * except those in `keep` (background work, which goes on). For the end of
   * stopped work: v2 asks for a final status of its tool calls before the idle.
   * With `exitTerminals`, a command's terminal exits with its call, with no
   * exit code. Returns the ids of the calls it ended.
   */
  finishUnfinished(
    status: "failed" | "cancelled",
    keep: ReadonlySet<string> = new Set(),
    { exitTerminals = false }: { exitTerminals?: boolean } = {},
  ): string[] {
    const finished: string[] = [];
    for (const toolCallId of [...this.unfinished]) {
      if (keep.has(toolCallId)) continue;
      this.unfinished.delete(toolCallId);
      finished.push(toolCallId);
      if (!exitTerminals) {
        this.send({ sessionUpdate: "tool_call_update", toolCallId, status });
        continue;
      }
      // The translator ignores `terminal_exit` for a call without a terminal.
      this.emit([
        {
          sessionId: this.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: status === "cancelled" ? V2_CANCELLED : status,
            _meta: { terminal_exit: { terminal_id: toolCallId, exit_code: null, signal: null } },
          },
        },
      ]);
    }
    return finished;
  }

  /**
   * Ends the open tool calls that will get no result, for the end of the work
   * (see `AcpToolCallRenderer.unfinished`), before its idle. After a cancel
   * (`stopped`), every open call ends `cancelled`. Otherwise only the calls
   * that Claude dropped before they ran end, `cancelled` too: a streamed
   * tool_use that no complete message holds. A call that runs, such as one in
   * the background, gets Claude Code's result. A command's report also ends
   * its terminal. The call is forgotten, so a late result changes nothing.
   * The calls in `keep` stay open, such as one whose task runs in the background.
   */
  closeUnfinished(stopped: boolean, keep: ReadonlySet<string> = new Set()): void {
    for (const toolCallId of [...this.unfinished]) {
      if (keep.has(toolCallId)) continue;
      const ran = this.dispatched.has(toolCallId);
      if (ran && !stopped) continue;
      this.close({ toolCallId, ran, cancelled: stopped });
    }
  }

  /**
   * Ends the open tool calls of the messages that `message` says Claude Code
   * took back (see `RetractedToolCalls`), `cancelled`: no result comes for
   * them, and a call that ran stays open at the end of the work otherwise.
   */
  closeRetracted(message: SDKMessage): void {
    for (const toolCallId of this.retracted.retractedBy(message)) {
      if (this.unfinished.has(toolCallId)) {
        this.close({ toolCallId, ran: this.dispatched.has(toolCallId), retracted: true });
      }
    }
  }

  /**
   * Records `block`, of a reply in the conversation of `parentToolUseId`, and
   * ends the open server tool calls that it shows will never get a result
   * (see `UnansweredServerToolCalls.observe`), `cancelled`: Claude Code gave
   * up on the reply that made them and asked again, so they end as
   * `retracted`, as in {@link closeRetracted}.
   */
  private closeUnanswered(parentToolUseId: string | null, block: unknown, replyId?: string): void {
    for (const toolCallId of this.serverToolCalls.observe(parentToolUseId, block, replyId)) {
      if (this.unfinished.has(toolCallId)) {
        this.close({ toolCallId, ran: this.dispatched.has(toolCallId), retracted: true });
      }
    }
  }

  /**
   * Ends the open tool call of `call` without its result, with the report of
   * `AcpToolCallRenderer.unfinished`. A command's report also ends its
   * terminal. The call is forgotten, so a late result changes nothing.
   */
  private close(call: Parameters<AcpToolCallRenderer["unfinished"]>[0]): void {
    const renderer = new AcpToolCallRenderer(V2_TOOL_CALL_CAPABILITIES);
    const report = renderer.unfinished(call);
    const toolUse = this.toolUseCache[call.toolCallId];
    const terminalExit = toolUse && renderer.terminalExit(toolUse);
    if (terminalExit) report._meta = { ...report._meta, ...terminalExit };
    this.emittedToolCalls.delete(call.toolCallId);
    delete this.toolUseCache[call.toolCallId];
    this.toolCallFields.delete(call.toolCallId);
    this.emit([{ sessionId: this.sessionId, update: report }]);
  }

  /** The tool calls that the client holds without a final status. */
  private readonly unfinished = new Set<string>();

  /** Called with each live agent text chunk, for the session's title. */
  onAgentText: ((content: ContentBlock) => void) | undefined;

  private emit(notifications: AcpSessionNotification[]): void {
    // A replay routes only what its hooks ask: the live routing tracks live calls.
    const route = this.replayCleared !== undefined ? this.replayHooks?.route : this.route;
    // Each update is routed once the ones before it went out: a route can
    // send updates of its own, such as a child's announcement or a
    // hand-back's two messages, which then keep their place.
    for (const notification of notifications) {
      for (const { update } of route ? route(notification) : [notification]) this.sendOne(update);
    }
  }

  private sendOne(update: AcpSessionNotification["update"]): void {
    const replaying = this.replayCleared !== undefined;
    if (update.sessionUpdate === "agent_message_chunk") {
      this.agentText = true;
      if (!replaying) this.onAgentText?.(update.content);
    }
    for (const v2Update of this.translator.updates(this.sessionId, update, replaying)) {
      const clear = this.replayCleared && replayClear(this.replayCleared, v2Update);
      if (clear) this.send(clear);
      if (v2Update.sessionUpdate === "tool_call_update") {
        const { toolCallId, status } = v2Update as { toolCallId: string; status?: string | null };
        if (status != null && replaying) {
          if (FINAL_STATUSES.has(status)) this.replayUnfinished?.delete(toolCallId);
          else this.replayUnfinished?.add(toolCallId);
        } else if (status != null) {
          if (FINAL_STATUSES.has(status)) {
            this.unfinished.delete(toolCallId);
            this.dispatched.delete(toolCallId);
          } else {
            this.unfinished.add(toolCallId);
          }
        }
      }
      this.send(v2Update);
    }
  }
}

type ToolCallFinalStatus = "completed" | "failed" | "cancelled";

const FINAL_STATUSES = new Set<string>(["completed", "failed", "cancelled"]);
