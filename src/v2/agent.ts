/**
 * The ACP v2 core: serves ACP v2 straight from Claude Code, without
 * `ClaudeAcpAgent`.
 *
 * The adapter's ACP v2 implementation. Unlike the v1 core, it holds no turn
 * open and matches no echoes: each session mirrors its Claude Code query (see
 * `session.ts`). It shares the protocol-neutral pieces with v1: the SDK
 * message mapping, tool call rendering, permission options, and the mode
 * catalog. It serves a JetBrains AIR client the AIR extensions that v2 does
 * not cover (see `air.ts`).
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  RequestError,
  type CompleteElicitationNotification,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type McpServer,
} from "@agentclientprotocol/sdk/unstable";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
  getSessionMessages,
  listSessions,
  query,
  type Options,
  type PermissionMode,
  type Query,
  type SDKRateLimitInfo,
  type SDKUserMessage,
  type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import packageJson from "../../package.json" with { type: "json" };
import { sessionAdapterOptions } from "../adapter-command.js";
import { messageIdForGrouping } from "../sdk-to-acp.js";
import type { Logger } from "../logger.js";
import { customAgents } from "../session-config-options.js";
import { startsWithRemoteControl } from "../remote-control.js";
import { AnnouncedChildren, restrictedChild } from "../acp-subagents.js";
import { claudeCliPath, cliDelivery, cliProbeOptions } from "../claude-cli.js";
import { clientSystemPrompt, sessionSystemPrompt } from "../client-system-prompt.js";
import type { ElicitationSupport } from "../elicitation.js";
import { forkSession } from "../fork-session.js";
import {
  parseProviderModelsRequest,
  PROVIDER_MODELS_METHOD,
  providerModels,
  type ProviderModelsRequest,
  type ProviderModelsResponse,
} from "../known-models.js";
import { supportsMcpOAuth } from "../mcp-oauth.js";
import {
  McpOverAcp,
  mcpServerNames,
  refusedMcpServers,
  type SdkMcpServers,
  sdkMcpServers,
  startAroundRefusedMcpServers,
} from "../mcp-servers.js";
import { ALLOW_BYPASS, AUTO_MODE_ASKS, autoModeDisabled } from "../permissions/modes.js";
import { backgroundQuery } from "../background-session/query.js";
import { BACKGROUND_SESSIONS, launch, remove } from "../background-session/supervisor.js";
import {
  clientTakesMcpApps,
  exceptMcpTools,
  MCP_APPS_CAPABILITY,
  MCP_RESOURCES_READ_METHOD,
  MCP_TOOLS_CALL_METHOD,
  MCP_TOOLS_LIST_METHOD,
  mcpResourcesRead,
  mcpToolsCall,
  mcpToolsList,
  parseMcpResourcesRead,
  parseMcpToolsCall,
  parseMcpToolsList,
} from "../mcp-apps.js";
import { followQueryPolicy } from "../query-settings.js";
import {
  clientTakesPromptSuggestions,
  promptSuggestionOptions,
  type PromptSuggestionForms,
} from "../prompt-suggestions.js";
import { applyProviderRoute, sessionSettings } from "../providers.js";
import { QuotaStatusReporter } from "../quota-status.js";
import {
  readHistoryAcrossCompactions,
  readResumedTail,
  resumedModelFromTranscript,
} from "../resumed-session.js";
import { mergeEffortSettings } from "../session-effort.js";
import { configuredSettings, resolveThinkingConfig } from "../session-env.js";
import { resolveInitialPermissionMode, startModeUnderPolicy } from "../session-mode.js";
import {
  SESSION_READ_METHOD,
  SESSION_READ_SUBAGENTS_CAPABILITY,
  SessionReads,
} from "../session-read.js";
import { mapSdkSessionList } from "../session-list.js";
import {
  cutAtRewindPoint,
  loadRewindableHistory,
  prepareRewoundResume,
  rewindRefusedError,
  rewindSession,
} from "../session-rewind.js";
import { renameSession } from "../session-index/rename.js";
import { V2SessionIndex } from "./session-index.js";
import {
  LIST_CHANGES_METHOD,
  LIST_SUBSCRIBE_METHOD,
  LIST_UNSUBSCRIBE_METHOD,
  parseListSubscribeRequest,
  parseListUnsubscribeRequest,
  type ListSubscribeRequest,
  type ListSubscribeResponse,
  type ListUnsubscribeRequest,
} from "../session-index/list-subscriptions.js";
import {
  SESSION_ARCHIVE_METHOD,
  SESSION_BATCH_GET_METHOD,
  parseBatchGetSessionsRequest,
  type BatchGetSessionsRequest,
  type BatchGetSessionsResponse,
  SESSION_UNARCHIVE_METHOD,
  SESSION_RENAME_METHOD,
  parseSessionIdRequest,
  type SessionIdRequest,
  type RenameSessionRequest,
  parseRenameSessionRequest,
} from "../session-index/service.js";
import { SettingsManager } from "../settings.js";
import { STARTUP_FAILURE_RESULTS_ENV, startupFailureError } from "../startup-failure.js";
import { createPostToolUseHook } from "../tools.js";
import { Pushable } from "../utils.js";
import { V2_SESSION_CAPABILITIES } from "./initialize.js";
import {
  initialConfigRequests,
  v1ForkSessionRequest,
  v1NewSessionRequest,
} from "./session-requests.js";
import { SessionCommands } from "./commands.js";
import { V2UpdateTranslator } from "./update-translator.js";
import { airInitializeMeta, airSupport, NO_AIR, type AirSupport } from "./air.js";
import { V2Auth } from "./auth.js";
import { subagentHooks } from "./child-config.js";
import { modelSwitchHook, SessionConfig } from "./config.js";
import { v2ElicitationRequest } from "./elicitation.js";
import { fileChangePreviewHook } from "./file-preview.js";
import { canUseTool, denyingStoppedWork } from "./permissions.js";
import { PromptKeys } from "./prompt-keys.js";
import { ReplayHolds } from "./replay-hold.js";
import { reportHooks } from "./reports.js";
import { savedSessionStatus } from "../session-status.js";
import { SessionRestarts, type SetupParams } from "./restarts.js";
import { renderSessionRead } from "./session-read.js";
import { V2Session, type SessionConnection } from "./session.js";
import {
  afterSetupResponse,
  clientOptions,
  replayEndUpdate,
  sessionModels,
  withClientHooks,
} from "./setup.js";
import { replaySessionHistory, type SubagentReplay } from "./subagent-replay.js";
import { SubscriptionGuard } from "./subscription-guard.js";

/** The sessions per `session/list` page. */
const SESSION_LIST_PAGE_SIZE = 1000;

/** What the owner of the process holds of the agent: its shutdown. */
export interface AgentHandle {
  dispose(): Promise<void>;
}

/** How a session's query starts, beyond its setup request. */
interface StartOptions {
  /**
   * A fork's: the mode of its live source session. It wins over the mode
   * that the transcript records, as an explicit mode does on v1.
   */
  permissionMode?: PermissionMode;
}

