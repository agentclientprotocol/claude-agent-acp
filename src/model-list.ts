/**
 * The model list of an AIR route: which listed models a session offers, in
 * which order, and as which model of Claude Code.
 *
 * AIR sends one model list for every agent, and the AIR LLM proxy renders it
 * into its `/v1/models` listing. The body and each entry carry `x_air`
 * version 1, and the response carries the `X-Air-Model-List-Revision` header
 * (see `listGatewayModels`). The model list applies when the body has a valid
 * `x_air`. Else the sessions offer the models of `narrowToGatewayModels`. A
 * model list without a valid entry offers no model. The revision of
 * `_meta.jetbrains.air.modelList` ({@link modelListRevision}) only starts a
 * new listing.
 *
 * The adapter decides which entries Claude Code can run. The target of an
 * entry is its `behavesAs` when Claude Code knows it, else the own match of
 * the listed id ({@link withKnownIds}). Each row sends the listed id and takes
 * the settings of the Claude Code row of its target. With `onlyCompatible`,
 * the session drops each entry without a target. With `onlyCompatible` and
 * without `keepOrder`, it also sorts the rows in the picker order of Claude
 * Code. An entry without a target gets the settings of an unknown model.
 */
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { airExtensionMeta } from "./air-extension.js";
import type { GatewayListing, ListedModel } from "./gateway-models.js";
import { type ProbeOptions, probeKnownModels } from "./known-models.js";
import type { Logger } from "./logger.js";
import { narrowToGatewayModels, noCompatibleModels } from "./session-model.js";

/**
 * The agent reads `x_air` of the listing, and lists again when `providers/set`
 * gives a new revision in `_meta.jetbrains.air.modelList`. Advertised to an
 * AIR client; the client does not declare it.
 */
export const AIR_MODEL_LIST_CAPABILITY = "modelList";

/** The `_meta.jetbrains.air` key of `providers/set`: `{revision: N}`. */
const AIR_MODEL_LIST_KEY = "modelList";

const X_AIR_VERSION = 1;

type ModelListLogger = Pick<Logger, "log" | "error" | "warn">;

/**
 * One entry of the model list: a listed model, its `display_name`, and the
 * fields of its `x_air`.
 */
export type ModelListEntry = {
  /** The listed id: the session sends it upstream. */
  id: string;
  /** The same for one entry on every route of the source. */
  key: string;
  /**
   * The "Behaves as" value of the user: the id of the model of Claude Code
   * whose settings the row takes. {@link withKnownIds} removes a value that
   * Claude Code does not know.
   */
  behavesAs?: string;
  /**
   * The own match of the listed id: the `knownId` that `probeKnownModels`
   * gives it. Absent when Claude Code does not know the listed id.
   */
  knownId?: string;
  /** The `display_name` of the listed model. */
  label?: string;
};

/** The model list of a listing: its entries in the listed order, maybe none. */
export type ModelList = {
  entries: ModelListEntry[];
  /** The session offers only the entries that have a target. */
  onlyCompatible: boolean;
  /** With `onlyCompatible`, the rows keep the listed order. */
  keepOrder: boolean;
  /**
   * The probe row of each target that is not a built-in model of Claude Code
   * (see {@link withKnownIds}). A session that has no row of such a target,
   * such as a running session after a refresh, takes its settings from here.
   */
  targetRows?: Record<string, ModelInfo>;
  /**
   * The probe of Claude Code failed: the entries have no own match, and each
   * `behavesAs` is as listed. The next `providers/set` probes again
   * (`listProviderModels`).
   */
  unprobed?: true;
};

/**
 * The revision of `_meta.jetbrains.air.modelList` of `providers/set`, or
 * undefined when the request has no such object with a non-negative integer
 * `revision`. A malformed value does not reject the request.
 */
export function modelListRevision(meta: unknown): number | undefined {
  const modelList = airExtensionMeta(meta)?.[AIR_MODEL_LIST_KEY];
  const revision = (modelList as { revision?: unknown } | null | undefined)?.revision;
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0
    ? revision
    : undefined;
}

