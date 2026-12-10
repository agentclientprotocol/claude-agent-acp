/**
 * The replay of subagents to a client on the subagents RFD form, and the ends
 * of the children of the v1 AIR form (`NativeReplayEnds`).
 *
 * Claude Code keeps each subagent's history in its own transcript, and the
 * subagent's metadata file names the Agent or Task call that launched it (see
 * `subagentHistory`). The replay announces each child right after that call,
 * under the session id it had live, the SDK agent id, and sends the child's
 * history to the child session. Every child's end goes out before the replay
 * ends. These states are history to the client, so each child's current
 * state goes out again after the load response (`currentStates`).
 *
 * As live, the parent is not shown the Agent or Task call of a child that the
 * replay announces: the launch's prompt is the parent's outgoing message, and
 * a foreground child's answer is its reply to the parent. A child's
 * successful SubagentHandback call is its message to the parent instead.
 * Unlike live, the replay does not tell runs apart, so a child that handed
 * back any report gets no reply from its launch's result.
 *
 * A SendMessage call whose message the replay delivered to a child before it
 * reached the call is that message too: the sender's outgoing view, at the
 * call, and the child's incoming one, in the child's history. A child's
 * history follows its launch, so a call to a child from its parent is always
 * delivered first. Any other SendMessage call stays a tool call. As live, a
 * TaskStop or SendMessage call that the client is shown and that names a
 * replayed child by its agent id carries the RFD's `session` reference to it
 * (`ReplayTranscript.withTarget`).
 *
 * The replay sends no `config_option_update` of a child: one that arrives
 * before the load response is a past value to the client. Each child's
 * configuration goes out after the response, with its current state
 * (`currentStates`): the configuration of a child that still runs in this
 * process, else the `model` option with the model of the latest response in
 * its transcript. A child that neither runs nor has a response gets none.
 *
 * A launch without metadata has no known id, so it is not announced: the RFD
 * forbids inventing one. Its Agent call stays an ordinary tool call of the
 * parent, and a notice says that subagent history is missing.
 */
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { statSync } from "node:fs";
import type { AcpSessionNotification, SubagentState } from "./acp-subagents.js";
import {
  childModelOption,
  HANDBACK_TOOL,
  handbackMessage,
  isNativeSubagentControlTool,
  launchReply,
  linkedSessionMessages,
  nativeSubagentState,
  responseModelEntry,
  rfdEndState,
  rfdLabels,
  sameDirectory,
  type SubagentModels,
  targetAgentId,
  withSessionReference,
  type WorkState,
} from "./native-subagents.js";
import { noticeUpdate } from "./session-notices.js";
import {
  subagentLaunchIds,
  type SubagentHistory,
  type SubagentRecord,
} from "./subagent-history.js";
import type { NestedLaunches, SubagentStatus, SubagentStatusEntry } from "./subagent-status.js";
import type { PersistedTaskNotification } from "./task-notifications.js";

type Publish = (notification: AcpSessionNotification) => Promise<void>;

/** A child that the replay shows: its launch has metadata. */
export type ReplayChild = {
  /** The Agent or Task tool use that launched it. */
  launchId: string;
  /** Its session id: the SDK agent id, as live. */
  sessionId: string;
  record: SubagentRecord;
  /** The session that made the launch. */
  parentSessionId: string;
  /** The input of the launch call. */
  input: Record<string, unknown>;
  /** How the launch's tool result ended a foreground child's run. */
  launchEnd?: SubagentState;
  /** The state of the child's last persisted task notification. */
  notified?: SubagentState;
  announced: boolean;
  /** The `cwd` that the replay reported for it; undefined while it inherits its parent's. */
  cwd?: string;
  promptSent: boolean;
  /** Whether it handed a report to its parent with a SubagentHandback call. */
  handedBack?: boolean;
  /** The model id of the latest response in its transcript. */
  responseModel?: string;
};

export type SendMessageCall = {
  toolUseId: string;
  to: string;
  message: string;
  senderSessionId: string;
  /** The child the replay delivered the message to. */
  recipientSessionId?: string;
  /** The replay reached the call before the delivery, so it stays a tool call. */
  shownAsToolCall: boolean;
  /** The sender's view of the message went out, at the call. */
  outgoingSent: boolean;
};

/** A SubagentHandback call, its result, and whether the replay sent its report. */
type ReplayHandback = {
  message: string;
  status: "pending" | "completed" | "failed";
  sent: boolean;
};

/**
 * What the v1 and v2 replays read from the transcripts before they send anything: the
 * children that launches with metadata started, the launches without metadata
 * (left out), the SendMessage calls, and the SubagentHandback calls. It sends
 * nothing. The v1 AIR replay, `RfdSubagentReplay`, and the v2 replay send
 * their updates from it.
 */