/** The ACP v2 surface, for one connection. */
export function v2AgentApp(
  logger: Logger | undefined,
  onAgent: (agent: AgentHandle) => void,
): v2.AgentApp {
  let agent!: V2Agent;
  const mcp = new McpOverAcp();
  return (
    v2
      .agent({ name: "claude-code-acp" })
      .onConnect((connection) => {
        agent = new V2Agent(connection.client, logger ?? console, mcp);
        onAgent(agent);
      })
      .onNotification(v2.methods.agent.mcp.message, mcp.handleNotification)
      .onRequest(v2.methods.agent.initialize, ({ params }) => agent.initialize(params))
      .onRequest(v2.methods.agent.auth.login, ({ params }) => agent.auth.login(params))
      .onRequest(v2.methods.agent.auth.logout, () => agent.auth.logout())
      .onRequest(v2.methods.agent.auth.status, () => agent.auth.authStatus())
      .onRequest(v2.methods.agent.quota.status, () => agent.quotaStatus())
      .onRequest(v2.methods.agent.providers.list, () => agent.auth.listProviders())
      .onRequest(v2.methods.agent.providers.set, ({ params }) => agent.auth.setProvider(params))
      .onRequest(v2.methods.agent.providers.disable, ({ params }) =>
        agent.auth.disableProvider(params),
      )
      .onRequest<ProviderModelsRequest, ProviderModelsResponse>(
        PROVIDER_MODELS_METHOD,
        parseProviderModelsRequest,
        ({ params }) => providerModels(params, logger ?? console),
      )
      .onRequest(v2.methods.agent.session.new, ({ params }) => agent.newSession(params))
      .onRequest(v2.methods.agent.session.resume, ({ params }) => agent.resumeSession(params))
      .onRequest(
        SESSION_READ_METHOD,
        (params) => params,
        ({ params, signal }) => agent.readSession(params, signal),
      )
      .onRequest(v2.methods.agent.session.fork, ({ params }) => agent.forkSession(params))
      .onRequest(v2.methods.agent.session.list, ({ params }) => agent.listSessions(params))
      .onRequest<BatchGetSessionsRequest, BatchGetSessionsResponse>(
        SESSION_BATCH_GET_METHOD,
        { parse: parseBatchGetSessionsRequest },
        ({ params, signal }) => agent.sessionIndex.batchGet(params, signal),
      )
      .onRequest<ListSubscribeRequest, ListSubscribeResponse>(
        LIST_SUBSCRIBE_METHOD,
        { parse: parseListSubscribeRequest },
        ({ params }) => agent.sessionIndex.subscribeList(params),
      )
      .onRequest<ListUnsubscribeRequest, Record<string, never>>(
        LIST_UNSUBSCRIBE_METHOD,
        { parse: parseListUnsubscribeRequest },
        ({ params }) => agent.sessionIndex.unsubscribeList(params),
      )
      .onRequest<RenameSessionRequest, Record<string, never>>(
        SESSION_RENAME_METHOD,
        { parse: parseRenameSessionRequest },
        ({ params }) => agent.sessionIndex.rename(params),
      )
      .onRequest<SessionIdRequest, Record<string, never>>(
        SESSION_ARCHIVE_METHOD,
        { parse: parseSessionIdRequest },
        ({ params }) => agent.sessionIndex.archive(params),
      )
      .onRequest<SessionIdRequest, Record<string, never>>(
        SESSION_UNARCHIVE_METHOD,
        { parse: parseSessionIdRequest },
        ({ params }) => agent.sessionIndex.unarchive(params),
      )
      .onRequest(MCP_TOOLS_LIST_METHOD, { parse: parseMcpToolsList }, async ({ params }) =>
        mcpToolsList(agent.queryOf(params.sessionId), params),
      )
      .onRequest(MCP_RESOURCES_READ_METHOD, { parse: parseMcpResourcesRead }, async ({ params }) =>
        mcpResourcesRead(agent.queryOf(params.sessionId), params),
      )
      .onRequest(MCP_TOOLS_CALL_METHOD, { parse: parseMcpToolsCall }, async ({ params }) =>
        mcpToolsCall(agent.queryOf(params.sessionId), params),
      )
      .onRequest(v2.methods.agent.session.close, ({ params }) => agent.closeSession(params))
      .onRequest(v2.methods.agent.session.status, ({ params }) => agent.sessionStatus(params))
      .onRequest(v2.methods.agent.session.options, ({ params }) => agent.sessionOptions(params))
      .onRequest(v2.methods.agent.session.delete, ({ params }) => agent.deleteSession(params))
      .onRequest(v2.methods.agent.session.setTitle, ({ params }) => agent.setTitle(params))
      .onRequest(v2.methods.agent.session.setConfigOption, ({ params }) =>
        agent.setConfigOption(params),
      )
      // Before `session/prompt`: a prompt that follows the rewind waits for it.
      .onRequest(v2.methods.agent.session.rewind, ({ params }) => agent.rewindSession(params))
      .onRequest(v2.methods.agent.session.prompt, ({ params, signal }) =>
        agent.prompt(params, signal),
      )
      .onRequest(v2.methods.agent.terminal.cancel, ({ params }) =>
        agent.cancelItem(params.sessionId, { terminalId: params.terminalId }),
      )
      .onRequest(v2.methods.agent.toolCall.cancel, ({ params }) =>
        agent.cancelItem(params.sessionId, { toolCallId: params.toolCallId }),
      )
      // `session/cancel` of a session that is not active is ignored. A
      // subagent's session advertises `cancel`: it stops the subagent's run.
      .onNotification(v2.methods.agent.session.cancel, ({ params }) =>
        agent.cancel(params.sessionId),
      )
  );
}

class V2Agent implements AgentHandle, SessionConnection {
  readonly sessions = new Map<string, V2Session>();
  /**
   * The sessions whose query ended without `session/close`, with what to tell
   * the client. v2 keeps a session active until it is closed or the
   * connection ends, so its requests fail with what happened, not -32002,
   * until a resume starts it again.
   */
  private readonly stopped = new Map<string, string | RequestError>();
  /**
   * The query starts that run, by session id, until each settles (see
   * {@link startSession}). A resume, close or dispose of a session waits for
   * its start, so a second start never replaces a running query.
   */
  private readonly starting = new Map<string, Promise<V2Session>>();
  /** A close or the next resume waits until the previous resume releases its live updates. */
  private readonly resuming = new Map<string, Promise<void>>();
  /** A query started by the first resume is not active until the resume succeeds. */
  private readonly attaching = new Set<string>();
  private readonly sessionReads = new SessionReads();
  private readonly replays = new ReplayHolds();
  /**
   * The `idempotencyKey`s of each session's prompts, from the session's
   * start to `session/close` or the end of the connection (see
   * `prompt-keys.ts`). A restart of the session's query, and a resume of a
   * session whose query ended, keep the record.
   */
  private readonly promptKeys = new Map<string, PromptKeys>();
  /**
   * The subagent sessions that the sessions announced, from each one's
   * `subagent_update` to the `session/close` of its root or the end of the
   * connection (see `AnnouncedChildren`).
   */
  private readonly children = new AnnouncedChildren();
  readonly translator = new V2UpdateTranslator();
  readonly auth: V2Auth;
  private readonly quota: QuotaStatusReporter;
  /** The `--hide-claude-auth` subscription guard (see `subscription-guard.ts`). */
  private readonly guard: SubscriptionGuard;
  /** The restarts of the sessions' queries, for a new route or account (see `restarts.ts`). */
  private readonly restarts: SessionRestarts;
  readonly sessionIndex: V2SessionIndex;
  /** What the client declared in `initialize`. */
  private clientCapabilities: v2.ClientCapabilities | null | undefined;
  /** The elicitation modes that the client advertised in `initialize`. */
  elicitation: ElicitationSupport = { form: false, url: false };
  /** The AIR extensions that the client takes (see `air.ts`). */
  air: AirSupport = NO_AIR;
  /** The forms of the predicted follow-up prompt that the client takes, read at `initialize`. */
  promptSuggestions: PromptSuggestionForms = { meta: false, update: false };
  /** Whether the client declared `session.rewind`, read at `initialize`. */
  rewind = false;
  /** Whether the client takes the page of an MCP tool, read at `initialize`. */
  mcpApps = false;

  constructor(
    private readonly ctx: v2.AgentContext,
    readonly logger: Logger,
    /** Serves the client's `acp` MCP servers to Claude Code (see `mcp-servers.ts`). */
    private readonly mcp: McpOverAcp,
  ) {
    this.sessionIndex = new V2SessionIndex({
      logError: (message, error) => logger.error(`[session-index] ${message}:`, error),
      liveSessionState: (id) => this.restarts.indexSession(id)?.indexState(),
      loaded: (id) => this.sessions.get(id)?.reports.retitled(),
      settled: async (id) => {
        await this.setupSettled(id);
        await this.restarts.settled(id);
      },
      close: (id) => this.closeSession({ sessionId: id }),
      setTitle: (params) => this.setTitle(params),
      send: (notification) => this.send(notification),
      notifyListChanges: (changes) => this.ctx.notify(LIST_CHANGES_METHOD, changes),
      interrupt: (id) =>
        this.sessions.get(id)?.cancel({ awaitInterrupt: false }) ?? Promise.resolve(),
      isUnwritten: (id) => this.sessions.get(id)?.isUnwritten() ?? false,
      assertRoot: (id, method) => {
        if (this.children.has(id)) throw restrictedChild(id, method);
      },
      retained: (id) => this.sessions.has(id) || this.stopped.has(id),
    });
    this.auth = new V2Auth(ctx, logger, {
      routeChanged: () => this.restarts.reroute(),
      modelListChanged: () => {
        const provider = this.auth.routing().provider;
        if (!provider) return this.restarts.reroute();
        return this.restarts.refreshModels((session) => session.refreshModels(provider));
      },
      accountChanged: () => this.quota.reset(),
      probed: (kind) => this.guard.probed(kind),
    });
    this.quota = new QuotaStatusReporter({
      push: (status) => ctx.notify(v2.methods.client.quota.statusUpdate, status),
      logger,
      liveQuery: () =>
        [...this.sessions.values()].findLast((session) => session.liveQuery)?.liveQuery,
    });
    this.guard = new SubscriptionGuard(this.auth, logger, (sessionId) =>
      this.restarts.accountMayHaveChanged(sessionId),
    );
    this.restarts = new SessionRestarts({
      logger,
      active: (sessionId) => this.sessions.get(sessionId),
      start: (sessionId, params) => this.restartSession(sessionId, params),
      lost: async (sessionId, previous, error) => {
        await previous.retire();
        if (this.sessions.get(sessionId) === previous) {
          this.stop(
            sessionId,
            error instanceof RequestError
              ? new RequestError(
                  error.code,
                  `${error.message} Then resume the session to continue.`,
                  error.data,
                )
              : "Claude Code could not start again. Resume the session to continue.",
            true,
          );
        }
      },
      send: (notification) => this.send(notification),
    });
  }

  // --- SessionConnection ---------------------------------------------------

  /** Sends the update, after the `replay_complete` of a replay that holds it (see {@link heldBy}). */
  send(notification: v2.UpdateSessionNotification): void {
    // Before the client can name the child that a `subagent_update` announces.
    this.children.sending(notification);
    const send = (deliver = true) => {
      if (!deliver) return;
      // An MCP request can name a child only after the client receives its announcement.
      this.mcp.sending(notification);
      this.ctx.notify(v2.methods.client.session.update, notification).catch((error) => {
        this.logger.error(`Failed to send a ${notification.update.sessionUpdate} update:`, error);
      });
    };
    const held = this.heldBy(notification.sessionId);
    if (held === undefined) send();
    else this.replays.defer(held, send, notification.sessionId);
  }

