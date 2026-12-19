import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
// matchDeniedModels is marked @alpha in the SDK; API may shift in a future release.
import {
  matchDeniedModels,
  type ModelInfo,
  type Query,
  type Settings,
} from "@anthropic-ai/claude-agent-sdk";
import { AIR_RECOMMENDED_CONFIG_VALUE_CAPABILITY, withAirMeta } from "./air-extension.js";
import { bedrockRegionPrefix, PROVIDER_ID } from "./gateway-models.js";
import { modelReasoningEffortsMeta } from "./session-effort.js";
import type { QuerySettings } from "./query-settings.js";
import type { SettingsManager } from "./settings.js";

export const MODEL_CONFIG_ID = "model";

export type SessionModelState = {
  availableModels: Array<{ modelId: string; name: string; description?: string }>;
  currentModelId: string;
};

type ModelLogger = {
  log: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};
type ModelSettingsSource = { getSettings(): Settings };

const MODEL_CONTEXT_HINT_PATTERN = /\[(\d+m)\]$/i;
const CONTEXT_HINT_SUFFIX_PATTERN = /-(\d+m)$/i;
const MODEL_FAMILY_VERSION_PATTERN = /\b(\d+)(?:[-.](\d+))?\b/;
const VERSIONABLE_MODEL_DISPLAY_PATTERN =
  /^(?:Claude\s+)?([a-z][a-z0-9-]*)(?:\s+\d+(?:\.\d+)?)?(?:\s+\(\d+[mk]\s+context\))?$/i;
const DISPLAY_CONTEXT_SUFFIX_PATTERN = /\s+\((\d+[mk])\s+context\)$/i;

function stripContextHints(value: string): string {
  return value.replace(/\[\d+m\]/gi, "").replace(CONTEXT_HINT_SUFFIX_PATTERN, "");
}

function canonicalizeModelId(value: string): string {
  return value.trim().toLowerCase().replace(CONTEXT_HINT_SUFFIX_PATTERN, "[$1]");
}

function contextHintOf(value: string): string | null {
  return canonicalizeModelId(value).match(MODEL_CONTEXT_HINT_PATTERN)?.[1] ?? null;
}

function extractModelFamilyVersion(value: string): string | null {
  const match = stripContextHints(value).match(MODEL_FAMILY_VERSION_PATTERN);
  if (!match) return null;
  return match[2] ? `${match[1]}.${match[2]}` : match[1];
}

function modelVersionsCompatible(preference: string, candidate: ModelInfo): boolean {
  const preferred = extractModelFamilyVersion(preference);
  if (!preferred) return true;
  const candidateVersion =
    extractModelFamilyVersion(candidate.value) ??
    extractModelFamilyVersion(candidate.displayName) ??
    extractModelFamilyVersion(candidate.description);
  return candidateVersion ? preferred === candidateVersion : true;
}

function displayModelVersion(model: ModelInfo, family: string): string | undefined {
  const familyVersion = new RegExp(`\\b${family}[-\\s]+(\\d+)(?:[-.](\\d+))?`, "i");
  // The display name is the value we are deciding whether to rewrite, so it
  // cannot validate its own normalization. Require independent SDK metadata.
  for (const source of [model.resolvedModel, model.description, model.value]) {
    const match = source?.match(familyVersion);
    if (match) return match[2] ? `${match[1]}.${match[2]}` : match[1];
  }
  return undefined;
}

/** Add concrete versions when a terse SDK label names the same family as the
 * underlying model metadata. Multi-word/custom labels remain untouched.
 * Context size remains in the option description; if normalization would
 * collide, callers fall back to the original labels. */
export function versionedModelDisplayName(model: ModelInfo): string {
  const versionable = model.displayName.match(VERSIONABLE_MODEL_DISPLAY_PATTERN);
  if (!versionable) return model.displayName;
  const version = displayModelVersion(model, versionable[1]);
  if (!version) return model.displayName;
  const contextSuffix = model.displayName.match(DISPLAY_CONTEXT_SUFFIX_PATTERN);
  const descriptionKeepsContext =
    contextSuffix !== null &&
    new RegExp(`\\b${contextSuffix[1]}\\s+context\\b`, "i").test(model.description);
  const withoutContext = model.displayName.replace(DISPLAY_CONTEXT_SUFFIX_PATTERN, "");
  if (/\b\d+(?:\.\d+)?\b/.test(withoutContext)) {
    return descriptionKeepsContext ? withoutContext : model.displayName;
  }
  if (descriptionKeepsContext || contextSuffix === null) return `${withoutContext} ${version}`;
  // Keep the suffix in its original spelling and insert the version before it.
  return `${withoutContext} ${version}${contextSuffix[0]}`;
}