export class ReplayTranscript<Child extends ReplayChild = ReplayChild> {
  /** The children by the id of the tool use that launched each. */
  readonly children = new Map<string, Child>();
  readonly byAgentId = new Map<string, Child>();
  readonly sendMessages: SendMessageCall[] = [];
  /** Launches without metadata, which the replay leaves out. */
  readonly omitted = new Set<string>();
  /** The SubagentHandback calls, by tool use id. */
  private readonly handbacks = new Map<string, ReplayHandback>();
  /** The agent that each TaskStop or SendMessage call names (see `targetAgentId`), by tool use id. */
  private readonly targets = new Map<string, string>();

  constructor(private readonly history: SubagentHistory) {}

  /**
   * `notification`, a replayed tool call update that the client is shown on
   * the session `shownOn`, with the RFD's `session` reference when the call
   * names a child of another session by its agent id, as live
   * (`NativeSubagentRuntime.withTarget`). Only a child that the replay
   * announced before the update is referenced.
   */
  withTarget(notification: AcpSessionNotification, shownOn: string): AcpSessionNotification {
    const { update } = notification;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return notification;
    }
    const agentId = this.targets.get(update.toolCallId);
    const child = agentId !== undefined ? this.byAgentId.get(agentId) : undefined;
    if (!child?.announced || child.sessionId === shownOn) return notification;
    return withSessionReference(notification, child.sessionId);
  }

  /**
   * Registers the launches, the launch results, and the SendMessage calls in
   * `messages`, the transcript of the session `ownerSessionId`.
   */
  scan(messages: readonly SessionMessage[], ownerSessionId: string): void {
    for (const message of messages) {
      for (const block of contentBlocks(message)) {
        if (block.type === "tool_use" && typeof block.id === "string") {
          const agentId = targetAgentId(block.name, block.input);
          if (agentId !== undefined) this.targets.set(block.id, agentId);
          if (isNativeSubagentControlTool(block.name)) {
            this.registerLaunch(block.id, inputOf(block), ownerSessionId);
          } else if (block.name === HANDBACK_TOOL) {
            const message = handbackMessage(block.input);
            if (message) this.handbacks.set(block.id, { message, status: "pending", sent: false });
          } else if (block.name === "SendMessage") {
            const input = inputOf(block);
            if (typeof input.to === "string" && typeof input.message === "string") {
              this.sendMessages.push({
                toolUseId: block.id,
                to: input.to,
                message: input.message,
                senderSessionId: ownerSessionId,
                shownAsToolCall: false,
                outgoingSent: false,
              });
            }
          }
        } else if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
          const handback = this.handbacks.get(block.tool_use_id);
          if (handback) handback.status = block.is_error === true ? "failed" : "completed";
          const child = this.children.get(block.tool_use_id);
          // A background launch answers at once; its result is not the end.
          if (child && !isBackgroundLaunch(child.record, child.input, block)) {
            child.launchEnd = replaySubagentTerminalState(block);
          }
        }
      }
    }
  }

  /**
   * A status read: registers the launches that the child session `owner`
   * made (see `SubagentStatus.launches`), with the states of their task
   * notifications. Returns the children that they launched, in launch order.
   */
  scanLaunches(launches: NestedLaunches, owner: string): Child[] {
    this.scan(launches.messages, owner);
    for (const notification of launches.notifications) {
      const child = this.byAgentId.get(notification.task_id);
      if (child) child.notified = nativeSubagentState(notification.status) ?? child.notified;
    }
    return launches.messages
      .flatMap((message) =>
        subagentLaunchIds((message.message as { content?: unknown } | undefined)?.content),
      )
      .flatMap((launchId) => this.children.get(launchId) ?? []);
  }

  /**
   * The report of a completed hand-back, once. `null` hides its other updates
   * and unfinished calls. `undefined` leaves failed calls and other updates visible.
   */
  handbackUpdate(
    update: AcpSessionNotification["update"],
  ): { messageId: string; text: string } | null | undefined {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return undefined;
    }
    const handback = this.handbacks.get(update.toolCallId);
    if (!handback || handback.status === "failed") return undefined;
    if (handback.status !== "completed" || update.status !== "completed" || handback.sent) {
      return null;
    }
    handback.sent = true;
    return { messageId: update.toolCallId, text: handback.message };
  }

  private registerLaunch(
    toolUseId: string,
    input: Record<string, unknown>,
    parentSessionId: string,
  ): void {
    if (this.children.has(toolUseId)) return;
    const record = this.history.agents.get(toolUseId);
    if (!record) {
      this.omitted.add(toolUseId);
      return;
    }
    // A child type adds only optional fields, which a new child leaves unset.
    const child = {
      launchId: toolUseId,
      sessionId: record.agentId,
      record,
      parentSessionId,
      input,
      announced: false,
      promptSent: false,
    } as Child;
    this.children.set(toolUseId, child);
    this.byAgentId.set(record.agentId, child);
  }
}

