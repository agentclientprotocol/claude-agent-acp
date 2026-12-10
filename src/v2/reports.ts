/**
 * The reports of a v2 session that are not Claude's output: the
 * context window and cost (`usage_update`), Claude Code's warnings and MCP startup failures (`notice`), compactions
 * (`compaction_update`), the title (`session_info_update`), the predicted
 * predicted follow-up prompt (`prompt_suggestions_update`, and AIR's `_meta.promptSuggestions`),
 * and the adapter's own idle compaction.
 *
 * They are built as the v1 core builds them, from the shared modules
 * (`session-usage.ts`, `session-notices.ts`, `context-compaction.ts`,
 * `session-titles.ts`, `prompt-suggestions.ts`, `idle-compaction.ts`), and go out through the
 * session's v1-to-v2 translation. The session tells it where its turns start
 * and end.
 */
import type { ContentBlock, PromptRequest } from "@agentclientprotocol/sdk/unstable";
import type {
  ModelInfo,
  ModelUsage,
  Options,
  Query,
  SDKAssistantMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKResultMessage,
  Settings,
} from "@anthropic-ai/claude-agent-sdk";
import type { Logger } from "../logger.js";
import type { AcpSessionNotification } from "../acp-subagents.js";
import {
  ContextCompactionLifecycle,
  contextCompactionMetadataFromBoundary,
} from "../context-compaction.js";
import {
  cacheResultContextWindow,
  immediateContextWindow,
  providerCacheKeyFor,
  readContextWindow,
} from "../context-window.js";
import { IdleCompaction } from "../idle-compaction.js";
import type { UnservedMcpServer } from "../mcp-servers.js";
import { PromptSuggestions, type PromptSuggestionForms } from "../prompt-suggestions.js";
import {
  informationalNotice,
  mcpServerStartupNotices,
  normalizeNoticeText,
  noticeUpdate,
  splitNoticeText,
} from "../session-notices.js";
import {
  DEFAULT_CONTEXT_WINDOW,
  getMatchingModelUsage,
  requestQuotaMeta,
  snapshotFromUsage,
  totalTokens,
  ZERO_USAGE,
  type UsageSnapshot,
} from "../session-usage.js";
import { SessionTitles, titleChangedTo, type TitledSession } from "../session-titles.js";
import type { RetitledSession } from "../session-index/rename.js";
import type { SettingsManager } from "../settings.js";
import { createTaskHook } from "../tools.js";
import type { SessionOutput } from "./stream.js";

type UsageUpdate = Extract<AcpSessionNotification["update"], { sessionUpdate: "usage_update" }>;

/** What the reports need of their session. */
export interface ReportsHost {
  readonly sessionId: string;
  readonly logger: Logger;
  /** The forms of the predicted follow-up prompt that the client takes (see `prompt-suggestions.ts`). */
  readonly promptSuggestions: PromptSuggestionForms;
  /** The client takes the usage of each model request (AIR's `requestUsage`). */
  readonly requestUsage: boolean;
  /** Sends v1-shaped updates of the session, in the order of the calls. */
  emit(notifications: AcpSessionNotification[]): void;
  /**
   * Whether the session is busy: for the idle compaction, and for a predicted
   * prompt that arrives meanwhile. `compact` is the idle compaction's `/compact`.
   */
  isBusy(): boolean;
  compact(): Promise<void>;
  /** The session as titles read it, the same object each time; undefined until it starts and once it ends. */
  titledSession(): TitledSession | undefined;
  clientTitle(title: string): string;
}