function modelWords(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Whether `needle`'s words appear in `haystack`'s words, adjacent and in
 *  order: "opus" in "claude-opus-4-5", but not "son" in "sonnet" or "a" in
 *  "Default (recommended)". */
function containsWords(haystack: string, needle: string): boolean {
  const words = modelWords(haystack);
  const wanted = modelWords(needle);
  if (wanted.length === 0) return false;
  for (let start = 0; start + wanted.length <= words.length; start++) {
    if (wanted.every((word, offset) => words[start + offset] === word)) return true;
  }
  return false;
}

/** `id` without the gateway spellings that `normalizeModelId` keeps for
 *  gateway listings: path segments before `claude-`
 *  (`vertex_ai/`, `openrouter/anthropic/`, `publishers/anthropic/models/`)
 *  and the Anthropic API's `-latest` suffix (`claude-3-5-haiku-latest`). */
function withoutGatewaySpelling(id: string): string {
  return id.replace(/^(?:[^/]+\/)+(?=claude-)/, "").replace(/-latest$/, "");
}

/** The words of `preference` that name a model: without what
 *  `normalizeModelId` drops (provider prefixes, dates, `-v1:0`, `-fast`,
 *  context hints), version numbers, "claude", and "best"/"default".
 *  "us.anthropic.claude-sonnet-4-5-v1:0" gives ["sonnet"], "opusplan" gives
 *  ["opus"]. */
function modelPreferenceTokens(preference: string): string[] {
  return modelWords(withoutGatewaySpelling(normalizeModelId(preference)))
    .map((token) => (token === "opusplan" ? "opus" : token))
    .filter((token) => /[a-z]/.test(token) && !["claude", "best", "default"].includes(token));
}

/** Whether every one of `tokens` is a word of `model`'s value or display name. */
function modelCoversTokens(model: ModelInfo, tokens: string[]): boolean {
  const words = new Set(modelWords(`${model.value} ${model.displayName}`));
  return tokens.length > 0 && tokens.every((token) => words.has(token));
}

/**
 * The entry of `models` that `preference` names, or null when it names none.
 * `best` names the entry `opus` resolves to, unless an entry's value is `best`.
 * In order: an entry whose value, display name or `resolvedModel` equals it
 * (in either context-hint spelling); an entry whose value or display name
 * contains its words ("opus" for "claude-opus-4-5"), or whose value it
 * contains while every model word of the preference is the entry's
 * ("sonnet" for "us.anthropic.claude-sonnet-5-v1:0"); then any entry with all
 * of its model words, preferring one with the same context hint ("sonnet[1m]"
 * for "claude-sonnet-5-1m"). The fuzzy tiers need a compatible version, and
 * words match whole: "not-a-model", "son" and "foo-sonnet" name no entry.
 * For a preference without a version, the fuzzy tiers take the entry of the
 * newest version: "opus[1m]" gives "claude-opus-5-5", not "claude-opus-4-5".
 */
export function resolveModelPreference(models: ModelInfo[], preference: string): ModelInfo | null {
  const trimmed = preference.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  // The CLI resolves `best` to its flagship: Opus, unless a server-side flag
  // names another family that this adapter cannot read. The CLI ignores a
  // `[1m]` hint on `best`. A listed entry named `best` still matches directly.
  if (stripContextHints(lower) === "best" && !models.some((model) => model.value === trimmed)) {
    return resolveModelPreference(models, "opus");
  }
  const canonicalPreference = canonicalizeModelId(trimmed);
  const directMatch = models.find(
    (model) =>
      model.value === trimmed ||
      canonicalizeModelId(model.value) === canonicalPreference ||
      model.displayName.toLowerCase() === lower,
  );
  if (directMatch) return directMatch;

  const matchesResolved = (model: ModelInfo) =>
    model.resolvedModel != null && canonicalizeModelId(model.resolvedModel) === canonicalPreference;
  const resolvedMatch =
    models.find((model) => model.value !== "default" && matchesResolved(model)) ??
    models.find(matchesResolved);
  if (resolvedMatch) return resolvedMatch;

  const preferenceHint = contextHintOf(trimmed);
  const tokens = modelPreferenceTokens(trimmed);
  // A preference without a version (`opus`, `opus[1m]`) runs its family's
  // newest model in the CLI, so the fuzzy tiers pick the newest row, not the
  // first: an allowlist lists `claude-opus-4-5-20251101` before `claude-opus-5-5`.
  const pick =
    extractModelFamilyVersion(trimmed) === null
      ? newestModel
      : (rows: ModelInfo[]): ModelInfo | undefined => rows[0];
  const includesMatch = pick(
    models.filter((model) => {
      if (!modelVersionsCompatible(trimmed, model)) return false;
      if (contextHintOf(model.value) !== preferenceHint) return false;
      return (
        containsWords(model.value, trimmed) ||
        containsWords(model.displayName, trimmed) ||
        (containsWords(trimmed, model.value) && modelCoversTokens(model, tokens))
      );
    }),
  );
  if (includesMatch) return includesMatch;

  const candidates = models.filter(
    (model) => modelVersionsCompatible(trimmed, model) && modelCoversTokens(model, tokens),
  );
  return (
    pick(candidates.filter((model) => contextHintOf(model.value) === preferenceHint)) ??
    pick(candidates) ??
    null
  );
}

/** The row of `models` that runs the newest family version, the first one of
 *  equal versions. A row of an unknown version (`my-model`) ranks below each
 *  row of a known one. */
function newestModel(models: ModelInfo[]): ModelInfo | undefined {
  let newest: ModelInfo | undefined;
  let newestVersion: { major: number; minor: number } | null = null;
  for (const model of models) {
    const version = familyVersionOf(normalizeModelId(model.resolvedModel ?? model.value));
    const newer =
      newest === undefined ||
      (version !== null &&
        (newestVersion === null ||
          version.major > newestVersion.major ||
          (version.major === newestVersion.major && version.minor > newestVersion.minor)));
    if (newer) {
      newest = model;
      newestVersion = version;
    }
  }
  return newest;
}

export function matchResumedModel(models: ModelInfo[], liveModel: string): ModelInfo {
  const live = canonicalizeModelId(liveModel);
  const defaultEntry = models.find((model) => model.value === "default");
  const defaultResolved = defaultEntry?.resolvedModel
    ? canonicalizeModelId(defaultEntry.resolvedModel)
    : undefined;
  if (defaultEntry && defaultResolved === live) return defaultEntry;
  const exactMatch = models.find(
    (model) => model.resolvedModel && canonicalizeModelId(model.resolvedModel) === live,
  );
  if (exactMatch) return exactMatch;
  if (
    defaultEntry &&
    defaultResolved &&
    stripContextHints(defaultResolved) === stripContextHints(live)
  ) {
    return defaultEntry;
  }
  return (
    resolveModelPreference(models, liveModel) ?? {
      value: liveModel,
      displayName: liveModel,
      description: "",
    }
  );
}

export function buildModelConfigOption(
  models: SessionModelState,
  modelInfos: ModelInfo[],
  useRecommendedValue: boolean,
  /** The client is AIR: each entry names its model's effort levels (see
   *  {@link modelReasoningEffortsMeta}). A client that is not AIR gets no AIR key. */
  airClient = false,
): SessionConfigOption {
  const defaultInfo = modelInfos.find((model) => model.value === "default");
  // The listed model that the `default` row runs, which names the row.
  const defaultTarget = defaultInfo?.resolvedModel
    ? modelInfos.find(
        (info) => info.value !== "default" && info.resolvedModel === defaultInfo.resolvedModel,
      )
    : undefined;
  const selectableIds = new Set(models.availableModels.map((model) => model.modelId));
  const concreteInfos = modelInfos.filter(
    (model) => model.value !== "default" && selectableIds.has(model.value),
  );
  // Recommendations describe the running default, so fuzzy family matching
  // must never substitute a different generation or context window.
  const defaultResolved = defaultInfo?.resolvedModel;
  const recommended = defaultResolved
    ? (concreteInfos.find(
        (model) =>
          canonicalizeModelId(model.resolvedModel ?? model.value) ===
          canonicalizeModelId(defaultResolved),
      ) ?? null)
    : null;
  const concreteRecommendation = useRecommendedValue && recommended !== null;
  const available = concreteRecommendation
    ? models.availableModels.filter((model) => model.modelId !== "default")
    : models.availableModels;

  const currentValue =
    concreteRecommendation && models.currentModelId === "default"
      ? recommended.value
      : models.currentModelId;
  const options: Array<{
    value: string;
    name: string;
    description?: string;
    _meta?: Record<string, unknown>;
  }> = available.map((model) => {
    if (model.modelId === "default" && defaultInfo?.resolvedModel) {
      return {
        value: model.modelId,
        name: model.name,
        description: defaultTarget?.displayName ?? defaultInfo.resolvedModel,
      };
    }
    return {
      value: model.modelId,
      name: model.name,
      description: model.description ?? undefined,
    };
  });
  // ACP requires `currentValue` to be one of `options`. A session can run a
  // model the picker does not list: resumed onto a model excluded by the
  // `availableModels` allowlist, or switched by a refusal fallback. List that
  // model as its own entry. It is not added to `models.availableModels`, so the
  // next rebuild after switching to a listed model drops it.
  if (!options.some((option) => option.value === currentValue)) {
    const info = modelInfos.find((model) => model.value === currentValue);
    options.push({
      value: currentValue,
      name: info?.displayName || currentValue,
      description: info?.description || undefined,
    });
  }
  if (airClient) {
    // The `default` row runs the model it resolves to; without one, it
    // names no efforts.
    for (const option of options) {
      const meta = modelReasoningEffortsMeta(
        option.value === "default"
          ? defaultTarget
          : modelInfos.find((info) => info.value === option.value),
      );
      if (meta) option._meta = meta;
    }
  }

  return {
    id: MODEL_CONFIG_ID,
    name: "Model",
    description: "AI model to use",
    category: "model",
    type: "select",
    currentValue,
    ...(concreteRecommendation
      ? {
          _meta: withAirMeta(undefined, AIR_RECOMMENDED_CONFIG_VALUE_CAPABILITY, recommended.value),
        }
      : {}),
    options,
  };
}

function resolveSettingsModel(
  models: ModelInfo[],
  settingsModel: unknown,
  logger: ModelLogger,
): ModelInfo | null {
  if (settingsModel === undefined) {
    return null;
  }
  if (typeof settingsModel !== "string") {
    const typeLabel = settingsModel === null ? "null" : typeof settingsModel;
    logger.error(`Ignoring model from settings: expected a string, got ${typeLabel}.`);
    return null;
  }
  return resolveModelPreference(models, settingsModel);
}

const MODEL_FAMILY_ALIASES = new Set(["opus", "sonnet", "haiku", "fable"]);

/** The family and version of a `claude-<family>-<major>[-<minor>]` id:
 *  `claude-fable-5-1` is fable 5.1, `claude-haiku-4-5-20251001` haiku 4.5. */
function familyVersionOf(id: string): { family: string; major: number; minor: number } | null {
  const match = id.toLowerCase().match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?![\d.])/);
  if (!match) return null;
  return { family: match[1], major: Number(match[2]), minor: Number(match[3] ?? 0) };
}