export class RfdSubagentReplay {
  private readonly transcript: ReplayTranscript;
  /** Children whose transcript could not be read: only their association is replayed. */
  private withoutHistory = 0;

  constructor(
    private readonly history: SubagentHistory,
    private readonly publish: Publish,
    /**
     * The session's model list, which {@link currentStates} maps each child's
     * model to. A load can lack the list until the CLI started, so it is read
     * after the load response.
     */
    private readonly models?: SubagentModels,
    /** The working directory of the root session, which a child inherits unless it reports its own. */
    private readonly rootCwd?: string,
  ) {
    this.transcript = new ReplayTranscript(history);
  }

  /**
   * Registers the launches, the launch results, and the SendMessage calls in
   * `messages`, the transcript of the session `ownerSessionId`.
   */
  scan(messages: readonly SessionMessage[], ownerSessionId: string): void {
    this.transcript.scan(messages, ownerSessionId);
  }

  /** The child that the tool use `toolUseId` launched, when the replay shows it. */
  /** See {@link ReplayTranscript.withTarget}. */
  withTarget(notification: AcpSessionNotification, shownOn: string): AcpSessionNotification {
    return this.transcript.withTarget(notification, shownOn);
  }

  childOfLaunch(toolUseId: string): ReplayChild | undefined {
    return this.transcript.children.get(toolUseId);
  }

  /**
   * Announces `child` on its parent, as live: running, with the parent's
   * labels, and with its recorded `cwd` when that differs from its parent's.
   */
  async announce(child: ReplayChild): Promise<void> {
    if (child.announced) return;
    const labels = rfdLabels(
      child.record.name ?? child.input.name,
      child.record.agentType ?? child.input.subagent_type,
      child.record.description ?? child.input.description,
    );
    const inherited = this.effectiveCwd(child.parentSessionId);
    const cwd =
      child.record.cwd &&
      (inherited === undefined || !(await sameDirectory(child.record.cwd, inherited)))
        ? child.record.cwd
        : undefined;
    await this.publish({
      sessionId: child.parentSessionId,
      update: {
        sessionUpdate: "subagent_update",
        sessionId: child.sessionId,
        ...(labels.title ? { title: labels.title } : {}),
        ...(labels.description ? { description: labels.description } : {}),
        ...(cwd ? { cwd } : {}),
        state: { state: "running" },
      },
    });
    child.cwd = cwd;
    child.announced = true;
  }

  /**
   * The working directory of the session `sessionId` as the client holds it:
   * a child's reported `cwd`, else its parent's, up to the root's.
   */
  private effectiveCwd(sessionId: string): string | undefined {
    const seen = new Set<string>();
    let child = this.transcript.byAgentId.get(sessionId);
    while (child && !seen.has(child.sessionId)) {
      if (child.cwd) return child.cwd;
      seen.add(child.sessionId);
      child = this.transcript.byAgentId.get(child.parentSessionId);
    }
    return this.rootCwd;
  }

  /**
   * A status read: announces `child` with the prompt of its launch, then the
   * children that it launched, from `status` without its transcript.
   */
  async announceStatus(child: ReplayChild, status: SubagentStatus): Promise<void> {
    await this.announce(child);
    if (!child.promptSent && typeof child.input.prompt === "string") {
      await this.sendPrompt(child, child.input.prompt);
    }
    const launches = status.launches(child.record.agentId, child.launchId);
    for (const nested of this.transcript.scanLaunches(launches, child.sessionId)) {
      if (!nested.announced) await this.announceStatus(nested, status);
    }
  }

  /** The status of each announced child (see `SubagentStatus.transcriptEntries`). */
  statusEntries(status: SubagentStatus, rootSessionId: string): SubagentStatusEntry[] {
    return status.transcriptEntries(this.transcript.children.values(), rootSessionId);
  }

  /** Takes the model of a replayed response of the child `owner` (see {@link trackResponseModel}). */
  responseModel(owner: ReplayChild, model: string | undefined): void {
    trackResponseModel(owner, model);
  }

