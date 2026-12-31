import {
  RequestError,
  type SessionConfigOption,
  type SessionModeState,
  type SessionNotification,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
} from "@agentclientprotocol/sdk/unstable";
import type {
  ModelInfo,
  PermissionMode,
  PermissionResult,
  Query,
  SDKMessage,
  Settings,
} from "@anthropic-ai/claude-agent-sdk";
import { AIR_KIND_KEY, airOnlyMeta } from "./air-extension.js";
import { autoModeDisabled, resolvePermissionMode } from "./permissions/modes.js";
import { SessionModeStream } from "./session-mode-stream.js";
import {
  noticeOrTranscriptUpdate,
  noticeTranscriptText,
  sentenceCase,
  type SessionNotice,
} from "./session-notices.js";

export const MODE_CONFIG_ID = "mode";
export const AUTO_MODE_FALLBACK: PermissionMode = "acceptEdits";

/** Reads on after the bold label in the transcript line; capitalized when it
 *  stands alone as a notice description. */
const AUTO_MODE_FALLBACK_REASON =
  "the selected model does not support Auto mode; using Accept edits instead.";
const AUTO_MODE_FALLBACK_NOTICE: SessionNotice = {
  severity: "warning",
  title: "Auto mode unavailable",
  description: sentenceCase(AUTO_MODE_FALLBACK_REASON),
};

export type SessionMode = {
  query: Pick<Query, "setPermissionMode">;
  queryClosed?: boolean;
  modes: SessionModeState;
  configOptions: SessionConfigOption[];
  models: { currentModelId: string };
  modelInfos: ModelInfo[];
  /** Prevents the model-specific Auto fallback from spamming the transcript. */
  autoModeFallbackWarningShown?: boolean;
  /** Initial mode fallback is reported after session/new, on the first prompt. */
  autoModeFallbackWarningPending?: boolean;
  /** The mode the session left when it entered plan mode, if it is in plan. */
  prePlanMode?: string;
};

type ModeReply = {
  mode: PermissionMode;
  /** The SDK named an available mode in its reply. */
  confirmed: boolean;
};

export type ModeSource = "init" | "status" | "change" | "approval";

type ModeReports = {
  /** Delayed echoes change what the client sees, but not this snapshot. */
  effective: SessionModeState;
  /** The next init describes the mode at the start of the prompt. */
  atPrompt?: SessionModeState;
  stream?: SessionModeStream;
  /** Last message already received before the successful request. */
  beforeSelection: number;
  /** A hook or approval can overtake the stream without a mode request. */
  change?: ReturnType<SessionModeStream["markChange"]>;
  /** Position of the report that set the effective mode, if any. */
  reportedAt?: number;
  remaining: Map<PermissionMode, number>;
};

type ModeChange = {
  modes: SessionModeState;
  /** A preceding status report already announced the mode to the client. */
  alreadyReported: boolean;
};

export type SessionModeManagerOptions<S extends SessionMode> = {
  getSession(sessionId: string): S | undefined;
  sessionEndedMessage: string;
  sessionUpdate(params: SessionNotification): Promise<void>;
  /** Whether the client can present `notice` updates; the fallback warning
   *  is a transcript line otherwise. Read per call: capabilities are only
   *  known after `initialize`. */
  supportsNotices?(): boolean;
  /** Persists the effective mode for a stored session when available. */
  persistMode?(sessionId: string, mode: PermissionMode): Promise<void>;
  logError(...args: unknown[]): void;
  /** Whether the client is AIR. Only AIR gets the mode kind, under `_meta.jetbrains.air`. */
  airClient?(): boolean;
};

/** Which optional modes the session's mode catalog offers. */
export type ModeAvailability = {
  /** When false, bypassPermissions is omitted from the mode catalog. */
  allowBypass: boolean;
  /** When false (`disableAutoMode: "disable"` in settings), auto is omitted. */
  allowAuto: boolean;
};

type InitializeSessionModeParams = ModeAvailability & {
  query: Pick<Query, "setPermissionMode">;
  requestedMode: PermissionMode;
  /** The mode is the built-in default: no request, transcript or setting chose it. */
  builtInDefault?: boolean;
  /**
   * The mode the query was started in, when `requestedMode` was decided after
   * that (see {@link startModeUnderPolicy}). Without it, `requestedMode`.
   */
  startedIn?: PermissionMode;
  currentModelInfo?: ModelInfo;
  currentModelId: string;
};

