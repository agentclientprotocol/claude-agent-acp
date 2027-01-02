/**
 * One ACP v2 session, served straight from its Claude Code query.
 *
 * Prompts go to Claude Code, and its updates report the session's work.
 * A busy prompt steers with priority `next`, unless a root or child input
 * request is open (see `steeringPriority`).
 * The session keeps the foreground work open while Claude Code answers it.
 *
 * - A prompt is pushed to Claude Code at once, with a uuid. Its response is
 *   the prompt's insertion: the `command_lifecycle` frame `started` for that
 *   uuid, or the prompt's echo, whichever comes first. `cancelled`,
 *   `discarded` or `refused` fails the prompt. While the adapter remembers
 *   an `idempotencyKey`, a retry shares the original prompt's response.
 * - The foreground work is Claude Code's turn: it starts with a prompt's
 *   `started` frame or echo, or with the main conversation's model request
 *   (a cycle that Claude Code starts on its own, such as after a background
 *   task ends), and ends with the turn's `result`, whose stop reason
 *   and quota the idle carries (see `outcome.ts`). Claude Code's own
 *   `session_state_changed` stays `running` while background subagents work,
 *   which v2 lists as background work instead (`background`), so its `idle`
 *   only ends a turn that ended without a result.
 * - `requires_action` means that the open turn cannot progress without user
 *   input. Another running foreground tool or subagent keeps it `running`.
 * - Subagents are child sessions, and background work is listed on every
 *   state (see {@link SessionTasks}).
 * - `session/cancel` answers the prompts that have not gone to Claude Code
 *   with -32800, and interrupts Claude Code with `cancelQueued`. Claude Code
 *   then reports each prompt that it has as `cancelled`, which answers it with
 *   -32800, or as `started`, which inserts it. The turn of a prompt that
 *   started this way ends `cancelled`. With `perTaskStopAffordance`, the
 *   interrupt spares background tasks.
 *
 * Output goes out as it comes, whatever prompt it belongs to (see
 * {@link SessionOutput}).
 */