/**
 * Give back the family alias value to the row the CLI lists under a resumed
 * session's model id.
 *
 * The CLI lists Fable 5.2 as `fable`, but when it resumes a session that ran
 * Fable 5.2 it lists the same row as `claude-fable-5-2` and has no `fable`
 * row. Clients store the option value as the session's choice, so a value
 * from a new session would not be offered by a resumed one, and the reverse.
 *
 * A row gets its family's alias as its value when its `value` is
 * `resumedModel`, equals its own `resolvedModel` and has no context hint, no
 * row has that alias, and no row of the family has a newer version (an alias
 * runs its family's newest model). Every other row is returned as it is.
 *
 * The CLI lists a row the same way when `ANTHROPIC_MODEL` or `settings.model`
 * pins `claude-fable-5-2`. Those rows keep the pinned id, so a client's choice
 * stays on that version after a newer Fable becomes `fable`. A resumed Fable
 * 5.1 session keeps `claude-fable-5-1` too, because Fable 5.2 is newer.
 */
export function aliasResumedModelRow(
  models: ModelInfo[],
  resumedModel: string | undefined,
): ModelInfo[] {
  if (resumedModel === undefined) return models;
  const resumed = canonicalizeModelId(resumedModel);
  const values = new Set(models.map((model) => model.value));
  const versions = models.flatMap((model) => {
    const version = familyVersionOf(model.resolvedModel ?? model.value);
    return version ? [version] : [];
  });
  return models.map((model) => {
    const version = familyVersionOf(model.value);
    if (
      version === null ||
      !MODEL_FAMILY_ALIASES.has(version.family) ||
      values.has(version.family) ||
      model.resolvedModel !== model.value ||
      contextHintOf(model.value) !== null ||
      canonicalizeModelId(model.value) !== resumed ||
      versions.some(
        (other) =>
          other.family === version.family &&
          (other.major > version.major ||
            (other.major === version.major && other.minor > version.minor)),
      )
    ) {
      return model;
    }
    values.add(version.family);
    return { ...model, value: version.family };
  });
}

/** A model id without the spellings that name the same model: provider
 *  prefixes, dates, version suffixes, `:variant` suffixes, dotted versions,
 *  `-fast` and context hints. Gateway listings match on it. OpenRouter lists
 *  `anthropic/claude-opus-5.5:batch[1m]`, which normalizes
 *  to `claude-opus-5-5`; `anthropic/openai/gpt-5` keeps its `openai/` prefix and
 *  matches no Claude id. */