/** The modes a session offers and the mode it starts in. */
export type StartMode = ModeAvailability & { mode: PermissionMode; builtInDefault: boolean };

/**
 * The permission mode a new Claude query starts in.
 *
 * An explicit mode wins. A resume or a load continues in the persisted mode
 * when available, or the mode of the last user record of the transcript
 * otherwise, but not in `bypassPermissions`: the user can have left it after
 * that prompt, which the transcript does not record, and reopening never
 * restores bypass mode. Claude Code's terminal does not resume in it either.
 * For bypass, and for a mode absent from the session's mode catalog, use an
 * available `defaultMode` from settings, or `default` when that setting is
 * unavailable too.
 *
 * With no `defaultMode` set, the session starts in `auto` when the catalog
 * offers it and in `default` otherwise (`builtInDefault: true`), like an
 * interactive Claude Code session. Claude Code also starts organizations with
 * the HIPAA configuration in `default`; the SDK does not report that
 * configuration, so those sessions start in `auto` here.
 */
export function resolveInitialPermissionMode(
  sources: {
    explicit?: PermissionMode;
    resumed?: string;
    persisted?: string;
    defaultMode?: unknown;
  },
  logger: { error: (...args: unknown[]) => void },
  availability: ModeAvailability,
): { mode: PermissionMode; builtInDefault: boolean } {
  const { allowBypass } = availability;
  const available = (mode: string) =>
    buildAvailableModes(availability).some((entry) => entry.id === mode);
  if (sources.explicit !== undefined) {
    return {
      mode: resolvePermissionMode(sources.explicit, logger, allowBypass),
      builtInDefault: false,
    };
  }
  // An unavailable sidecar leaves the prompt's mode in force. A switch to
  // bypass supersedes that prompt but must itself fall back to settings.
  const resumed =
    sources.persisted !== undefined &&
    (sources.persisted === "bypassPermissions" || available(sources.persisted))
      ? sources.persisted
      : sources.resumed;
  if (resumed !== undefined && resumed !== "bypassPermissions") {
    if (available(resumed)) {
      return { mode: resumed as PermissionMode, builtInDefault: false };
    }
    logger.error(
      `Ignoring permission mode "${resumed}" of the resumed session: ` +
        `not available in this session.`,
    );
  }
  if (sources.defaultMode === undefined) {
    return { mode: available("auto") ? "auto" : "default", builtInDefault: true };
  }
  const configuredMode = resolvePermissionMode(sources.defaultMode, logger, allowBypass);
  // A rejected resumed mode falls back only to a mode this session can offer.
  if (resumed !== undefined && !available(configuredMode)) {
    return { mode: "default", builtInDefault: false };
  }
  return { mode: configuredMode, builtInDefault: false };
}

/**
 * The start mode of a query that already runs in `started.mode`, decided
 * again under settings that include the policy Claude Code reported after it
 * started (see `SettingsManager.followCliPolicy`). That policy can turn off
 * a mode that the query was started with, or name another
 * `permissions.defaultMode`. A mode that was off at the start stays off: the
 * SDK's bypass flag was set then. `started` itself when the policy changes
 * none of these. `SessionModeManager.initialize` sets another mode on the
 * query (`startedIn`).
 */
export function startModeUnderPolicy(
  started: StartMode,
  sources: { explicit?: PermissionMode; resumed?: string; persisted?: string },
  settings: { atStart: Settings; withPolicy: Settings },
  logger: { error: (...args: unknown[]) => void },
): StartMode {
  const { atStart, withPolicy } = settings;
  const availability: ModeAvailability = {
    allowBypass:
      started.allowBypass && withPolicy.permissions?.disableBypassPermissionsMode !== "disable",
    allowAuto: started.allowAuto && !autoModeDisabled(withPolicy),
  };
  if (
    availability.allowBypass === started.allowBypass &&
    availability.allowAuto === started.allowAuto &&
    withPolicy.permissions?.defaultMode === atStart.permissions?.defaultMode
  ) {
    return started;
  }
  return {
    ...availability,
    ...resolveInitialPermissionMode(
      { ...sources, defaultMode: withPolicy.permissions?.defaultMode },
      logger,
      availability,
    ),
  };
}

/** Owns session-mode policy and the ACP/SDK synchronization it requires. */
export class SessionModeManager<S extends SessionMode> {
  private readonly reports = new WeakMap<SessionMode["query"], ModeReports>();