/** What the session's query was started with (see {@link SessionReports.configure}). */
export interface ReportsSetup {
  /** The session's live Claude Code settings, disposed with the reports. */
  settings: Pick<
    SettingsManager,
    "getCompactionSettings" | "getShowClearContextOnPlanAccept" | "dispose"
  >;
  /** The client's `settings` option, which the query got as `--settings`. */
  configuredSettings: Settings | undefined;
  /** The query's environment. */
  env: Record<string, string | undefined>;
  /** The names of the client's MCP servers. */
  mcpServers: readonly string[];
  /** The ones of them that the query started without (see `sdkMcpServers`). */
  unservedMcpServers: readonly UnservedMcpServer[];
  /**
   * Whether the session asks the user to sign in to an MCP server that needs
   * it (see `SessionElicitations.authenticateMcpServers`): the client renders
   * URL elicitations and the query can authenticate. Its startup then sends
   * no "needs authentication" notice.
   */
  mcpOAuth: boolean;
  /** The query, for its context window (`getContextUsage`). */
  query: Pick<Query, "getContextUsage">;
  /**
   * The session's model, and its allowlisted entry: the only one whose
   * identity strings are a trustworthy window signal (see
   * `withCurrentModelInfo`).
   */
  model: { id: string; info: ModelInfo | undefined };
}

export class SessionReports {
  private readonly titles: SessionTitles;
  private readonly compaction: ContextCompactionLifecycle;
  private idleCompaction: IdleCompaction | undefined;
  private settings: ReportsSetup["settings"] | undefined;
  private configuredSettings: Settings | undefined;
  private clientMcpServers = new Set<string>();
  private unservedMcpServers: readonly UnservedMcpServer[] = [];
  private mcpOAuth = false;
  private readonly reportedMcpServers = new Set<string>();
  /** The tool uses whose `informational` progress went out as a notice. */
  private readonly noticedToolUses = new Set<string>();

  // The open turn's figures, reset when a turn starts.
  private lastUsage: UsageSnapshot | null = null;
  private lastTotal: number | null = null;
  private lastModel: string | null = null;
  /** A `rate_limit_event` that came before the turn had usage to report it with. */
  private pendingRateLimit: unknown = null;
  /** The last result's `usage_update` carried `_claude/origin`, so the client holds it. */
  private originReported = false;
  /** The last `usage_update` carried `_meta.quota`, so the client holds it. */
  private quotaReported = false;
  /** The normalized texts of the turn's notices (see {@link repeats}). */
  private noticeTexts: string[] = [];

  /** The context window of the session's model (see `context-window.ts`). */
  private contextWindow = DEFAULT_CONTEXT_WINDOW;
  /** Whether {@link contextWindow} came from Claude Code, not from a guess. */
  private contextWindowAuthoritative = false;
  /** The model that {@link contextWindow} is of. */
  private modelId: string | undefined;
  /** Scopes the cross-session window cache to the query's backend. */
  private providerCacheKey = "";
  private query: ReportsSetup["query"] | undefined;
  private disposed = false;
  /** The context used after the last main-thread request. */
  private contextUsed: number | undefined;
  /** The follow-up prompt the client holds. Undefined for a client that takes none. */
  private suggestions: PromptSuggestions | undefined;

  constructor(private readonly host: ReportsHost) {
    this.suggestions = PromptSuggestions.forClient(host.promptSuggestions);
    this.titles = new SessionTitles(
      {
        client: { sessionUpdate: async (notification) => host.emit([notification]) },
        logger: host.logger,
        clientTitle: (title) => host.clientTitle(title),
        get sessions() {
          const session = host.titledSession();
          return session ? { [host.sessionId]: session } : {};
        },
      },
      host.sessionId,
    );
    // Every v2 client takes compaction updates.
    this.compaction = new ContextCompactionLifecycle(
      async (notification) => host.emit([notification]),
      {
        sessionId: host.sessionId,
        presentation: "compaction_update",
        logError: (message, error) => host.logger.error(message, error),
      },
    );
  }