function normalizeModelId(value: string): string {
  let id = stripContextHints(value.trim().toLowerCase());
  const providerPrefix = id.lastIndexOf("anthropic.");
  if (providerPrefix !== -1) id = id.slice(providerPrefix + "anthropic.".length);
  return (
    id
      // Only a leading `anthropic/`: OpenRouter's `anthropic/openai/gpt-5` must
      // keep `openai/`, which `lastIndexOf` would strip along with it.
      .replace(/^anthropic\//, "")
      // `:batch`, `:free`. A letter must follow the colon, so Bedrock's `-v1:0`
      // is left for the `-vN:M` step below.
      .replace(/:[a-z][a-z0-9-]*$/, "")
      // `claude-opus-5.5` -> `claude-opus-5-5`; only dots between two digits.
      .replace(/(?<=\d)\.(?=\d)/g, "-")
      .replace(/@.*$/, "")
      .replace(/-v\d+(?::\d+)?$/, "")
      .replace(/-fast$/, "")
      .replace(/-\d{8}$/, "")
  );
}

/** A path that no model id starts with. Nothing enforces that no
 *  `deniedModels` entry names it (see {@link deniedModelSpellings}). */
const VERSION_SPELLING_PATH = "version-of/";

/**
 * The spellings of `id` to ask the SDK's `matchDeniedModels` about. That
 * function compares an id with the entries alone. The CLI blocks more
 * (`setModel` against CLI 2.1.323):
 * - a last path segment that an exact-name entry names: `my-model` blocks
 *   `gateway/my-model`;
 * - a version behind a `:variant` suffix or written with a dot:
 *   `claude-opus-5-5` blocks `claude-opus-5-5:free` and
 *   `anthropic/claude-opus-5.5`.
 *
 * An exact-name entry does not block a `:variant`: `my-model` leaves
 * `my-model:free` allowed. So the version spelling goes behind a path, which
 * the SDK ignores for a versioned id and which keeps the spelling from
 * equalling an exact name.
 */
function deniedModelSpellings(id: string): string[] {
  const lastSegment = id.slice(id.lastIndexOf("/") + 1);
  const version = lastSegment.replace(/:.*$/, "").replace(/(?<=\d)\.(?=\d)/g, "-");
  return [id, lastSegment, `${VERSION_SPELLING_PATH}${version}`];
}

/**
 * Which of `ids` a managed `deniedModels` list blocks, by the CLI's own entry
 * rules: the SDK's `matchDeniedModels`, asked about each of the
 * {@link deniedModelSpellings} of an id.
 * - A family alias (`opus`) blocks the family.
 * - A model id blocks that version in every spelling, and the later minor
 *   versions when it names none (`claude-opus-5` also blocks `claude-opus-5-5`).
 * - Any other entry (`claude-opus-4.5`, `my-model`) blocks only that name,
 *   alone or as the last path segment (`gateway/my-model`).
 * - `default`, `best` and `opusplan` block nothing.
 *
 * The CLI stays the enforcer; this only keeps the picker from offering a row
 * that `setModel` would refuse.
 */
export async function deniedModelIds(
  ids: readonly string[],
  deniedModels: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0 || deniedModels.length === 0) return new Set();
  const asked = ids.flatMap((id) => deniedModelSpellings(id).map((spelling) => ({ id, spelling })));
  const { denied } = await matchDeniedModels(
    asked.map(({ spelling }) => spelling),
    deniedModels,
  );
  return new Set(asked.filter((_, index) => denied[index]).map(({ id }) => id));
}

/**
 * Restrict the SDK's model list to the user's `availableModels` allowlist
 * (already merged-and-deduped across settings sources by `SettingsManager`).
 * The user's exact entries become the model IDs surfaced via configOptions
 * and passed to `setModel`, which prevents Claude Code from silently
 * substituting a date-pinned variant (e.g. `haiku` →
 * `claude-haiku-4-5-20251001`) that the user may not have access to.
 *
 * Display info and capability flags are copied from the closest SDK match so
 * the UI still renders sensible names and effort levels.
 *
 * Semantics from https://code.claude.com/docs/en/model-config#restrict-model-selection:
 * - `undefined` is handled by the caller (no allowlist applied).
 * - The Default option is unaffected by `availableModels` — it always remains
 *   available, even when the allowlist is `[]`.
 * - Managed `deniedModels` wins over the allowlist: an entry is dropped when
 *   the list blocks its name, its `modelOverrides` target, or the model of the
 *   row it resolves to (see {@link deniedModelIds}).
 */