  constructor(private readonly options: SessionModeManagerOptions<S>) {}

  async initialize({
    query,
    requestedMode,
    builtInDefault = false,
    startedIn = requestedMode,
    currentModelInfo,
    currentModelId,
    allowBypass,
    allowAuto,
  }: InitializeSessionModeParams): Promise<{
    modes: SessionModeState;
    autoModeFallbackWarningPending: boolean;
  }> {
    const availableModes = buildAvailableModes(
      { allowBypass, allowAuto },
      this.options.airClient?.() ?? false,
    );
    let effectiveMode = requestedMode;
    let autoModeFallbackWarningPending = false;

    const autoUnsupported =
      effectiveMode === "auto" &&
      currentModelInfo !== undefined &&
      currentModelInfo.supportsAutoMode !== true;
    if (!this.isAvailable(availableModes, effectiveMode)) {
      this.options.logError(
        `permissions.defaultMode "${effectiveMode}" is not available in ` +
          `this session; falling back to "default".`,
      );
      effectiveMode = "default";
    } else if (autoUnsupported && builtInDefault) {
      // Like Claude Code: a built-in Auto default the model can't serve starts
      // in Manual, without a warning. Nobody chose Auto, so don't escalate to
      // acceptEdits.
      effectiveMode = "default";
    } else if (autoUnsupported) {
      this.options.logError(
        `permissions.defaultMode "auto" is not available for model ` +
          `"${currentModelId}"; falling back to "${AUTO_MODE_FALLBACK}".`,
      );
      autoModeFallbackWarningPending = true;
      effectiveMode = AUTO_MODE_FALLBACK;
    }
    // The query runs in `startedIn`: another mode is set on it.
    if (effectiveMode !== startedIn) {
      try {
        const answer = await query.setPermissionMode(effectiveMode);
        effectiveMode = this.modeReply(availableModes, effectiveMode, answer).mode;
      } catch (error) {
        // Keep the policy-selected startup mode if the SDK refuses the switch.
        this.options.logError("Failed to sync permissionMode to SDK:", error);
      }
    }

    return {
      modes: { currentModeId: effectiveMode, availableModes },
      autoModeFallbackWarningPending,
    };
  }

  static configOption(modes: SessionModeState): SessionConfigOption {
    return {
      id: MODE_CONFIG_ID,
      name: "Mode",
      description: "Session permission mode",
      category: "mode",
      type: "select",
      currentValue: modes.currentModeId,
      options: modes.availableModes.map((mode) => ({
        value: mode.id,
        name: mode.name,
        description: mode.description,
        _meta: mode._meta,
      })),
    };
  }

  private modeReports(session: SessionMode): ModeReports {
    let reports = this.reports.get(session.query);
    if (!reports) {
      reports = { effective: session.modes, remaining: new Map(), beforeSelection: 0 };
      this.reports.set(session.query, reports);
    }
    return reports;
  }

  /** A delayed status can temporarily display an older mode. Restarts and
   * forks inherit the effective mode even before its own status arrives. */
  modeToRestore(session: SessionMode): PermissionMode {
    const modes = this.reports.get(session.query)?.effective ?? session.modes;
    return this.parseMode(modes.currentModeId);
  }

  private showMode(session: SessionMode, mode: string): void {
    session.modes = { ...session.modes, currentModeId: mode };
    this.setOptionsWithCurrentMode(session, session.configOptions);
  }

  messages(session: SessionMode, query: AsyncIterator<SDKMessage, void>): SessionModeStream {
    return (this.modeReports(session).stream ??= new SessionModeStream(query));
  }

  /** Finish counting queued frames before answering EnterPlanMode. A status
   * sent just after the hook returns belongs to a later change. */
  async waitForQueuedReports(session: SessionMode): Promise<void> {
    await this.reports.get(session.query)?.change?.ready;
  }

  promptQueued(session: SessionMode): void {
    const reports = this.modeReports(session);
    reports.atPrompt = reports.effective;
  }

  syncConfig(session: SessionMode, mode: string, reportedAt?: number): void {
    const reports = this.modeReports(session);
    const previousMode = reports.effective.currentModeId;
    if (mode !== "plan") {
      session.prePlanMode = undefined;
    } else if (previousMode !== "plan") {
      session.prePlanMode = previousMode;
    }
    this.showMode(session, mode);
    reports.effective = session.modes;
    reports.reportedAt = reportedAt;
  }

