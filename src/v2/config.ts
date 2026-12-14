/**
 * The config options of a v2 session: its model, effort, Fast mode,
 * ultracode, permission mode and main-thread agent. Claude Code owns them
 * all. The session sets each on the query when the client picks a value, and
 * follows the changes it learns of (an approved plan's mode, a model switch
 * that the adapter did not make, the Fast mode state that Claude Code
 * reports).
 *
 * The options are built and changed by the v1 core's rules, from the shared
 * modules (`session-config-options.ts`, `session-effort.ts`,
 * `session-fast-mode.ts`, `session-ultracode.ts`, `session-model.ts`,
 * `session-mode.ts`). Fast mode and ultracode are boolean options: every v2
 * client takes them. For an AIR client that declares `recommendedValue`, the
 * model and effort options carry no `default` row and name a recommendation
 * (`_meta.jetbrains.air.recommendedValue`), and the effort they show is set
 * on the query at the start and at each model switch, as on v1. For every
 * AIR client, each entry of the model option names its model's effort levels
 * (`_meta.jetbrains.air.reasoningEfforts`).
 *
 * The mode follows `SessionModeManager`: a model whose `ModelInfo` does not
 * report `supportsAutoMode` runs `auto` as `acceptEdits`, with a notice,
 * whether the client picks `auto`, an answer to ExitPlanMode does, or a model
 * switch leaves the session in it.
 *
 * The changes of one session run one at a time, in the order they came, as
 * the v1 core's `serializeConfigurationChange` runs them: a change awaits
 * Claude Code between its steps, and a model switch rebuilds every option at
 * its end, so a change that ran meanwhile would be lost.
 */
