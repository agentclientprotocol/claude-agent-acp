import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import type { EffortLevel, ModelInfo, Settings } from "@anthropic-ai/claude-agent-sdk";
import {
  AIR_REASONING_EFFORTS_KEY,
  AIR_RECOMMENDED_CONFIG_VALUE_CAPABILITY,
  withAirMeta,
} from "./air-extension.js";
import { readQuerySettings } from "./query-settings.js";
import { EFFORT_CONFIG_ID } from "./session-config-ids.js";

export { EFFORT_CONFIG_ID } from "./session-config-ids.js";

// The SDK drops `undefined` during JSON transport and only clears a flag-layer
// setting when it receives an explicit `null`. Map both an absent picker and
// the legacy "default" row to null so a previously applied effort is cleared.
export function toSdkEffortLevel(value: string | undefined): EffortLevel | null {
  return value === undefined || value === "default" ? null : (value as EffortLevel);
}

// Since CLI 2.1.284 an `effortLevel` that changes the level, sent without an
// `ultracode` key, turns ultracode off. The CLI's own effort control keeps
// ultracode on at any level, so send `ultracode: true` with every effort apply
// while the session has ultracode on. When it is off, the key is omitted: an
// effort change then leaves ultracode off, as it already was.
export function effortFlagSettings(
  value: string | undefined,
  ultracode: boolean,
): { effortLevel: EffortLevel | null; ultracode?: true } {
  const effortLevel = toSdkEffortLevel(value);
  return ultracode ? { effortLevel, ultracode: true } : { effortLevel };
}

/**
 * `configOptions` whose effort option shows the level that Claude Code runs:
 * `applied.effort` of its `get_settings` answer, e.g. "medium". The adapter
 * reads the level from the settings files, and Claude Code does not apply
 * every level there: 2.1.337 and 2.1.341 ignore a top-level `effortLevel` of
 * the user settings and run the model's own level.
 *
 * "Default" stays: it names no level, and Claude Code is asked only for an
 * option that shows one. Nothing changes either when Claude Code reports no
 * level, or one that the option does not list.
 */
export async function withEffortInEffect(
  query: object,
  configOptions: SessionConfigOption[],
): Promise<SessionConfigOption[]> {
  const option = configOptions.find((candidate) => candidate.id === EFFORT_CONFIG_ID);
  if (option?.type !== "select" || option.currentValue === "default") return configOptions;
  const inEffect = (await readQuerySettings(query))?.applied?.effort;
  if (!option.options.some((entry) => "value" in entry && entry.value === inEffect)) {
    return configOptions;
  }
  return configOptions.map((candidate) =>
    candidate === option ? { ...option, currentValue: inEffect as string } : candidate,
  );
}

/**
 * `params` without `_meta.claudeCode.options.effort`, for a restart of the
 * session's query: the restart restores the current effort pin instead of
 * the one the session was created with.
 */
export function withoutEffort<T extends { _meta?: unknown }>(params: T): T {
  const meta = params._meta as
    { claudeCode?: { options?: { effort?: unknown } } } | null | undefined;
  if (meta?.claudeCode?.options?.effort === undefined) {
    return params;
  }
  const options = { ...meta.claudeCode.options };
  delete options.effort;
  return { ...params, _meta: { ...meta, claudeCode: { ...meta.claudeCode, options } } };
}

function canonicalizeModelSettingsKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/-(\d+m)$/i, "[$1]");
}

/** Resolve the effort the CLI will use: per-model settings first, then the
 *  legacy top-level effort setting. Model settings are keyed by canonical
 *  model name, so try the resolved SDK model before picker and raw IDs. */
export function settingsEffortForModel(
  settings: Settings,
  modelInfo: ModelInfo | undefined,
  modelId?: string,
): string | undefined {
  const modelSettings = settings.modelSettings;
  if (modelSettings) {
    for (const key of [modelInfo?.resolvedModel, modelInfo?.value, modelId]) {
      if (key === undefined) continue;
      const exact = modelSettings[key]?.effortLevel;
      if (typeof exact === "string") return exact;
      const canonicalKey = canonicalizeModelSettingsKey(key);
      const matchingEntry = Object.entries(modelSettings).find(
        ([candidate]) => canonicalizeModelSettingsKey(candidate) === canonicalKey,
      );
      const perModel = matchingEntry?.[1]?.effortLevel;
      if (typeof perModel === "string") return perModel;
    }
  }
  return settings.effortLevel;
}

type ModelSettingsMap = NonNullable<Settings["modelSettings"]>;
type ModelSettingsEntry = ModelSettingsMap[string];

function mergeDefinedFields(
  base: ModelSettingsEntry,
  override: ModelSettingsEntry,
): ModelSettingsEntry {
  const merged: ModelSettingsEntry = { ...base };
  for (const [field, value] of Object.entries(override)) {
    if (value !== undefined) merged[field] = value;
  }
  return merged;
}