  /**
   * The rest of a child's user message to replay, or `null` when nothing is
   * left, after its text went out as the child's incoming `session_message`.
   *
   * A child session has no user, so the text of its user messages is never a
   * user message. The first text is the prompt of the launch. A message that
   * a SendMessage call delivered (`origin.kind: "coordinator"`) is another
   * incoming message. Any other text is harness text, such as "[Request
   * interrupted by user for tool use]", which the live child session does not
   * show. Tool results stay.
   */
  async childContent(
    child: ReplayChild,
    message: SessionMessage,
    content: unknown,
  ): Promise<unknown> {
    const text = textOf(content);
    if (text.trim()) {
      if (isDelivery(message)) await this.sendDelivery(child, message, text);
      else if (!child.promptSent) await this.sendPrompt(child, text);
    }
    if (!Array.isArray(content)) return null;
    const rest = content.filter(
      (block) => !(typeof block === "object" && block !== null && block.type === "text"),
    );
    return rest.length > 0 ? rest : null;
  }

  /**
   * Starts the replay of `child`'s history. When its transcript does not
   * start with the prompt (see {@link startsWithPrompt}), the prompt of the
   * launch goes first, so that new records come after it on the child's
   * stream and a cursor of that stream can continue.
   */
  async childReplaying(child: ReplayChild, messages: readonly SessionMessage[]): Promise<void> {
    if (
      !child.promptSent &&
      typeof child.input.prompt === "string" &&
      !startsWithPrompt(messages)
    ) {
      await this.sendPrompt(child, child.input.prompt);
    }
  }

  /**
   * Ends the replay of `child`'s history. `messages` is its transcript: when
   * it is empty, the replay has only the child's association, and the prompt
   * comes from the launch call.
   */
  async childReplayed(child: ReplayChild, messages: readonly SessionMessage[]): Promise<void> {
    if (messages.length === 0) this.withoutHistory++;
    if (!child.promptSent && typeof child.input.prompt === "string") {
      await this.sendPrompt(child, child.input.prompt);
    }
  }