/**
 * The model list of a listing. Undefined when the body has no valid `x_air`:
 * the listing then gives the result of a gateway without a model list. When
 * no model has a valid `x_air`, the model list has no entries, and the
 * sessions offer no model (`resolveModelList`).
 *
 * A valid `x_air` of the body is an object with `v: 1`. A valid `x_air` of a
 * model is an object with `v: 1` and a non-empty string `key`. A `behavesAs`
 * that is not a non-empty string counts as absent. A model without a valid
 * `x_air` is left out. The entries keep the listed order. When a `key` or an
 * `id` comes again, the first entry stays, and the adapter logs a warning: a
 * picker cannot offer one value twice. The `label` of an entry is the
 * `display_name` of its model. `onlyCompatible` and `keepOrder` of the body
 * are true only when their value is `true`.
 */
export function modelListOf(
  listing: GatewayListing,
  logger: ModelListLogger,
): ModelList | undefined {
  if (!isXAir(listing.xAir)) return undefined;
  const keys = new Set<string>();
  const ids = new Set<string>();
  const entries: ModelListEntry[] = [];
  for (const model of listing.models) {
    const entry = modelListEntry(model);
    if (entry === undefined) continue;
    if (keys.has(entry.key) || ids.has(entry.id)) {
      warn(
        logger,
        `[model list] The listing has the key "${entry.key}" or the id "${entry.id}" again; the adapter keeps the first entry`,
      );
      continue;
    }
    keys.add(entry.key);
    ids.add(entry.id);
    entries.push(entry);
  }
  return {
    entries,
    onlyCompatible: listing.xAir.onlyCompatible === true,
    keepOrder: listing.xAir.keepOrder === true,
  };
}

/**
 * Adds to each entry of `modelList` the own match of its listed id, gives
 * each `behavesAs` that Claude Code knows as the `id` of its known model, and
 * removes each `behavesAs` that Claude Code does not know. One call of
 * `probeKnownModels` with the listed ids and the `behavesAs` values gives
 * all. A `behavesAs` is known when it is the `id` of a known model or a known
 * candidate. So `opus` and `anthropic/claude-opus-5.5` both become
 * `claude-opus-5-5`, the `resolvedModel` of a row of Claude Code. The probe
 * keeps the answer of each id until the account changes, so a new listing
 * probes only the new ids.
 *
 * The `targetRows` of the result hold the probe row of each target that is
 * not a built-in model: Claude Code gives such a model a row only when a
 * picker row names it.
 *
 * When the probe fails, the adapter logs an error and returns `modelList`
 * with `unprobed`: each entry then has no own match. The next `providers/set`
 * probes again. A session that starts before it offers the unprobed list.
 */
export async function withKnownIds(
  modelList: ModelList,
  logger: ModelListLogger,
  probe: ProbeOptions = {},
): Promise<ModelList> {
  if (modelList.entries.length === 0) return modelList;
  const candidates = modelList.entries.flatMap((entry) =>
    entry.behavesAs !== undefined ? [entry.id, entry.behavesAs] : [entry.id],
  );
  let known;
  try {
    known = await probeKnownModels(candidates, probe);
  } catch (error) {
    logger.error(
      "[model list] The probe of Claude Code failed; the entries have no own match:",
      error,
    );
    return { ...modelList, unprobed: true };
  }
  const knownIds = new Map(
    known.knownCandidates.map((candidate) => [candidate.id, candidate.knownId]),
  );
  const knownModels = new Set(known.knownModels.map((model) => model.id));
  const targetRows: Record<string, ModelInfo> = {};
  const addTargetRow = (id: string | undefined) => {
    if (id === undefined) return;
    const row = known.rows.get(id);
    if (row !== undefined) targetRows[id] = row;
  };
  const entries = modelList.entries.map(({ behavesAs: listed, ...entry }) => {
    const knownId = knownIds.get(entry.id);
    const behavesAs =
      listed === undefined
        ? undefined
        : (knownIds.get(listed) ?? (knownModels.has(listed) ? listed : undefined));
    if (listed !== undefined && behavesAs === undefined) {
      warn(
        logger,
        `[model list] Claude Code does not know the behavesAs "${listed}" of the entry "${entry.id}"; the entry uses the own match "${knownId ?? "none"}"`,
      );
    }
    addTargetRow(behavesAs);
    addTargetRow(knownId);
    return {
      ...entry,
      ...(behavesAs !== undefined ? { behavesAs } : {}),
      ...(knownId !== undefined ? { knownId } : {}),
    };
  });
  return {
    onlyCompatible: modelList.onlyCompatible,
    keepOrder: modelList.keepOrder,
    entries,
    ...(Object.keys(targetRows).length > 0 ? { targetRows } : {}),
  };
}