/** Merge `override` `modelSettings` entries over canonically-matching entries
 *  of `base` field by field (preserving fields like `effortLevel` when an
 *  override sets only `autoCompactWindow`), keeping `override`'s key spelling.
 *  Unrelated entries from `base` stay when `includeBase` is true (default). */
export function mergeModelSettings(
  base: Settings["modelSettings"] | undefined,
  override: Settings["modelSettings"] | undefined,
  { includeBase = true }: { includeBase?: boolean } = {},
): Settings["modelSettings"] {
  if (!base && !override) return undefined;
  const baseByCanonical = new Map<string, ModelSettingsEntry>();
  for (const [key, entry] of Object.entries(base ?? {})) {
    if (!entry) continue;
    const canonical = canonicalizeModelSettingsKey(key);
    baseByCanonical.set(canonical, mergeDefinedFields(baseByCanonical.get(canonical) ?? {}, entry));
  }
  const overriddenCanonical = new Set<string>();
  const result: ModelSettingsMap = {};
  for (const [key, entry] of Object.entries(override ?? {})) {
    if (!entry) continue;
    const canonical = canonicalizeModelSettingsKey(key);
    overriddenCanonical.add(canonical);
    const baseEntry = baseByCanonical.get(canonical);
    result[key] = baseEntry ? mergeDefinedFields(baseEntry, entry) : { ...entry };
  }
  if (!includeBase) {
    return Object.keys(result).length > 0 ? result : undefined;
  }
  const unshadowedBase = Object.fromEntries(
    Object.entries(base ?? {}).filter(
      ([key]) => !overriddenCanonical.has(canonicalizeModelSettingsKey(key)),
    ),
  );
  return { ...unshadowedBase, ...result };
}

/** Programmatic query settings have higher priority than file-backed settings.
 *  Keep unrelated per-model entries from lower tiers while merging fields of
 *  matching entries so partial overrides (e.g. `autoCompactWindow` alone)
 *  preserve file-backed per-model fields like `effortLevel`. */
export function mergeEffortSettings(base: Settings, override: Settings | undefined): Settings {
  if (!override) return base;
  return {
    ...base,
    ...override,
    modelSettings: mergeModelSettings(base.modelSettings, override.modelSettings),
  };
}

export function effortLevelName(level: string): string {
  return level
    .split(/[_-]/)
    .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1) : part))
    .join(" ");
}

/**
 * The effort levels of `model`, or `[]` when it has no effort support. They
 * are in Claude Code's order, which lists the levels from lowest to highest
 * ("low" to "max"), as ACP v2 asks of a `thought_level` select. Nothing here
 * sorts them.
 */
export function supportedEffortLevels(model: ModelInfo | undefined): string[] {
  return model?.supportsEffort ? [...(model.supportedEffortLevels ?? [])] : [];
}

/**
 * The effort that the adapter recommends of `levels`: "medium" when the model
 * offers it, else the first level. The SDK names no recommended effort.
 */
export function recommendedEffortLevel(levels: readonly string[]): string | undefined {
  return levels.includes("medium") ? "medium" : levels[0];
}

/**
 * The `_meta` of a `model` option entry for `model`: its effort levels and
 * the recommended one, at `_meta.jetbrains.air.reasoningEfforts`. They match
 * the effort option that {@link buildEffortConfigOption} builds for the
 * model, without its `default` row. Undefined for a model without effort
 * levels.
 */
export function modelReasoningEffortsMeta(
  model: ModelInfo | undefined,
): Record<string, unknown> | undefined {
  const values = supportedEffortLevels(model);
  const recommended = recommendedEffortLevel(values);
  if (recommended === undefined) return undefined;
  return withAirMeta(undefined, AIR_REASONING_EFFORTS_KEY, { values, recommended });
}

export function buildEffortConfigOption(
  modelInfos: ModelInfo[],
  currentModelId: string,
  currentEffortLevel: string | undefined,
  useRecommendedValue: boolean,
): SessionConfigOption | undefined {
  const supportedLevels = supportedEffortLevels(
    modelInfos.find((model) => model.value === currentModelId),
  );
  const recommendedEffort = recommendedEffortLevel(supportedLevels);
  if (recommendedEffort === undefined) return undefined;
  const options = [
    ...(useRecommendedValue ? [] : [{ value: "default", name: "Default" }]),
    ...supportedLevels.map((level) => ({
      value: level,
      name: effortLevelName(level),
    })),
  ];
  const includes = (level: string) =>
    (!useRecommendedValue && level === "default") || supportedLevels.includes(level);
  const currentValue =
    currentEffortLevel && includes(currentEffortLevel)
      ? currentEffortLevel
      : useRecommendedValue
        ? recommendedEffort
        : "default";

  return {
    id: EFFORT_CONFIG_ID,
    name: "Effort",
    description: "Available effort levels for this model",
    category: "thought_level",
    type: "select",
    currentValue,
    options,
    ...(useRecommendedValue
      ? {
          _meta: withAirMeta(undefined, AIR_RECOMMENDED_CONFIG_VALUE_CAPABILITY, recommendedEffort),
        }
      : {}),
  };
}