  /** Called once, before the query's first message. */
  configure(setup: ReportsSetup): void {
    this.clientMcpServers = new Set(setup.mcpServers);
    this.unservedMcpServers = setup.unservedMcpServers;
    this.mcpOAuth = setup.mcpOAuth;
    this.settings = setup.settings;
    this.configuredSettings = setup.configuredSettings;
    this.query = setup.query;
    // From the same env the query got.
    this.providerCacheKey = providerCacheKeyFor(setup.env);
    this.seedContextWindow(setup.model.id, setup.model.info);
    this.idleCompaction = new IdleCompaction(
      {
        isBusy: () => this.host.isBusy(),
        contextTokens: () => this.contextUsed,
        settings: () => setup.settings.getCompactionSettings(setup.configuredSettings),
        compact: () => this.host.compact(),
        // The logger has no debug level.
        log: (message) => this.host.logger.log(message),
      },
      { env: setup.env },
    );
  }

  /**
   * The session's query restarted with the same MCP servers (see
   * `restarts.ts`): a server already reported is not reported again, and the
   * prediction the client holds is still cleared at the next prompt.
   */
  restartedFrom(previous: SessionReports): void {
    for (const server of previous.reportedMcpServers) this.reportedMcpServers.add(server);
    this.suggestions = previous.suggestions;
  }

  /**
   * The session's MCP servers are now the ones of `names`, and `unserved`
   * the ones it goes on without, as a resume of the active session asks.
   */
  mcpServersChanged(names: readonly string[], unserved: readonly UnservedMcpServer[]): void {
    this.clientMcpServers = new Set(names);
    this.unservedMcpServers = unserved;
  }

  // --- Turns ---------------------------------------------------------------

  turnStarted(): void {
    this.lastUsage = null;
    this.lastTotal = null;
    this.lastModel = null;
    this.noticeTexts = [];
    // ACP: a list of suggestions is withdrawn when foreground work starts
    // without a prompt, such as a cycle that Claude Code started on its own.
    // A prompt's own turn finds the list withdrawn already (`promptSent`).
    this.sendSuggestions(this.suggestions?.workStarted());
  }

  /**
   * The turn ends: a compaction that Claude Code left open ends `cancelled`.
   * Called before the turn's idle.
   */
  turnEnded(): void {
    void this.compaction.reset();
  }

  /**
   * Whether the text of a result that streamed no model text was shown
   * already: as a compaction, or as one of the turn's notices (a hook-blocked
   * turn's result repeats the block reason).
   */
  repeats(resultText: string): boolean {
    return (
      this.compaction.hasDeliveredOutput ||
      this.noticeTexts.includes(normalizeNoticeText(resultText))
    );
  }

  /**
   * A notice of the message that Claude Code wrote for a failed API request
   * (see `TurnReport.takeApiError`). It is a turn's notice, so a result that
   * repeats its text is not shown again.
   */
  apiError(text: string): void {
    this.host.emit([
      {
        sessionId: this.host.sessionId,
        update: noticeUpdate({
          severity: "error",
          ...splitNoticeText(text, "Claude reported an API error"),
        }),
      },
    ]);
    this.noticeTexts.push(normalizeNoticeText(text));
  }

  /**
   * Claude Code's session state went `idle`: the idle compaction may arm, and
   * the title may have landed (see {@link SessionTitles.onTurnEnd}).
   */
  idle(): void {
    this.idleCompaction?.onIdle();
    const session = this.host.titledSession();
    if (session) {
      this.titles.onTurnEnd(session).catch((error) => {
        this.host.logger.error(`Session ${this.host.sessionId}: failed to update the title`, error);
      });
    }
  }

  // --- Titles ----------------------------------------------------------------

  /**
   * A client prompt came: it drops the armed idle compaction, and its text is
   * for the title. The adapter's `/compact` is no client prompt.
   */
  promptSent(prompt: PromptRequest["prompt"]): void {
    this.idleCompaction?.disarm("prompt");
    this.titles.onPrompt(prompt);
    // The prediction is spent: the user sent it or something else. A turn
    // that predicts nothing (plan mode, an API error, the usage limit) then
    // leaves no stale prediction in the composer.
    this.sendSuggestions(this.suggestions?.clear());
  }