  /** Claude Code can report a new mode while a model switch reads the effort setting. */
  setOptionsWithCurrentMode(session: SessionMode, options: SessionConfigOption[]): void {
    session.configOptions = options.map((option) =>
      option.id === MODE_CONFIG_ID && typeof option.currentValue === "string"
        ? { ...option, currentValue: session.modes.currentModeId }
        : option,
    );
  }

  availableModeIds(modes: SessionModeState): string[] {
    return modes.availableModes.map((mode) => mode.id);
  }

  effectiveMode(session: SessionMode, requestedMode: PermissionMode): PermissionMode {
    return requestedMode === "auto" && this.isAutoUnavailable(session)
      ? AUTO_MODE_FALLBACK
      : requestedMode;
  }

  applyPermissionFallback(
    session: SessionMode,
    permissionResult: PermissionResult,
  ): { permissionResult: PermissionResult; fallbackApplied: boolean } {
    const fallbackApplied =
      this.isAutoUnavailable(session) &&
      permissionResult.behavior === "allow" &&
      permissionResult.updatedPermissions?.some(
        (update) => update.type === "setMode" && update.mode === "auto",
      ) === true;
    if (!fallbackApplied || permissionResult.behavior !== "allow") {
      return { permissionResult, fallbackApplied: false };
    }

    return {
      permissionResult: {
        ...permissionResult,
        updatedPermissions: permissionResult.updatedPermissions?.map((update) =>
          update.type === "setMode" && update.mode === "auto"
            ? { ...update, mode: AUTO_MODE_FALLBACK }
            : update,
        ),
      },
      fallbackApplied: true,
    };
  }

  /** The caller checks whether the fallback still applies after rebuilding the options. */
  async reconcileForModel(
    sessionId: string,
    session: SessionMode,
    model: ModelInfo | undefined,
  ): Promise<ModeChange | undefined> {
    const previous = this.modeReports(session).effective;
    if (previous.currentModeId !== "auto" || model === undefined || model.supportsAutoMode === true)
      return;
    try {
      return await this.requestMode(sessionId, session, "auto", AUTO_MODE_FALLBACK, previous);
    } catch (error) {
      this.options.logError(
        `Failed to sync permissionMode to "${AUTO_MODE_FALLBACK}" after model switch invalidated "auto":`,
        error,
      );
      return;
    }
  }

  /** Read the SDK reply and queue the save in the same step. EnterPlanMode
   * can run before the next await resumes and must then be the later save. */
  private async requestMode(
    sessionId: string,
    session: SessionMode,
    requested: PermissionMode,
    asked: PermissionMode,
    fallbackFrom?: SessionModeState,
  ): Promise<ModeChange | undefined> {
    const reports = this.modeReports(session);
    const before = reports.stream ? await reports.stream.beforeSelection() : 0;
    const previous = reports.effective;
    if (fallbackFrom && previous !== fallbackFrom) return;
    if (this.options.getSession(sessionId) !== session || session.queryClosed) {
      // A model fallback can expire while we read buffered reports. An
      // explicit selection must not succeed without reaching the SDK.
      if (fallbackFrom) return;
      throw RequestError.internalError(undefined, this.options.sessionEndedMessage);
    }
    const answer = await session.query.setPermissionMode(asked);
    if (this.options.getSession(sessionId) !== session) return;
    const { mode, confirmed } = this.modeReply(previous.availableModes, asked, answer);
    if (fallbackFrom && mode === fallbackFrom.currentModeId) return;
    const { effective, reportedAt } = reports;
    // A frame that was already waiting when the request began can be
    // handled during the request. Only a later change supersedes the reply.
    if (effective !== previous && (reportedAt === undefined || reportedAt > before)) {
      // A matching frame already queued the save and announced the mode.
      if (effective.currentModeId === mode) {
        return { modes: effective, alreadyReported: true };
      }
      // Status frames have no request ID and can belong to earlier selections.
      // Trust a named reply to an explicit choice, but never replace a report
      // with a guess or a late Auto fallback.
      if (!confirmed || (requested === "auto" && mode === AUTO_MODE_FALLBACK)) return;
      // If the session entered plan from this very mode while the reply
      // was pending, recording it again would silently exit plan.
      if (session.prePlanMode === mode) return;
    }
    reports.beforeSelection = before;
    reports.change = undefined;
    const saving = this.saveSelection(sessionId, session, mode);
    const changed = reports.effective;
    await saving;
    return { modes: changed, alreadyReported: false };
  }