/**
 * The id that the picker row of an entry gives as `behavesAs`: the
 * `behavesAs` of the entry, else its own match when that is another id.
 */
function targetOf(entry: ModelListEntry): string | undefined {
  return entry.behavesAs ?? (entry.knownId !== entry.id ? entry.knownId : undefined);
}

function isXAir(xAir: unknown): xAir is Record<string, unknown> {
  return (
    typeof xAir === "object" &&
    xAir !== null &&
    !Array.isArray(xAir) &&
    (xAir as Record<string, unknown>).v === X_AIR_VERSION
  );
}

function modelListEntry({ id, displayName, xAir }: ListedModel): ModelListEntry | undefined {
  if (!isXAir(xAir)) return undefined;
  const key = nonEmptyString(xAir.key);
  if (key === undefined) return undefined;
  const behavesAs = nonEmptyString(xAir.behavesAs);
  return {
    id,
    key,
    ...(behavesAs !== undefined ? { behavesAs } : {}),
    ...(displayName !== undefined ? { label: displayName } : {}),
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function warn(logger: ModelListLogger, message: string): void {
  (logger.warn ?? logger.error).call(logger, message);
}

/** The model settings of Claude Code for a model list (see {@link modelListSettings}). */
export type ModelListSettings = {
  /**
   * The listed ids that join an `availableModels` allowlist of the user or of
   * the project, but make no allowlist of their own (see `routedSettings`).
   * Not a key of the settings of Claude Code.
   */
  allowlistAdditions?: string[];
  modelPicker?: {
    options: { model: string; label?: string; behavesAs?: string }[];
  };
};

/**
 * The Claude Code settings that let a session run the models of `modelList`:
 * one picker row for each entry, in the listed order. A row has the `label`
 * of its entry. Its `behavesAs` is the `behavesAs` of the entry, else the own
 * match. So Claude Code handles the listed id as that model and still sends
 * the listed id. An own match that is the listed id gives no `behavesAs`.
 *
 * The picker keeps the built-in rows, and the settings have no
 * `availableModels`. So {@link resolveModelList} finds the Claude Code row of
 * a `behavesAs` among the rows of the session. An allowlist of the route would
 * remove the built-in rows that it does not name. The listed ids are the
 * `allowlistAdditions`: Claude Code refuses `setModel` of an id outside an
 * allowlist, and a new session then stays on its `default` row.
 *
 * These settings go into the launch of the session. A new model list of the
 * same route goes to a running session through `applyFlagSettings`
 * (`modelListFlagSettings` in `providers.ts`), and Claude Code takes the new
 * picker at once.
 */
export function modelListSettings(modelList: ModelList): ModelListSettings {
  // No entry: no picker row, and the session offers no model (`resolveModelList`).
  if (modelList.entries.length === 0) return {};
  return {
    allowlistAdditions: modelList.entries.map((entry) => entry.id),
    modelPicker: {
      options: modelList.entries.map((entry) => ({
        model: entry.id,
        ...(entry.label !== undefined ? { label: entry.label } : {}),
        ...(targetOf(entry) !== undefined ? { behavesAs: targetOf(entry) } : {}),
      })),
    },
  };
}

/**
 * The rows a session offers for `modelList`. A new session starts on the
 * first row: `getAvailableModels` switches it off the dropped `default` row.
 *
 * Each row has the listed id as its value and its `resolvedModel`. The session
 * sets the value as the model of Claude Code, so the session sends the listed
 * id upstream. The name of a row is the `label`, else the listed id. The
 * session offers no other row: the `default`, alias and `[1m]` rows of Claude
 * Code would send the model id of Claude Code.
 *
 * The target of an entry is the Claude Code row of exactly its `behavesAs`,
 * else of exactly its own match (`knownId`). That row is the first row other
 * than `default` of the rows of Claude Code whose `resolvedModel` is the id,
 * else whose value is the id, else the probe row of the id in `targetRows`.
 * With an `availableModels` allowlist, `beforeAllowlist` has the rows of
 * Claude Code before it, and `models` the rows after it (`sessionModelRows`):
 * an allowlist of `["opus"]` leaves no Sonnet row in `models`, and an entry
 * with the `behavesAs` of Sonnet still takes the settings of Sonnet. The
 * session then drops an entry whose listed id has no row in `models`: the
 * allowlist or the managed `deniedModels` keeps Claude Code from running it.
 * Without an allowlist, `beforeAllowlist` is `undefined`, the rows of Claude
 * Code are `models`, and no entry is dropped this way. The rows of a running session
 * come from its first `initialize` answer, so a model that is not built in
 * and that a later model list added has only its probe row. The row of the
 * entry takes the settings of its target, such as its effort levels, and its
 * description when the target is the listed id. When no row has the
 * `behavesAs`, the adapter logs a warning and uses the own match. An entry
 * without a target gets the settings of an unknown model: no capabilities and
 * an empty description.
 *
 * Without `onlyCompatible`, the rows keep the listed order, one for each
 * entry. With `onlyCompatible`, the session drops each entry without a
 * target. Without `keepOrder`, the rows then follow the picker order of
 * Claude Code: the place of the target among the rows of Claude Code, and
 * after them for a probe row. The sort is stable, so the rows of one target
 * keep the listed order. When no row is left, the result is that of
 * `noCompatibleModels`. A model list without entries gives no row, whatever
 * its flags: the session then offers no model and stays on the model that
 * Claude Code runs.
 */
export function resolveModelList(
  models: ModelInfo[],
  modelList: ModelList,
  logger: ModelListLogger,
  beforeAllowlist?: ModelInfo[],
): ModelInfo[] {
  if (modelList.entries.length === 0) return [];
  const targets = beforeAllowlist ?? models;
  const known = targets.filter((model) => model.value !== "default");
  const entries =
    beforeAllowlist === undefined
      ? modelList.entries
      : modelList.entries.filter((entry) => models.some((model) => model.value === entry.id));
  // A row of the session, else the probe row of a target that is not built
  // in: it sorts after the rows of Claude Code.
  const rowOf = (id: string | undefined): { base: ModelInfo; place: number } | undefined => {
    if (id === undefined) return undefined;
    const base =
      known.find((row) => row.resolvedModel === id) ?? known.find((row) => row.value === id);
    if (base !== undefined) return { base, place: known.indexOf(base) };
    const probed = modelList.targetRows?.[id];
    return probed !== undefined ? { base: probed, place: known.length } : undefined;
  };
  const rows = entries.map((entry) => {
    let target = rowOf(entry.behavesAs);
    if (entry.behavesAs !== undefined && target === undefined) {
      warn(
        logger,
        `[model list] Claude Code has no model "${entry.behavesAs}" for the behavesAs of the entry "${entry.id}"; the entry uses its own match`,
      );
    }
    target ??= rowOf(entry.knownId);
    const base = target?.base;
    const row: ModelInfo = {
      ...base,
      value: entry.id,
      resolvedModel: entry.id,
      displayName: entry.label ?? entry.id,
      description:
        base !== undefined && (base.value === entry.id || base.resolvedModel === entry.id)
          ? base.description
          : "",
    };
    return { row, place: target?.place ?? -1 };
  });
  if (!modelList.onlyCompatible) return rows.map(({ row }) => row);
  const compatible = rows.filter(({ place }) => place >= 0);
  if (!modelList.keepOrder) compatible.sort((a, b) => a.place - b.place);
  return compatible.length > 0 ? compatible.map(({ row }) => row) : noCompatibleModels(targets);
}

/** What {@link routedModels} reads of a provider configuration. */
export type ModelRoute = {
  listedModels?: readonly string[];
  bedrockRegionPrefix?: string;
  modelList?: ModelList;
};

/**
 * The models a session of `route` offers: those of its model list
 * ({@link resolveModelList}, which gets `beforeAllowlist`), else those its
 * gateway listed (`narrowToGatewayModels`), else all of `models`.
 */
export function routedModels(
  route: ModelRoute | null | undefined,
  models: ModelInfo[],
  logger: ModelListLogger,
  beforeAllowlist?: ModelInfo[],
) {
  if (route?.modelList) return resolveModelList(models, route.modelList, logger, beforeAllowlist);
  if (route?.listedModels) {
    return narrowToGatewayModels(models, route.listedModels, route.bedrockRegionPrefix);
  }
  return models;
}