  /** The client prompt went to Claude Code, which may title the session from it. */
  promptQueued(prompt: PromptRequest["prompt"]): void {
    const session = this.host.titledSession();
    if (session) this.titles.onPromptQueued(session, prompt);
  }

  /** A live agent text chunk of the root session, for the title. */
  agentText(content: ContentBlock): void {
    this.titles.onAssistantText(content);
  }

  /** The session and its title state, as a client rename sets it
   *  (`session/set_title`); undefined until it starts and once it ends. */
  retitled(): RetitledSession | undefined {
    const session = this.host.titledSession();
    return session && { session, titles: this.titles };
  }

  /** Sends the session's current title and `updatedAt`, as `session/resume` asks. */
  async publishTitle(): Promise<void> {
    const session = this.host.titledSession();
    if (!session) return;
    try {
      await this.titles.publishCurrent(session);
    } catch (error) {
      this.host.logger.error(
        `Session ${this.host.sessionId}: failed to send the session info`,
        error,
      );
    }
  }

  /** Drops the armed idle compaction: a prompt or a cancel came. */
  disarmIdleCompaction(reason: string): void {
    this.idleCompaction?.disarm(reason);
  }

  /**
   * The session's model is `id` now: the idle compaction's request describes
   * the old one, and the context window is seeded for the new one, as on v1
   * (`applyConfigOptionValue`). Nothing changes for the same model.
   */
  modelChanged(id: string, info: ModelInfo | undefined): void {
    if (id === this.modelId) return;
    this.idleCompaction?.disarm("model change");
    this.seedContextWindow(id, info);
  }

  /**
   * A `conversation_reset`: Claude Code mounted a fresh transcript. A
   * compaction still open ends `cancelled`, the title is evaluated again at
   * the next idle, and the idle compaction's request and TTL describe the
   * dropped conversation.
   */
  conversationReset(): void {
    void this.compaction.reset();
    // The fresh conversation's context is empty.
    this.lastUsage = null;
    this.lastTotal = null;
    this.contextUsed = 0;
    this.titles.reset();
    this.idleCompaction?.reset();
    // The prediction came from the transcript that the reset dropped.
    this.sendSuggestions(this.suggestions?.clear());
  }

  /** Sends the usage of an empty context, as a fresh context for an approved plan starts. */
  emptyContext(): void {
    this.host.emit([
      {
        sessionId: this.host.sessionId,
        update: { sessionUpdate: "usage_update", used: 0, size: this.contextWindow },
      },
    ]);
  }

  /** Claude Code's `showClearContextOnPlanAccept` for this session's query;
   *  false before {@link configure}. */
  showClearContextOnPlanAccept(): boolean {
    return this.settings?.getShowClearContextOnPlanAccept(this.configuredSettings) ?? false;
  }

  /** The share of the context window in use, in percent, once a request reported it. */
  contextUsedPercent(): number | undefined {
    if (this.contextUsed === undefined || this.contextWindow <= 0) return undefined;
    return Math.max(0, Math.min(100, Math.round((this.contextUsed / this.contextWindow) * 100)));
  }

  dispose(): void {
    this.disposed = true;
    this.idleCompaction?.dispose();
    this.settings?.dispose();
  }

  /** The PostCompact hook's summary of the root conversation's compaction. */
  compactSummary(summary: unknown): void {
    this.compaction.recordSummary(summary);
  }

  // --- The query's messages ----------------------------------------------