  /**
   * Takes a replayed update of a tool call, from the transcript of `owner`
   * when it is a child's. Returns whether the client is not shown it: an
   * update of the launch of a child that the replay shows, of a SendMessage
   * call whose message the replay already delivered, or of a pending or
   * successful SubagentHandback call of `owner`. A foreground launch's completed result
   * goes out as the child's reply, a delivered SendMessage as the sender's
   * outgoing message, and a hand-back as the child's message to its parent.
   */
  async toolCallUpdate(
    update: AcpSessionNotification["update"],
    owner: ReplayChild | undefined,
  ): Promise<boolean> {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return false;
    }
    const sendMessage = this.transcript.sendMessages.find(
      (call) => call.toolUseId === update.toolCallId,
    );
    if (sendMessage) {
      if (sendMessage.recipientSessionId === undefined) {
        sendMessage.shownAsToolCall = true;
        return false;
      }
      if (!sendMessage.outgoingSent) {
        sendMessage.outgoingSent = true;
        const [outgoing] = linkedSessionMessages(
          sendMessage.toolUseId,
          sendMessage.senderSessionId,
          sendMessage.recipientSessionId,
          sendMessage.message,
        );
        if (outgoing) await this.publish(outgoing);
      }
      return true;
    }
    const handback = owner ? this.transcript.handbackUpdate(update) : undefined;
    if (owner && handback !== undefined) {
      if (handback !== null) {
        owner.handedBack = true;
        for (const view of linkedSessionMessages(
          update.toolCallId,
          owner.sessionId,
          owner.parentSessionId,
          handback.text,
        )) {
          await this.publish(view);
        }
      }
      return true;
    }
    const child = this.transcript.children.get(update.toolCallId);
    if (!child) return false;
    if (
      update.status === "completed" &&
      child.announced &&
      !child.record.background &&
      !child.handedBack
    ) {
      const reply = launchReply(child.launchId, child.sessionId, child.parentSessionId, update);
      if (reply) await this.publish(reply);
    }
    return true;
  }

  /**
   * Takes a persisted task notification. Returns whether it was a child's:
   * its task id is the agent id.
   */
  taskNotification(taskId: string, status: string): boolean {
    const child = this.transcript.byAgentId.get(taskId);
    if (!child) return false;
    child.notified = nativeSubagentState(status) ?? child.notified;
    return true;
  }

  /**
   * Sends the end of every announced child (see `replayEndState`) unless
   * `endStates` is false, and a notice when subagent history is missing.
   */
  async finish(supportsNotices: boolean, rootSessionId: string, endStates = true): Promise<void> {
    for (const child of endStates ? [...this.transcript.children.values()].reverse() : []) {
      if (!child.announced) continue;
      await this.publish({
        sessionId: child.parentSessionId,
        update: {
          sessionUpdate: "subagent_update",
          sessionId: child.sessionId,
          state: replayEndState(child),
        },
      });
    }
    const missing = this.transcript.omitted.size + this.withoutHistory;
    if (missing > 0 && supportsNotices) {
      await this.publish({ sessionId: rootSessionId, update: missingHistoryNotice(missing) });
    }
  }

  /** Whether the replay announced the child session `sessionId`. */
  announced(sessionId: string): boolean {
    return this.transcript.byAgentId.get(sessionId)?.announced === true;
  }

  /**
   * The current state and configuration of each announced child, to send
   * after the load response. The RFD makes that response the freshness
   * boundary: a client treats the replayed states before it as history, so
   * they show no current activity and allow no cancel.
   *
   * `live` gives the work state of a child that still runs in this process, as
   * when a live session is loaded again. Such a child reports that state and
   * can be cancelled, as live. Any other child cannot be running, because the
   * process that ran it is gone, so its replayed end is its current state.
   *
   * A replayed `cwd` whose directory is gone, such as a worktree that Claude
   * Code removed when the child finished, is cleared with `cwd: null`, as the
   * RFD requires after a reconnection.
   *
   * Each child's configuration follows its state (see
   * {@link currentChildConfiguration}). `liveConfiguration` gives the one
   * that the client last got for a child that still runs in this process.
   */
  currentStates(
    live: (sessionId: string) => WorkState["state"] | undefined,
    liveConfiguration?: (sessionId: string) => SessionConfigOption[] | undefined,
  ): AcpSessionNotification[] {
    return [...this.transcript.children.values()]
      .filter((child) => child.announced)
      .flatMap((child): AcpSessionNotification[] => {
        const liveState = live(child.sessionId);
        const state: WorkState =
          liveState === undefined || liveState === "idle"
            ? replayEndState(child)
            : { state: liveState };
        const configOptions = currentChildConfiguration(
          child,
          liveConfiguration?.(child.sessionId),
          this.models,
        );
        return [
          {
            sessionId: child.parentSessionId,
            update: {
              sessionUpdate: "subagent_update",
              sessionId: child.sessionId,
              ...(liveState !== undefined ? { capabilities: { cancel: {} } } : {}),
              ...(child.cwd && !isDirectory(child.cwd) ? { cwd: null } : {}),
              state,
            },
          },
          ...(configOptions
            ? [
                {
                  sessionId: child.sessionId,
                  update: { sessionUpdate: "config_option_update" as const, configOptions },
                },
              ]
            : []),
        ];
      });
  }

  /** The prompt of the launch, with the launch's id, to the parent and the child, as live. */
  private async sendPrompt(child: ReplayChild, text: string): Promise<void> {
    child.promptSent = true;
    for (const view of linkedSessionMessages(
      child.launchId,
      child.parentSessionId,
      child.sessionId,
      text,
    )) {
      await this.publish(view);
    }
  }

  /**
   * A message that a SendMessage call delivered. Claude Code frames it for the
   * child's model ("The coordinator sent a message while you were working:",
   * then the message, then an instruction), so the call it came from is the
   * first undelivered SendMessage to the child whose message the delivered
   * text contains. With that call, the message has the call's id and text and
   * its sender, as live; without it, its transcript id and the delivered text.
   * Unless the replay already showed the call as a tool call, the message
   * replaces it, so this view names the sender's view, which goes out at the
   * call (see {@link toolCallUpdate}).
   */
  private async sendDelivery(
    child: ReplayChild,
    message: SessionMessage,
    text: string,
  ): Promise<void> {
    const call = deliveredCall(
      this.transcript.sendMessages,
      [child.sessionId, child.record.name, child.input.name],
      text,
    );
    if (call) {
      call.recipientSessionId = child.sessionId;
      await this.sendMessage(child, call.toolUseId, call.message, call.senderSessionId, {
        linked: !call.shownAsToolCall,
      });
    } else {
      await this.sendMessage(child, message.uuid, text, undefined);
    }
  }

  private async sendMessage(
    child: ReplayChild,
    messageId: string,
    text: string,
    sender: string | undefined,
    { linked = false }: { linked?: boolean } = {},
  ): Promise<void> {
    await this.publish({
      sessionId: child.sessionId,
      update: {
        sessionUpdate: "session_message",
        messageId,
        ...(sender ? { senderSessionId: sender } : {}),
        recipientSessionId: child.sessionId,
        ...(linked ? { senderMessageId: messageId } : {}),
        content: [{ type: "text", text }],
      },
    });
  }
}

/**
 * Takes `model`, the model id of a replayed response of `child`. The latest
 * one is the child's model after the replay (see
 * {@link currentChildConfiguration}). A response without a model id, or with
 * `<synthetic>`, which marks a message that no model wrote, changes nothing.
 */