  /**
   * Sets the mode on the query. Returns the mode to announce unless a
   * status frame already reported or superseded it. On a model without
   * Auto, warn when its fallback takes effect. With `deferWarning`, the
   * warning waits for the next prompt (see {@link deferFallbackWarning}).
   */
  async selectMode(
    sessionId: string,
    modeId: string,
    deferWarning = false,
  ): Promise<PermissionMode | undefined> {
    const session = this.requireOpenSession(sessionId);
    const requestedMode = this.parseMode(modeId);
    if (!this.isAvailable(session.modes.availableModes, requestedMode)) {
      throw RequestError.invalidParams(
        undefined,
        `Mode ${modeId} is not available in this session`,
      );
    }

    const askedMode = this.effectiveMode(session, requestedMode);
    let change;
    try {
      change = await this.requestMode(sessionId, session, requestedMode, askedMode);
    } catch (error) {
      if (error instanceof Error) {
        if (!error.message) error.message = "Invalid Mode";
        throw error;
      }
      // eslint-disable-next-line preserve-caught-error
      throw new Error("Invalid Mode");
    }

    if (!change || this.options.getSession(sessionId) !== session) return;
    if (askedMode !== requestedMode) {
      await this.warnIfFallbackCurrent(sessionId, session, change, deferWarning);
    }
    if (!change.alreadyReported && session.modes === change.modes)
      return change.modes.currentModeId as PermissionMode;
  }

  /**
   * Claude Code can confirm a different mode than the one requested.
   * If the reply omits the mode (before 2.1.332) or the session does
   * not offer it, use the requested mode only as an estimate.
   */
  private modeReply(
    availableModes: SessionModeState["availableModes"],
    asked: PermissionMode,
    answer: Awaited<ReturnType<Query["setPermissionMode"]>>,
  ): ModeReply {
    const named = answer?.mode;
    if (named === undefined) return { mode: asked, confirmed: false };
    if (!this.isAvailable(availableModes, named)) {
      this.options.logError(
        `Claude Code is in permission mode "${named}" after a request for "${asked}", and the session does not offer "${named}"; keeping "${asked}".`,
      );
      return { mode: asked, confirmed: false };
    }
    return { mode: named, confirmed: true };
  }