  /** A root stream event: its usage, and the streamed summary of a compaction. */
  streamEvent(message: SDKPartialAssistantMessage): void {
    const { event } = message;
    const compactionBlock =
      event.type === "content_block_start" && event.content_block.type === "compaction"
        ? event.content_block
        : event.type === "content_block_delta" && event.delta.type === "compaction_delta"
          ? event.delta
          : undefined;
    // `content` is null on the opening block and on a failed compaction.
    if (compactionBlock) {
      void this.compaction.heartbeat(message.uuid, compactionBlock.content ?? undefined);
    }
    if (event.type === "message_start") {
      this.lastUsage = snapshotFromUsage(event.message.usage);
      const model = event.message.model;
      if (model && model !== "<synthetic>") {
        this.lastModel = model;
        this.idleCompaction?.noteRequest(event.message.usage, event.message.id || undefined);
      }
    } else if (event.type === "message_delta") {
      const usage = event.usage;
      const prev: Readonly<UsageSnapshot> = this.lastUsage ?? ZERO_USAGE;
      // The delta's counters are cumulative; the nullable ones keep the
      // previous value when the delta leaves them out.
      this.lastUsage = {
        input_tokens: usage.input_tokens ?? prev.input_tokens,
        output_tokens: usage.output_tokens,
        cache_read_input_tokens: usage.cache_read_input_tokens ?? prev.cache_read_input_tokens,
        cache_creation_input_tokens:
          usage.cache_creation_input_tokens ?? prev.cache_creation_input_tokens,
      };
    } else {
      // Claude Code also sends `message_stop` for a response that it stopped
      // reading, such as one whose connection broke. The turn's usage counts
      // that one too.
      if (
        event.type === "message_stop" &&
        this.host.requestUsage &&
        this.lastUsage &&
        this.lastModel
      ) {
        this.sendUsage({
          sessionUpdate: "usage_update",
          used: totalTokens(this.lastUsage),
          size: this.contextWindow,
          _meta: requestQuotaMeta(this.lastUsage, this.lastModel),
        });
      }
      return;
    }
    const used = totalTokens(this.lastUsage);
    if (used === this.lastTotal) return;
    this.lastTotal = used;
    this.contextUsed = used;
    this.sendUsage({ sessionUpdate: "usage_update", used, size: this.contextWindow });
  }

  /**
   * A root assistant message: the turn's latest usage and model. A synthetic
   * message (a CLI banner with an all-zero usage) is not a model response.
   */
  assistant(message: SDKAssistantMessage): void {
    if (message.message.model === "<synthetic>") return;
    this.lastUsage = snapshotFromUsage(message.message.usage);
    this.lastTotal = totalTokens(this.lastUsage);
    this.contextUsed = this.lastTotal;
    this.idleCompaction?.noteRequest(message.message.usage, message.message.id || undefined);
    if (message.message.model) this.lastModel = message.message.model;
  }

  /**
   * A result: its cost, and the model's context window. The idle's quota is
   * `outcome.ts`'s. The CLI predicts the next prompt right after it.
   */
  result(message: SDKResultMessage): void {
    this.suggestions?.resultArrived();
    const matching = this.lastModel
      ? getMatchingModelUsage(message.modelUsage, this.lastModel)
      : undefined;
    const window = (matching?.usage as ModelUsage | undefined)?.contextWindow;
    if (matching && typeof window === "number" && window > 0) {
      this.contextWindow = window;
      this.contextWindowAuthoritative = true;
      cacheResultContextWindow(this.providerCacheKey, matching.key, this.lastModel, window);
    }
    if (this.lastTotal === null) return;
    // `_meta` on a v2 `usage_update` patches what the client stores, key by
    // key. `null` removes the origin that an earlier result left, such as
    // `{ kind: "task-notification" }`, when this result has none.
    const origin = message.origin ?? (this.originReported ? null : undefined);
    this.originReported = message.origin != null;
    this.sendUsage({
      sessionUpdate: "usage_update",
      used: this.lastTotal,
      size: this.contextWindow,
      cost: { amount: message.total_cost_usd, currency: "USD" },
      ...(origin !== undefined ? { _meta: { "_claude/origin": origin } } : {}),
    });
  }