export function trackResponseModel(child: ReplayChild, model: unknown): void {
  if (typeof model === "string" && responseModelEntry(model, undefined)) {
    child.responseModel = model;
  }
}

/**
 * The configuration of the replayed `child` to send once the replay is over:
 * after the load response on v1, after the root's `replay_complete` on v2. A
 * child's `config_option_update` inside a replay is a past value to the
 * client, so the replay sends none, and this one goes also when the client
 * held the same configuration before.
 *
 * `live` is the configuration that the client last got for a child that still
 * runs in this process. Any other child gets its `model` option, with the
 * model of the latest response in its transcript, as the session's model list
 * `models` names it. Undefined for such a child without responses.
 */
export function currentChildConfiguration(
  child: ReplayChild,
  live: SessionConfigOption[] | undefined,
  models: SubagentModels | undefined,
): SessionConfigOption[] | undefined {
  if (live) return live;
  const entry = responseModelEntry(child.responseModel, models);
  return entry ? [childModelOption(entry)] : undefined;
}

/**
 * The end of a foreground launch from its tool result: an error result that
 * names a stop is a cancellation, any other error a failure.
 */
export function replaySubagentTerminalState(
  block: Record<string, unknown>,
): "completed" | "failed" | "cancelled" {
  if (block.is_error !== true) return "completed";
  const text = replayContentText(block.content).toLowerCase();
  return /\b(?:cancelled|canceled|interrupted|stopped|killed)\b/.test(text)
    ? "cancelled"
    : "failed";
}

/**
 * Whether a launch ran its child in the background. Claude Code answers such
 * a launch at once, so its tool result `result` is not the end of the child.
 * The task notification of the child tells the end.
 *
 * Each sign only adds evidence: the subagent `record`, the
 * `run_in_background` flag of the launch `input`, and the text of the result,
 * "Async agent launched". A metadata file of an older CLI has no request
 * shape, and Claude Code can move a foreground child to the background, so a
 * record that says foreground does not hide the other two.
 */
export function isBackgroundLaunch(
  record: SubagentRecord | undefined,
  input: Record<string, unknown> | undefined,
  result: Record<string, unknown>,
): boolean {
  return (
    record?.background === true ||
    input?.run_in_background === true ||
    isBackgroundLaunchResult(result)
  );
}

/** A child of the v1 AIR replay, which sends `subagent_spawned` and `subagent_state_update`. */
export type NativeReplayChild = {
  /** Its replay session id. */
  sessionId: string;
  /** The launch of its parent child, when a child launched it. */
  parentToolUseId?: string;
  /** False for a child without launch metadata or with a cyclic lineage. */
  reconstructable: boolean;
  announced: boolean;
  /** The input of its launch call. */
  input?: Record<string, unknown>;
  /** The end that the replay sent. */
  ended?: SubagentState;
};

/**
 * The ends of the children of the v1 AIR replay. As live, the client gets one
 * end of each child.
 *
 * The replay registers the task notifications of a transcript before it
 * replays the transcript. The last notification of a child with a known
 * status decides its end, as in the RFD form, and the end goes out at the
 * position of that notification. The open children that the child launched
 * end first, deepest first. A child that has its own notification ends with
 * the state of it, so a real end always beats an end that its parent caused.
 * A notification of a child that already ended sends nothing. The end of its
 * parent sent the state of its last registered notification, or the replay
 * read the notification in a later transcript.
 * {@link afterHistory} ends each other announced child.
 */
export class NativeReplayEnds {
  /** The subagent records of the session, by launch id. */
  private records: ReadonlyMap<string, SubagentRecord> = new Map();
  /** The launch id of each subagent record, by agent id. */
  private launchByAgent = new Map<string, string>();
  /** The tool results of the history, by tool use id. */
  private readonly results = new Map<string, Record<string, unknown>>();
  /**
   * The states of the registered task notifications, in registration order,
   * by `tool:<tool use id>`, or by `agent:<task id>` for a notification
   * without a tool use id.
   */
  private readonly notified = new Map<string, { order: number; state: SubagentState }[]>();
  private registered = 0;
  /** How many task notifications of each launch the replay reached. */
  private readonly reached = new Map<string, number>();

  constructor(
    private readonly children: ReadonlyMap<string, NativeReplayChild>,
    private readonly rootSessionId: string,
  ) {}

  /** Takes the subagent records of the session, once the replay read them. */
  setRecords(records: ReadonlyMap<string, SubagentRecord>): void {
    this.records = records;
    this.launchByAgent = new Map(
      [...records].map(([launchId, record]) => [record.agentId, launchId]),
    );
  }