  sessionTurnStarted(sessionId: string): void {
    this.sessionIndex.onTurnStarted(sessionId);
  }

  clientTitle(title: string): string {
    return this.sessionIndex.clientTitle(title);
  }

  sessionIndexChanged(sessionId: string): void {
    this.sessionIndex.onOwnSessionChanged(sessionId);
  }

  /** A replay also holds traffic from its children, even while the root is still opening. */
  private heldBy(sessionId: string): string | undefined {
    const root = this.children.rootOf(sessionId) ?? sessionId;
    return this.replays.holds(root) ? root : undefined;
  }

  /** Wait for replay to finish before sending a request. Reject it if withdrawn while waiting. */
  private afterReplay<T>(
    sessionId: string | undefined,
    signal: AbortSignal,
    send: () => Promise<T>,
  ): Promise<T> {
    if (sessionId === undefined) return send();
    const held = this.heldBy(sessionId);
    if (held === undefined) return send();
    return new Promise((resolve, reject) =>
      this.replays.defer(
        held,
        (deliver) => {
          if (!deliver || signal.aborted) reject(new Error("The request was withdrawn"));
          else send().then(resolve, reject);
        },
        sessionId,
      ),
    );
  }

  requestPermission(
    request: v2.RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<v2.RequestPermissionResponse> {
    // Aborting `signal` sends `$/cancel_request`, and stops waiting for the answer.
    return this.afterReplay(request.sessionId, signal, () =>
      this.ctx.request(v2.methods.client.session.requestPermission, request, {
        cancellationSignal: signal,
        stopWaitingOnCancel: true,
      }),
    );
  }

  createElicitation(
    request: CreateElicitationRequest,
    signal: AbortSignal,
  ): Promise<CreateElicitationResponse> {
    // An elicitation of a request, not of a session, names no session.
    const sessionId = (request as { sessionId?: unknown }).sessionId;
    return this.afterReplay(typeof sessionId === "string" ? sessionId : undefined, signal, () =>
      this.ctx.request(v2.methods.client.elicitation.create, v2ElicitationRequest(request), {
        cancellationSignal: signal,
        stopWaitingOnCancel: true,
      }),
    );
  }

  completeElicitation(params: CompleteElicitationNotification): Promise<void> {
    return this.ctx.notify(v2.methods.client.elicitation.complete, params);
  }

  ended(session: V2Session, cancelled: boolean): void {
    // The old query of a restart that replaced it already.
    if (this.sessions.get(session.sessionId) !== session) return;
    this.stop(
      session.sessionId,
      "Claude Code stopped. Resume the session to continue.",
      !cancelled,
    );
  }

  /** The session's query ended: a later `session/resume` starts it again from its transcript. */
  private stop(sessionId: string, reason: string | RequestError, queryFailed: boolean): void {
    this.sessions.delete(sessionId);
    if (queryFailed) this.sessionIndex.onQueryFailed(sessionId);
    else this.sessionIndex.onTeardown(sessionId);
    this.stopped.set(sessionId, reason);
    this.translator.forget(sessionId);
    this.auth.sessionEnded(sessionId);
    this.guard.sessionEnded(sessionId);
    this.restarts.forget(sessionId);
  }

  signedOut(sessionId: string): void {
    this.guard.signedOut(sessionId);
  }

  rateLimit(info: SDKRateLimitInfo): Promise<void> | undefined {
    return this.quota.noteRateLimit(info);
  }

  quotaExceeded(rateLimit: SDKRateLimitInfo, message?: string): RequestError {
    return this.quota.exceededError(rateLimit, message);
  }

  quotaStatus(): Promise<v2.QuotaStatusResponse> {
    return this.quota.status();
  }

  // --- Requests --------------------------------------------------------------

  /**
   * The v2 handshake. An AIR client gets the AIR capabilities that this core
   * serves in the response's `_meta` (see `air.ts`).
   */
  initialize(request: v2.InitializeRequest): v2.InitializeResponse {
    this.clientCapabilities = request.capabilities;
    this.sessionIndex.initialize(request.capabilities);
    this.elicitation = {
      form: request.capabilities?.elicitation?.form != null,
      url: request.capabilities?.elicitation?.url != null,
    };
    this.air = airSupport(request.capabilities);
    this.promptSuggestions = {
      meta: this.air.client,
      update: clientTakesPromptSuggestions(request.capabilities?.session),
    };
    this.rewind = request.capabilities?.session?.rewind != null;
    this.mcpApps = clientTakesMcpApps(request.capabilities);
    const { authMethods, auth, _meta } = this.auth.initialize(request.capabilities);
    const airMeta = airInitializeMeta(this.air, ...this.sessionIndex.capabilities());
    return {
      _meta: { ...airMeta, sessionRead: SESSION_READ_SUBAGENTS_CAPABILITY },
      protocolVersion: v2.PROTOCOL_VERSION,
      info: { name: packageJson.name, title: "Claude Agent", version: packageJson.version },
      capabilities: {
        session: V2_SESSION_CAPABILITIES,
        // `providers/list`, `set`, and `disable`, served for every client.
        providers: {},
        auth,
        // `quota/status` and `quota/status_update`.
        quota: {},
        _meta: { ..._meta, ...MCP_APPS_CAPABILITY },
      },
      authMethods,
    };
  }

  async readSession(params: unknown, signal: AbortSignal): Promise<{ cursorId?: string }> {
    const sessionId = (params as { sessionId?: unknown } | null | undefined)?.sessionId;
    if (typeof sessionId === "string" && this.children.has(sessionId)) {
      throw restrictedChild(sessionId, "read");
    }
    const capabilities = this.clientCapabilities;
    return this.sessionReads.read(params, {
      protocol: 2,
      capabilities,
      cursors: true,
      signal,
      isOpen: (sessionId) =>
        this.sessions.has(sessionId) || this.stopped.has(sessionId) || this.starting.has(sessionId),
      subagents: true,
      replay: (sessionId, cwd, observeStorage, scope) =>
        renderSessionRead(sessionId, cwd, this.logger, capabilities, observeStorage, scope),
      send: (frame) =>
        this.ctx.notify(v2.methods.client.session.update, frame as v2.UpdateSessionNotification),
    });
  }

  /**
   * `session/prompt`. Each prompt reads the auth identity again, as on v1. A
   * restart of the session's query that is due runs first (see
   * `restarts.ts`), then the subscription guard judges the account, among
   * the session's prompts (see `V2Session.prompt`). The restart's await
   * happens only when one is due, so the prompts of a session keep their
   * order.
   *
   * Not `async`, and the session's promise is returned as is: the response
   * then goes out before the turn's `running`, which the session sends right
   * after it resolves the prompt. Nothing enforces this
   * order but the number of promise hops (v2 allows either), and the golden
   * files of the scenarios (`acp-scenarios-v2.test.ts`) hold it.
   */
  prompt(params: v2.PromptRequest, signal: AbortSignal): Promise<v2.PromptResponse> {
    const prompt = () =>
      this.session(params.sessionId, "prompt").prompt(params, signal, (query) =>
        this.guard.beforePrompt(params.sessionId, query),
      );
    try {
      this.session(params.sessionId, "prompt");
      this.auth.promptStarted(params.sessionId);
      const restart = this.restarts.beforePrompt(params.sessionId);
      return restart ? restart.then(prompt) : prompt();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /**
   * `session/rewind` (see `docs/session-rewind.md`), for a client that
   * declared `session.rewind`: cancels the session's work as `session/cancel`
   * does, restarts its query at the cursor (see `restarts.ts`), sends
   * `session_rewound`, and answers. The old query's end stops the background
   * work and reports it ended. A rewind that left the conversation as it was
   * fails with the error of `rewindRefusedError`.
   */
  async rewindSession(params: v2.RewindSessionRequest): Promise<v2.RewindSessionResponse> {
    const { sessionId } = params;
    if (!this.rewind) throw RequestError.methodNotFound(v2.methods.agent.session.rewind);
    if (this.children.has(sessionId)) throw restrictedChild(sessionId, "rewind");
    // No await before the cancel and `rewinding`, so both happen in the same
    // call as the request: the cancel stops the prompts that came before the
    // rewind, and the ones after it wait for the rewind.
    const cancelled = this.cancel(sessionId);
    return this.restarts.rewinding(sessionId, async () => {
      await cancelled;
      const session = this.session(sessionId, "rewind");
      // The work that the cancel stopped ends first. `false`: the session closed.
      if (!(await session.turnBoundary(false))) throw this.inactive(sessionId);
      const response = await rewindSession(params, {
        logger: this.logger,
        claudeIsWorking: () => !session.atTurnBoundary(false),
        // The old query's end stops that work, and reports it ended (`V2Session.retire`).
        hasBackgroundWork: () => false,
        loadHistory: () => loadRewindableHistory(sessionId, this.logger),
        // The new query resumes at the rewind point, which is written by now
        // (see `startQuery`). It makes the cut without `resumeDropsTurn`:
        // `session/rewind` removes everything after the cursor.
        replaceQuery: () => this.restarts.restart(sessionId, session),
        rewound: (cursorId) =>
          this.send({ sessionId, update: { sessionUpdate: "session_rewound", cursorId } }),
      });
      if (!response.rewound) throw rewindRefusedError(params, response.reason);
      return {};
    });
  }

  async newSession(params: v2.NewSessionRequest): Promise<v2.NewSessionResponse> {
    // The background service picks the id, so its session starts first.
    const sessionId = BACKGROUND_SESSIONS
      ? await launch(await validatedSetup(params))
      : randomUUID();
    const initial = initialConfigRequests(sessionId, params.configOptions);
    const session = await this.startSession(sessionId, params, undefined);
    await session.setInitialConfigOptions(initial);
    const response = { sessionId, ...(await this.setupFields(session)) };
    this.afterSetup(session, params);
    return response;
  }

  /**
   * Copies the session's transcript into a new session (`forkSession`), and
   * starts it from the copy, so the client can prompt it at once. It starts
   * in the permission mode of the source session when that session is live
   * here (a mode the fork cannot run falls back as at any start), else in the
   * mode the transcript records. The request's `configOptions` are set on the
   * fork, over what the copy starts with. A live source that was never
   * prompted has no transcript: its fork starts as a new session.
   */
  forkSession(params: v2.ForkSessionRequest): Promise<v2.ForkSessionResponse> {
    return this.sessionIndex.forking(params.sessionId, () => this.fork(params));
  }

  private async fork(params: v2.ForkSessionRequest): Promise<v2.ForkSessionResponse> {
    if (this.children.has(params.sessionId)) throw restrictedChild(params.sessionId, "fork");
    // Rejects bad `configOptions`, a bad `cwd` or MCP server before the transcript is copied.
    const initial = initialConfigRequests(params.sessionId, params.configOptions);
    await validatedSetup(params);
    // A restart sets the live mode on its new query only after that query starts.
    await this.restarts.settled(params.sessionId);
    // `session/set_mode` and the `mode` option reach the transcript only with
    // the next prompt, so the copy can record a mode that the user has left.
    const source = this.sessions.get(params.sessionId)?.config;
    const permissionMode = source?.currentMode() as PermissionMode | undefined;
    const prePlanMode = source?.prePlanMode();
    const { sessionId, copied } = await forkSession(v1ForkSessionRequest(params), {
      logger: this.logger,
      messageIdForGrouping,
      sourceIsUnwritten: () => this.sessions.get(params.sessionId)?.isUnwritten() ?? false,
    });
    if (copied) this.sessionIndex.onForkCreated(params.sessionId, sessionId);
    const resume = copied ? sessionId : undefined;
    const session = await this.startSession(sessionId, params, resume, undefined, {
      permissionMode,
    });
    session.config.keepPrePlanMode(prePlanMode);
    // The entries are the fork's: only the copy gave it its id.
    await session.setInitialConfigOptions(initial.map((entry) => ({ ...entry, sessionId })));
    const response = { sessionId, ...(await this.setupFields(session)) };
    this.afterSetup(session, params);
    return response;
  }

  /**
   * Resumes a stored or active session. Applies `configOptions` before any
   * replay and sends the current state before the success response.
   *
   * Replayed updates carry no request ID, so resumes of the same session
   * run in order. {@link ReplayHolds} keeps live updates out of the replay.
   */
  resumeSession(params: v2.ResumeSessionRequest): Promise<v2.ResumeSessionResponse> {
    const { sessionId } = params;
    if (this.restarts.isClosing(sessionId)) {
      return Promise.reject(
        RequestError.invalidRequest(
          { sessionId },
          "The session is closing. Try again after it closes.",
        ),
      );
    }
    const previous = this.resuming.get(sessionId);
    const run = this.sessionReads.transition(sessionId, "open", async () => {
      if (previous) await previous;
      return this.resume(params);
    });
    const settled = run.then(
      () => {},
      () => this.replays.releaseAfterError(sessionId),
    );
    this.resuming.set(sessionId, settled);
    const forget = () => {
      if (this.resuming.get(sessionId) === settled) this.resuming.delete(sessionId);
    };
    settled.then(forget, forget);
    return run;
  }

  private async resume(params: v2.ResumeSessionRequest): Promise<v2.ResumeSessionResponse> {
    const { sessionId, replayFrom } = params;
    if (replayFrom != null && replayFrom.type !== "start") {
      throw RequestError.invalidParams(
        { replayFrom },
        `Replaying from a ${replayFrom.type} cursor is not supported`,
      );
    }
    if (this.children.has(sessionId)) throw restrictedChild(sessionId, "resume");
    const initial = initialConfigRequests(sessionId, params.configOptions);
    const session = this.sessions.get(sessionId);
    const previousOptions = initial.length > 0 ? session?.config.options() : undefined;
    if (!session && !this.stopped.has(sessionId)) this.attaching.add(sessionId);
    // Hold updates before the first await so none can overtake the replay.
    if (replayFrom != null) this.replays.begin(sessionId);
    try {
      return await this.restoreSession(params, initial);
    } catch (error) {
      if (this.attaching.has(sessionId)) {
        try {
          await this.finishClose(sessionId);
        } finally {
          this.replays.finish(sessionId, "discard");
        }
      } else {
        // The error response cannot carry options that already took effect.
        const options = previousOptions && this.sessions.get(sessionId)?.config.options();
        if (options && !isDeepStrictEqual(previousOptions, options)) {
          this.send({
            sessionId,
            update: { sessionUpdate: "config_option_update", configOptions: options },
          });
        }
        this.restarts.setupAnswered(sessionId);
      }
      throw error;
    } finally {
      this.attaching.delete(sessionId);
    }
  }

  private async restoreSession(
    params: v2.ResumeSessionRequest,
    initial: v2.SetSessionConfigOptionRequest[],
  ): Promise<v2.ResumeSessionResponse> {
    const { sessionId, replayFrom } = params;
    // Include messages from before compaction when the transcript still has them.
    const acrossCompactions = (chain: Promise<SessionMessage[]>, cwd: string) => {
      // The rewind cut comes first: the dropped turns get no replay and no cursor.
      const messages = chain.then(async (read) =>
        readHistoryAcrossCompactions(
          sessionId,
          await cutAtRewindPoint(sessionId, read, this.logger),
          this.logger,
          cwd,
        ),
      );
      // Setup can fail before the caller awaits the transcript.
      messages.catch(() => {});
      return messages;
    };
    await this.restarts.settled(sessionId);
    if (this.starting.has(sessionId)) await this.startSettled(sessionId);
    let session = this.sessions.get(sessionId);
    let replayed: Promise<SessionMessage[]> | undefined;
    if (session) {
      // Read before changing the session so history overlaps as little as
      // possible with the live updates queued for this replay.
      if (replayFrom != null) {
        replayed = acrossCompactions(
          getSessionMessages(sessionId, { dir: session.cwd }),
          session.cwd,
        );
      }
      // Resuming the active session synchronizes it again. Its work goes on,
      // and the request's MCP servers and additional directories replace the
      // session's.
      const request = await validatedSetup(params);
      assertCwdOf(session, request.cwd, "resume it");
      if (!sameDirectories(request.additionalDirectories ?? [], session.additionalDirectories)) {
        // Claude Code cannot replace launch roots while work or requests remain.
        if (!session.canReplaceRoots()) {
          throw RequestError.invalidParams(
            { additionalDirectories: request.additionalDirectories ?? [] },
            "Workspace roots cannot change while work or input requests remain. Resume with the current roots, or try again after work ends.",
          );
        }
        await this.restarts.rootsChanged(sessionId, session, params);
        session = this.sessions.get(sessionId);
        if (
          !session ||
          !sameDirectories(request.additionalDirectories ?? [], session.additionalDirectories)
        ) {
          throw RequestError.internalError(
            { sessionId },
            "The session could not activate the workspace roots. Try resuming it again.",
          );
        }
      } else {
        const served = await this.mcpServersOf(
          sessionId,
          request,
          clientOptions(params._meta),
          session.mcpServersRefused,
        );
        await session.setMcpServers(served.configs, served.unserved);
        const unhooked = this.mcp.sessionServersChanged(
          sessionId,
          session.mcpServersRefused ? [] : request.mcpServers,
        );
        if (unhooked.length > 0) {
          this.logger.log(
            `Session ${sessionId}: the MCP requests of ${unhooked.join(", ")} name no session ` +
              "until the session's query starts again. The running query started without " +
              "the hooks that report their tool uses.",
          );
        }
        this.restarts.track(sessionId, params);
      }
    } else {
      // One read of the transcript serves the replay and the resumed model.
      const history =
        replayFrom != null ? getSessionMessages(sessionId, { dir: params.cwd }) : undefined;
      // The read across compactions overlaps the start of the query.
      if (history) replayed = acrossCompactions(history, params.cwd);
      session = await this.startSession(sessionId, params, sessionId, history);
    }
    await session.setInitialConfigOptions(initial);
    let subagents: SubagentReplay | undefined;
    if (replayed) {
      const messages = await replayed;
      subagents = await session.tasks.loadReplay(messages);
      this.replay(session, messages, subagents);
      this.replays.finish(sessionId, "send");
      // A notice is not history, so it follows `replay_complete`.
      subagents?.reportMissingHistory();
      // A `subagent_update` after its parent's `replay_complete` is current,
      // and so is a `state_update` of the child: the replayed children's
      // current states go out here, before the snapshot and the response.
      subagents?.currentStates();
    }
    // The current title, after the replay and before the state.
    await session.reports.publishTitle();
    for (const notification of session.resumeSnapshot()) this.send(notification);
    const response = await this.setupFields(session);
    this.afterSetup(session, params);
    return response;
  }

  /**
   * Replays `messages`, the history of `session`, with the histories of its
   * subagents (`subagents`), and ends the replay: each replayed child's
   * `replay_complete` (see `SubagentReplay.finish`), then the session's. An
   * AIR client that declared `loadReplayEnd` gets AIR's own mark after it.
   * Then each live child that the history did not have is announced again and
   * gets its `replay_complete` (see `SessionTasks.unreplayedChildren`), ahead
   * of what the replay held of it. All in one synchronous step, as
   * `ReplayHolds.replay` requires.
   */
  private replay(
    session: V2Session,
    messages: SessionMessage[],
    subagents: SubagentReplay | undefined,
  ): void {
    const { sessionId } = session;
    this.replays.replay(() => {
      replaySessionHistory(
        (notification) => this.send(notification),
        session.output,
        messages,
        subagents,
        {
          background: session.tasks.backgroundWork(sessionId),
          running: session.tasks.replayedBackground(sessionId),
          beforeFinish: () => session.replayed(messages),
        },
      );
      const end = replayEndUpdate(this.clientCapabilities);
      if (end) this.send({ sessionId, update: end });
      const unreplayed = session.tasks.unreplayedChildren(
        (child) => subagents?.announced(child) === true,
        this.replays.senders(sessionId),
      );
      for (const notification of unreplayed) this.send(notification);
    });
  }

  async listSessions(params: v2.ListSessionsRequest): Promise<v2.ListSessionsResponse> {
    if (params.cwd != null && !path.isAbsolute(params.cwd)) {
      throw RequestError.invalidParams({ cwd: params.cwd }, "cwd must be an absolute path");
    }
    const indexed = this.sessionIndex.list(params);
    if (indexed) return indexed;
    const offset = listOffset(params.cursor);
    // One more than a page tells whether a next page exists.
    const stored = await listSessions({
      dir: params.cwd ?? undefined,
      includeWorktrees: false,
      limit: SESSION_LIST_PAGE_SIZE + 1,
      offset,
    });
    const sessions = await mapSdkSessionList(stored.slice(0, SESSION_LIST_PAGE_SIZE), params.cwd);
    return stored.length > SESSION_LIST_PAGE_SIZE
      ? { sessions, nextCursor: `offset:${offset + SESSION_LIST_PAGE_SIZE}` }
      : { sessions };
  }

  /**
   * `session/status`. `open`, with its foreground state, for a session whose
   * query runs here. Every other session is `saved` or unknown by its stored
   * transcript (see `session-status.ts`): one that a resume is still
   * starting, and one whose query ended without `session/close`, which a
   * resume starts again.
   *
   * A subagent's session does not advertise `status`, and is refused like
   * its other requests. Its parent's `subagent_update` reports its state.
   *
   * It waits for no resume, restart or close, and changes nothing.
   */
  async sessionStatus({ sessionId }: v2.SessionStatusRequest): Promise<v2.SessionStatusResponse> {
    const session = this.activeSession(sessionId);
    if (session) return { status: "open", state: session.statusState() };
    if (this.children.has(sessionId)) throw restrictedChild(sessionId, "ask the status of");
    return savedSessionStatus(sessionId);
  }

  /**
   * `session/options`: the config options and commands that `session/new`
   * with the same `cwd`, additional directories and `_meta` would answer
   * with, or `session/resume` of `sessionId`.
   *
   * An active session answers with what it has now. Otherwise a query starts
   * with `cliProbeOptions` and closes once its options are read. The commands
   * lack MCP prompts, and a failed read of the commands leaves them out. The
   * query stores no session and does not write to the transcript of `sessionId`.
   *
   * It sends no update, and it creates, resumes and changes no session. A
   * `sessionId` without a stored conversation fails with `-32002`. A start
   * that would fail fails it too, e.g. when Claude Code skipped an invalid
   * settings file.
   */
  async sessionOptions(params: v2.SessionOptionsRequest): Promise<v2.SessionOptionsResponse> {
    const { sessionId } = params;
    const setup: v2.NewSessionRequest = {
      cwd: params.cwd,
      additionalDirectories: params.additionalDirectories,
      _meta: params._meta,
    };
    let session: V2Session | undefined;
    if (sessionId != null) {
      if (this.children.has(sessionId)) throw restrictedChild(sessionId, "read the options of");
      // A restart or a resume that runs makes the session active.
      await this.restarts.settled(sessionId);
      await this.startSettled(sessionId);
      session = this.sessions.get(sessionId);
    }
    const fields = (config: SessionConfig, commands: v2.AvailableCommand[]) => ({
      configOptions: config.options(),
      // An omitted list means none, like an empty one.
      ...(commands.length > 0 ? { availableCommands: commands } : {}),
    });
    const listed = (commands: SessionCommands) =>
      commands.list().catch((error: unknown) => {
        this.logger.error("session/options: failed to read the commands", error);
        return [];
      });
    if (session) {
      assertCwdOf(session, (await validatedSetup(setup)).cwd, "ask for its options");
      return fields(session.config, await listed(session.commands));
    }
    // The probe's own id: its records never meet those of the session `sessionId`.
    const probeId = randomUUID();
    const probe = await this.openQuery(probeId, setup, sessionId ?? undefined, undefined, {
      optionsOnly: true,
    });
    try {
      return fields(
        probe.config,
        await listed(new SessionCommands(probe.query, sessionAdapterOptions(setup).remoteSession)),
      );
    } finally {
      probe.query.close();
      probe.settings.dispose();
      this.auth.sessionEnded(probeId);
      this.guard.sessionEnded(probeId);
    }
  }

  /** Closing is idempotent: a session that is not active closes at once. */
  async closeSession({ sessionId }: v2.CloseSessionRequest): Promise<v2.CloseSessionResponse> {
    if (this.children.has(sessionId)) throw restrictedChild(sessionId, "close");
    return this.sessionReads.transition(sessionId, "close", () => this.close(sessionId));
  }

  private async close(sessionId: string): Promise<v2.CloseSessionResponse> {
    // A restart that runs ends first, so the close ends the session it started.
    await this.restarts.closing(sessionId);
    // A resume that runs answers first: the close ends what it started, and
    // its updates go out before the close response.
    await this.setupSettled(sessionId);
    return this.finishClose(sessionId);
  }

  /** A failed first resume uses the same cleanup as close, without waiting for itself. */
  private async finishClose(sessionId: string): Promise<v2.CloseSessionResponse> {
    this.stopped.delete(sessionId);
    // A closed session is no longer active here: only its stored messages keep their keys.
    this.promptKeys.delete(sessionId);
    const session = this.sessions.get(sessionId);
    if (session) {
      await session.close();
      if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId);
      this.translator.forget(sessionId);
      this.auth.sessionEnded(sessionId);
      this.guard.sessionEnded(sessionId);
    }
    this.restarts.closed(sessionId);
    // After the close's last updates, which name the session's children.
    this.children.rootClosed(sessionId);
    this.mcp.sessionClosed(sessionId);
    this.sessionIndex.onTeardown(sessionId);
    return {};
  }

  /** The query of an active session. */
  queryOf(sessionId: string): Query {
    const session = this.sessions.get(sessionId);
    if (session?.liveQuery) return session.liveQuery;
    if (session || this.stopped.has(sessionId))
      throw RequestError.invalidRequest({ sessionId }, "The session has stopped. Resume it first.");
    throw RequestError.resourceNotFound(sessionId);
  }

  /** Deleting a session that does not exist succeeds, as v2 asks. */
  async deleteSession({ sessionId }: v2.DeleteSessionRequest): Promise<v2.DeleteSessionResponse> {
    if (this.children.has(sessionId)) throw restrictedChild(sessionId, "delete");
    return this.sessionReads.transition(sessionId, "close", async () => {
      // A resume that runs, or its start, may make the session live.
      await this.setupSettled(sessionId);
      const live = this.sessions.get(sessionId);
      if (live || this.stopped.has(sessionId)) await this.close(sessionId);
      if (BACKGROUND_SESSIONS) await remove(sessionId);
      await this.sessionIndex.delete(sessionId, live?.cwd);
      return {};
    });
  }

  /**
   * `session/set_title`, as the v1 core does it (see `session-index/rename.ts`).
   * The session need not be active. An active one publishes the title, and no
   * generated title replaces it.
   */
  async setTitle(params: v2.SetSessionTitleRequest): Promise<v2.SetSessionTitleResponse> {
    const request = parseRenameSessionRequest(params);
    const { sessionId } = request;
    if (this.children.has(sessionId)) throw restrictedChild(sessionId, "retitle");
    // Renamed through the query that runs once a restart or resume settled.
    await this.restarts.settled(sessionId);
    await this.setupSettled(sessionId);
    const writer = this.sessionIndex.writer();
    for (;;) {
      const session = this.sessions.get(sessionId);
      const title = await renameSession(writer, request, session?.reports.retitled(), (title) =>
        this.sessionIndex.clientTitle(title),
      );
      // A restart or resume started another query of the session while the
      // rename ran: its CLI may hold the old title and write it back, so it
      // is renamed too. A session that only closed took the title already.
      const now = this.sessions.get(sessionId);
      if (now === undefined || now === session) return { title };
    }
  }

  async setConfigOption(
    params: v2.SetSessionConfigOptionRequest,
  ): Promise<v2.SetSessionConfigOptionResponse> {
    // On the new query, when a restart runs.
    await this.restarts.settled(params.sessionId);
    const configOptions = await this.session(params.sessionId, "configure").setConfigOption(params);
    return { configOptions };
  }

  private activeSession(sessionId: string): V2Session | undefined {
    return this.attaching.has(sessionId) ? undefined : this.sessions.get(sessionId);
  }

  /**
   * The active session `sessionId`, for a request that `method` names. A
   * subagent's session takes no such request: the client can only watch it
   * and cancel its run.
   */
  session(sessionId: string, method: string): V2Session {
    const session = this.activeSession(sessionId);
    if (session) return session;
    if (this.children.has(sessionId)) throw restrictedChild(sessionId, method);
    throw this.inactive(sessionId);
  }

  /** The error of a request of `sessionId`, which is not running. */
  private inactive(sessionId: string): RequestError {
    const stopped = this.stopped.get(sessionId);
    if (stopped instanceof RequestError) return stopped;
    return stopped !== undefined
      ? RequestError.internalError({ sessionId }, stopped)
      : RequestError.sessionNotFound(sessionId);
  }

  async cancel(sessionId: string): Promise<void> {
    if (this.attaching.has(sessionId)) return;
    this.restarts.cancelled(sessionId);
    const session = this.sessions.get(sessionId);
    if (session) return session.cancel();
    await this.ownerOfChild(sessionId)?.tasks.cancelChild(sessionId);
  }

  /** `terminal/cancel` and `tool_call/cancel`: stops a listed item of a session or a child. */
  async cancelItem(
    sessionId: string,
    target: { terminalId: string } | { toolCallId: string },
  ): Promise<Record<string, never>> {
    const root = this.activeSession(sessionId) ?? this.ownerOfChild(sessionId);
    // A subagent's session is known to the client also when its root's query
    // ended: it lists nothing then.
    if (!root && !this.children.has(sessionId)) throw this.inactive(sessionId);
    if (!root || !(await root.tasks.cancelItem(sessionId, target))) {
      throw "terminalId" in target
        ? RequestError.invalidParams(
            { sessionId, terminalId: target.terminalId },
            `Terminal ${target.terminalId} is not a command running in the background, so it cannot be cancelled.`,
          )
        : RequestError.invalidParams(
            { sessionId, toolCallId: target.toolCallId },
            `Tool call ${target.toolCallId} is not running in the background, so it cannot be cancelled.`,
          );
    }
    return {};
  }

  /**
   * The active root session that `sessionId` is a subagent session of.
   * Undefined also for a child whose root's query ended.
   */
  private ownerOfChild(sessionId: string): V2Session | undefined {
    const root = this.children.rootOf(sessionId);
    return root === undefined ? undefined : this.activeSession(root);
  }

  async dispose(): Promise<void> {
    this.sessionIndex.dispose();
    await this.restarts.dispose();
    await Promise.all([...this.starting.keys()].map((sessionId) => this.startSettled(sessionId)));
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    this.stopped.clear();
    this.promptKeys.clear();
    await Promise.all(sessions.map((session) => session.close()));
  }

  // --- Session setup -----------------------------------------------------------

  /**
   * Starts the query of the live session `sessionId` again, resuming its
   * conversation (see `restarts.ts`). Claude Code writes the conversation at
   * the first prompt, so a session never prompted has none to resume: it
   * starts afresh under the same id.
   */
  private async restartSession(sessionId: string, params: SetupParams): Promise<V2Session> {
    try {
      return await this.startSession(sessionId, params, sessionId);
    } catch (error) {
      if (!(
        error instanceof RequestError && error.code === RequestError.sessionNotFound(sessionId).code
      )) {
        throw error;
      }
      return this.startSession(sessionId, params, undefined);
    }
  }

  /**
   * The config options and commands of a setup response. When reading the
   * commands fails, the response goes without them, and an
   * `available_commands_update` with the commands, read again, follows it.
   */
  private async setupFields(session: V2Session): Promise<{
    configOptions: v2.SessionConfigOption[];
    availableCommands?: v2.AvailableCommand[];
  }> {
    const commands = await session.commands.list().catch((error: unknown) => {
      this.logger.error(`Session ${session.sessionId}: failed to read its commands`, error);
      // After the response, which the SDK sends once this handler returns.
      setTimeout(() => {
        session.sendCommands().catch((error: unknown) => {
          this.logger.error(`Session ${session.sessionId}: failed to send its commands`, error);
        });
      }, 0);
      return [];
    });
    return {
      configOptions: session.config.options(),
      // An omitted list means none, like an empty one.
      ...(commands.length > 0 ? { availableCommands: commands } : {}),
    };
  }

  /** Waits for resumes already queued for this session and for its query to start. */
  private async setupSettled(sessionId: string): Promise<void> {
    await this.resuming.get(sessionId);
    await this.startSettled(sessionId);
  }

  /**
   * What follows a setup response: OAuth for its MCP servers, and a route
   * restart that the session's start missed (`SessionRestarts.setupAnswered`).
   * A restart that runs, such as for other additional directories, retires
   * `session` and starts OAuth on the new query instead.
   */
  private afterSetup(session: V2Session, params: SetupParams): void {
    if (!this.restarts.restarting(session.sessionId)) afterSetupResponse(session, params);
    this.restarts.setupAnswered(session.sessionId);
  }

  /** Resolves once no start of `sessionId` runs, whether the starts succeeded or not. */
  private async startSettled(sessionId: string): Promise<void> {
    // Each wait can end with another start running, which began after it.
    let start = this.starting.get(sessionId);
    while (start) {
      await start.catch(() => {});
      start = this.starting.get(sessionId);
    }
  }

  /**
   * Starts the query of a session: a new one, or `resume` of a stored one
   * (also a fork's copy), and tracks the start in {@link starting} until it
   * settles. A resume checks that no start of `sessionId` runs right
   * before, with no await in between. A restart's start is serialized by
   * `restarts.ts`, which a resume and a close wait for first.
   */
  private startSession(
    sessionId: string,
    params: v2.NewSessionRequest | v2.ResumeSessionRequest | v2.ForkSessionRequest,
    resume: string | undefined,
    history?: Promise<SessionMessage[]>,
    options?: StartOptions,
  ): Promise<V2Session> {
    const start = this.launchSession(sessionId, params, resume, history, options);
    this.starting.set(sessionId, start);
    const settled = () => {
      if (this.starting.get(sessionId) === start) this.starting.delete(sessionId);
    };
    start.then(settled, settled);
    return start;
  }

  /** Starts and registers the query. A first resume still needs to finish before the client can use it. */
  private async launchSession(
    sessionId: string,
    params: v2.NewSessionRequest | v2.ResumeSessionRequest | v2.ForkSessionRequest,
    resume: string | undefined,
    /** The resumed transcript, when the caller reads it anyway (a replay). */
    history?: Promise<SessionMessage[]>,
    options?: StartOptions,
  ): Promise<V2Session> {
    const {
      session,
      query: q,
      config,
      models,
      ...opened
    } = await this.openQuery(sessionId, params, resume, history, options);
    session.reports.configure({
      settings: opened.settings,
      configuredSettings: opened.configured,
      env: opened.env,
      mcpServers: opened.request.mcpServers.map((server) => server.name),
      unservedMcpServers: opened.unservedMcpServers,
      mcpOAuth: this.elicitation.url && supportsMcpOAuth(q),
      query: q,
      model: { id: models.models.currentModelId, info: models.allowlistedModelInfo },
    });
    let keys = this.promptKeys.get(sessionId);
    if (!keys) {
      const { cwd } = opened.request;
      keys = new PromptKeys(
        sessionId,
        () => storedPromptIds(sessionId, cwd, this.logger),
        this.logger,
      );
      this.promptKeys.set(sessionId, keys);
    }
    keys.queryStarted(resume !== undefined);
    session.start(q, config, opened.mcpServers, keys, {
      resumed: resume !== undefined,
      mcpServersRefused: opened.mcpServersRefused,
    });
    this.sessions.set(sessionId, session);
    // The index can read live state only after this session is registered.
    this.sessionIndex.onOwnSessionChanged(sessionId);
    // The bridge hears of no server that the query started without.
    this.mcp.sessionStarted(sessionId, opened.mcpServersRefused ? [] : opened.request.mcpServers);
    this.stopped.delete(sessionId);
    // A route change during the start did not find this session live.
    this.restarts.track(sessionId, params, {
      staleRoute: this.auth.routeGeneration !== opened.routeGeneration,
    });
    return session;
  }

  /**
   * The SDK configs of a setup request's MCP servers. An `acp` server is
   * served to Claude Code over this connection (see `mcp-servers.ts`). One
   * that gets no endpoint is in `unserved`, and the session goes on without
   * it.
   */
  private async sdkMcpServers(sessionId: string, servers: readonly McpServer[]) {
    const served = await sdkMcpServers(servers, (server) => this.mcp.sdkConfig(this.ctx, server));
    for (const server of served.unserved) {
      this.logger.error(
        `Session ${sessionId} runs without MCP server ${server.name}: ${server.error}`,
      );
    }
    return served;
  }

  /**
   * The MCP servers that a query of the session gets for a setup request: the
   * request's servers (see {@link sdkMcpServers}) and the ones of the client's
   * SDK options. `refused`: Claude Code refused to start the session's query
   * with MCP servers, so it gets none, at its start and at a later resume of
   * the active session (see `refusedMcpServers`).
   */
  private async mcpServersOf(
    sessionId: string,
    request: { mcpServers: readonly McpServer[] },
    client: ReturnType<typeof clientOptions>,
    refused: boolean,
  ): Promise<SdkMcpServers> {
    if (refused) {
      return refusedMcpServers(mcpServerNames(request.mcpServers, client?.mcpServers));
    }
    const served = await this.sdkMcpServers(sessionId, request.mcpServers);
    return { configs: { ...client?.mcpServers, ...served.configs }, unserved: served.unserved };
  }

  /**
   * Starts the query of a session and builds its config. Its options are the
   * client's `_meta.claudeCode.options` under the ones this core controls.
   * The session is not active yet, and nothing of it goes out. The caller
   * closes the query and disposes the settings when it does not keep them.
   *
   * `resume`: the stored session that the query resumes, `sessionId` itself
   * but for a `session/options` probe (`optionsOnly`, see {@link sessionOptions}).
   *
   * When Claude Code refuses to start with the session's MCP servers, the
   * query starts without them (see `startAroundRefusedMcpServers`).
   */
  private async openQuery(
    sessionId: string,
    params: v2.NewSessionRequest | v2.ResumeSessionRequest | v2.ForkSessionRequest,
    resume: string | undefined,
    /** The resumed transcript, when the caller reads it anyway (a replay). */
    history?: Promise<SessionMessage[]>,
    { optionsOnly = false, permissionMode }: { optionsOnly?: boolean } & StartOptions = {},
  ) {
    const names = mcpServerNames(params.mcpServers, clientOptions(params._meta)?.mcpServers);
    return startAroundRefusedMcpServers(!optionsOnly && names.length > 0, (withoutMcpServers) =>
      this.startQuery(sessionId, params, resume, history, optionsOnly, withoutMcpServers, {
        permissionMode,
      }),
    );
  }

  /**
   * One start of {@link openQuery}. `mcpServersRefused`: Claude Code refused
   * the start with the session's MCP servers, so this one is without them.
   */
  private async startQuery(
    sessionId: string,
    params: v2.NewSessionRequest | v2.ResumeSessionRequest | v2.ForkSessionRequest,
    resume: string | undefined,
    history: Promise<SessionMessage[]> | undefined,
    optionsOnly: boolean,
    mcpServersRefused: boolean,
    { permissionMode }: StartOptions = {},
  ) {
    const request = await validatedSetup(params);
    const client = clientOptions(params._meta);
    // A resume stops at a pending rewind point, or the dropped turns come back.
    // The `session/options` probe leaves the transcript and `rewind.json` alone.
    const resumeSessionAt =
      resume !== undefined && !optionsOnly
        ? await prepareRewoundResume(resume, this.logger)
        : undefined;
    const served = await this.mcpServersOf(sessionId, request, client, mcpServersRefused);
    const mcpServers = served.configs;
    // After a provider change that is still listing its models.
    await this.auth.routeSettled();
    // The resumed transcript's last model and mode.
    const resumed =
      resume === undefined
        ? undefined
        : history
          ? {
              ...(await readResumedTail(resume, this.logger, false)),
              model: resumedModelFromTranscript(await history),
            }
          : await readResumedTail(resume, this.logger);
    // Read before the settings watchers open: only a failed query start disposes them.
    const configured = await configuredSettings(client?.settings, request.cwd);
    const pathToClaudeCodeExecutable = await claudeCliPath();
    const settings = new SettingsManager(request.cwd, { logger: this.logger });
    await settings.initialize();
    // A client can remove bypass from the session with `false`.
    const allowBypass =
      ALLOW_BYPASS &&
      settings.getSettings().permissions?.disableBypassPermissionsMode !== "disable" &&
      client?.allowDangerouslySkipPermissions !== false;
    const allowAuto = !autoModeDisabled(settings.getSettings());
    const spawnSettings = settings.getSettings();
    const { mode, builtInDefault } = resolveInitialPermissionMode(
      {
        explicit: permissionMode,
        resumed: resumed?.permissionMode,
        defaultMode: spawnSettings.permissions?.defaultMode,
      },
      this.logger,
      { allowBypass, allowAuto },
    );
    // The settings stay live for the idle compaction (see `reports.ts`) until the session
    // ends. They keep the values they read: their cwd and key helper.
    const authStarted = this.auth.sessionStarting(settings);
    const routeGeneration = this.auth.routeGeneration;
    const routing = this.auth.routing();
    const thinking = resolveThinkingConfig(
      process.env.MAX_THINKING_TOKENS,
      process.env.CLAUDE_CODE_THINKING_DISPLAY,
      this.logger,
    );
    const clientPrompt = clientSystemPrompt(request.systemPrompt);
    const input = new Pushable<SDKUserMessage>();
    // A client can turn the affordance off (`_meta.claudeCode.options`). Then
    // Claude Code's interrupt stops background tasks, so `session/cancel`
    // could not leave listed work running, and the session lists none.
    const perTaskStopAffordance = client?.perTaskStopAffordance !== false;
    const additionalDirectories = [
      ...(client?.additionalDirectories ?? []),
      ...(request.additionalDirectories ?? []),
    ];
    const session = new V2Session(
      sessionId,
      request.cwd,
      request.additionalDirectories ?? [],
      this,
      input,
      perTaskStopAffordance,
      additionalDirectories,
      sessionAdapterOptions(params),
    );
    const elicitationOptions = session.elicitations.queryOptions();
    const subagent = subagentHooks((input) => session.tasks.subagentHook(input));
    // None for a query without `acp` servers. A resume cannot give a running
    // query these hooks (see `McpOverAcp.sessionServersChanged`).
    const mcpToolUse = this.mcp.toolUseHooks(
      sessionId,
      mcpServersRefused ? [] : request.mcpServers,
      {
        childSessions: true,
        reporting: (agentId) => session.tasks.childSession(agentId),
        // A subagent's child session has its agent id (see `tasks.ts`).
        childSessionId: (agentId) => agentId,
        definesAgent: (name) => session.tasks.configs.definesAgent(name),
      },
    );
    // Claude Code applies the env of settings.json after the process env: the
    // route goes into the programmatic settings too. The allowlist of the
    // session models reads the same settings (`sessionModels`).
    const querySettings = sessionSettings(configured, routing.settings, settings);
    const options: Options = {
      systemPrompt: sessionSystemPrompt(clientPrompt, params._meta?.systemPrompt),
      settingSources: ["user", "project", "local"],
      ...(thinking !== undefined && { thinking }),
      // Claude Code's interrupt then spares background tasks, which the
      // client stops one at a time: `session/cancel` must leave listed work
      // running. Before the client's options.
      perTaskStopAffordance: true,
      // The predicted follow-up prompt (see `reports.ts`): only AIR and a
      // client that advertised `session.promptSuggestions` get it, so no
      // other client's session spends a request on it.
      // Before the client's options: `promptSuggestions: false` turns it off.
      ...promptSuggestionOptions(this.promptSuggestions),
      // Before the client's options: its own `mcpServersDelivery` and
      // `settingsDelivery` win.
      ...cliDelivery(client?.extraArgs),
      // Before the client's options: its `false` wins.
      ...AUTO_MODE_ASKS,
      ...client,
      // The checkpoints that AIR's file-change reports read (see
      // `file-changes.ts`), only for a client that declared them, as on v1.
      ...(this.air.fileChangeReport ? { enableFileCheckpointing: true } : {}),
      ...(querySettings && { settings: querySettings }),
      cwd: request.cwd,
      additionalDirectories,
      includePartialMessages: true,
      // A subagent's text, for its own session's stream (see `tasks.ts`).
      forwardSubagentText: true,
      mcpServers,
      permissionMode: mode,
      allowDangerouslySkipPermissions: allowBypass,
      canUseTool: denyingStoppedWork(session, session.elicitations.canUseTool(canUseTool(session))),
      // MCP elicitations and the refusal fallback, for the modes the client
      // renders. Without forms, AskUserQuestion is disallowed (below).
      ...elicitationOptions,
      pathToClaudeCodeExecutable,
      // Echoes each prompt that Claude Code takes in (see `V2Session`).
      extraArgs: { ...client?.extraArgs, "replay-user-messages": "" },
      disallowedTools: [
        ...(client?.disallowedTools ?? []),
        ...(elicitationOptions.disallowedTools ?? []),
      ],
      tools:
        client?.tools ??
        (params._meta?.disableBuiltInTools === true
          ? []
          : { type: "preset", preset: "claude_code" }),
      hooks: withClientHooks(client?.hooks, {
        // A subagent's `cwd` (such as its worktree) and configuration, from its hooks.
        SubagentStart: [subagent.SubagentStart],
        SubagentStop: [subagent.SubagentStop],
        PostToolUseFailure: [
          subagent.PostToolUseFailure,
          ...(mcpToolUse ? [mcpToolUse.PostToolUseFailure] : []),
        ],
        // An Edit or Write shows its exact patch before it runs. The tool use
        // of an `acp` server's tool is recorded for the `mcp/message` requests
        // that it sends.
        PreToolUse: [
          subagent.PreToolUse,
          fileChangePreviewHook(session, this.logger),
          ...(mcpToolUse ? [mcpToolUse.PreToolUse] : []),
        ],
        PostToolUse: [
          ...(mcpToolUse ? [mcpToolUse.PostToolUse] : []),
          ...[
            subagent.PostToolUse,
            {
              hooks: [
                createPostToolUseHook({ onEnterPlanMode: async () => session.modeChanged("plan") }),
              ],
            },
          ].map((hook) => (this.mcpApps ? exceptMcpTools(hook) : hook)),
        ],
        PostModelSwitch: [
          subagent.PostModelSwitch,
          modelSwitchHook((model) => session.modelSwitched(model)),
        ],
        ...reportHooks(session),
      }),
      env: {
        ...process.env,
        ...client?.env,
        // The gateway login or the provider (see `auth.ts`).
        ...routing.env,
        // `session_state_changed`, which is the session's state.
        CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1",
        ...STARTUP_FAILURE_RESULTS_ENV,
      },
      ...(resume !== undefined ? { resume } : { sessionId }),
      ...(resumeSessionAt !== undefined ? { resumeSessionAt } : {}),
      ...(optionsOnly &&
        cliProbeOptions(querySettings, client?.managedSettings, settings.getUserSettings())),
    };
    // The SDK calls `onProcessExit`, which its typings do not have, when the
    // process that it spawned exits. It does not for the process of a
    // client's `spawnClaudeCodeProcess`.
    const hooks = options as Options & { onProcessExit?: (code: number | null) => void };
    const clientHook = hooks.onProcessExit;
    session.processExit = new Promise((resolve) => {
      hooks.onProcessExit = (code) => {
        resolve();
        clientHook?.(code);
      };
    });
    let q: Query;
    try {
      q =
        BACKGROUND_SESSIONS && !optionsOnly
          ? backgroundQuery({ prompt: input, options }, request, this.logger.error)
          : query({ prompt: input, options });
    } catch (error) {
      // The SDK refuses options that it cannot send to Claude Code, e.g. a
      // client's hook matcher without `hooks`: "hooks.PreToolUse[0].hooks must
      // be an array of callbacks".
      settings.dispose();
      throw error;
    }
    let initialization;
    try {
      initialization = await q.initializationResult();
    } catch (error) {
      q.close();
      settings.dispose();
      if (
        resume !== undefined &&
        error instanceof Error &&
        error.message.includes("No conversation found with session ID")
      ) {
        throw RequestError.sessionNotFound(resume);
      }
      throw startupFailureError(error) ?? error;
    }
    if (routing.settings) {
      // Before a request of the session reaches the provider.
      try {
        await applyProviderRoute(q, routing.settings);
      } catch (error) {
        q.close();
        settings.dispose();
        throw error;
      }
    }
    // From here on the settings include the policy Claude Code applies, which
    // the host resolver can miss (see `followCliPolicy`). The bypass flag stays
    // as it was decided before the query started. The mode is decided again:
    // `SessionConfig.start` sets it on the query below.
    const cliSettings = await followQueryPolicy(q, settings, this.logger);
    const startMode = startModeUnderPolicy(
      { allowBypass, allowAuto, mode, builtInDefault },
      { explicit: permissionMode, resumed: resumed?.permissionMode },
      { atStart: spawnSettings, withPolicy: settings.getSettings() },
      this.logger,
    );
    authStarted(sessionId, initialization.account);
    try {
      this.guard.sessionStarted(sessionId, initialization.account, settings.getApiKeyHelper());
    } catch (error) {
      q.close();
      settings.dispose();
      throw error;
    }
    // For the description of a child's agent type in its configuration.
    session.tasks.configs.configureAgents(customAgents(initialization.agents ?? []));
    // Read again for every query, so a restart's new query starts it too,
    // unless the user turned it off (`restarts.ts` carries that over).
    session.setRemoteControlAtStartup(startsWithRemoteControl(initialization));
    let models;
    try {
      models = await sessionModels(
        q,
        initialization.models,
        settings,
        routing.models,
        routing.narrowsModels,
        resumed,
        sessionId,
        this.logger,
        querySettings,
        cliSettings,
        options.model,
      );
    } catch (error) {
      // Claude Code refused a fresh session's model pin.
      q.close();
      settings.dispose();
      throw error;
    }
    // A failed sync of the mode is logged (`SessionModeManager.initialize`),
    // and a failed read of the agents or of ultracode leaves them out. Only
    // the effort that `recommendedValue` sets, and settings files that Claude
    // Code skipped, can fail the start.
    let config;
    try {
      config = await SessionConfig.start(
        sessionId,
        q,
        { ...startMode, startedIn: mode },
        models.models,
        models.modelInfos,
        models.currentModelInfo,
        {
          fastMode: {
            state: initialization.fast_mode_state,
            disabledReason: initialization.fast_mode_disabled_reason,
          },
          client,
          effortSettings: () => mergeEffortSettings(settings.getSettings(), configured),
          recommendedValue: this.air.recommendedValue,
          airClient: this.air.client,
          narrowsModels: routing.narrowsModels,
          modelSelection: { settings, configured, resumedModel: models.aliasedModel },
        },
        (notification) => session.output.emitV1([notification]),
        this.logger,
      );
    } catch (error) {
      q.close();
      settings.dispose();
      // A live session under this id keeps its entries.
      if (!this.sessions.has(sessionId)) {
        this.auth.sessionEnded(sessionId);
        this.guard.sessionEnded(sessionId);
      }
      throw error;
    }
    return {
      session,
      query: q,
      config,
      models,
      settings,
      configured,
      env: options.env ?? {},
      request,
      mcpServers,
      unservedMcpServers: served.unserved,
      mcpServersRefused,
      routeGeneration,
    };
  }
}

/**
 * The setup request in v1 form, once it is valid: the MCP transports that
 * `V2_SESSION_CAPABILITIES` lists, a `systemPrompt` that the session can apply
 * (`clientSystemPrompt`), an absolute `cwd` that is a directory, and
 * absolute additional directories. Every setup path calls it before it acts,
 * so an invalid request creates, resumes or forks nothing.
 */
async function validatedSetup(
  params: v2.NewSessionRequest | v2.ResumeSessionRequest | v2.ForkSessionRequest,
) {
  const request = v1NewSessionRequest({ ...params, mcpServers: params.mcpServers ?? [] });
  clientSystemPrompt(request.systemPrompt);
  const { cwd } = request;
  if (!path.isAbsolute(cwd)) {
    throw RequestError.invalidParams({ cwd }, `cwd must be an absolute path, not ${cwd}`);
  }
  const stat = await fs.stat(cwd).catch(() => undefined);
  if (!stat?.isDirectory()) {
    throw RequestError.invalidParams({ cwd }, `cwd is not a directory: ${cwd}`);
  }
  for (const directory of request.additionalDirectories ?? []) {
    if (!path.isAbsolute(directory)) {
      throw RequestError.invalidParams(
        { additionalDirectories: request.additionalDirectories },
        `Additional directories must be absolute paths, not ${directory}`,
      );
    }
  }
  return request;
}

/**
 * The uuids of the user messages in the stored history of the session
 * `sessionId`, as a replay reads it: the messages before each compaction too.
 */
async function storedPromptIds(sessionId: string, cwd: string, logger: Logger): Promise<string[]> {
  const messages = await readHistoryAcrossCompactions(
    sessionId,
    await cutAtRewindPoint(sessionId, await getSessionMessages(sessionId, { dir: cwd }), logger),
    logger,
    cwd,
  );
  return messages.flatMap((message) =>
    message.type === "user" && message.uuid ? [message.uuid] : [],
  );
}

/** A request of the active `session` names its `cwd`, as `session/resume` must. */
function assertCwdOf(session: V2Session, cwd: string, action: string): void {
  if (cwd === session.cwd) return;
  throw RequestError.invalidParams(
    { cwd },
    `Session ${session.sessionId} works in ${session.cwd}: ${action} with that cwd`,
  );
}

function sameDirectories(left: readonly string[], right: readonly string[]): boolean {
  const normalize = (directories: readonly string[]) =>
    [...new Set(directories.map((directory) => path.resolve(directory)))].sort().join("\n");
  return normalize(left) === normalize(right);
}

function listOffset(cursor: string | null | undefined): number {
  if (cursor == null) return 0;
  const match = /^offset:(\d+)$/.exec(cursor);
  if (!match)
    throw RequestError.invalidParams({ cursor }, `Unknown session/list cursor: ${cursor}`);
  return Number(match[1]);
}