  /**
   * The messages that only report: Claude Code's notices, compaction states,
   * rate limits, predicted prompts and session names. Returns whether
   * `message` was one.
   */
  handle(message: SDKMessage): boolean {
    switch (message.type) {
      case "prompt_suggestion":
        // AIR shows it as gray text in an empty composer, which Tab fills.
        // While the session is busy, such as with a prompt that waits or a
        // cycle that Claude Code started on its own, the
        // `prompt_suggestions_update` form drops the prediction.
        this.sendSuggestions(this.suggestions?.suggested(message.suggestion, this.host.isBusy()));
        return true;
      case "rate_limit_event":
        this.idleCompaction?.noteRateLimit(message.rate_limit_info);
        // Sent before the turn's first usage: it goes out with that usage.
        // TODO: once v2 is stable, send it at once without `used` and `size`
        // and drop `pendingRateLimit`. Both are patch fields since schema
        // v2.0.0-beta.6, but clients on an earlier beta reject an update
        // without them.
        if (this.lastTotal === null) {
          this.pendingRateLimit = message.rate_limit_info;
        } else {
          this.sendUsage({
            sessionUpdate: "usage_update",
            used: this.lastTotal,
            size: this.contextWindow,
            _meta: { "_claude/rateLimit": message.rate_limit_info },
          });
        }
        return true;
      case "system":
        break;
      default:
        return false;
    }
    switch (message.subtype) {
      case "init":
        this.mcpStartupFailures(message.mcp_servers);
        // The turn goes on: the session opens it.
        return false;
      case "status":
        if (message.status === "compacting") {
          void this.compaction.start(message.uuid);
        } else if (message.compact_result === "success") {
          void this.compaction.finish(message.uuid, "completed");
        } else if (message.compact_result === "failed") {
          this.idleCompaction?.noteCompactionFailed(message.compact_error);
          void this.compaction.finish(message.uuid, "failed", {
            ...(message.compact_error ? { error: message.compact_error } : {}),
          });
        }
        return true;
      case "compact_boundary": {
        const metadata = message.compact_metadata;
        void this.compaction.finish(
          message.uuid,
          "completed",
          metadata
            ? contextCompactionMetadataFromBoundary(metadata, {
                idleCompaction: this.idleCompaction?.isCompacting,
              })
            : {},
          true,
        );
        // The boundary carries the context that the compaction kept. The
        // window stays: compaction frees context, it does not change the model.
        const used = metadata?.post_tokens ?? 0;
        this.lastUsage = null;
        this.lastTotal = used;
        this.contextUsed = used;
        this.sendUsage({ sessionUpdate: "usage_update", used, size: this.contextWindow });
        return true;
      }
      case "informational": {
        // 'info' shows only in Claude Code's transcript mode: not worth a notice.
        if (message.level === "info") return true;
        if (message.tool_use_id) {
          if (this.noticedToolUses.has(message.tool_use_id)) return true;
          this.noticedToolUses.add(message.tool_use_id);
        }
        this.host.emit([
          { sessionId: this.host.sessionId, update: noticeUpdate(informationalNotice(message)) },
        ]);
        this.noticeTexts.push(normalizeNoticeText(message.content));
        return true;
      }
      default: {
        const title = titleChangedTo(message);
        if (title === undefined) return false;
        this.titles.onCliTitleChanged(title).catch((error) => {
          this.host.logger.error(
            `Session ${this.host.sessionId}: failed to update the title`,
            error,
          );
        });
        return true;
      }
    }
  }