  /** Takes the tool result `block` of the tool use `toolUseId`. */
  takeResult(toolUseId: string, block: Record<string, unknown>): void {
    this.results.set(toolUseId, block);
  }

  /** Registers a task notification of a transcript before the replay of it. */
  takeNotification(notification: PersistedTaskNotification): void {
    const state = nativeSubagentState(notification.status);
    if (!state) return;
    const key = notification.tool_use_id
      ? `tool:${notification.tool_use_id}`
      : `agent:${notification.task_id}`;
    const states = this.notified.get(key) ?? [];
    states.push({ order: this.registered++, state });
    this.notified.set(key, states);
  }

  /**
   * The launch of the task of `notification`: its tool use id, else, as live,
   * the launch of the subagent whose agent id is the task id.
   */
  launchIdOf(notification: PersistedTaskNotification): string | undefined {
    return notification.tool_use_id ?? this.launchByAgent.get(notification.task_id);
  }

  /** The session that shows `child`: its parent child, else the root session. */
  parentSessionId(child: NativeReplayChild): string {
    return child.parentToolUseId
      ? (this.children.get(child.parentToolUseId)?.sessionId ?? this.rootSessionId)
      : this.rootSessionId;
  }

  /** The states of `toolUseId` for a status read, before its transcript-activity fallback. */
  statusStates(toolUseId: string): Pick<NativeReplayChild, "ended"> & {
    terminalState?: SubagentState;
    notifiedState?: SubagentState;
  } {
    const child = this.children.get(toolUseId);
    const terminalState = child ? this.launchEnd(toolUseId, child) : undefined;
    const notifiedState = this.notifiedStates(toolUseId).at(-1)?.state;
    return {
      ...(child?.ended ? { ended: child.ended } : {}),
      ...(terminalState ? { terminalState } : {}),
      ...(notifiedState ? { notifiedState } : {}),
    };
  }

  /**
   * The ends that the replay sends at `notification`. Only the last
   * registered notification of a child with a known status sends them.
   */
  atNotification(notification: PersistedTaskNotification): AcpSessionNotification[] {
    const toolUseId = this.launchIdOf(notification);
    const child = toolUseId !== undefined ? this.children.get(toolUseId) : undefined;
    const state = nativeSubagentState(notification.status);
    if (toolUseId === undefined || !child || !state) return [];
    const reached = (this.reached.get(toolUseId) ?? 0) + 1;
    this.reached.set(toolUseId, reached);
    if (reached < this.notifiedStates(toolUseId).length) return [];
    if (!child.announced || !child.reconstructable || child.ended) return [];
    const descendants = [...this.children.entries()]
      .reverse()
      .filter(([id, other]) => other.announced && !other.ended && this.descends(id, toolUseId));
    return [
      ...descendants.map(([id, other]) => this.end(other, this.endState(id, other))),
      this.end(child, state),
    ];
  }

  /**
   * The end of each announced child that is not ended, deepest first: its
   * last notification, else the end of its launch result, else `disconnected`.
   */
  afterHistory(detached = false): AcpSessionNotification[] {
    return [...this.children.entries()]
      .reverse()
      .filter(([, child]) => child.announced && !child.ended)
      .flatMap(([id, child]) => {
        const state = this.endState(id, child);
        if (
          detached &&
          child.reconstructable &&
          state === "disconnected" &&
          isBackgroundLaunch(this.records.get(id), child.input, this.results.get(id) ?? {})
        ) {
          return [];
        }
        return [this.end(child, state)];
      });
  }

  /** The registered notification states of the launch `toolUseId`, in order. */
  private notifiedStates(toolUseId: string): { order: number; state: SubagentState }[] {
    const agentId = this.records.get(toolUseId)?.agentId;
    return [
      ...(this.notified.get(`tool:${toolUseId}`) ?? []),
      ...((agentId !== undefined ? this.notified.get(`agent:${agentId}`) : undefined) ?? []),
    ].sort((a, b) => a.order - b.order);
  }

  private endState(toolUseId: string, child: NativeReplayChild): SubagentState {
    if (!child.reconstructable) return "disconnected";
    return (
      this.notifiedStates(toolUseId).at(-1)?.state ??
      this.launchEnd(toolUseId, child) ??
      "disconnected"
    );
  }

  /** The end from the launch result. A background launch has none. */
  private launchEnd(toolUseId: string, child: NativeReplayChild): SubagentState | undefined {
    const result = this.results.get(toolUseId);
    if (!result || isBackgroundLaunch(this.records.get(toolUseId), child.input, result)) {
      return undefined;
    }
    return replaySubagentTerminalState(result);
  }