import {
  RequestError,
  type SessionConfigOption,
  type SessionModeState,
  type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type {
  AgentInfo,
  FastModeDisabledReason,
  FastModeState,
  HookCallbackMatcher,
  ModelInfo,
  PermissionMode,
  PermissionResult,
  Query,
  Settings,
} from "@anthropic-ai/claude-agent-sdk";
import { applyInitialConfigOptions } from "../initial-config-options.js";
import type { Logger } from "../logger.js";
import type { SubagentModels } from "../native-subagents.js";
import { DEFAULT_AGENT_ID } from "../session-config-ids.js";
import {
  AGENT_CONFIG_ID,
  buildConfigOptions,
  configOptionValue,
  setSelectedModel,
  discoverCustomAgents,
} from "../session-config-options.js";
import {
  EFFORT_CONFIG_ID,
  clearDefaultEffortDescription,
  effortFlagSettings,
  effortForModelSwitch,
  settleEffortAfterModelSwitch,
  settingsEffortForModel,
  withEffortInEffect,
  type EffortState,
} from "../session-effort.js";
import {
  applyFastModeFlag,
  createFastModeConfigOption,
  FAST_MODE_CONFIG_ID,
  fastModeResultIsNews,
  fastModeStateChange,
  fastModeStateEnabled,
  normalizeFastModeDisabledReason,
  type FastModeReport,
} from "../session-fast-mode.js";
import {
  MODEL_CONFIG_ID,
  modelDisplayName,
  modelEntryFor,
  resolveModelPreference,
  type SessionModelState,
} from "../session-model.js";
import type { SettingsManager } from "../settings.js";
import { refreshedSessionModels } from "../model-list-refresh.js";
import type { ProviderConfig } from "../providers.js";
import {
  MODE_CONFIG_ID,
  SessionModeManager,
  type SessionMode,
  type StartMode,
} from "../session-mode.js";
import { noticeUpdate } from "../session-notices.js";
import {
  createUltracodeConfigOption,
  readSettingsReport,
  ultracodeSupported,
  ultracodeWorkflowsEnabled,
} from "../session-ultracode.js";
import { rejectSkippedSettings } from "../startup-failure.js";
import { v1SetSessionConfigOptionRequest, v2ConfigOptions } from "./session-requests.js";

type ConfigQuery = Pick<
  Query,
  | "setPermissionMode"
  | "setModel"
  | "applyFlagSettings"
  | "supportedAgents"
  | "initializationResult"
>;

/** Every v2 client takes boolean config options. */
const BOOLEAN_OPTIONS = true;

/** The session's options and what they are built from, as `SessionModeManager` reads and updates them. */
type ConfigSession = SessionMode & {
  query: ConfigQuery;
  models: SessionModelState;
  /** The options as the client has them, in v1 form. */
  configOptions: SessionConfigOption[];
};

/** What a session starts with besides its mode and models (see {@link SessionConfig.start}). */
export interface ConfigSetup {
  /** The `fast_mode_state` and `fast_mode_disabled_reason` of the query's initialization. */
  fastMode: { state?: FastModeState; disabledReason?: FastModeDisabledReason };
  /** The client's `_meta.claudeCode.options`: its `effort` and `agent`. */
  client: { effort?: string; agent?: string } | undefined;
  /** The settings that effort resolves from (`mergeEffortSettings`), read at each model switch. */
  effortSettings(): Settings;
  /** The client declared AIR's `recommendedValue` (see the module doc). */
  recommendedValue: boolean;
  /** The client is AIR (see the module doc). */
  airClient: boolean;
  /** A `providers/set` gateway listed the models, so only those can run. */
  narrowsModels: boolean;
  /**
   * The settings manager, and the client's and the environment's settings
   * without the route: a model list refresh merges the new route into them
   * and reads the user's allowlist.
   */
  modelSelection: ModelSelection;
}

/** The settings of a session that its model selection reads. */
type ModelSelection = {
  settings: SettingsManager;
  configured: Settings | undefined;
  /** The model of the transcript that the session resumed, if it resumed one. */
  resumedModel?: string;
};

export class SessionConfig {
  private readonly session: ConfigSession;
  private readonly rules: SessionModeManager<ConfigSession>;
  private readonly agents: AgentInfo[];
  private currentAgent: string;
  /** Whether the client picked the agent (`session/set_config_option`), which a restart restores. */
  private agentSelected = false;
  private effort: EffortState;
  private fastModeEnabled: boolean;
  private fastModeDisabledReason: FastModeDisabledReason | undefined;
  /** The Fast mode report of the last `system`/init, until a result of a prompt takes it. */
  private fastModeInitReport: FastModeReport | undefined;
  private ultracodeEnabled: boolean;
  private readonly ultracodeWorkflowsEnabled: boolean | undefined;
  /** The end of the last change (see the module doc). */
  private changes: Promise<void> = Promise.resolve();
  /** A model id the option does not list goes to Claude Code (`configOptionValue`), unless a gateway listed the models. */
  private passUnlistedModels: boolean;

  private constructor(
    private readonly sessionId: string,
    query: ConfigQuery,
    modes: SessionModeState,
    models: SessionModelState,
    /** What Claude Code reports of each model: its descriptions and capabilities. */
    private modelInfos: ModelInfo[],
    state: {
      agents: AgentInfo[];
      currentAgent: string;
      effort: EffortState;
      fastModeEnabled: boolean;
      fastModeDisabledReason: FastModeDisabledReason | undefined;
      ultracodeEnabled: boolean;
      ultracodeWorkflowsEnabled: boolean | undefined;
      configOptions: SessionConfigOption[];
    },
    private readonly effortSettings: () => Settings,
    /** See {@link ConfigSetup.modelSelection}. */
    private readonly modelSelection: ModelSelection,
    /** The client declared AIR's `recommendedValue` (see the module doc). */
    private readonly recommendedValue: boolean,
    /** The client is AIR (see the module doc). */
    private readonly airClient: boolean,
    /** Sends an update of the session, such as the Auto mode fallback's notice. */
    private readonly notify: (notification: SessionNotification) => void,
    private readonly logger: Logger,
    autoModeFallbackWarningPending: boolean,
    narrowsModels: boolean,
  ) {
    this.passUnlistedModels = !narrowsModels;
    this.session = {
      query,
      modes,
      models,
      modelInfos,
      configOptions: state.configOptions,
      autoModeFallbackWarningPending,
    };
    this.agents = state.agents;
    this.currentAgent = state.currentAgent;
    this.effort = state.effort;
    this.fastModeEnabled = state.fastModeEnabled;
    this.fastModeDisabledReason = state.fastModeDisabledReason;
    this.ultracodeEnabled = state.ultracodeEnabled;
    this.ultracodeWorkflowsEnabled = state.ultracodeWorkflowsEnabled;
    this.rules = new SessionModeManager<ConfigSession>({
      getSession: () => this.session,
      sessionEndedMessage: "The session ended",
      updateConfigOption: async () => {},
      sessionUpdate: async (notification) => notify(notification),
      // Every v2 client takes `notice` updates.
      supportsNotices: () => true,
      logError: (...args) => logger.error(...args),
    });
  }

  /**
   * The config of a session that starts in `mode`, as the v1 core starts one
   * (`ClaudeAcpAgent.createSession`): a mode the model cannot serve falls
   * back, and the fallback's notice goes out with the first prompt. The
   * custom agents are discovered, Fast mode follows the reported state, and
   * ultracode follows Claude Code's `get_settings` report, or the settings
   * without one. The client's `effort` pins the effort when the model offers
   * it.
   */
  static async start(
    sessionId: string,
    query: ConfigQuery & Query,
    /** The start mode, and the mode that the query was started in. */
    mode: StartMode & { startedIn: PermissionMode },
    models: SessionModelState,
    modelInfos: ModelInfo[],
    currentModelInfo: ModelInfo | undefined,
    setup: ConfigSetup,
    notify: (notification: SessionNotification) => void,
    logger: Logger,
  ): Promise<SessionConfig> {
    const rules = new SessionModeManager({
      getSession: () => undefined,
      sessionEndedMessage: "",
      updateConfigOption: async () => {},
      sessionUpdate: async () => {},
      logError: (...args) => logger.error(...args),
    });
    const { modes, autoModeFallbackWarningPending } = await rules.initialize({
      query,
      requestedMode: mode.mode,
      builtInDefault: mode.builtInDefault,
      startedIn: mode.startedIn,
      currentModelInfo,
      currentModelId: models.currentModelId,
      allowBypass: mode.allowBypass,
      allowAuto: mode.allowAuto,
    });
    const agents = await discoverCustomAgents(query);
    // Only a listed agent is selected: another would leave the option's
    // value outside its own entries.
    const requestedAgent = setup.client?.agent;
    const currentAgent =
      requestedAgent && agents.some((agent) => agent.name === requestedAgent)
        ? requestedAgent
        : DEFAULT_AGENT_ID;
    const fastModeEnabled =
      setup.fastMode.state !== undefined && fastModeStateEnabled(setup.fastMode.state);
    const fastModeDisabledReason = fastModeEnabled
      ? undefined
      : normalizeFastModeDisabledReason(setup.fastMode.disabledReason);
    const settings = setup.effortSettings();
    const { ultracode: ultracodeReport, settingsErrors } = await readSettingsReport(query);
    rejectSkippedSettings(settingsErrors);
    const ultracodeEnabled = ultracodeReport?.requested ?? settings.ultracode === true;
    const workflowsEnabled = ultracodeWorkflowsEnabled(ultracodeReport, currentModelInfo);
    const clientEffort = setup.client?.effort;
    const configOptions = buildConfigOptions(
      modes,
      models,
      modelInfos,
      clientEffort ?? settingsEffortForModel(settings, currentModelInfo),
      agents,
      currentAgent,
      {
        supported: currentModelInfo?.supportsFastMode ?? false,
        enabled: fastModeEnabled,
        useBooleanOption: BOOLEAN_OPTIONS,
        disabledReason: fastModeDisabledReason,
      },
      { useRecommendedValue: setup.recommendedValue, airClient: setup.airClient },
      {
        supported:
          ultracodeReport?.available ?? ultracodeSupported(workflowsEnabled, currentModelInfo),
        enabled: ultracodeEnabled,
        useBooleanOption: BOOLEAN_OPTIONS,
      },
    );
    const shownEffort = configOptions.find(
      (option) => option.id === EFFORT_CONFIG_ID,
    )?.currentValue;
    // The client's effort is a pin when the model offers it.
    const pinned =
      clientEffort !== undefined && shownEffort === clientEffort ? clientEffort : undefined;
    // With `recommendedValue`, the shown effort is a concrete level, which
    // Claude Code's own default need not be: it is set on the query, as on
    // v1. A failure fails the session's start, as on v1.
    const applied =
      setup.recommendedValue && typeof shownEffort === "string" ? shownEffort : pinned;
    if (setup.recommendedValue && typeof shownEffort === "string") {
      await query.applyFlagSettings(effortFlagSettings(shownEffort, ultracodeEnabled));
    }
    return new SessionConfig(
      sessionId,
      query,
      modes,
      models,
      modelInfos,
      {
        agents,
        currentAgent,
        effort: { pinned, applied },
        fastModeEnabled,
        fastModeDisabledReason,
        ultracodeEnabled,
        ultracodeWorkflowsEnabled: workflowsEnabled,
        // After the apply above.
        configOptions: await withEffortInEffect(query, () => configOptions),
      },
      setup.effortSettings,
      setup.modelSelection,
      setup.recommendedValue,
      setup.airClient,
      notify,
      logger,
      autoModeFallbackWarningPending,
      setup.narrowsModels,
    );
  }

  /** The options, in v2 form. */
  options(): v2.SessionConfigOption[] {
    return v2ConfigOptions(this.session.configOptions);
  }

  /** The entries of the `model` option, for the `model` of a subagent's session. */
  subagentModels(): SubagentModels {
    return {
      entry: (model) => modelEntryFor(this.session.configOptions, this.modelInfos, model),
      name: (model) => modelDisplayName(this.modelInfos, model),
    };
  }

  /** The current model, and what Claude Code reports of it. */
  currentModel(): { id: string; info: ModelInfo | undefined } {
    const id = this.session.models.currentModelId;
    return { id, info: this.modelInfos.find((model) => model.value === id) };
  }

  currentMode(): string {
    return this.session.modes.currentModeId;
  }

  availableModeIds(): string[] {
    return this.session.modes.availableModes.map((mode) => mode.id);
  }

  /** The session's modes, for the name of a subagent's mode. */
  availableModes(): SessionModeState["availableModes"] {
    return this.session.modes.availableModes;
  }

  async refreshEffort(ownsTurn: () => boolean): Promise<boolean> {
    const before = this.session.configOptions;
    const refreshed = await withEffortInEffect(
      this.session.query,
      () => this.session.configOptions,
    );
    if (!ownsTurn()) return false;
    this.session.configOptions = refreshed;
    return before !== this.session.configOptions;
  }

  /** The mode the session left when it entered plan mode, while it is in plan. */
  prePlanMode(): string | undefined {
    return this.session.prePlanMode;
  }

  /** A prompt goes out: the notice of a fallback at the session's start goes with the first. */
  async promptSent(): Promise<void> {
    if (this.session.autoModeFallbackWarningPending) {
      await this.rules.publishFallbackWarning(this.sessionId, this.session);
    }
  }

  /**
   * Sets the value of `params` on the query, and records it once Claude Code
   * took it. The value is checked against the option as the session
   * advertised it (`configOptionValue`): a select takes an `id` of its
   * entries (or a model alias), a boolean takes a boolean.
   */
  set(params: v2.SetSessionConfigOptionRequest): Promise<void> {
    return this.serialized(() => this.apply(params));
  }

  /**
   * Sets the initial values of a setup request's `configOptions`, in list
   * order, as {@link set} sets each one. An entry that the session refuses is
   * skipped (`applyInitialConfigOptions`). Nothing goes out: the setup
   * response carries the options, and the notice of an Auto mode fallback
   * waits for the next prompt.
   */
  setInitial(entries: readonly v2.SetSessionConfigOptionRequest[]): Promise<void> {
    return this.serialized(() =>
      applyInitialConfigOptions(entries, (entry) => this.apply(entry, true), this.logger),
    );
  }

  /**
   * Sets the choices of `previous`, the config of the query that this one
   * replaced (see `restarts.ts`), as the v1 core's `restoreSessionChoices`
   * does: the model, then the mode, which the model decides, and its
   * pre-plan mode, then ultracode, Fast mode, the effort pin (after
   * ultracode, which its flag carries) and the agent the client picked. A
   * value the new query refuses is logged.
   */
  restoreFrom(previous: SessionConfig): Promise<void> {
    return this.serialized(async () => {
      const restore = async (choice: string, apply: () => Promise<void>) => {
        try {
          await apply();
        } catch (error) {
          this.logger.error(`Could not restore ${choice} after the query restart:`, error);
        }
      };
      const select = (configId: string, value: string) =>
        restore(`${configId} "${value}"`, () =>
          // A model the new query does not list falls back: it may be one the new provider cannot serve.
          this.apply({ sessionId: this.sessionId, configId, type: "id", value }, false, true),
        );
      const model = previous.session.models.currentModelId;
      if (this.session.models.currentModelId !== model) await select(MODEL_CONFIG_ID, model);
      // After the model: the start falls back from `auto` on a model without Auto.
      const mode = previous.session.modes.currentModeId;
      if (this.session.modes.currentModeId !== mode) {
        await select(MODE_CONFIG_ID, mode);
        if (this.session.modes.currentModeId === mode) {
          this.session.autoModeFallbackWarningPending = false;
        }
      }
      this.keepPrePlanMode(previous.prePlanMode());
      // The user's intent, not the option: a model without support hides it.
      if (this.ultracodeEnabled !== previous.ultracodeEnabled) {
        await restore("ultracode", () => this.setUltracode(previous.ultracodeEnabled));
      }
      if (this.fastModeEnabled !== previous.fastModeEnabled) {
        await restore("Fast mode", () => this.setFastMode(previous.fastModeEnabled));
      }
      if (previous.effort.pinned !== undefined) {
        await select(EFFORT_CONFIG_ID, previous.effort.pinned);
      }
      // Even when unchanged: Default must clear an agent that the setup's
      // `_meta` picked. Default is valid without an `agent` option too.
      if (previous.agentSelected) {
        if (previous.currentAgent === DEFAULT_AGENT_ID) {
          await restore("Default agent", () => this.selectAgent(DEFAULT_AGENT_ID));
        } else {
          await select(AGENT_CONFIG_ID, previous.currentAgent);
        }
      }
    });
  }

  /**
   * In plan mode, the session returns to `prePlanMode`: the mode that the
   * session it continues left for plan mode (a restart's old query, or a
   * fork's source). Outside plan mode there is nothing to return to.
   */
  keepPrePlanMode(prePlanMode: string | undefined): void {
    if (this.session.modes.currentModeId === "plan") {
      this.session.prePlanMode = prePlanMode;
    }
  }

  /**
   * The route of the session got another model list: the running query takes
   * the model keys of `provider`, and the session offers its models
   * (`refreshedSessionModels`). The options are then rebuilt for the current
   * model, as at a model switch. Rejects, and the options stay as they were,
   * when Claude Code refuses the model list or the switch, or when the new
   * route has no compatible model.
   */
  refreshModels(provider: ProviderConfig): Promise<void> {
    return this.serialized(async () => {
      const { settings, configured, resumedModel } = this.modelSelection;
      const refreshed = await refreshedSessionModels(
        {
          query: this.session.query,
          config: provider,
          settings,
          configured,
          resumedModel,
          sessionId: this.sessionId,
          logger: this.logger,
        },
        this.session.models.currentModelId,
      );
      this.modelInfos = refreshed.modelInfos;
      this.session.modelInfos = refreshed.modelInfos;
      this.passUnlistedModels = provider.listedModels === undefined;
      this.session.models = refreshed.models;
      await this.recordModel(refreshed.models.currentModelId);
    });
  }

  private serialized<T>(change: () => Promise<T>): Promise<T> {
    const result = this.changes.then(change);
    this.changes = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  /**
   * `duringSetup`: see {@link setInitial}. `restoring`: the value is the
   * previous query's ({@link restoreFrom}), so a model id the option does not
   * list is refused rather than passed to Claude Code.
   */
  private async apply(
    params: v2.SetSessionConfigOptionRequest,
    duringSetup = false,
    restoring = false,
  ): Promise<void> {
    const request = v1SetSessionConfigOptionRequest(params);
    const option = this.session.configOptions.find((entry) => entry.id === request.configId);
    if (!option) {
      throw RequestError.invalidParams(
        { configId: request.configId },
        `Unknown config option: ${request.configId}`,
      );
    }
    const selected = configOptionValue(
      option,
      request,
      this.modelInfos,
      this.passUnlistedModels && !restoring,
    );
    if ("enabled" in selected) {
      if (request.configId === FAST_MODE_CONFIG_ID) await this.setFastMode(selected.enabled);
      else await this.setUltracode(selected.enabled);
      return;
    }
    const value = selected.value;
    switch (request.configId) {
      case MODE_CONFIG_ID:
        await this.applyMode(value as PermissionMode, duringSetup);
        return;
      case MODEL_CONFIG_ID:
        await setSelectedModel(this.session.query, selected);
        await this.recordModel(value, duringSetup);
        return;
      case EFFORT_CONFIG_ID:
        // Applied first, so a rejected control request leaves the option as it was.
        await this.session.query.applyFlagSettings(
          effortFlagSettings(value, this.ultracodeEnabled),
        );
        this.setCurrentValue(EFFORT_CONFIG_ID, value);
        if (value === "default") {
          this.session.configOptions = await withEffortInEffect(
            this.session.query,
            () => this.session.configOptions,
          );
        } else {
          this.session.configOptions = clearDefaultEffortDescription(this.session.configOptions);
        }
        // "Default" hands effort back to the CLI's per-model settings: it un-pins.
        this.effort =
          value !== "default"
            ? { pinned: value, applied: value }
            : { pinned: undefined, applied: undefined };
        return;
      case AGENT_CONFIG_ID:
        await this.selectAgent(value);
        return;
      default:
        throw RequestError.invalidParams(
          { configId: request.configId },
          `Unknown config option: ${request.configId}`,
        );
    }
  }

  private async applyMode(requested: PermissionMode, duringSetup = false): Promise<void> {
    const asked = this.rules.effectiveMode(this.session, requested);
    // The mode that Claude Code names in its answer, not always the one asked for.
    this.rules.syncConfig(this.session, await this.rules.setQueryMode(this.session, asked));
    if (asked !== requested) await this.warnOfFallback(duringSetup);
  }

  /** The notice of an Auto mode fallback: now, or with the next prompt during setup. */
  private async warnOfFallback(duringSetup: boolean): Promise<void> {
    if (duringSetup) this.rules.deferFallbackWarning(this.session);
    else await this.rules.publishFallbackWarning(this.sessionId, this.session);
  }

  /** Claude Code switched the mode itself. Returns whether the option changed. */
  modeChanged(mode: PermissionMode): boolean {
    if (this.session.modes.currentModeId === mode || !this.availableModeIds().includes(mode)) {
      return false;
    }
    this.rules.syncConfig(this.session, mode);
    return true;
  }

  /**
   * Claude Code switched the model without the adapter: a typed `/model`, or
   * a refusal fallback. Returns whether the options changed. A model that the
   * option does not list is recorded by its id, which the option then lists.
   */
  modelSwitched(model: string): Promise<boolean> {
    return this.serialized(async () => {
      const value = resolveModelPreference(this.modelInfos, model)?.value ?? model;
      if (this.session.models.currentModelId === value) return false;
      await this.recordModel(value);
      return true;
    });
  }

  /**
   * Claude Code reported a Fast mode state, on a `system`/init or on a result
   * (`from`). Returns whether the option changed. A result that repeats the
   * init of its turn changes nothing (see `fastModeResultIsNews`). Without a
   * Fast mode option the model does not support it, and the state says nothing
   * of the user's intent, which stays for a model that does (see
   * `fastModeStateChange`).
   */
  fastModeReported(report: FastModeReport, from: "init" | "result"): boolean {
    if (from === "init") {
      this.fastModeInitReport = report;
    } else {
      const init = this.fastModeInitReport;
      this.fastModeInitReport = undefined;
      if (!fastModeResultIsNews(init, report)) return false;
    }
    if (!this.session.configOptions.some((option) => option.id === FAST_MODE_CONFIG_ID)) {
      return false;
    }
    const change = fastModeStateChange(
      { enabled: this.fastModeEnabled, disabledReason: this.fastModeDisabledReason },
      report.state,
      report.reason,
    );
    if (!change) return false;
    this.fastModeEnabled = change.enabled;
    this.fastModeDisabledReason = change.disabledReason;
    this.refreshFastModeOption();
    if (change.notice) {
      this.notify({ sessionId: this.sessionId, update: noticeUpdate(change.notice.notice) });
    }
    return true;
  }

  /**
   * An allowed permission answer, with an `auto` mode that the model cannot
   * serve set as its fallback (see the module doc).
   */
  async permissionAllowed(result: PermissionResult): Promise<PermissionResult> {
    const { permissionResult, fallbackApplied } = this.rules.applyPermissionFallback(
      this.session,
      result,
    );
    if (fallbackApplied) await this.rules.publishFallbackWarning(this.sessionId, this.session);
    return permissionResult;
  }

  /**
   * `null` clears the flag layer back to the standard Claude Code agent. The
   * change takes effect on the next turn. Applied first, so a rejected
   * control request leaves the option as it was.
   */
  private async selectAgent(value: string): Promise<void> {
    await this.session.query.applyFlagSettings({
      agent: value === DEFAULT_AGENT_ID ? null : value,
    });
    this.currentAgent = value;
    this.agentSelected = true;
    this.setCurrentValue(AGENT_CONFIG_ID, value);
  }

  /**
   * Applied first, so a rejected control request leaves the option as it was
   * (see `applyFastModeFlag` for a refusal after its reset).
   */
  private async setFastMode(enabled: boolean): Promise<void> {
    await applyFastModeFlag((settings) => this.session.query.applyFlagSettings(settings), enabled);
    this.fastModeEnabled = enabled;
    this.refreshFastModeOption();
  }

  /**
   * An explicit boolean leaves the effort level alone (`null` would reset the
   * flag layer). Applied first, so a rejected control request leaves the
   * option as it was.
   */
  private async setUltracode(enabled: boolean): Promise<void> {
    await this.session.query.applyFlagSettings({ ultracode: enabled });
    this.ultracodeEnabled = enabled;
    this.replaceOption(createUltracodeConfigOption(enabled, BOOLEAN_OPTIONS));
  }

  private refreshFastModeOption(): void {
    this.replaceOption(
      createFastModeConfigOption(
        this.fastModeEnabled,
        BOOLEAN_OPTIONS,
        this.fastModeDisabledReason,
      ),
    );
  }

  private replaceOption(option: SessionConfigOption): void {
    this.session.configOptions = this.session.configOptions.map((entry) =>
      entry.id === option.id ? option : entry,
    );
  }

  private setCurrentValue(configId: string, value: string): void {
    this.session.configOptions = this.session.configOptions.map((entry) =>
      entry.id === configId && typeof entry.currentValue === "string"
        ? { ...entry, currentValue: value }
        : entry,
    );
  }

  /**
   * Records the model `value`, as the v1 core does (`applyConfigOptionValue`):
   * an `auto` mode it cannot serve falls back, and the options are rebuilt
   * for it. Effort follows `effortForModelSwitch`; Fast mode and ultracode
   * show only on a model that supports them, with the user's retained
   * choice.
   */
  private async recordModel(value: string, duringSetup = false): Promise<void> {
    const info = this.modelInfos.find((model) => model.value === value);
    this.session.models = { ...this.session.models, currentModelId: value };
    const modeDowngraded = await this.rules.reconcileForModel(this.session, info);
    // `model_not_allowed` described the model the session left. The other
    // reasons are account- or environment-scoped and stay true.
    if (this.fastModeDisabledReason === "model_not_allowed") {
      this.fastModeDisabledReason = undefined;
    }
    const displayed = this.session.configOptions.find(
      (option) => option.id === EFFORT_CONFIG_ID,
    )?.currentValue;
    const effortSwitch = effortForModelSwitch({
      state: this.effort,
      displayed: typeof displayed === "string" ? displayed : undefined,
      newModelInfo: info,
      modelId: value,
      settings: this.effortSettings(),
      useRecommendedValue: this.recommendedValue,
    });
    const options = buildConfigOptions(
      this.session.modes,
      this.session.models,
      this.modelInfos,
      effortSwitch.seed,
      this.agents,
      this.currentAgent,
      {
        supported: info?.supportsFastMode ?? false,
        enabled: this.fastModeEnabled,
        useBooleanOption: BOOLEAN_OPTIONS,
        disabledReason: this.fastModeDisabledReason,
      },
      { useRecommendedValue: this.recommendedValue, airClient: this.airClient },
      {
        supported: ultracodeSupported(this.ultracodeWorkflowsEnabled, info),
        enabled: this.ultracodeEnabled,
        useBooleanOption: BOOLEAN_OPTIONS,
      },
    );
    this.session.configOptions = options;
    const effort = await settleEffortAfterModelSwitch(
      effortSwitch,
      this.session.configOptions.find((option) => option.id === EFFORT_CONFIG_ID),
      this.ultracodeEnabled,
      this.recommendedValue,
      (settings) => this.session.query.applyFlagSettings(settings),
    );
    this.effort = effort.state;
    this.session.configOptions = this.session.configOptions.flatMap((option) =>
      option.id !== EFFORT_CONFIG_ID ? [option] : effort.option ? [effort.option] : [],
    );
    this.session.configOptions = await withEffortInEffect(
      this.session.query,
      () => this.session.configOptions,
    );
    // The model switch already happened: a failed effort sync only logs.
    if ("error" in effort) {
      this.logger.error(
        `Session ${this.sessionId}: failed to synchronize effort after the switch to ${value}`,
        effort.error,
      );
    }
    if (modeDowngraded) await this.warnOfFallback(duringSetup);
  }
}

/**
 * The PostModelSwitch hook: a switch of the root's model that the adapter
 * did not make (`source` other than `sdk`, its own `setModel`, and `resume`,
 * which the setup read already) updates the `model` option. A subagent's
 * switch (`agent_id`) is not the session's.
 */
export function modelSwitchHook(switched: (model: string) => void): HookCallbackMatcher {
  return {
    hooks: [
      async (input) => {
        if (
          input.hook_event_name === "PostModelSwitch" &&
          !input.agent_id &&
          input.source !== "sdk" &&
          input.source !== "resume"
        ) {
          // After the hook's answer: Claude Code waits for it, and the
          // session's control requests share its channel.
          const model = input.to_model;
          setImmediate(() => switched(model));
        }
        return { continue: true };
      },
    ],
  };
}