export async function applyAvailableModelsAllowlist(
  sdkModels: ModelInfo[],
  allowlist: string[],
  settingsModelOverrides?: Record<string, string>,
  deniedModels: readonly string[] = [],
): Promise<ModelInfo[]> {
  // Default is always preserved per the docs. Synthesize one if the SDK
  // didn't surface it so downstream code (e.g. `getAvailableModels` picking
  // `models[0]` as a fallback) still has something to work with.
  const defaultModel = sdkModels.find((m) => m.value === "default") ?? {
    value: "default",
    displayName: "Default",
    description: "",
  };
  const result: ModelInfo[] = [defaultModel];
  const seen = new Set<string>([defaultModel.value]);

  const sdkModelsWithoutDefault = sdkModels.filter((m) => m.value !== "default");

  // Bedrock/Vertex deployments enforce short aliases (e.g. "claude-opus-4-6")
  // in availableModels but require provider-specific IDs at the API. We still
  // resolve `sdkMatch` against the alias (`trimmed`) — that's what the
  // matching heuristics above are built for, and override targets (ARNs,
  // opaque provider IDs) often won't textually resemble anything in
  // `sdkModelsWithoutDefault`. Only the entry's surfaced `value` becomes the
  // override target, so it's what `setModel` ends up passing to the API.
  const entries = allowlist.flatMap((entry) => {
    const trimmed = entry.trim();
    if (!trimmed) return [];
    const effective = settingsModelOverrides?.[trimmed] ?? trimmed;
    const sdkMatch = resolveModelPreference(sdkModelsWithoutDefault, trimmed);
    const ids = [trimmed, effective, ...(sdkMatch?.resolvedModel ? [sdkMatch.resolvedModel] : [])];
    return [{ trimmed, effective, sdkMatch, ids }];
  });
  const denied = await deniedModelIds(
    entries.flatMap(({ ids }) => ids),
    deniedModels,
  );
  for (const { trimmed, effective, sdkMatch, ids } of entries) {
    if (seen.has(trimmed) || seen.has(effective)) continue;
    if (ids.some((id) => denied.has(id))) continue;
    if (sdkMatch) {
      result.push({ ...sdkMatch, value: effective });
    } else {
      result.push({ value: effective, displayName: trimmed, description: "" });
    }
    seen.add(effective);
  }

  // The custom model option (ANTHROPIC_CUSTOM_MODEL_OPTION) is exempt from the
  // allowlist, the same way Default is. Per the model-config docs it adds an
  // entry "without replacing the built-in aliases" and "appears at the bottom of
  // the /model picker", so we append it last and skip the allowlist filter; this
  // keeps a slim alias allowlist from hiding the custom model row.
  // https://code.claude.com/docs/en/model-config#add-a-custom-model-option
  const customModelOption = process.env.ANTHROPIC_CUSTOM_MODEL_OPTION?.trim();
  if (customModelOption && !seen.has(customModelOption)) {
    const customModel = sdkModels.find((m) => m.value === customModelOption);
    if (customModel) {
      result.push(customModel);
      seen.add(customModel.value);
    }
  }

  return result;
}

/**
 * Keep the SDK models the `providers/set` gateway listed (`listGatewayModels`,
 * `listBedrockModels`). A row matches when its `resolvedModel` (or
 * its `value` when the SDK gives none) names a listed model in any spelling:
 * `claude-sonnet-5[1m]` matches a listed `claude-sonnet-5-20260101`, and
 * `eu.anthropic.claude-sonnet-5` matches a listed `eu.anthropic.claude-sonnet-5-v1:0`.
 *
 * With a Bedrock `regionPrefix`, a row resolved to another cross-region prefix
 * (`us.anthropic.claude-sonnet-5` under `eu`) is dropped even when the same
 * model is listed under `eu`: the CLI would call it in the other region.
 *
 * A row the SDK gives no `resolvedModel` names its model only by an alias, so
 * it is checked as far as the alias allows: `default` is kept, and a family
 * alias such as `opus` is kept when the gateway lists a model of that family.
 *
 * When no row matches by its model (a `default` row kept only for lacking a
 * `resolvedModel` does not count), the gateway serves none of the SDK's
 * models. If every row has a nonempty `resolvedModel`, session setup fails
 * with an error to choose a different provider. An empty catalog or any row
 * without a resolved model leaves no model config option instead.
 */
export function narrowToGatewayModels(
  models: ModelInfo[],
  listedModelIds: readonly string[],
  regionPrefix?: string,
): ModelInfo[] {
  const listed = new Set(listedModelIds.map(normalizeModelId).filter(Boolean));
  const narrowed = models.filter((model) => {
    const modelId = model.resolvedModel ?? model.value;
    const prefix = bedrockRegionPrefix(modelId);
    if (regionPrefix !== undefined && prefix !== undefined && prefix !== regionPrefix) {
      return false;
    }
    const id = normalizeModelId(modelId);
    if (listed.has(id)) return true;
    if (model.resolvedModel !== undefined) return false;
    if (model.value === "default") return true;
    return MODEL_FAMILY_ALIASES.has(id) && [...listed].some((entry) => entry.includes(`-${id}`));
  });
  if (narrowed.some((model) => listed.has(normalizeModelId(model.resolvedModel ?? model.value)))) {
    return narrowed;
  }
  return noCompatibleModels(models);
}

/**
 * The result when the provider serves none of `models`: session setup fails
 * when every row has a nonempty `resolvedModel`, else no row is offered.
 */
export function noCompatibleModels(models: ModelInfo[]): ModelInfo[] {
  if (models.length > 0 && models.every((model) => model.resolvedModel?.trim())) {
    throw RequestError.internalError(
      { providerId: PROVIDER_ID },
      "The selected provider offers no compatible Claude models. Choose a different provider and try again.",
    );
  }
  return [];
}

/**
 * The capabilities of the session's current model, and the model infos that
 * every later lookup reads.
 *
 * A resumed session can be running a model outside the `availableModels`
 * allowlist (currentModelId is then the verbatim live id, see
 * `matchResumedModel`); its capabilities are still known to the SDK's
 * unfiltered list, so they are resolved from that before the model is treated
 * as unknown — otherwise auto mode would be spuriously clamped and the
 * Fast-mode/Effort options hidden for a model that supports them.
 *
 * The fallback-resolved capabilities are registered under the verbatim live
 * id, so every modelInfos consumer (the effort option, later rebuilds) agrees
 * with that gating. `buildModelConfigOption` lists this model as its own
 * entry while it is current and drops it once the user switches to a listed
 * model; it is never added to `availableModels`. The spread keeps every
 * capability flag (current and future); the identity fields are overridden
 * because the fuzzy-matched sibling's resolvedModel/displayName/description
 * can describe a different context lane and would poison later resolvedModel
 * matching (a model switch that the adapter did not make) and the lookup of
 * the learned context window (`immediateContextWindow`) if they traveled under
 * this id. `allowlistedModelInfo` is the allowlisted entry alone, the only one
 * whose `resolvedModel` that lookup may use.
 */
export function withCurrentModelInfo(
  allowedModels: ModelInfo[],
  sdkModels: ModelInfo[],
  currentModelId: string,
): {
  allowlistedModelInfo: ModelInfo | undefined;
  currentModelInfo: ModelInfo | undefined;
  modelInfos: ModelInfo[];
} {
  const allowlistedModelInfo = allowedModels.find((m) => m.value === currentModelId);
  const fallbackModelInfo = allowlistedModelInfo
    ? undefined
    : (resolveModelPreference(sdkModels, currentModelId) ?? undefined);
  return {
    allowlistedModelInfo,
    currentModelInfo: allowlistedModelInfo ?? fallbackModelInfo,
    modelInfos: fallbackModelInfo
      ? [
          ...allowedModels,
          {
            ...fallbackModelInfo,
            value: currentModelId,
            displayName: currentModelId,
            description: "",
            resolvedModel: undefined,
          },
        ]
      : allowedModels,
  };
}