  /** Whether the launch `toolUseId` is under the launch `ancestorId`. */
  private descends(toolUseId: string, ancestorId: string): boolean {
    const seen = new Set<string>();
    let parent = this.children.get(toolUseId)?.parentToolUseId;
    while (parent !== undefined && !seen.has(parent)) {
      if (parent === ancestorId) return true;
      seen.add(parent);
      parent = this.children.get(parent)?.parentToolUseId;
    }
    return false;
  }

  private end(child: NativeReplayChild, state: SubagentState): AcpSessionNotification {
    child.ended = state;
    return {
      sessionId: this.parentSessionId(child),
      update: {
        sessionUpdate: "subagent_state_update",
        subagentSessionId: child.sessionId,
        state,
      },
    };
  }
}

/**
 * Whether the tool result `block` only tells that a background launch
 * started. Claude Code answers such a launch at once with "Async agent
 * launched", so the result is not the end of the child. Its task
 * notification tells the end.
 */
export function isBackgroundLaunchResult(block: Record<string, unknown>): boolean {
  return (
    block.is_error !== true && /^\s*Async agent launched\b/.test(replayContentText(block.content))
  );
}

/**
 * How `child`'s work ended: the state of its last task notification, else
 * `cancelled` for a child the user stopped, else the result of its foreground
 * launch, else `idle` with no stop reason.
 */
export function replayEndState(child: ReplayChild): WorkState {
  const end = child.notified ?? (child.record.stoppedByUser ? "cancelled" : child.launchEnd);
  return end ? rfdEndState(end, undefined) : { state: "idle" };
}

function replayContentText(value: unknown, seen = new Set<unknown>()): string {
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value === null || seen.has(value)) return "";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => replayContentText(item, seen)).join(" ");
  const record = value as Record<string, unknown>;
  return [record.text, record.content, record.message]
    .map((item) => replayContentText(item, seen))
    .filter(Boolean)
    .join(" ");
}

function contentBlocks(message: SessionMessage): Record<string, unknown>[] {
  const content = (message as { message?: { content?: unknown } }).message?.content;
  return Array.isArray(content)
    ? content.filter(
        (block): block is Record<string, unknown> => typeof block === "object" && block !== null,
      )
    : [];
}

function inputOf(block: Record<string, unknown>): Record<string, unknown> {
  return typeof block.input === "object" && block.input !== null
    ? (block.input as Record<string, unknown>)
    : {};
}

/** The text of user message content: a string, or its text blocks. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) =>
      typeof block === "object" && block !== null && block.type === "text" ? [block.text] : [],
    )
    .filter((text): text is string => typeof text === "string")
    .join("\n");
}

/** Whether `dir` is an existing directory. */
export function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Whether a child's transcript `messages` starts with a user message with
 * text, which the replay sends as the prompt. A transcript can start without
 * it: the SDK can start a child's history after the prompt, such as after a
 * `system` record that the next record names as its parent.
 */
export function startsWithPrompt(messages: readonly SessionMessage[]): boolean {
  const [first] = messages;
  return (
    first?.type === "user" &&
    !isDelivery(first) &&
    textOf((first.message as { content?: unknown } | null)?.content).trim() !== ""
  );
}

/** A message that a SendMessage call delivered to the child. */
export function isDelivery(message: SessionMessage): boolean {
  return (message as { origin?: { kind?: unknown } | null }).origin?.kind === "coordinator";
}

/**
 * The SendMessage call of `calls` that a delivered message `text` came from,
 * for the child that `names` names (its agent id, its name). Claude Code
 * frames the message for the child's model ("The coordinator sent a message
 * while you were working:", then the message, then an instruction), so it is
 * the first undelivered call to the child whose message the text contains.
 */
export function deliveredCall<
  T extends { to: string; message: string; recipientSessionId?: string },
>(calls: readonly T[], names: readonly unknown[], text: string): T | undefined {
  return calls.find(
    (call) =>
      call.recipientSessionId === undefined &&
      names.includes(call.to) &&
      text.includes(call.message.trim()),
  );
}

/** The notice that the history of `missing` subagents of a replayed session is not available. */
export function missingHistoryNotice(
  missing: number,
): Extract<AcpSessionNotification["update"], { sessionUpdate: "notice" }> {
  return noticeUpdate({
    severity: "info",
    title: "Some subagent history is not available",
    description:
      missing === 1
        ? "The history of 1 subagent of this session could not be restored."
        : `The history of ${missing} subagents of this session could not be restored.`,
  }) as Extract<AcpSessionNotification["update"], { sessionUpdate: "notice" }>;
}