import { randomUUID } from "node:crypto";
import { isEffortCommand } from "../session-effort.js";
import { steeringPriority } from "../steering-priority.js";
import {
  RequestError,
  type CompleteElicitationNotification,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type PromptRequest,
  type ToolCallUpdate,
} from "@agentclientprotocol/sdk/unstable";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type {
  FastModeDisabledReason,
  FastModeState,
  PermissionMode,
  PermissionResult,
  Query,
  SDKMessage,
  SDKRateLimitInfo,
  SDKResultMessage,
  SDKUserMessage,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { AUTONOMOUS_RESULT_ORIGINS, isAbortedResult } from "../result-end.js";
import { promptToClaude } from "../prompt-to-claude.js";
import type { Logger } from "../logger.js";
import {
  isUnwrittenSession,
  turnStarted,
  turnEnded,
  type OwnSessionState,
} from "../session-index/activity.js";
import type { McpCommand } from "../mcp-command.js";
import type { ElicitationSupport } from "../elicitation.js";
import { Pushable } from "../utils.js";
import { supportsTaskOutput } from "../background-output.js";
import { v1PromptRequest } from "./prompt.js";
import { V2Background, stateUpdate as currentStateUpdate } from "./background.js";
import type { V2UpdateTranslator } from "./update-translator.js";
import { isLocalCommandOutput } from "../message-filters.js";
import { MODEL_CONFIG_ID } from "../session-model.js";
import type { UnservedMcpServer } from "../mcp-servers.js";
import type { ProviderConfig } from "../providers.js";
import { modelRefusalFallback, noticeUpdate } from "../session-notices.js";
import { isExitPlanInterruptionResult, observeExitPlanToolResults } from "../exit-plan.js";
import { resetPlanUpdates } from "../plans.js";
import type { PromptSuggestionForms } from "../prompt-suggestions.js";
import {
  endCursorUpdate,
  endEntryAfter,
  forkCursorUpdate,
  LastReportedEntity,
  lastEntryOf,
  promptGetsCursor,
  withRewindCapability,
} from "../session-cursors.js";
import { agentFileChangeReportMeta } from "../file-change-audit.js";
import type { AirSupport } from "./air.js";
import { TurnFileChanges } from "./file-changes.js";
import { SessionCommands } from "./commands.js";
import type { SessionConfig } from "./config.js";
import {
  idleOutcome,
  isPlaceholderResult,
  ResultUsage,
  TurnReport,
  type TurnEnd,
} from "./outcome.js";
import type { PromptAttempt, PromptKeys } from "./prompt-keys.js";
import { StoppedWork } from "./stopped-work.js";
import { SessionReports } from "./reports.js";
import { SessionElicitations } from "./elicitation.js";
import { SessionOutput } from "./stream.js";
import type { AdapterCommandContext } from "../adapter-command.js";
import { SessionAdapterCommands } from "./adapter-commands.js";
import { RemoteControlAtStartup } from "../remote-control.js";
import { TokenUsageReports } from "../token-usage.js";
import { clearTaskState } from "../tools.js";
import { SessionTasks, type RequestTarget, type RequestContext } from "./tasks.js";

/** What a session needs of its connection. */
export interface SessionConnection {
  sessionTurnStarted(sessionId: string): void;
  sessionIndexChanged(sessionId: string): void;
  clientTitle(title: string): string;
  readonly logger: Logger;
  readonly translator: V2UpdateTranslator;
  /** The AIR extensions that the client takes, read at `initialize` (see `air.ts`). */
  readonly air: AirSupport;
  /** Sends an update of the session. Updates go out in the order of the calls. */
  send(notification: v2.UpdateSessionNotification): void;
  requestPermission(
    request: v2.RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<v2.RequestPermissionResponse>;
  /** The elicitation modes that the client advertised. */
  readonly elicitation: ElicitationSupport;
  /** The forms of the predicted follow-up prompt that the client takes, read at `initialize`. */
  readonly promptSuggestions: PromptSuggestionForms;
  /** Whether the client declared `session.rewind`: its cursors then carry `rewind`. */
  readonly rewind: boolean;
  createElicitation(
    request: CreateElicitationRequest,
    signal: AbortSignal,
  ): Promise<CreateElicitationResponse>;
  completeElicitation(params: CompleteElicitationNotification): Promise<void>;
  /** The query ended on its own; `cancelled` distinguishes a stopped turn from a failure. */
  ended(session: V2Session, cancelled: boolean): void;
  /** A turn of the session failed for a missing login (`authRequired`). */
  signedOut(sessionId: string): void;
  /**
   * Account rate-limit info arrived on a session's SDK stream. Returns the
   * usage read to wait for, if any (see `QuotaStatusReporter.noteRateLimit`).
   */
  rateLimit(info: SDKRateLimitInfo): Promise<void> | undefined;
  /** The `-32003` error of a turn whose rate limit rejected it (see `QuotaStatusReporter`). */
  quotaExceeded(rateLimit: SDKRateLimitInfo, message?: string): RequestError;
}

type PendingPrompt = {
  prompt: v2.ContentBlock[];
  /** Whether the prompt went to Claude Code (see {@link V2Session.prompt}). */
  pushed: boolean;
  /** Whether a cancel or close came while Claude Code had the prompt and had not started it. */
  coveredByCancel: boolean;
  signal: AbortSignal;
  withdraw: () => void;
  resolve: (response: v2.PromptResponse) => void;
  reject: (error: unknown) => void;
};

type ForegroundState = "idle" | "running" | "requires_action";

/** An open permission request of the session. */
type OpenRequest = {
  /** Withdraws the request, with `$/cancel_request`. */
  abort: AbortController;
  /** Whether a cancel came while it was open: its work is being stopped. */
  coveredByCancel: boolean;
  context: RequestContext;
};

type McpServers = Parameters<Query["setMcpServers"]>[0];

/** The `command_lifecycle` frame of a uuid-stamped prompt. It is not part of the SDK's types. */
type CommandLifecycleFrame = { type: "command_lifecycle"; command_uuid: string; state: string };

/**
 * How long a close waits at most, for Claude Code to start or cancel the
 * prompts that it has and then for its process to exit. The SDK kills a process
 * that still runs 7 seconds after its query closed.
 */
const CLOSE_TIMEOUT_MS = 10_000;

export class V2Session implements RequestTarget {
  lastTurnEndedAt?: number;
  lastTurnFailed = false;
  private lastTotalCostUsd?: number;
  /** The prompts not inserted yet, by uuid. */
  private readonly pending = new Map<string, PendingPrompt>();
  /** Set by {@link close}: called once every pending prompt is answered. */
  private onAllAnswered?: () => void;
  /** Priority prompts whose reply still belongs to the open foreground work. */
  private readonly steeredPrompts = new Set<string>();
  /** Whether a turn of Claude Code is open: the session's foreground work. */
  private foreground = false;
  /** The prompt whose `started` frame came last in the open turn. */
  private turnCommand: string | undefined;
  /**
   * Whether a cycle of Claude Code runs in the open turn: one started (see
   * {@link openTurn}) and its result has not come. Claude Code folds a prompt
   * that starts meanwhile into that cycle.
   */
  private cycleOpen = false;
  /** The prompt that started the running cycle, if one did. */
  private cycleCommand: string | undefined;
  /** The state the client was told last. */
  private reportedState: ForegroundState = "idle";
  /** The open permission requests and elicitations of the session. */
  private readonly requests = new Set<OpenRequest>();
  /** Whether `session/cancel` stops the open turn: its idle reports `cancelled`. */
  private cancelledWork = false;
  /** The reach of the last cancel's interrupt, and the late result of a prompt that it stopped. */
  private readonly stopped = new StoppedWork();
  /** The interrupt of the last `session/cancel`, while it runs. */
  private interrupting: Promise<void> | undefined;
  private refreshEffort = false;
  /** Pushes prompts in the order they came (see {@link prompt}). */
  private pushes: Promise<void> = Promise.resolve();
  /** The result that ended the open turn, with what the turn spent. */
  private lastEnd: TurnEnd | undefined;
  private usage = new ResultUsage(false);
  /**
   * Whether Claude Code's `idle` for the last result is still to come. It can
   * come after the next cycle's first output, and does not end that cycle.
   */
  private idleOwed = false;
  /** Whether Claude Code sends `command_lifecycle` frames (`msg_lifecycle_v1`). */
  private lifecycleFrames = false;
  /** What the open turn's assistant messages reported about its end (see {@link TurnReport}). */
  private readonly turnReport = new TurnReport((rateLimit, message) =>
    this.connection.quotaExceeded(rateLimit, message),
  );
  /**
   * Whether the conversation holds an entry: the query resumed a stored one,
   * or a prompt of this session was inserted. A prompt that follows one gets
   * a session cursor (see {@link inserted}).
   */
  private hasHistory = false;
  /** Whether this query started from a stored conversation. */
  resumedFromHistory = false;
  /** The last entity of the session that the client holds: the end cursor is placed after it. */
  private readonly entities = new LastReportedEntity();
  /**
   * The uuid of the newest entry of the conversation that Claude Code stored,
   * as far as the session saw it (see `endEntryAfter`): the end cursor lies
   * after it. Undefined while it is not known, such as after a compaction.
   */
  private lastEntry: string | undefined;
  /** The entry that the end cursor which the client holds lies after, if it holds one. */
  private endCursorEntry: string | undefined;
  /** Set by `session/close`, or when the query ends: nothing more goes out. */
  private closed = false;
  private closing: Promise<void> | undefined;
  /**
   * Resolves when the SDK reports the exit of the query's Claude Code
   * process. The agent's `startQuery` sets it.
   */
  processExit: Promise<void> = Promise.resolve();
  /** Set by {@link start}. */
  private query: Query | undefined;
  /** The query to read account data such as the usage through, while the session is open. */
  get liveQuery(): Query | undefined {
    return this.closed ? undefined : this.query;
  }
  readonly output: SessionOutput;
  /** Usage, quota, notices, compactions and the title (see {@link SessionReports}). */
  readonly reports: SessionReports;
  private readonly tokenUsage: TokenUsageReports;
  /** Resolves the adapter's own `/compact` once a turn ends (see {@link compact}). */
  private ownCommandDone: (() => void) | undefined;
  /** The `background` lists of the session and its children, stamped on each state. */
  private readonly background: V2Background;
  readonly tasks: SessionTasks;
  readonly elicitations: SessionElicitations;
  /** AIR's file-change reports, when the client declared them (see `file-changes.ts`). */
  private readonly fileChanges: TurnFileChanges | undefined;
  config!: SessionConfig;
  commands!: SessionCommands;
  /** Shared across restarts of this session's Claude Code query. */
  private keys!: PromptKeys;
  /** Loaded once per resumed query. The prompt queue serializes reads. */
  private storedPromptIds?: ReadonlyMap<string, string>;
  /** An ExitPlanMode answered "No, keep planning", and whether its tool result came. */
  private exitPlanInterruption: { toolUseId: string; toolResultSeen: boolean } | undefined;
  /** The `/mcp` prompts not inserted yet, by uuid, and the open turn's (see `SessionCommands`). */
  private readonly localCommands = new Map<string, McpCommand>();
  private turnLocalCommand: { command: McpCommand; abort: AbortController } | undefined;
  /** The JSON of the query's MCP servers. */
  private mcpServers = "";
  /**
   * Whether Claude Code refused to start this query with the session's MCP
   * servers (see `startAroundRefusedMcpServers`). The query then runs without
   * them, also after a resume of the active session.
   */
  mcpServersRefused = false;
  /** The adapter's own commands, and messages typed in other clients. */
  private readonly adapterCommands: SessionAdapterCommands;
  /** Who waits for {@link turnBoundary}, with whether it waits for a restart. */
  private readonly boundaryWaiters: Array<{
    restart: boolean;
    resolve: (reached: boolean) => void;
  }> = [];

  constructor(
    readonly sessionId: string,
    readonly cwd: string,
    /** The session's additional directories, as its query got them. */
    readonly additionalDirectories: readonly string[],
    private readonly connection: SessionConnection,
    private readonly input: Pushable<SDKUserMessage>,
    /** Whether Claude Code's interrupt spares background tasks (see {@link SessionTasks}). */
    reportsBackground = true,
    /**
     * The query's additional directories: the request's and those of the
     * client's `_meta.claudeCode.options`. A file-change report lists paths
     * in them and in `cwd`.
     */
    workspaceDirectories: readonly string[] = additionalDirectories,
    /** Where the adapter's commands run: the CLI's env, and whether Claude Code is remote. */
    private readonly adapter: Pick<AdapterCommandContext, "env" | "remoteSession"> = {
      env: process.env,
      remoteSession: false,
    },
  ) {
    this.output = new SessionOutput(
      sessionId,
      cwd,
      connection.translator,
      (update) => this.send(update),
      connection.logger,
      { rewind: connection.rewind },
    );
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const session = this;
    const titled = {
      get query() {
        return session.query!;
      },
      get queryClosed() {
        return session.closed;
      },
      get cancelled() {
        return session.cancelledWork;
      },
      cwd,
    };
    this.tokenUsage = new TokenUsageReports(sessionId, connection.logger);
    this.reports = new SessionReports({
      sessionId,
      logger: connection.logger,
      promptSuggestions: connection.promptSuggestions,
      emit: (notifications) => this.output.emitV1(notifications),
      isBusy: () => this.foreground || this.pending.size > 0 || this.requests.size > 0,
      compact: () => this.compact(),
      titledSession: () => (this.query && !this.closed ? titled : undefined),
      clientTitle: (title) => connection.clientTitle(title),
    });
    this.output.onAgentText = (content) => this.reports.agentText(content);
    this.fileChanges = TurnFileChanges.create(connection.air.fileChangeReport, {
      cwd,
      additionalDirectories: [...workspaceDirectories],
      publish: async (report) =>
        this.send({
          sessionUpdate: "session_info_update",
          _meta: agentFileChangeReportMeta(report),
        }),
      logError: (message) => connection.logger.error(`Session ${sessionId}: ${message}`),
    });
    this.background = new V2Background(connection.translator.terminals);
    this.tasks = new SessionTasks(
      {
        sessionId,
        cwd,
        logger: connection.logger,
        translator: connection.translator,
        background: this.background,
        reportsBackground,
        tokenUsage: this.tokenUsage,
        send: (notification) => this.sendNotification(notification),
        rootState: () => this.foregroundState(),
        // A cancel withdraws the requests of the subagents that the work waits on.
        foregroundRequestsChanged: () => {
          this.reportState(this.cancelledWork);
          this.checkBoundary();
        },
        models: () => this.config.subagentModels(),
        modes: () => this.config.availableModes(),
        stopTask: async (taskId) => {
          await this.query?.stopTask(taskId);
        },
        taskOutput: () => {
          const query = this.query;
          return query && supportsTaskOutput(query)
            ? (taskId) => query.getTaskOutput(taskId)
            : undefined;
        },
      },
      this.output,
    );
    this.tasks.hostRequest = (request, signal) =>
      unlessWithdrawn(signal, () => connection.requestPermission(request, signal));
    this.elicitations = new SessionElicitations({
      sessionId,
      logger: connection.logger,
      support: connection.elicitation,
      airClient: connection.air.client,
      createElicitation: (request, signal) =>
        unlessWithdrawn(signal, () => connection.createElicitation(request, signal)),
      completeElicitation: (params) => connection.completeElicitation(params),
      target: (agentId) => this.target(agentId),
      query: () => this.query,
    });
    this.adapterCommands = new SessionAdapterCommands({
      logger: connection.logger,
      sessionId,
      cwd,
      env: adapter.env,
      remoteSession: adapter.remoteSession,
      query: () => this.query,
      terminalCommands: () => this.commands.terminal(),
      idle: () => this.turnBoundary(false),
      begin: (uuid) => {
        this.inserted(uuid);
        this.openTurn(undefined);
      },
      end: (reply) => {
        if (reply) this.output.agentMessage(reply.text, reply.messageId);
        this.closeTurn();
      },
      working: () => !this.atTurnBoundary(false),
      notice: (notice) =>
        this.output.emitV1([{ sessionId: this.sessionId, update: noticeUpdate(notice) }]),
    });
  }

  /**
   * Starts reading the query. Called once, after its initialization.
   * `mcpServers` are the servers the query started with, and `keys` the
   * record of the session's prompt keys, which outlives this query.
   * `mcpServersRefused`: see {@link mcpServersRefused}.
   */
  start(
    query: Query,
    config: SessionConfig,
    mcpServers: McpServers,
    keys: PromptKeys,
    { resumed = false, mcpServersRefused = false } = {},
  ): void {
    this.query = query;
    this.config = config;
    this.keys = keys;
    this.usage = new ResultUsage(resumed);
    this.hasHistory = resumed;
    this.resumedFromHistory = resumed;
    this.mcpServers = JSON.stringify(mcpServers);
    this.mcpServersRefused = mcpServersRefused;
    this.commands = new SessionCommands(query, this.adapter.remoteSession);
    void this.consume(query);
  }

  /**
   * Whether Claude Code asked at `initialize` for Remote Control to start
   * with the query (see `startsWithRemoteControl`), for
   * {@link connectRemoteControlAtStartup}.
   */
  setRemoteControlAtStartup(asked: boolean): void {
    this.adapterCommands.atStartup = new RemoteControlAtStartup(asked);
  }

  /**
   * A restart replaced the query of `previous` with this session's: Remote
   * Control that the user turned off there stays off (see
   * `SessionAdapterCommands.restartedFrom`).
   */
  remoteControlRestartedFrom(previous: V2Session): void {
    this.adapterCommands.restartedFrom(previous.adapterCommands);
  }

  /**
   * Starts Remote Control for a query that Claude Code asked to start with it
   * (see `SessionAdapterCommands.connectAtStartup`), in line with the session's
   * prompts: the prompts after it wait for its notice, as they wait for the
   * adapter's `/remote-control`.
   */
  connectRemoteControlAtStartup(): void {
    this.pushes = this.pushes.then(async () => {
      if (this.closed) return;
      try {
        await this.adapterCommands.connectAtStartup();
      } catch (error) {
        this.connection.logger.error(
          `Session ${this.sessionId}: failed to start Remote Control with the session`,
          error,
        );
      }
    });
  }

  /** Sends the session's commands in an update, read again from Claude Code. */
  async sendCommands(): Promise<void> {
    const availableCommands = await this.commands.list();
    this.send({ sessionUpdate: "available_commands_update", availableCommands });
  }

  /**
   * What `session/resume` sends before its response: the listed children
   * with their current states, the current update of each listed item, then
   * the session's state, with its list. A snapshot is no new completion, so
   * its idle has no stop reason.
   */
  resumeSnapshot(): v2.UpdateSessionNotification[] {
    return [
      ...this.tasks.currentState(),
      this.background.stamp({
        sessionId: this.sessionId,
        update: currentStateUpdate(this.foregroundState()),
      }),
    ];
  }

  /**
   * The `state` of `session/status`: the foreground state now, with the
   * session's list and without a stop reason. It sends nothing and changes
   * nothing.
   */
  statusState(): v2.StateUpdate {
    return this.background.snapshot(this.sessionId, this.foregroundState());
  }

  indexState(): OwnSessionState {
    return {
      state: this.foregroundState(),
      lastTurnEndedAt: this.lastTurnEndedAt,
      lastTurnFailed: this.lastTurnFailed,
      costUsd: this.lastTotalCostUsd,
    };
  }

  /** A new session may lack its transcript until its first turn ends. */
  isUnwritten(): boolean {
    return isUnwrittenSession(this, this.closed);
  }

  /** The old query can finish a turn while its replacement starts. Copy after it retires. */
  indexRestartedFrom(previous: V2Session): void {
    // Claude Code can finish an autonomous turn on the new query during its start.
    if (this.lastTurnEndedAt === undefined) {
      this.lastTurnEndedAt = previous.lastTurnEndedAt;
      this.lastTurnFailed = previous.lastTurnFailed;
      this.lastTotalCostUsd = previous.lastTotalCostUsd;
    }
    this.connection.sessionIndexChanged(this.sessionId);
  }

  /**
   * Replaces the session's MCP servers, as a resume of the active session
   * asks. The same servers stay as they are, connected. `unserved` are the
   * request's servers that are not in `servers` (see `sdkMcpServers`).
   */
  async setMcpServers(servers: McpServers, unserved: readonly UnservedMcpServer[]): Promise<void> {
    const key = JSON.stringify(servers);
    if (key !== this.mcpServers) {
      await this.query?.setMcpServers(servers);
      this.mcpServers = key;
    }
    this.reports.mcpServersChanged(Object.keys(servers), unserved);
  }

  // --- Requests ---------------------------------------------------------

  /**
   * Pushes the prompt to Claude Code. Answers once Claude Code inserted it
   * (see the module doc), right after the prompt's `user_message`.
   *
   * A prompt waits for the interrupt of an earlier `session/cancel` before it
   * goes to Claude Code: the interrupt's `cancelQueued` must not end a prompt
   * that came after the cancel.
   *
   * `guard`, the subscription guard's check (see `subscription-guard.ts`),
   * runs in the prompt's turn among the session's prompts, so they keep their
   * order, and a cancel or close answers a prompt that waits for it with
   * -32800, as any prompt that has not gone to Claude Code. Its refusal
   * answers the prompt.
   * A prompt that the adapter serves itself (`/remote-control`, `/plugin`) is
   * not guarded; one that it does not serve is, before it goes to Claude Code.
   *
   * Retries with the same `idempotencyKey` share the first prompt's outcome.
   * If it failed before insertion, a retry starts a new attempt.
   */
  prompt(
    params: v2.PromptRequest,
    signal: AbortSignal,
    guard?: (query: Query) => Promise<void> | undefined,
  ): Promise<v2.PromptResponse> {
    if (this.closed || this.closing) {
      return Promise.reject(RequestError.sessionNotFound(this.sessionId));
    }
    if (signal.aborted) return Promise.reject(RequestError.requestCancelled());
    // Throws invalid params for content that Claude cannot take.
    const request: PromptRequest = v1PromptRequest(params);
    const key = params.idempotencyKey;
    if (key == null) return this.submit(params, request, guard, { uuid: randomUUID() }, signal);
    return this.keys.submitOnce(key, (attempt) =>
      this.submit(params, request, guard, attempt, signal),
    );
  }

  /**
   * Check for a saved message in submission order before running a command or sending input.
   * If `session/cancel` or `session/close` arrives during the lookup, the request fails
   * with -32800. A retry with the same key can still return the saved message ID.
   */
  private submit(
    params: v2.PromptRequest,
    request: PromptRequest,
    guard: ((query: Query) => Promise<void> | undefined) | undefined,
    { uuid, keyPrefix }: PromptAttempt,
    signal: AbortSignal,
  ): Promise<v2.PromptResponse> {
    // Whether the adapter may serve the prompt itself: `run` decides, and a prompt
    // that it does not serve goes to Claude Code through the guard like any other.
    const adapterCommand = this.adapterCommands.mayRun(request.prompt);
    const guarded = guard && !adapterCommand ? guard : undefined;
    // A prompt that the guard refuses titles nothing and sends no notice: one that
    // may be an adapter command waits for `run` to serve it, or for the guard.
    const sent = () => {
      this.reports.promptSent(request.prompt);
      // The notice of a mode fallback at the session's start, which sends it at once.
      void this.config.promptSent();
    };
    const message: SDKUserMessage = { ...promptToClaude(request), uuid };
    /** What a prompt that is new to the session registers before it goes to Claude Code. */
    const accept = () => {
      if (!guard) sent();
      // Only a prompt that goes to Claude Code gets a file-change report, as
      // on v1: a prompt that may be an adapter command registers once it passes
      // the prompt on (below).
      if (!adapterCommand) this.fileChanges?.requested(uuid, params._meta);
      const localCommand = this.commands.localCommand(request.prompt);
      if (localCommand) this.localCommands.set(uuid, localCommand);
    };
    const { logger } = this.connection;
    const checkHistory = this.resumedFromHistory && keyPrefix !== undefined;
    if (!checkHistory) accept();
    return new Promise((resolve, reject) => {
      const withdraw = () => {
        void this.withdrawPrompt(uuid).catch((error: unknown) => {
          logger.error(`Session ${this.sessionId}: could not withdraw prompt ${uuid}`, error);
        });
      };
      const pending: PendingPrompt = {
        prompt: params.prompt,
        pushed: false,
        coveredByCancel: false,
        signal,
        withdraw,
        resolve,
        reject,
      };
      this.pending.set(uuid, pending);
      signal.addEventListener("abort", withdraw, { once: true });
      if (signal.aborted) withdraw();
      // A cancel or close answered it before it went out.
      const answered = () => this.pending.get(uuid) !== pending || this.closed;
      /** Runs the guard. `false` once its refusal or a cancel answered the prompt. */
      const passGuard = async (check: (query: Query) => Promise<void> | undefined) => {
        try {
          // Set by `start`, which runs before the agent lists the session.
          await check(this.query!);
        } catch (error) {
          this.failPrompt(uuid, error);
          return false;
        }
        return !answered();
      };
      this.pushes = this.pushes
        .then(() => this.interrupting)
        .then(async () => {
          if (answered()) return;
          if (checkHistory) {
            try {
              this.storedPromptIds ??= await this.keys.readStoredIds(this.cwd, logger);
            } catch (error) {
              logger.error(`Session ${this.sessionId}: cannot read prompt history`, error);
              const reason =
                "Could not read the session history. Retry with the same idempotency key.";
              this.failPrompt(uuid, RequestError.internalError(undefined, reason));
              return;
            }
            if (answered()) return;
            const messageId = this.storedPromptIds.get(keyPrefix);
            if (messageId !== undefined) {
              this.takePrompt(uuid);
              resolve({ messageId });
              this.checkBoundary();
              return;
            }
            accept();
          }
          if (guarded) {
            if (!(await passGuard(guarded))) return;
            sent();
          }
          // The prompts after an adapter command wait for it.
          if (adapterCommand) {
            try {
              const outcome = await this.adapterCommands.run(
                request.prompt,
                uuid,
                () => !answered(),
              );
              if (outcome !== "not-served") {
                // A prompt that a cancel or close answered titles nothing.
                if (guard && outcome === "ran") sent();
                return;
              }
            } catch (error) {
              this.failPrompt(uuid, error);
              return;
            }
            if (answered()) return;
            if (guard) {
              if (!(await passGuard(guard))) return;
              sent();
            }
            this.fileChanges?.requested(uuid, params._meta);
          }
          if (this.foreground || [...this.pending.values()].some((prompt) => prompt.pushed)) {
            message.priority = steeringPriority(
              this.requests.size > 0 || this.tasks.hasOpenRequests(),
            );
            // A `next` prompt that Claude Code takes in after the cycle's
            // last tool call runs as a second cycle: the turn waits for it.
            if (message.priority !== "later") this.steeredPrompts.add(uuid);
          }
          pending.pushed = true;
          this.adapterCommands.pushed(uuid);
          this.input.push(message);
          this.reports.promptQueued(request.prompt);
        });
    });
  }

  /**
   * Whether no turn is open and no prompt waits in Claude Code's queue. With
   * `restart`, for a restart of the query (see `restarts.ts`), also no
   * prompt of the session waits to go to Claude Code, which the restart would
   * answer with -32800. No live subagent remains. Background commands and
   * tool tasks end when the old query retires. Without it, for
   * an adapter command such as `/remote-control`, whose own prompt waits for the boundary.
   */
  atTurnBoundary(restart: boolean): boolean {
    return (
      !this.closed &&
      !this.foreground &&
      ![...this.pending.values()].some((prompt) => restart || prompt.pushed) &&
      !(restart && this.tasks.hasLiveAgents())
    );
  }

  /** Whether a resume can replace roots without ending work or withdrawing an input request. */
  canReplaceRoots(): boolean {
    return this.atTurnBoundary(true) && !this.tasks.hasLiveWork() && this.requests.size === 0;
  }

  /**
   * Resolves `true` at the next turn boundary (see {@link atTurnBoundary}),
   * at once if the session is at one, and `false` once the session closed.
   */
  turnBoundary(restart: boolean): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (this.atTurnBoundary(restart)) return Promise.resolve(true);
    return new Promise((resolve) => this.boundaryWaiters.push({ restart, resolve }));
  }

  private checkBoundary(): void {
    for (const waiter of [...this.boundaryWaiters]) {
      if (!this.closed && !this.atTurnBoundary(waiter.restart)) continue;
      this.boundaryWaiters.splice(this.boundaryWaiters.indexOf(waiter), 1);
      waiter.resolve(!this.closed);
    }
  }

  /**
   * The adapter's idle compaction: `/compact`, as Claude Code's own turn. It
   * is no prompt of the client's, so it gets no `user_message`, and the client
   * sees its turn as `running`, then `idle`. Resolves when a turn ends after
   * it: the idle compaction runs it only while the session is idle, so the
   * next turn to end is its own.
   */
  private compact(): Promise<void> {
    return new Promise((resolve) => {
      this.ownCommandDone?.();
      this.ownCommandDone = resolve;
      const message = {
        ...promptToClaude(
          { sessionId: this.sessionId, prompt: [{ type: "text", text: "/compact" }] },
          "adapter",
        ),
        uuid: randomUUID(),
      };
      this.pushes = this.pushes
        .then(() => this.interrupting)
        .then(() => {
          if (this.closed) {
            resolve();
            return;
          }
          this.adapterCommands.pushed(message.uuid);
          this.input.push(message);
        });
    });
  }

  /**
   * Stops the foreground work. Its idle reports `cancelled`. Background work
   * goes on.
   *
   * A prompt that has not gone to Claude Code is answered with -32800 at once.
   * For a prompt that Claude Code has, the next `command_lifecycle` frame
   * decides: `cancelled` answers it with -32800, and `started` inserts it.
   *
   * The interrupt goes out also while the session is idle:
   * Claude Code may run a cycle that this session has not read yet.
   */
  async cancel({ awaitInterrupt = true } = {}): Promise<void> {
    if (this.closed || !this.query) return;
    this.reports.disarmIdleCompaction("cancel");
    this.stopForeground();
    // `cancelQueued` is untyped in the SDK (`Query.interrupt` takes it since
    // the CLI's `interrupt_cancel_queued_v1`): Claude Code then cancels the
    // prompts that it has not started.
    const interrupt = this.query.interrupt as (options: {
      cancelQueued: boolean;
    }) => Promise<unknown>;
    const send = () => interrupt.call(this.query, { cancelQueued: true });
    // The SDK writes an interrupt at once and a pushed prompt a little later,
    // and an interrupt that overtakes a prompt does not stop it. With no prompt
    // pending, the interrupt goes out synchronously: `close` ends the query next.
    const sent = this.pending.size > 0 ? this.input.drained().then(send) : send();
    const done = sent.then(
      () => undefined,
      (error: unknown) => {
        // A close ends the query without waiting for the interrupt's answer.
        if (this.closed) return;
        this.connection.logger.error(`Session ${this.sessionId}: the interrupt failed`, error);
        // The SDK can reject the interrupt on transport close before the reader
        // sees the query end. Only a CLI refusal means the work was not cancelled.
        if (
          !(error instanceof Error) ||
          !("errorClass" in error) ||
          error.errorClass !== "control_request_failed"
        )
          return;
        this.cancelledWork = false;
        this.output.cancelled = false;
        for (const prompt of this.pending.values()) prompt.coveredByCancel = false;
        this.stopped.interruptFailed();
        this.tasks.foregroundCancelFailed();
        // The withdrawn requests reported no `running`: the work goes on.
        this.reportState();
      },
    );
    this.interrupting = done;
    void done.then(() => {
      if (this.interrupting === done) this.interrupting = undefined;
    });
    if (awaitInterrupt) await done;
  }

  /**
   * What a cancel or close stops at once: the prompts that Claude Code does
   * not have yet, the open turn, and the work of the subagents that it waits
   * on. The open permission requests stay open: Claude Code's interrupt
   * withdraws them, and the end of the stopped work withdraws what is left
   * (see {@link closeTurn}).
   */
  private stopForeground(): void {
    this.steeredPrompts.clear();
    for (const [uuid, prompt] of [...this.pending]) {
      if (prompt.pushed) prompt.coveredByCancel = true;
      else this.failPrompt(uuid, RequestError.requestCancelled());
    }
    this.exitPlanInterruption = undefined;
    this.stopped.cancelled(this.foreground);
    if (this.foreground) {
      this.cancelledWork = true;
      this.output.cancelled = true;
    }
    for (const request of this.requests) request.coveredByCancel = true;
    this.turnLocalCommand?.abort.abort();
    this.adapterCommands.abort();
    // The subagents that the work waits on stop with it. Background ones go on.
    this.tasks.cancelForeground();
  }

  /**
   * Applies `configOptions` and updates the model used for reports.
   * The setup response carries the new values. If an active session's
   * resume fails, the agent reports changes in a `config_option_update`.
   */
  async setInitialConfigOptions(
    entries: readonly v2.SetSessionConfigOptionRequest[],
  ): Promise<void> {
    if (entries.length === 0) return;
    await this.config.setInitial(entries);
    // Nothing changes for the same model.
    this.modelChangedReports();
  }

  /**
   * The route got another model list and kept its env
   * (`SessionConfig.refreshModels`). The reports then follow the current
   * model, and the options go out, as after a model change of the client.
   * Rejects, and sends nothing, when the refresh fails.
   */
  async refreshModels(provider: ProviderConfig): Promise<void> {
    await this.config.refreshModels(provider);
    this.modelChangedReports();
    this.send({ sessionUpdate: "config_option_update", configOptions: this.config.options() });
  }

  async setConfigOption(
    params: v2.SetSessionConfigOptionRequest,
  ): Promise<v2.SessionConfigOption[]> {
    await this.config.set(params);
    if (params.configId === MODEL_CONFIG_ID) this.modelChangedReports();
    const options = this.config.options();
    // v2 sends every config change as an update too, for the session's other clients.
    this.send({ sessionUpdate: "config_option_update", configOptions: options });
    return options;
  }

  /**
   * Cancels as `session/cancel` does, ends the open turn with its cancelled
   * idle, then ends the query, which stops the background work too. The tool
   * calls that the work leaves open end `cancelled` before its idle. Nothing
   * of the session goes out after it resolves.
   *
   * It ends the query once Claude Code has started or cancelled every prompt
   * that it has, and resolves once the Claude Code process has exited. The
   * process can write the last messages to the transcript as late as its exit,
   * and a resume before that would not find them. The waits take at most
   * {@link CLOSE_TIMEOUT_MS} together, as the SDK does not report every exit.
   */
  close(): Promise<void> {
    this.closing ??= (async () => {
      const timeout = new Promise<void>((resolve) => setTimeout(resolve, CLOSE_TIMEOUT_MS).unref());
      // Without the interrupt, a running turn goes on until the SDK ends the
      // process, 2 seconds after the query closed.
      void this.cancel();
      // Claude Code stores a prompt that it started, so -32800 would be wrong for it.
      if (this.pending.size > 0) {
        const allAnswered = new Promise<void>((resolve) => (this.onAllAnswered = resolve));
        await Promise.race([allAnswered, timeout]);
      }
      // v2 asks to withdraw every request of the session before the close
      // response, also its background subagents' and the MCP OAuth runs'.
      this.tasks.withdrawAll();
      this.elicitations.close();
      for (const request of this.requests) {
        request.coveredByCancel = true;
        request.abort.abort();
      }
      this.closeTurn();
      this.failPending(RequestError.requestCancelled());
      this.closed = true;
      this.checkBoundary();
      this.endReports();
      this.input.end();
      this.query?.close();
      await Promise.race([this.processExit, timeout]);
    })();
    return this.closing;
  }

  /**
   * Ends the session's query, which a new one replaced (see `restarts.ts`).
   * The session is idle then. Its background work ends with the query: its
   * terminals exit and its listed tool calls end before the list drops them,
   * as when a query ends. A subagent that still works ends `error`. Then it
   * closes as {@link close} does. With `rewound`, the client's
   * `session/rewind` replaced the query: such a subagent ends `cancelled`.
   */
  async retire(rewound = false): Promise<void> {
    if (!this.closed && !this.closing) {
      this.tasks.queryEnded(
        rewound
          ? "cancelled"
          : {
              code: RequestError.internalError().code,
              message: "The session's query restarted",
            },
      );
    }
    await this.close();
  }

  // --- Permission requests -----------------------------------------------

  get airClient(): boolean {
    return this.connection.air.client;
  }

  currentMode(): string {
    return this.config.currentMode();
  }

  availableModes(): string[] {
    return this.config.availableModeIds();
  }

  cancelling(): boolean {
    return this.cancelledWork;
  }

  /** The session of a permission request: this one, or a subagent's (see `canUseTool`). */
  target(agentId: string | undefined): Promise<RequestTarget> {
    return this.tasks.target(agentId, this);
  }

  requestPermission(
    request: v2.RequestPermissionRequest,
    toolSignal: AbortSignal,
  ): Promise<v2.RequestPermissionResponse> {
    const context: RequestContext =
      request.subject != null && v2.RequestPermissionSubject.isToolCall(request.subject)
        ? { type: "tool_call", toolCallId: request.subject.toolCall.toolCallId }
        : { type: "session" };
    return this.openRequest(
      toolSignal,
      async (signal) => {
        try {
          // The subject is an upsert of the tool call: the client may see the
          // request before the tool use streams.
          return await unlessWithdrawn(signal, () =>
            this.connection.requestPermission(request, signal),
          );
        } catch (error) {
          if (signal.aborted) return { outcome: { outcome: "cancelled" } };
          throw error;
        }
      },
      context,
    );
  }

  /** Runs `send` as an open request of this session (see {@link RequestTarget.openRequest}). */
  async openRequest<T>(
    toolSignal: AbortSignal,
    send: (signal: AbortSignal) => Promise<T>,
    context: RequestContext = { type: "session" },
  ): Promise<T> {
    const open: OpenRequest = { abort: new AbortController(), coveredByCancel: false, context };
    // After `session/close` nothing of the session goes out: the request is
    // withdrawn before it is sent.
    if (this.closed) open.abort.abort();
    const signal = AbortSignal.any([toolSignal, open.abort.signal]);
    this.requests.add(open);
    this.reportState();
    try {
      return await send(signal);
    } finally {
      this.requests.delete(open);
      // A request withdrawn after a cancel (Claude Code's interrupt aborts
      // `toolSignal`) ends work that is stopping: its idle follows, so no
      // `running` comes first. One that the user answers, or that Claude Code
      // withdraws without a cancel (a hook answered it), lets the work go on.
      this.reportState(open.coveredByCancel && signal.aborted);
      this.checkBoundary();
    }
  }

  modeChanged(mode: PermissionMode): void {
    if (this.config.modeChanged(mode)) {
      this.send({ sessionUpdate: "config_option_update", configOptions: this.config.options() });
    }
  }

  prePlanMode(): string | undefined {
    return this.config.prePlanMode();
  }

  exitPlanInterrupting(toolUseId: string): void {
    this.exitPlanInterruption = { toolUseId, toolResultSeen: false };
  }

  permissionAllowed(result: PermissionResult): Promise<PermissionResult> {
    return this.config.permissionAllowed(result);
  }

  requestShows(target: RequestTarget, toolName: string, toolCallId: string): void {
    this.tasks.requestShows(target.output, toolName, toolCallId);
  }

  toolCallSubject<T extends ToolCallUpdate>(sessionId: string, toolCall: T): T {
    return this.connection.translator.toolCallMeta.subject(sessionId, toolCall);
  }

  /**
   * Claude Code switched the model without the adapter: a typed `/model`
   * (see `modelSwitchHook`), or a refusal fallback.
   */
  modelSwitched(model: string): void {
    this.config.modelSwitched(model).then(
      (changed) => {
        if (!changed) return;
        this.modelChangedReports();
        this.send({ sessionUpdate: "config_option_update", configOptions: this.config.options() });
      },
      (error: unknown) => {
        this.connection.logger.error(
          `Session ${this.sessionId}: failed to follow a model switch`,
          error,
        );
      },
    );
  }

  /** The reports follow the model: its context window, and the idle compaction. */
  private modelChangedReports(): void {
    const { id, info } = this.config.currentModel();
    this.reports.modelChanged(id, info);
  }

  /** Claude Code reported a Fast mode state, on a `system`/init or on a result (`from`). */
  private fastModeReported(
    message: {
      fast_mode_state?: FastModeState;
      fast_mode_disabled_reason?: FastModeDisabledReason;
    },
    from: "init" | "result",
  ): void {
    const report = { state: message.fast_mode_state, reason: message.fast_mode_disabled_reason };
    if (this.config.fastModeReported(report, from)) {
      this.send({ sessionUpdate: "config_option_update", configOptions: this.config.options() });
    }
  }

  /**
   * Claude Code mounted a fresh conversation (such as for `/clear`), whose
   * Task* ids and task store are independent of the previous transcript. The
   * old conversation's plans are removed (`plan_removed` of the checklist and
   * of the approved ExitPlanMode plan) before a follow-up prompt can
   * republish stale tasks, and the title and the idle compaction start over.
   */
  private conversationReset(): void {
    // First, the subagents of the dropped conversation end.
    this.tasks.conversationReset();
    clearTaskState(this.output.taskState);
    // Every v2 client has plan operations. v2 publishes an approved plan
    // under the plain `plan-mode` id, also to AIR (see `planModeUpdate`).
    const updates = resetPlanUpdates(true, false);
    this.output.emitV1(updates.map((update) => ({ sessionId: this.sessionId, update })));
    this.reports.conversationReset();
  }

  // --- The query's messages ----------------------------------------------

  private async consume(query: Query): Promise<void> {
    try {
      for await (const message of query) {
        if (this.closed) break;
        try {
          await this.handle(message);
          this.reportState(this.cancelledWork);
        } catch (error) {
          this.connection.logger.error(
            `Session ${this.sessionId}: failed to handle a ${message.type} message`,
            error,
          );
        }
        this.checkBoundary();
      }
      this.ended(undefined);
    } catch (error) {
      this.ended(error);
    }
  }

  /**
   * Claude Code's tool results. A SendMessage result can restore the agent
   * that it resumed from the history: the results go out after the restore
   * (see `SessionTasks.restoreResumed`).
   */
  private toolResultMessage(message: SDKUserMessage): void | Promise<void> {
    const restoring = this.tasks.restoreResumed(this.output, message);
    if (restoring) return restoring.then(() => this.toolResults(message));
    this.toolResults(message);
  }

  private toolResults(message: SDKUserMessage): void {
    if (message.parent_tool_use_id !== null) {
      this.tasks.toolResults(this.output, message);
      return;
    }
    this.wentOnPastApiError();
    const state = {
      toolUseCache: this.output.toolUses(),
      pendingExitPlanModeInterruption: this.exitPlanInterruption,
    };
    observeExitPlanToolResults(message, message.message.content, state);
    this.exitPlanInterruption = state.pendingExitPlanModeInterruption;
    this.tasks.toolResults(this.output, message);
  }

  /**
   * Handles one message. Only a `/mcp` turn's result, a result whose turn
   * reads file-change reports, the reads of a subagent's history and the
   * usage read of a rejected rate limit are awaited (see {@link result},
   * {@link endTurn}, `SessionTasks.handled` and
   * `QuotaStatusReporter.noteRateLimit`).
   */
  private handle(message: SDKMessage): void | Promise<void> {
    if ((message as { type: string }).type === "command_lifecycle") {
      return this.lifecycle(message as unknown as CommandLifecycleFrame);
    }
    // Before the tasks take a subagent's messages: its file edits are the turn's.
    this.fileChanges?.message(message);
    // Task events, and a subagent's messages, which go to its session.
    // What a task reads from a subagent's history is read before the next message.
    if (this.tasks.handle(message)) return this.tasks.handled();
    const modelCall = this.tokenUsage.modelCall(message);
    if (modelCall) this.send(modelCall);
    this.lastEntry = endEntryAfter(message, this.lastEntry);
    switch (message.type) {
      case "conversation_reset":
        this.conversationReset();
        return;
      case "stream_event":
        if (message.parent_tool_use_id === null) {
          this.outputStarts();
          this.wentOnPastApiError();
          this.reports.streamEvent(message);
        }
        this.output.streamEvent(message);
        return;
      case "assistant":
        if (message.parent_tool_use_id === null) this.usage.assistant(message.message.model);
        if (message.parent_tool_use_id === null) {
          // Claude Code's sign-in message and its message for a failed API
          // request are not shown as Claude's text (see `TurnReport`).
          if (this.turnReport.assistant(message)) return;
          // Claude Code answers `/mcp` with a `<synthetic>` assistant message
          // and then a result with the same text. The adapter's text replaces
          // the result's (see `result`), so this copy is not shown.
          if (this.turnLocalCommand && message.message.model === "<synthetic>") return;
          this.outputStarts();
          this.wentOnPastApiError();
          this.reports.assistant(message);
        }
        this.output.assistant(message);
        return;
      case "user":
        // With `replay-user-messages`, Claude Code echoes each prompt it takes
        // in. A prompt Claude Code reported `started` for is inserted already.
        if ("isReplay" in message && message.isReplay) {
          if (message.uuid && message.parent_tool_use_id === null) {
            // The output of a local command that Claude Code ran outside a
            // turn, such as the "Set model to …" of a model change, is no
            // prompt: no result or `command_lifecycle` frame would end its turn.
            if (!this.pending.has(message.uuid) && isLocalCommandOutput(message.message.content)) {
              return;
            }
            // A message typed in another client of the session.
            const remote = this.adapterCommands.remoteMessage(message);
            if (remote !== undefined) this.output.userMessage(remote, message.uuid);
            this.promptStarted(message.uuid);
          }
          return;
        }
        return this.toolResultMessage(message);
      case "result":
        return this.result(message);
      case "system":
        switch (message.subtype) {
          case "init":
            // Claude Code's report of the mode at the start of the turn.
            if (message.permissionMode) this.modeChanged(message.permissionMode);
            if (message.capabilities?.includes("msg_lifecycle_v1")) this.lifecycleFrames = true;
            this.elicitations.init(message.capabilities);
            // A fresh init (such as after a reinitialize) can carry another Fast mode state.
            this.fastModeReported(message, "init");
            this.reports.handle(message);
            // Its terminal-bound commands leave the list.
            if (this.commands.init(message)) this.resendCommands();
            return;
          case "status":
            // Claude Code's report of the mode after a change, also one of its own.
            if (message.permissionMode) this.modeChanged(message.permissionMode);
            // Each model request of the main conversation starts with one, so a
            // cycle is reported while the model has not answered yet.
            if (message.status === "requesting") this.outputStarts();
            this.report(message);
            return;
          case "local_command_output":
            // The output of a local command, such as `/cost`.
            this.output.agentMessage(message.content, message.uuid);
            return;
          case "commands_changed":
            this.send(this.commands.changed(message.commands));
            return;
          case "elicitation_complete":
            this.elicitations.completed(message.elicitation_id);
            return;
          case "model_refusal_fallback": {
            // Claude Code retried a refused turn on the fallback model.
            this.output.closeRetracted(message);
            const fallback = modelRefusalFallback(message);
            this.output.emitV1([
              { sessionId: this.sessionId, update: noticeUpdate(fallback.notice) },
            ]);
            if (fallback.persistent) this.modelSwitched(message.fallback_model);
            return;
          }
          case "model_refusal_no_fallback":
            this.turnReport.refusalWithoutFallback(message);
            return;
          case "permission_denied":
            // A rule, the classifier or the mode denied a tool use before it ran.
            this.tasks.permissionDenied(message);
            return;
          case "session_state_changed":
            if (message.state === "idle") {
              this.claudeCodeIdle();
              this.reports.idle();
            }
            return;
          default:
            this.report(message);
            return;
        }
      case "rate_limit_event":
        this.turnReport.rateLimit = message.rate_limit_info;
        this.reports.handle(message);
        return this.connection.rateLimit(message.rate_limit_info);
      default:
        this.report(message);
        return;
    }
  }

  /**
   * The messages that report on the session rather than carry Claude's
   * output (see {@link SessionReports}).
   */
  private report(message: SDKMessage): void {
    if (message.type === "tool_progress") {
      this.output.toolProgress(message);
      return;
    }
    if (message.type === "system" && message.subtype === "memory_recall") {
      this.output.memoryRecall(message);
      return;
    }
    // A compaction runs in a turn: it opens the turn if nothing reported it yet.
    if (
      message.type === "system" &&
      message.subtype === "status" &&
      message.status === "compacting"
    ) {
      this.openTurn(undefined);
    }
    this.reports.handle(message);
  }

  private lifecycle(frame: CommandLifecycleFrame): void | Promise<void> {
    this.lifecycleFrames = true;
    const uuid = frame.command_uuid;
    switch (frame.state) {
      case "started":
        this.promptStarted(uuid);
        return;
      case "cancelled":
        if (this.failPrompt(uuid, RequestError.requestCancelled())) return;
        this.stopped.promptCancelled(uuid);
        // The prompt had started: the interrupt stopped its turn.
        if (uuid === this.turnCommand) this.closeTurn();
        return;
      case "discarded":
      case "refused":
        this.failPrompt(
          uuid,
          RequestError.internalError(
            { lifecycle: frame.state },
            `Claude Code ${frame.state} the prompt before it ran`,
          ),
        );
        return;
      case "completed":
        // Claude Code sends it after the result for the prompt that started
        // the cycle, so a cycle that ended without a result ends here. For a
        // prompt folded into the cycle it sends it before the result, which
        // then ends the turn. Nothing but Claude Code's order tells the two
        // apart.
        if (uuid === this.cycleCommand) {
          this.steeredPrompts.delete(uuid);
          if (this.refreshEffort) return this.endTurn();
          this.closeTurn();
        }
        return;
      default:
        // `queued`: the prompt waits in Claude Code's queue.
        return;
    }
  }

  /**
   * Claude Code took in the prompt `uuid`: its `started` frame or its echo.
   * The prompt's `user_message` comes before the turn's `running`. v2 allows
   * either order. A prompt can start after a cancel, before the interrupt
   * arrives. Its turn then ends `cancelled`.
   */
  private promptStarted(uuid: string): void {
    this.stopped.promptStarted(uuid);
    if (this.pending.get(uuid)?.coveredByCancel) {
      this.cancelledWork = true;
      this.output.cancelled = true;
    } else {
      // Claude Code takes its prompts in order: the work that a cancel stopped
      // has ended, also when the cancel came while it ran nothing.
      this.tasks.foregroundCancelEnded();
    }
    this.inserted(uuid);
    this.openTurn(uuid);
  }

  /**
   * The prompt `uuid` is inserted: its `user_message` goes out, and its
   * response. A prompt that follows an entry of the conversation also gets
   * its session cursor, which `session/fork` takes to copy the history
   * before the prompt, and `session/rewind` to cut it there (see
   * `session-cursors.ts`). The cursor is announced at
   * once, and a fork finds it once Claude Code stored the message. A slash
   * command gets none.
   */
  private inserted(uuid: string): void {
    const prompt = this.takePrompt(uuid);
    if (!prompt) return;
    const first = prompt.prompt[0];
    if (first?.type === "text" && typeof first.text === "string" && isEffortCommand(first.text))
      this.refreshEffort = true;
    this.fileChanges?.promptStarted(uuid);
    this.send({ sessionUpdate: "user_message", messageId: uuid, content: prompt.prompt });
    // Claude Code stores a prompt that gets a cursor: it is the newest entry now.
    if (promptGetsCursor(prompt.prompt)) {
      if (this.hasHistory) {
        const cursor = forkCursorUpdate(uuid);
        this.send(this.connection.rewind ? withRewindCapability(cursor) : cursor);
      }
      this.lastEntry = uuid;
    }
    this.hasHistory = true;
    prompt.resolve({ messageId: uuid });
  }

  /**
   * A model request or output of the main conversation while no turn is open
   * belongs to a cycle that Claude Code started on its own. Without lifecycle
   * frames, a pushed prompt's output can come before its echo, so output while
   * one waits is that prompt's, and its echo opens the turn.
   */
  private outputStarts(): void {
    if (this.foreground) return;
    if (!this.lifecycleFrames && [...this.pending.values()].some((prompt) => prompt.pushed)) {
      return;
    }
    this.openTurn(undefined);
  }

  private result(message: SDKResultMessage): void | Promise<void> {
    // Every result moves the usage reading on, also one that ends nothing.
    const end = this.usage.record(message);
    if (isPlaceholderResult(message)) return;
    this.idleOwed = true;
    const served =
      message.user_message_uuids ?? (message.user_message_uuid ? [message.user_message_uuid] : []);
    for (const uuid of served) this.steeredPrompts.delete(uuid);
    // Older CLIs omit the result's prompt list. An accepted priority prompt
    // is answered by the next result that did not abort the preceding cycle.
    if (served.length === 0 && !isAbortedResult(message)) {
      for (const uuid of this.steeredPrompts) {
        if (!this.pending.has(uuid)) this.steeredPrompts.delete(uuid);
      }
    }
    const { dropped, interrupted } = this.stopped.result(message);
    // Also a dropped result: the cancel's interrupt reached no further.
    this.tasks.foregroundCancelEnded();
    if (dropped) {
      this.turnReport.reset();
      return;
    }
    // The interrupt stopped work that Claude Code had started before the cancel arrived.
    if (interrupted) this.cancelledWork = true;
    // A result with no open turn: a turn that sent nothing before it.
    this.openTurn(undefined);
    // The result ends the cycle. A prompt that starts next in the open turn
    // starts its own.
    this.cycleOpen = false;
    this.cycleCommand = undefined;
    // A cycle that Claude Code started on its own leaves its Fast mode state
    // to the next result of a prompt.
    if (!(message.origin && AUTONOMOUS_RESULT_ORIGINS.has(message.origin.kind))) {
      this.fastModeReported(message, "result");
    }
    this.reports.result(message);
    this.lastTotalCostUsd = message.total_cost_usd;
    this.connection.sessionIndexChanged(this.sessionId);
    // Before the result's text below, which can repeat the failed request's.
    this.reportApiError(end);
    // "No, keep planning" interrupted the cycle: the turn ends cancelled.
    if (isExitPlanInterruptionResult(message, this.exitPlanInterruption)) {
      this.exitPlanInterruption = undefined;
      this.cancelledWork = true;
    }
    this.lastEnd = end;
    const local = this.turnLocalCommand;
    if (message.stop_reason === "refusal") {
      // The refused message shows nothing: its explanation answers.
      const explanation = this.turnReport.refusalExplanation;
      if (explanation) this.output.agentMessage(explanation, message.uuid);
    } else if (
      message.subtype === "success" &&
      !message.is_error &&
      message.result &&
      !this.output.hasAgentText() &&
      !this.reports.repeats(message.result)
    ) {
      // A local command (such as `/context`) answers with its result alone:
      // no model text streamed for it. A result that only repeats a notice or
      // a compaction of the turn is not shown again.
      if (local && this.query) {
        // The adapter's `/mcp` text replaces Claude Code's. `consume` waits
        // for it, so it goes out before the turn's idle.
        return this.commands
          .replace(this.query, local.command, message.result, local.abort.signal, (error) =>
            this.connection.logger.error(`Session ${this.sessionId}: ${error}`),
          )
          .then(async ({ text, reconnected }) => {
            this.output.agentMessage(text, message.uuid);
            await this.endTurn();
            // As on v1: a reconnect starts OAuth for each server that it
            // tried and that needs it, wherever the server is configured. A
            // cancelled turn starts none.
            if (reconnected.length > 0 && !local.abort.signal.aborted) {
              this.elicitations.authenticateMcpServers(reconnected);
            }
          });
      }
      this.output.agentMessage(message.result, message.uuid);
    }
    return this.endTurn();
  }

  /**
   * Ends the open turn at its result. The file-change reports that its
   * prompts asked for go out first (see `file-changes.ts`). `consume` waits
   * for them, so the idle follows them.
   */
  private endTurn(): void | Promise<void> {
    if (!this.foreground) return;
    if (this.steeredPrompts.size > 0) {
      this.turnReport.reset();
      return;
    }
    const { stopReason } = idleOutcome(this.lastEnd, this.cancelledWork, this.turnReport);
    const reporting = this.fileChanges?.turnEnding(stopReason, this.query);
    if (this.refreshEffort) {
      this.refreshEffort = false;
      const command = this.turnCommand;
      return (async () => {
        await reporting;
        const changed = await this.config.refreshEffort(
          () => this.foreground && this.turnCommand === command && !this.cancelledWork,
        );
        if (!this.foreground || this.turnCommand !== command) return;
        if (changed) {
          this.send({
            sessionUpdate: "config_option_update",
            configOptions: this.config.options(),
          });
        }
        this.closeTurn();
      })();
    }
    if (!reporting) return this.closeTurn();
    return reporting.then(() => this.closeTurn());
  }

  /**
   * The turn went on past a failed API request: Claude Code kept the tool
   * calls of a response that broke off ("Connection lost mid-response. The
   * response above may be incomplete.") and ran them. Its notice goes out
   * here, after the output it is about, and not at the turn's end.
   */
  private wentOnPastApiError(): void {
    const text = this.turnReport.takeApiError();
    if (text) this.reports.apiError(text);
  }

  /**
   * At the turn's end, sends the text of a failed API request that Claude
   * Code wrote into the conversation (see `TurnReport.assistant`) as a
   * notice. A turn whose idle fails sends none: its error carries the
   * failure. `end` is the turn's result, if it has one.
   */
  private reportApiError(end: TurnEnd | undefined): void {
    const text = this.turnReport.takeApiError();
    if (!text) return;
    if (idleOutcome(end, this.cancelledWork, this.turnReport).stopReason === "error") return;
    this.reports.apiError(text);
  }

  /**
   * Claude Code's `idle`. The one that follows a result is that result's, and
   * can come after the next cycle's first output. Any other ends the open
   * turn, such as one that an interrupt stopped before it ran.
   */
  private claudeCodeIdle(): void {
    if (this.idleOwed) {
      this.idleOwed = false;
      return;
    }
    this.stopped.idle();
    this.tasks.foregroundCancelEnded();
    this.closeTurn();
  }

  /** Sends the commands again, without failing the message that changed them. */
  private resendCommands(): void {
    this.sendCommands().catch((error) => {
      this.connection.logger.error(`Session ${this.sessionId}: failed to send its commands`, error);
    });
  }

  /** The query ended, with `error` when it failed. The session cannot go on. */
  private ended(error: unknown): void {
    this.endReports();
    if (this.closing || this.closed) {
      this.tasks.queryEnded(undefined);
      this.failPending(RequestError.requestCancelled());
      this.closed = true;
      return;
    }
    const failure = RequestError.internalError(
      error instanceof Error ? { cause: error.message } : undefined,
      "Claude Code stopped. Resume the session to continue.",
    );
    this.failPending(failure);
    this.connection.logger.error(`Session ${this.sessionId}: the query ended`, error);
    this.tasks.queryEnded({ code: failure.code, message: failure.message });
    if (this.foreground) {
      // Cancelled work that ended with the query was still cancelled.
      if (this.cancelledWork) this.output.closeUnfinished(true);
      else this.output.finishUnfinished("failed");
      this.fileChanges?.turnClosed(this.cancelledWork);
      // As `closeTurn`: a compaction still `in_progress` ends before the idle.
      this.reports.turnEnded();
      this.foreground = false;
      this.reportedState = "idle";
      this.send({
        sessionUpdate: "state_update",
        state: "idle",
        ...(this.cancelledWork
          ? idleOutcome(undefined, true, undefined, this.turnCommand !== undefined)
          : {
              stopReason: "error" as const,
              error: { code: failure.code, message: failure.message },
            }),
      });
    }
    this.closed = true;
    this.checkBoundary();
    this.connection.ended(this, this.cancelledWork);
  }

  /** The session ends: its idle compaction is off, and its own `/compact` settles. */
  private endReports(): void {
    this.reports.dispose();
    this.ownCommandDone?.();
    this.ownCommandDone = undefined;
  }

  // --- State ---------------------------------------------------------------

  /**
   * Opens a turn, if none is open, and starts a cycle in it, if none runs
   * there. `command` is the prompt that started it, if one did.
   */
  private openTurn(command: string | undefined): void {
    if (command !== undefined) {
      this.turnCommand = command;
      const local = this.localCommands.get(command);
      this.localCommands.delete(command);
      if (local) this.turnLocalCommand = { command: local, abort: new AbortController() };
    }
    if (!this.cycleOpen) {
      this.cycleOpen = true;
      this.cycleCommand = command;
      this.output.resetAgentText();
      this.reports.turnStarted();
    }
    if (this.foreground) return;
    this.foreground = true;
    this.connection.sessionTurnStarted(this.sessionId);
    turnStarted(this);
    this.lastEnd = undefined;
    this.reportState();
  }

  /** Ends the open turn: its idle goes out with the turn's outcome. */
  private closeTurn(): void {
    if (!this.foreground || this.steeredPrompts.size > 0) return;
    // A subagent's end that still waited for its messages, before the turn's idle.
    this.tasks.turnClosed();
    // v2 asks for a final status of the turn's tool calls before its idle. A
    // tool call whose task goes on in the background is not part of the work.
    const cancelled = idleOutcome(this.lastEnd, this.cancelledWork).stopReason === "cancelled";
    this.output.closeUnfinished(cancelled, this.tasks.backgroundCalls(this.sessionId));
    if (cancelled) {
      // v2 asks to stop waiting for the stopped work's requests. Claude Code's
      // interrupt withdraws them, and this withdraws what it left open.
      for (const request of this.requests) {
        if (request.coveredByCancel) request.abort.abort();
      }
    }
    // A turn that ends without a result, such as an interrupted one.
    this.reportApiError(this.lastEnd);
    this.reports.turnEnded();
    this.elicitations.turnEnded();
    this.fileChanges?.turnClosed(cancelled);
    this.foreground = false;
    turnEnded(this);
    this.lastTurnFailed =
      idleOutcome(this.lastEnd, this.cancelledWork, this.turnReport, this.turnCommand !== undefined)
        .stopReason === "error";
    this.reportState();
    this.cancelledWork = false;
    this.output.cancelled = false;
    this.lastEnd = undefined;
    this.turnCommand = undefined;
    this.refreshEffort = false;
    this.cycleOpen = false;
    this.cycleCommand = undefined;
    this.turnReport.reset();
    const ownCommandDone = this.ownCommandDone;
    this.ownCommandDone = undefined;
    ownCommandDone?.();
    this.turnLocalCommand = undefined;
    this.checkBoundary();
  }

  /** Reports waiting only when no foreground tool or subagent can progress. */
  private foregroundState(): ForegroundState {
    if (!this.foreground) return "idle";
    const subagentsBlocked = this.tasks.foregroundBlocked();
    if (subagentsBlocked === false || this.foregroundToolsCanProgress()) return "running";
    return subagentsBlocked === true || this.requests.size > 0 ? "requires_action" : "running";
  }

  private foregroundToolsCanProgress(): boolean {
    const waiting = new Set<string>();
    for (const { context } of this.requests) {
      if (context.type === "session") return false;
      waiting.add(context.toolCallId);
    }
    return this.tasks.foregroundToolsCanProgress(waiting);
  }

  /**
   * Reports the foreground state when it changed. `withdrawnByCancel`: the
   * change is the end of a request that a cancel withdrew, so the work is
   * stopping and its idle follows: no `running` goes out for it.
   */
  private reportState(withdrawnByCancel = false): void {
    if (this.closed) return;
    const state = this.foregroundState();
    if (state === this.reportedState) return;
    // The client keeps `requires_action`: the next report sends `running`
    // if the work goes on after all, such as when the interrupt fails.
    if (withdrawnByCancel && state === "running") return;
    this.reportedState = state;
    this.connection.sessionIndexChanged(this.sessionId);
    const update = this.stateUpdate(state);
    // Before the idle: the client holds the end cursor when the work has ended.
    if (state === "idle") this.announceEnd();
    this.send(update);
    const error = (update as { error?: { code?: unknown } }).error;
    if (state === "idle" && error?.code === RequestError.authRequired().code) {
      this.connection.signedOut(this.sessionId);
    }
  }

  private stateUpdate(state: ForegroundState): v2.SessionUpdate {
    switch (state) {
      case "running":
        return { sessionUpdate: "state_update", state };
      case "requires_action":
        return { sessionUpdate: "state_update", state };
      default:
        return {
          sessionUpdate: "state_update",
          state,
          ...idleOutcome(
            this.lastEnd,
            this.cancelledWork,
            this.turnReport,
            this.turnCommand !== undefined,
          ),
        };
    }
  }

  private send(update: v2.SessionUpdate): void {
    const notification = { sessionId: this.sessionId, update };
    this.entities.sending(notification as Parameters<LastReportedEntity["sending"]>[0], 2);
    this.sendNotification(notification);
  }

  /**
   * Announces the session cursor at the end of the conversation, which
   * `session/fork` takes to copy all of it (see `endCursorUpdate`): after the
   * newest stored entry, placed after the last entity that the client holds.
   * None while either is missing, such as in a session that was resumed
   * without a replay and has reported nothing yet.
   *
   * Work that stored nothing, such as a local command, ends where the work
   * before it did. That cursor stands: its anchor must not change, so it is
   * not announced again after the command's output.
   */
  private announceEnd(): void {
    const anchor = this.entities.after(this.sessionId);
    if (!this.lastEntry || !anchor || this.lastEntry === this.endCursorEntry) return;
    this.endCursorEntry = this.lastEntry;
    this.send(endCursorUpdate(this.lastEntry, anchor) as v2.SessionUpdate);
  }

  /**
   * The replay of the stored history `messages` went out: its end gets the
   * end cursor, again if the client held it, as a replay rebuilds the
   * client's cursors.
   */
  replayed(messages: readonly SessionMessage[]): void {
    this.lastEntry = lastEntryOf(messages) ?? this.lastEntry;
    this.endCursorEntry = undefined;
    this.announceEnd();
  }

  /** Sends an update of the session or of a child, with its `background` list. */
  private sendNotification(notification: v2.UpdateSessionNotification): void {
    if (this.closed) return;
    this.connection.send(this.background.stamp(notification));
  }

  /** Withdraws one pending prompt without interrupting the running work. */
  private async withdrawPrompt(uuid: string): Promise<void> {
    const prompt = this.pending.get(uuid);
    if (!prompt) return;
    if (!prompt.pushed) {
      this.failPrompt(uuid, RequestError.requestCancelled());
      return;
    }
    // The SDK exposes per-message cancellation without a Query declaration.
    const query = this.query as Query & { cancelAsyncMessage?: (uuid: string) => Promise<boolean> };
    if (!query.cancelAsyncMessage) {
      this.connection.logger.error(
        `Session ${this.sessionId}: Claude Code cannot withdraw queued prompt ${uuid}`,
      );
      return;
    }
    if (await query.cancelAsyncMessage(uuid))
      this.failPrompt(uuid, RequestError.requestCancelled());
  }

  private takePrompt(uuid: string): PendingPrompt | undefined {
    const prompt = this.pending.get(uuid);
    if (!prompt) return undefined;
    this.pending.delete(uuid);
    if (this.pending.size === 0) this.onAllAnswered?.();
    prompt.signal.removeEventListener("abort", prompt.withdraw);
    return prompt;
  }

  /** Fails the prompt `uuid` if it is not answered yet. Returns whether it was pending. */
  private failPrompt(uuid: string, error: unknown): boolean {
    const prompt = this.takePrompt(uuid);
    const steered = this.steeredPrompts.delete(uuid);
    if (prompt) {
      this.localCommands.delete(uuid);
      this.fileChanges?.promptFailed(uuid, error);
      prompt.reject(error);
    }
    if (steered && !this.cycleOpen) void this.endTurn();
    this.checkBoundary();
    return prompt !== undefined;
  }

  private failPending(error: unknown): void {
    // The query's close or failure owns the turn's outcome.
    this.steeredPrompts.clear();
    for (const uuid of [...this.pending.keys()]) this.failPrompt(uuid, error);
  }
}

/**
 * Sends a request to the client unless `signal` aborted already. The ACP SDK
 * would send it anyway, then withdraw it with `$/cancel_request`.
 */
function unlessWithdrawn<T>(signal: AbortSignal, send: () => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("The request was withdrawn"));
  return send();
}