  async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
    const session = this.requireOpenSession(params.sessionId);
    const effectiveMode = await this.selectMode(params.sessionId, params.modeId);
    if (effectiveMode === undefined) return {};
    await this.publishModeChange(
      params.sessionId,
      session,
      effectiveMode,
      effectiveMode !== params.modeId,
    );
    return {};
  }

  /** Save the approved mode immediately. Finish counting older frames before
   * answering the permission request so its own echo comes after them. */
  async recordMode(sessionId: string, session: SessionMode, mode: PermissionMode): Promise<void> {
    if (this.options.getSession(sessionId) !== session) return;
    const reports = this.modeReports(session);
    reports.change = reports.stream?.markChange("approval");
    await Promise.all([this.saveSelection(sessionId, session, mode), reports.change?.ready]);
  }

  private saveSelection(
    sessionId: string,
    session: SessionMode,
    mode: PermissionMode,
  ): Promise<void> {
    // A repeated selection can have its own status. Count by mode so the
    // space used stays bounded even when Claude Code omits the echoes.
    const { remaining } = this.modeReports(session);
    remaining.set(mode, (remaining.get(mode) ?? 0) + 1);
    this.syncConfig(session, mode);
    return this.persistEffectiveMode(sessionId, mode);
  }

  /** v1 publishes the mode before the options, unless the client set it. */
  async publishModeChange(
    sessionId: string,
    session: S,
    mode: PermissionMode,
    announce = true,
  ): Promise<void> {
    if (this.options.getSession(sessionId) !== session || session.modes.currentModeId !== mode)
      return;
    const modes = session.modes;
    if (announce) await this.publishCurrent(sessionId, mode);
    if (this.options.getSession(sessionId) === session && session.modes === modes) {
      await this.options.sessionUpdate({
        sessionId,
        update: { sessionUpdate: "config_option_update", configOptions: session.configOptions },
      });
    }
  }

  async persistEffectiveMode(sessionId: string, mode: PermissionMode): Promise<void> {
    try {
      await this.options.persistMode?.(sessionId, mode);
    } catch (error) {
      this.options.logError(`Failed to persist permission mode for session ${sessionId}:`, error);
    }
  }

  async publishCurrent(sessionId: string, mode: string): Promise<void> {
    await this.options.sessionUpdate({
      sessionId,
      update: { sessionUpdate: "current_mode_update", currentModeId: mode },
    });
  }

  /** Status frames have no request ID. Match them to pending changes until
   * the latest echo, an unrelated status or the next prompt's init. */
  private consumeModeEcho(
    reports: ModeReports,
    mode: PermissionMode,
    source: "init" | "status",
  ): boolean {
    const { effective, remaining, stream, change } = reports;
    const earlier = stream && stream.position <= reports.beforeSelection;
    const beforeChange = stream && change && stream.position <= change.through;
    // If the input filled the buffer, an unrelated report in the rest of
    // that burst cannot establish that the pending echoes are finished.
    const catchingUp = remaining.size > 0 && stream?.catchingUp;
    if (source === "init") {
      const { atPrompt } = reports;
      reports.atPrompt = undefined;
      // Control replies can overtake the prompt's init, even when Claude
      // Code started that prompt in a different mode. Without a queued
      // prompt, an unchanged init alone doesn't retire pending statuses.
      const older = atPrompt ? atPrompt !== effective : mode === effective.currentModeId;
      if (earlier || beforeChange || catchingUp || (remaining.size && older)) return true;
      reports.change = undefined;
      remaining.clear();
      return false;
    }
    const count = remaining.get(mode);
    if (!count || (effective.currentModeId === mode && count === 1)) {
      if (earlier || (!count && catchingUp)) return true;
      // EnterPlanMode can report plan before the hook. An approval cannot
      // have an echo before we answer it. Neither ends the queued interval.
      if (beforeChange) {
        if (change.source === "approval" || mode !== effective.currentModeId) return true;
      } else {
        reports.change = undefined;
      }
      remaining.clear();
    } else if (count === 1) {
      remaining.delete(mode);
    } else {
      remaining.set(mode, count - 1);
    }
    return count !== undefined;
  }

  /** Keep reporting the stream in order, but do not save an old status
   * over a later choice when the client closes before its echo arrives. */
  applyModeReport(
    sessionId: string,
    session: S,
    mode: PermissionMode,
    source: ModeSource,
  ): Promise<void> | undefined {
    if (this.options.getSession(sessionId) !== session) return;
    if (!this.isAvailable(session.modes.availableModes, mode)) {
      this.options.logError(
        `Claude Code reports permission mode "${mode}", which the session does not offer; keeping "${session.modes.currentModeId}".`,
      );
      return;
    }
    if (source === "approval") return this.recordMode(sessionId, session, mode);
    const current = session.modes.currentModeId;
    const reports = this.modeReports(session);
    const recorded = reports.effective.currentModeId;
    if (source === "change") {
      reports.change = reports.stream?.markChange("hook");
      if (current === mode && recorded === mode) return;
      return this.saveSelection(sessionId, session, mode);
    }
    if (this.consumeModeEcho(reports, mode, source) || recorded === mode) {
      if (current === mode) return;
      this.showMode(session, mode);
      return Promise.resolve();
    }
    this.syncConfig(session, mode, reports.stream?.position);
    const saving = this.persistEffectiveMode(sessionId, mode);
    if (current !== mode) return saving;
  }

  async modeReported(
    sessionId: string,
    session: S,
    mode: PermissionMode,
    source: ModeSource = "status",
  ): Promise<void> {
    // The SDK stream can continue while the write drains. Close waits for it.
    const changed = this.applyModeReport(sessionId, session, mode, source);
    const publishing = changed && this.publishModeChange(sessionId, session, mode);
    if (source === "change") {
      // Answer the hook after counting queued frames, even if plan was
      // already displayed. The client may still be reading an older update.
      publishing?.catch((error) =>
        this.options.logError(`Session ${sessionId}: failed to report plan mode:`, error),
      );
      return this.waitForQueuedReports(session);
    }
    if (publishing) await publishing;
  }

  async publishFallbackWarning(sessionId: string, session: SessionMode): Promise<void> {
    session.autoModeFallbackWarningPending = false;
    if (session.autoModeFallbackWarningShown) return;
    session.autoModeFallbackWarningShown = true;
    try {
      await this.options.sessionUpdate({
        sessionId,
        update: noticeOrTranscriptUpdate(
          AUTO_MODE_FALLBACK_NOTICE,
          this.options.supportsNotices?.() ?? false,
          noticeTranscriptText({
            ...AUTO_MODE_FALLBACK_NOTICE,
            description: AUTO_MODE_FALLBACK_REASON,
          }),
        ),
      });
    } catch (error) {
      // The fallback has already been applied; a failed advisory must not turn
      // the successful mode change into a failed request.
      this.options.logError(`Failed to publish Auto mode fallback warning: ${error}`);
    }
  }

  /**
   * Leaves the Auto fallback's warning for the next prompt
   * (`autoModeFallbackWarningPending`), as a session's start does. For a
   * fallback during session setup: the client cannot place an update of a
   * session before the setup response names it.
   */
  deferFallbackWarning(session: SessionMode): void {
    if (!session.autoModeFallbackWarningShown) session.autoModeFallbackWarningPending = true;
  }

  async publishModelModeChange(
    sessionId: string,
    session: SessionMode,
    change: ModeChange,
    duringSetup: boolean,
  ): Promise<void> {
    if (this.options.getSession(sessionId) !== session) return;
    if (!duringSetup && !change.alreadyReported && session.modes === change.modes) {
      await this.publishCurrent(sessionId, change.modes.currentModeId);
    }
    await this.warnIfFallbackCurrent(sessionId, session, change, duringSetup);
  }

  /** Echoes can replace the displayed options while the save drains. Only
   * a later effective change supersedes the warning. */
  async warnIfFallbackCurrent(
    sessionId: string,
    session: SessionMode,
    change: ModeChange,
    deferWarning: boolean,
  ): Promise<void> {
    if (
      change.modes.currentModeId !== AUTO_MODE_FALLBACK ||
      this.options.getSession(sessionId) !== session ||
      this.modeReports(session).effective !== change.modes
    )
      return;
    if (deferWarning) this.deferFallbackWarning(session);
    else await this.publishFallbackWarning(sessionId, session);
  }

  private requireOpenSession(sessionId: string): S {
    const session = this.options.getSession(sessionId);
    if (!session) throw RequestError.sessionNotFound(sessionId);
    if (session.queryClosed) {
      throw RequestError.internalError(undefined, this.options.sessionEndedMessage);
    }
    return session;
  }

  private isAutoUnavailable(
    session: SessionMode,
    modelId = session.models.currentModelId,
  ): boolean {
    const modelInfo = session.modelInfos.find((model) => model.value === modelId);
    return modelInfo !== undefined && modelInfo.supportsAutoMode !== true;
  }

  private isAvailable(availableModes: SessionModeState["availableModes"], modeId: string): boolean {
    return availableModes.some((mode) => mode.id === modeId);
  }

  private parseMode(modeId: string): PermissionMode {
    switch (modeId) {
      case "auto":
      case "default":
      case "acceptEdits":
      case "bypassPermissions":
      case "dontAsk":
      case "plan":
        return modeId;
      default:
        throw RequestError.invalidParams(undefined, `Invalid Mode: ${modeId}`);
    }
  }
}

export function buildAvailableModes(
  { allowBypass, allowAuto }: ModeAvailability,
  air = false,
): SessionModeState["availableModes"] {
  // Only AIR gets the mode kind.
  const kind = (value: string) => {
    const meta = airOnlyMeta(air, AIR_KIND_KEY, value);
    return meta ? { _meta: meta } : {};
  };
  const modes: SessionModeState["availableModes"] = [
    {
      id: "default",
      name: "Manual",
      description: "Always ask before making changes",
      ...kind("standard"),
    },
    {
      id: "acceptEdits",
      name: "Accept edits",
      description: "Automatically accept all file edits",
      ...kind("standard"),
    },
    {
      id: "plan",
      name: "Plan",
      description: "Create a plan before making changes",
      ...kind("plan"),
    },
  ];
  if (allowAuto) {
    modes.push({
      id: "auto",
      name: "Auto",
      description: "Claude handles permission decisions",
      ...kind("auto_review"),
    });
  }
  if (allowBypass) {
    modes.push({
      id: "bypassPermissions",
      name: "Bypass permissions",
      description: "Accepts all permissions",
      ...kind("full_access"),
    });
  }
  return modes;
}