  /**
   * The window of model `id` without IPC: one learned from a result of this
   * or another session on the same backend, else the default. The default is
   * then replaced by what Claude Code reports in the background
   * (`readContextWindow`), until a result reports the window.
   */
  private seedContextWindow(id: string, info: ModelInfo | undefined): void {
    this.modelId = id;
    const seeded = immediateContextWindow(this.providerCacheKey, id, info);
    this.contextWindow = seeded.size;
    this.contextWindowAuthoritative = seeded.authoritative;
    const query = this.query;
    if (seeded.authoritative || !query) return;
    const current = () => !this.disposed && this.modelId === id;
    // A synchronous throw must not fail the caller either.
    Promise.resolve()
      .then(() => readContextWindow(query))
      .then(
        (window) => {
          if (!current() || this.contextWindowAuthoritative || window === undefined) return;
          this.contextWindow = window;
          this.contextWindowAuthoritative = true;
        },
        (error: unknown) => {
          if (current()) {
            this.host.logger.error(
              `Session ${this.host.sessionId}: failed to read the context window`,
              error,
            );
          }
        },
      );
  }

  /**
   * The notices of the client MCP servers that did not start, once per server
   * (see `mcpServerStartupNotices`): the ones that `servers`, the list of
   * `system/init`, has as not started, and the ones the query started without.
   */
  private mcpStartupFailures(servers: Array<{ name: string; status: string }> | undefined): void {
    const notStarted = [
      ...this.unservedMcpServers,
      ...(servers ?? []).filter((server) => this.clientMcpServers.has(server.name)),
    ];
    const unreported = notStarted.filter((server) => !this.reportedMcpServers.has(server.name));
    for (const { servers, notice } of mcpServerStartupNotices(unreported, this.mcpOAuth)) {
      for (const name of servers) this.reportedMcpServers.add(name);
      this.host.emit([{ sessionId: this.host.sessionId, update: noticeUpdate(notice) }]);
    }
  }

  /** Sends the updates of {@link PromptSuggestions}, when it has any. */
  private sendSuggestions(updates: AcpSessionNotification["update"][] | undefined): void {
    if (!updates?.length) return;
    this.host.emit(updates.map((update) => ({ sessionId: this.host.sessionId, update })));
  }

  /**
   * Sends a `usage_update` with the model the usage belongs to and any
   * pending rate limit in `_meta`, as ACP's usage_update has no field for them.
   * A v2 client keeps each `_meta` key until an update replaces or removes it,
   * so `_claude/model` and `_claude/rateLimit` are the last ones reported.
   */
  private sendUsage(update: UsageUpdate): void {
    let meta: Record<string, unknown> = { ...(update._meta ?? {}) };
    if (this.pendingRateLimit !== null) {
      meta = { "_claude/rateLimit": this.pendingRateLimit, ...meta };
      this.pendingRateLimit = null;
    }
    if (this.lastModel) meta["_claude/model"] = this.lastModel;
    // As `_claude/origin` in `result`: `null` removes the quota that an
    // earlier update left, when this one reports no request.
    const quotaLeft = this.quotaReported;
    this.quotaReported = "quota" in meta;
    if (quotaLeft && !this.quotaReported) meta.quota = null;
    this.host.emit([
      {
        sessionId: this.host.sessionId,
        update: { ...update, ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}) },
      },
    ]);
  }
}

/**
 * The hooks that feed the reports: the PostCompact summary of the root
 * conversation's compaction (a subagent's own is not the session's), and
 * the TaskCreated and TaskCompleted changes of the session's Task* plan.
 */
export function reportHooks(session: {
  readonly reports: SessionReports;
  readonly output: SessionOutput;
}): NonNullable<Options["hooks"]> {
  const taskHook = createTaskHook({
    taskState: session.output.taskState,
    onChange: async () => session.output.taskPlanChanged(),
  });
  return {
    PostCompact: [
      {
        hooks: [
          async (input) => {
            if (input.hook_event_name === "PostCompact" && !input.agent_id) {
              session.reports.compactSummary(input.compact_summary);
            }
            return { continue: true };
          },
        ],
      },
    ],
    TaskCreated: [{ hooks: [taskHook] }],
    TaskCompleted: [{ hooks: [taskHook] }],
  };
}