/** A session's effort bookkeeping: the level the user pinned through the
 *  picker, and the level last applied to the SDK's flag layer. */
export type EffortState = {
  pinned: string | undefined;
  applied: string | undefined;
};

/** The effort after a switch to `newModelInfo`, before the option is rebuilt
 *  (see {@link settleEffortAfterModelSwitch}). */
export type EffortSwitch = {
  /** The effort to build the new model's option with. */
  seed: string | undefined;
  /** Whether the user's pin is one of the new model's levels. */
  pinnedForNewModel: boolean;
  before: EffortState;
  /** The level applied before the switch, restored if the sync fails. */
  appliedBeforeSwitch: string | undefined;
};

/** The effort seed of a model switch. It depends on who owns the choice: a
 *  user pin made through the ACP picker this session lives at the SDK's flag
 *  layer and follows the session across switches, so it carries forward.
 *  Otherwise the CLI resolves effort itself from the persisted settings — the
 *  NEW model's `modelSettings` entry first (the CLI persists /effort per
 *  model), then the legacy top-level value — so the option shows what it
 *  will actually run instead of dragging the old model's value along. */
export function effortForModelSwitch(input: {
  state: EffortState;
  /** The current value of the effort option, if it is shown. */
  displayed: string | undefined;
  newModelInfo: ModelInfo | undefined;
  modelId: string;
  /** The merged effort settings (see {@link mergeEffortSettings}). */
  settings: Settings;
  useRecommendedValue: boolean;
}): EffortSwitch {
  const { state, displayed, newModelInfo, useRecommendedValue } = input;
  const pinned = state.pinned;
  const pinnedForNewModel =
    pinned !== undefined &&
    newModelInfo?.supportsEffort === true &&
    newModelInfo.supportedEffortLevels?.some((level) => level === pinned) === true;
  return {
    seed: pinnedForNewModel
      ? pinned
      : settingsEffortForModel(input.settings, newModelInfo, input.modelId),
    pinnedForNewModel,
    before: state,
    appliedBeforeSwitch:
      state.applied ??
      (useRecommendedValue && typeof displayed === "string" && displayed !== "default"
        ? displayed
        : pinned),
  };
}

/**
 * Applies the effort of a model switch to the SDK's flag layer, once the new
 * model's effort `option` is built from `change.seed`. Returns the new state
 * and the option to show (undefined to hide it).
 *
 * Opted-in clients (`useRecommendedValue`) apply the concrete displayed effort
 * on every switch, including settings-derived values, so a previous automatic
 * flag cannot shadow the new model's settings. This does not create a user
 * pin. For other clients, the flag is synced only when a user pin is lost
 * across the switch — the new model clamped it away, where the flag must be
 * cleared too or the SDK would keep running the old pin invisibly.
 * Settings-derived seeds are display-only: the CLI resolves persisted effort
 * itself, and pinning it at the flag layer would shadow the per-model values
 * on every later switch.
 *
 * The model switch already succeeded, so a failed sync is returned as
 * `error`, not thrown. The old bookkeeping stays, and the unapplied value is
 * never shown: the option shows the last applied value when the new model can
 * select it, else it is hidden until a later switch rebuilds it.
 */
export async function settleEffortAfterModelSwitch(
  change: EffortSwitch,
  option: SessionConfigOption | undefined,
  ultracode: boolean,
  useRecommendedValue: boolean,
  applyFlagSettings: (settings: ReturnType<typeof effortFlagSettings>) => Promise<void>,
): Promise<{ state: EffortState; option: SessionConfigOption | undefined; error?: unknown }> {
  const { pinnedForNewModel, before } = change;
  const sync = useRecommendedValue || (before.pinned !== undefined && !pinnedForNewModel);
  if (!sync) {
    return {
      state: pinnedForNewModel ? { pinned: before.pinned, applied: before.pinned } : before,
      option,
    };
  }
  const newEffort = typeof option?.currentValue === "string" ? option.currentValue : undefined;
  try {
    // A legacy client's unpinned effort is display-only: the CLI resolves the
    // persisted value for the new model. When an old user pin is no longer
    // supported, clear the flag layer instead of replacing it with that
    // displayed value. Opted-in clients deliberately apply their concrete
    // displayed effort.
    await applyFlagSettings(
      effortFlagSettings(useRecommendedValue ? newEffort : undefined, ultracode),
    );
    return {
      state: {
        pinned: pinnedForNewModel ? before.pinned : undefined,
        applied: useRecommendedValue && newEffort !== "default" ? newEffort : undefined,
      },
      option,
    };
  } catch (error) {
    const applied = change.appliedBeforeSwitch;
    const selectable =
      applied !== undefined &&
      option?.type === "select" &&
      option.options.some((entry) =>
        "value" in entry
          ? entry.value === applied
          : entry.options.some((nested) => nested.value === applied),
      );
    return {
      state: { pinned: before.pinned, applied },
      option:
        selectable && option?.type === "select" ? { ...option, currentValue: applied } : undefined,
      error,
    };
  }
}