/** Whether a rejected `setModel` was vetoed by a user-configured
 *  PreModelSwitch hook. The CLI's rejection message is the stable,
 *  distinguishable marker ("Model switch blocked by a PreModelSwitch hook:
 *  <reason>"); a format change makes this stop matching and the failure
 *  falls back to the ordinary fail-loud path, no worse than before. */
function isPreModelSwitchHookBlock(error: unknown): boolean {
  return error instanceof Error && error.message.includes("blocked by a PreModelSwitch hook");
}

export async function getAvailableModels(
  query: Query,
  models: ModelInfo[],
  sdkModels: ModelInfo[],
  settingsManager: ModelSettingsSource,
  logger: ModelLogger,
  isResumedSession: boolean,
  sessionId: string,
  resumedModelHint?: string,
  narrowedByGateway = false,
  /** Claude Code's `get_settings` answer for this query, read after `initialize`. */
  cliSettings?: QuerySettings,
  /** The model passed to the SDK when this query was created. */
  startupModel?: string,
): Promise<SessionModelState> {
  const appliedModel =
    typeof cliSettings?.applied?.model === "string" && cliSettings.applied.model.trim()
      ? cliSettings.applied.model
      : undefined;
  // A fresh query already receives the explicit model at launch. When the
  // CLI reports its running model, use that value, including policy overrides.
  const launchedModel =
    !isResumedSession && typeof startupModel === "string" && startupModel.trim()
      ? (appliedModel ?? startupModel)
      : undefined;
  // A gateway that lists none of the SDK's models leaves none to offer.
  if (models.length === 0) {
    return {
      availableModels: [],
      currentModelId:
        launchedModel ??
        ((isResumedSession && resumedModelHint) || sdkModels[0]?.value || "default"),
    };
  }

  const launchRow =
    launchedModel === undefined ? null : resolveModelPreference(models, launchedModel);
  const launchId = launchedModel === undefined ? undefined : canonicalizeModelId(launchedModel);
  const matchesLaunchRow =
    launchRow !== null &&
    (canonicalizeModelId(launchRow.value) === launchId ||
      (launchRow.resolvedModel !== undefined &&
        canonicalizeModelId(launchRow.resolvedModel) === launchId));
  const startupOutsideGateway =
    narrowedByGateway &&
    launchedModel !== undefined &&
    (launchRow === null ||
      (!matchesLaunchRow &&
        launchRow.resolvedModel !== undefined &&
        normalizeModelId(launchRow.resolvedModel) !== normalizeModelId(launchedModel)));
  if (launchedModel !== undefined && !startupOutsideGateway) {
    // A loose match may name another context window or snapshot of the model.
    return {
      availableModels: modelRows(models),
      currentModelId: matchesLaunchRow ? launchRow.value : launchedModel,
    };
  }

  // The `model` setting as the running CLI resolved it also includes tiers
  // that `settingsManager` does not read, such as the query's settings option.
  const settings = cliSettings?.effective ?? settingsManager.getSettings();
  let currentModel = models[0];
  let resolvedFromInput: string | undefined;
  // Model priority (highest to lowest):
  // 1. ANTHROPIC_MODEL environment variable (settings `env` block wins over launch env)
  // 2. settings.model (user configuration)
  // 3. the resumed session's live model (resumed sessions only)
  // 4. models[0] (default first model)
  const rawEnvModel = settings.env?.ANTHROPIC_MODEL ?? process.env.ANTHROPIC_MODEL;
  const envModel = typeof rawEnvModel === "string" && rawEnvModel.trim() ? rawEnvModel : undefined;
  if (envModel) {
    const match = resolveModelPreference(models, envModel);
    if (match) {
      currentModel = match;
      resolvedFromInput = envModel;
    }
  } else if (typeof settings.model === "string") {
    const match = resolveSettingsModel(models, settings.model, logger);
    if (match) {
      currentModel = match;
      resolvedFromInput = settings.model;
    }
  }

  // A resumed session restores the model from its last real assistant
  // transcript record. Use that same local record instead of getContextUsage:
  // the latter is a control request to the live CLI process and can add tens
  // of seconds to session/load before its first turn. No `setModel` here: the
  // SDK is already running this model, and pushing a picker alias back (e.g.
  // "opus[1m]") could change the live model rather than describe it.
  if (resolvedFromInput === undefined && isResumedSession) {
    currentModel = resumedModelHint ? matchResumedModel(models, resumedModelHint) : currentModel;
  }

  // A fresh session can run a model that effective settings do not show
  // (e.g. the query's `model` option). Report the listed row the CLI runs;
  // keep `default` when it resolves to that applied model. No `setModel`:
  // the CLI already runs it.
  if (
    resolvedFromInput === undefined &&
    !isResumedSession &&
    appliedModel !== undefined &&
    currentModel.value === "default"
  ) {
    const applied = canonicalizeModelId(appliedModel);
    const runsApplied = (model: ModelInfo) =>
      canonicalizeModelId(model.resolvedModel ?? model.value) === applied;
    if (!runsApplied(currentModel)) currentModel = models.find(runsApplied) ?? currentModel;
  }

  // Skip the setModel round-trip when we can prove the SDK has already landed
  // on the same model. Three cases qualify:
  //  (a) No override applied — currentModel is the SDK's own default, the row
  //      that `applied.model` names (fresh sessions), or, on resume, the live
  //      model read back from the SDK above; nothing to sync.
  //  (b) The resolver returned the user's input verbatim AND that value exists
  //      in the SDK's original model list — meaning no fuzzy match or
  //      allowlist rewrite was involved, and the SDK (which reads the same
  //      ANTHROPIC_MODEL / settings.json) will have arrived at the same entry.
  //      This only holds for fresh sessions: a resumed session lands on the
  //      transcript's model regardless of env/settings, so the override must
  //      be re-asserted to keep the reported model truthful.
  //  (c) The CLI reports that it runs the model that `currentModel` resolves
  //      to (`cliRunsSelectedModel` below), on a fresh or a resumed session.
  // Anything else (fuzzy match, allowlist-synthesized value, alias) gets a
  // setModel call so we don't drift from the user's intended pin.
  // Case (a) does not hold when `narrowToGatewayModels` left the SDK on a
  // model the gateway does not list: an explicit startup model, the dropped
  // `default` row of a fresh or transcript-less session, or a resumed model.
  // Such a session switches to models[0].
  const sdkSawSameValue = sdkModels.some((m) => m.value === currentModel.value);
  const sdkDefault = sdkModels.find((m) => m.value === "default");
  const sdkDefaultDropped = sdkDefault !== undefined && !models.some((m) => m.value === "default");
  let switchToListed = startupOutsideGateway;
  if (resolvedFromInput === undefined) {
    if (!isResumedSession || !resumedModelHint) {
      switchToListed ||= sdkDefaultDropped;
    } else if (
      narrowedByGateway &&
      (!models.some((m) => m.value === currentModel.value) ||
        // A loose match can map the transcript's model onto a listed row of
        // another version, which the CLI does not resume on.
        (currentModel.resolvedModel !== undefined &&
          normalizeModelId(currentModel.resolvedModel) !== normalizeModelId(resumedModelHint)))
    ) {
      currentModel = models[0];
      switchToListed = true;
    }
  }
  // When the switch fails, the SDK stays on the model it ran before it.
  const modelBeforeSwitch = (): ModelInfo =>
    switchToListed && sdkDefault !== undefined ? sdkDefault : models[0];
  // `applied.model` is the model that the CLI runs: `claude-sonnet-5-5` for a
  // `claude-sonnet-5-5[1m]` pin (it drops the hint of a model whose only
  // window is 1M), `claude-sonnet-4-6[1m]` for the 1M lane of a model that
  // also has a 200k one. The ids are compared with their hints, so a session
  // on the 200k lane still gets a `[1m]` row set. On a resumed session the
  // CLI has restored the transcript's model before it answers `get_settings`
  // (seen on 2.1.333); nothing here enforces that order.
  const cliRunsSelectedModel =
    appliedModel !== undefined &&
    sdkSawSameValue &&
    canonicalizeModelId(currentModel.resolvedModel ?? currentModel.value) ===
      canonicalizeModelId(appliedModel);
  const skipSetModel =
    cliRunsSelectedModel ||
    (!switchToListed &&
      (resolvedFromInput === undefined ||
        (!isResumedSession && currentModel.value === resolvedFromInput && sdkSawSameValue)));
  if (!skipSetModel) {
    const setModelStartedAt = performance.now();
    try {
      await query.setModel(currentModel.value);
      logger.log(
        `[session/models] sessionId=${sessionId} phase=set-model durationMs=${Math.round(performance.now() - setModelStartedAt)} model=${currentModel.value} outcome=success`,
      );
    } catch (error) {
      logger.log(
        `[session/models] sessionId=${sessionId} phase=set-model durationMs=${Math.round(performance.now() - setModelStartedAt)} model=${currentModel.value} outcome=error`,
      );
      // On a fresh session the pin is a defining option — fail loudly. A
      // resumed session already runs fine on the transcript's model, so
      // failing the whole session/load over the re-assert would be worse
      // than loading with the pin unapplied (mirrors the setPermissionMode
      // containment in createSession). The SDK then stayed on the
      // transcript's model, so read that back rather than reporting the
      // pin the session isn't running.
      //
      // One fresh-session failure is advisory, not defining: a
      // user-configured PreModelSwitch hook can veto the pin (CLI 2.1.251+;
      // 'deny', or 'ask' — which headless sessions refuse), and the SDK
      // rejects setModel with "Model switch blocked by a PreModelSwitch
      // hook: …". Terminal Claude Code never lets a hook veto its startup
      // model (the spawn model isn't a switch), so failing session/new here
      // would make the same hook config fatal only over ACP. The session
      // stays on the SDK's own default — report that. We can't read the
      // live model back on this path: getContextUsage isn't serviced on a
      // fresh session until the first prompt turn (issues #886/#880).
      if (!isResumedSession) {
        // A switch onto a listed model is advisory too: the session stays on
        // the model the SDK runs and reports it.
        if (!switchToListed && !isPreModelSwitchHookBlock(error)) throw error;
        if (startupOutsideGateway) {
          logger.error(`Model switch to "${currentModel.value}" failed:`, error);
          return { availableModels: modelRows(models), currentModelId: launchedModel };
        }
        logger.error(
          `Model switch to "${currentModel.value}" failed or was vetoed by a PreModelSwitch hook; staying on the default model:`,
          error,
        );
        currentModel = modelBeforeSwitch();
      } else {
        logger.error(`Failed to re-assert model "${currentModel.value}" on resume:`, error);
        currentModel = resumedModelHint
          ? matchResumedModel(models, resumedModelHint)
          : modelBeforeSwitch();
      }
    }
  }

  return { availableModels: modelRows(models), currentModelId: currentModel.value };
}

/** The rows of the `model` option for `models`, each with a name that no other row has. */
export function modelRows(models: ModelInfo[]): SessionModelState["availableModels"] {
  const displayNames = models.map(versionedModelDisplayName);
  const displayNameCounts = new Map<string, number>();
  for (const name of displayNames) {
    displayNameCounts.set(name, (displayNameCounts.get(name) ?? 0) + 1);
  }
  const names = models.map((model, index) =>
    displayNameCounts.get(displayNames[index]) === 1 ? displayNames[index] : model.displayName,
  );
  const nameCounts = new Map<string, number>();
  for (const name of names) {
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  return models.map((model, index) => ({
    modelId: model.value,
    // Allowlisted aliases can inherit the same SDK label. Keep every ID
    // selectable, but distinguish the rows for clients that show only names.
    name: nameCounts.get(names[index]) === 1 ? names[index] : `${names[index]} (${model.value})`,
    description: model.description,
  }));
}

/** The parts of `SettingsManager` that pick the models of a session. */
export type ModelSelectionSettings = Pick<
  SettingsManager,
  "getModelSelectionSettings" | "getManagedDeniedModels"
>;

/**
 * Whether the settings files or `configured` have an `availableModels`
 * allowlist: the listed ids of a model list then join it (`routedSettings`).
 */
export function hasAllowlist(
  settings: Pick<SettingsManager, "getModelSelectionSettings">,
  configured: Settings | undefined,
): boolean {
  return settings.getModelSelectionSettings(configured).availableModels !== undefined;
}

/**
 * The rows of a session: `sdkModels`, with the row of `resumedModel`, the
 * model of a resumed session, under its family alias
 * ({@link aliasResumedModelRow}), narrowed by the `availableModels`
 * allowlist of `querySettings`, the settings that the query got, and then by
 * the route (`narrow`, which is `routedModels`). With an allowlist, `narrow`
 * also gets the rows before it, else `undefined`: a model list finds the
 * targets of its entries there (`resolveModelList`). The allowlist rebuilds the
 * rows from the user's exact spellings and `modelOverrides` targets, and drops
 * the managed `deniedModels`. Session setup on v1 and v2 and the refresh of a
 * running session's model list all pick their rows here. The result has the
 * rows as `models`, and the SDK rows with the alias as `sdkModels`.
 */
export async function sessionModelRows(
  sdkModels: ModelInfo[],
  settings: ModelSelectionSettings,
  querySettings: Settings | undefined,
  narrow: (models: ModelInfo[], beforeAllowlist: ModelInfo[] | undefined) => ModelInfo[],
  resumedModel?: string,
): Promise<{ models: ModelInfo[]; sdkModels: ModelInfo[] }> {
  const listed = aliasResumedModelRow(sdkModels, resumedModel);
  const { availableModels, modelOverrides } = settings.getModelSelectionSettings(querySettings);
  if (!Array.isArray(availableModels))
    return { models: narrow(listed, undefined), sdkModels: listed };
  const allowed = await applyAvailableModelsAllowlist(
    listed,
    availableModels,
    modelOverrides,
    settings.getManagedDeniedModels(),
  );
  return { models: narrow(allowed, listed), sdkModels: listed };
}

/** The display name of the model id `model` in `modelInfos`, if it is there. */
export function modelDisplayName(modelInfos: ModelInfo[], model: string): string | undefined {
  let byModel = displayNameCache.get(modelInfos);
  if (!byModel) displayNameCache.set(modelInfos, (byModel = new Map()));
  if (!byModel.has(model)) {
    const info = modelInfos.find((info) => info.value === model || info.resolvedModel === model);
    byModel.set(model, info?.displayName);
  }
  return byModel.get(model);
}

/** {@link modelDisplayName} per model list, which a session replaces and never edits. */
const displayNameCache = new WeakMap<ModelInfo[], Map<string, string | undefined>>();

/** The flat entries of a session's `model` select option. */
function modelOptionEntries(option: SessionConfigOption): Array<{ value: string; name: string }> {
  if (option.type !== "select") return [];
  return option.options.flatMap((entry) =>
    "value" in entry ? [{ value: entry.value, name: entry.name }] : entry.options,
  );
}

/**
 * The entry of the `model` option among `configOptions` for `model`, a model
 * id that a response reported, so that a client can compare it with the
 * session's own model. Best first:
 *
 * 1. the current entry, when it runs that model up to a context hint: a
 *    session on `opus[1m]` or `default` that answers as `claude-opus-4-6`;
 * 2. the entry whose value or resolved model is that id;
 * 3. an entry that runs that model up to a context hint.
 *
 * Among several entries for one model, a concrete entry comes before
 * `default`, as in {@link resolveModelPreference}. Undefined when no entry
 * matches. A model's resolved id comes from `modelInfos`
 * (`ModelInfo.resolvedModel`), the wire id that a response reports, as for
 * {@link matchResumedModel}. It is compared as it is: a dated id such as
 * `claude-haiku-4-5-20251001` matches only the same dated id.
 */
export function modelEntryFor(
  configOptions: readonly SessionConfigOption[],
  modelInfos: ModelInfo[],
  model: string,
): { value: string; name: string } | undefined {
  // Each response of a subagent reports its model, so the result is kept per
  // list. A session replaces its lists on a change and never edits them.
  let byInfos = modelEntryCache.get(configOptions);
  if (!byInfos) modelEntryCache.set(configOptions, (byInfos = new WeakMap()));
  let byModel = byInfos.get(modelInfos);
  if (!byModel) byInfos.set(modelInfos, (byModel = new Map()));
  if (byModel.has(model)) return byModel.get(model);
  const entry = findModelEntry(configOptions, modelInfos, model);
  byModel.set(model, entry);
  return entry;
}

const modelEntryCache = new WeakMap<
  readonly SessionConfigOption[],
  WeakMap<ModelInfo[], Map<string, { value: string; name: string } | undefined>>
>();

function findModelEntry(
  configOptions: readonly SessionConfigOption[],
  modelInfos: ModelInfo[],
  model: string,
): { value: string; name: string } | undefined {
  const option = configOptions.find((candidate) => candidate.id === MODEL_CONFIG_ID);
  if (option?.type !== "select") return undefined;
  // Concrete entries first; `sort` keeps the list order otherwise.
  const entries = modelOptionEntries(option).sort(
    (left, right) => Number(left.value === "default") - Number(right.value === "default"),
  );
  const observed = canonicalizeModelId(model);
  const resolved = (value: string) =>
    canonicalizeModelId(modelInfos.find((info) => info.value === value)?.resolvedModel ?? value);
  const sameModel = (value: string) =>
    stripContextHints(resolved(value)) === stripContextHints(observed);
  const current = entries.find((entry) => entry.value === option.currentValue);
  if (current && sameModel(current.value)) return current;
  return (
    entries.find((entry) => entry.value === model || resolved(entry.value) === observed) ??
    entries.find((entry) => sameModel(entry.value))
  );
}
