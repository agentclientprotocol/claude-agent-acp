/**
 * The models that Claude Code knows, as Claude Code itself tells them at run
 * time. The adapter has no list of its own.
 *
 * A probe starts Claude Code with a prompt that never yields, reads the model
 * rows of its `initialize` answer, and closes it at once. A probe without
 * candidates gives the built-in rows, such as `opus` with the `resolvedModel`
 * `claude-opus-5-5`. The `modelPicker` settings of a probe give each other
 * candidate a picker row after them, with the description
 * `Custom model (<id>)` and the candidate as its `resolvedModel`. Claude Code
 * gives the row of a model that it knows the name of its catalog, such as
 * "Opus 4.8", an unknown model (`claude-opus-99`, `default`) its own ID as
 * the name, and a retired model (`claude-3-5-haiku`) or `sonnet[1m]` no row.
 * It gives no row to a picker row of a name that a built-in row already has,
 * its `value` (`opus`) or its `resolvedModel` (`claude-opus-5-5`).
 *
 * AIR asks for the known models with {@link PROVIDER_MODELS_METHOD}.
 */
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import {
  query as sdkQuery,
  type ModelInfo,
  type Options,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { claudeCliPath, cliDelivery, cliProbeOptions } from "./claude-cli.js";
import type { Logger } from "./logger.js";
import { versionedModelDisplayName } from "./session-model.js";
import { STARTUP_FAILURE_RESULTS_ENV, startupFailureError } from "./startup-failure.js";
import { withTokenFileDescriptors } from "./token-file-descriptors.js";

/**
 * The sessionless extension request of AIR for the models that the agent
 * knows.
 */
export const PROVIDER_MODELS_METHOD = "_providers/models";

/**
 * The agent serves {@link PROVIDER_MODELS_METHOD}. Advertised to an AIR
 * client; the client does not declare it.
 */
export const AIR_KNOWN_MODELS_CAPABILITY = "knownModels";

/** How long a probe waits for the `initialize` answer of Claude Code. */
const PROBE_TIMEOUT_MS = 30_000;

/** The SDK `query` function, or a test double of it. */
export type QueryFunction = typeof sdkQuery;

/** A model and its Claude Code name. */
export type KnownModel = { id: string; name: string };

/**
 * A candidate that Claude Code knows. `knownId` is the `id` of the entry of
 * `knownModels` that is the same model in Claude Code (see
 * {@link probeKnownModels}).
 */
export type KnownCandidate = { id: string; knownId: string };

/** The params of {@link PROVIDER_MODELS_METHOD}. */
export type ProviderModelsRequest = { candidateModels?: string[] };

/** The answer of {@link PROVIDER_MODELS_METHOD}. */
export type ProviderModelsResponse = Pick<KnownModels, "knownModels" | "knownCandidates">;

/** What a probe needs beyond the models to test. */
export type ProbeOptions = {
  /** The SDK `query` by default. */
  query?: QueryFunction;
};

/** The result of {@link probeKnownModels}. */
export type KnownModels = {
  /**
   * The models of Claude Code, each once. First the built-in models (see
   * {@link builtInModels}), then each other model that a candidate names,
   * under the first candidate that names it.
   */
  knownModels: KnownModel[];
  /** Each candidate that Claude Code knows, once, in the order of the request. */
  knownCandidates: KnownCandidate[];
  /**
   * The probe row of each probed ID that has one: the row that Claude Code
   * gives the ID as a picker row of its own, with the settings of its model.
   * A built-in ID has none.
   */
  rows: ReadonlyMap<string, ModelInfo>;
};

/**
 * Validates the params of {@link PROVIDER_MODELS_METHOD}. The params must be
 * a JSON object. `candidateModels` is optional, and it must be an array of
 * strings. The request ignores all other fields.
 */
export function parseProviderModelsRequest(params: unknown): ProviderModelsRequest {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw RequestError.invalidParams(
      undefined,
      `${PROVIDER_MODELS_METHOD} params must be an object`,
    );
  }
  const candidates = (params as Record<string, unknown>).candidateModels;
  if (candidates === undefined) return {};
  if (!Array.isArray(candidates) || !candidates.every((model) => typeof model === "string")) {
    throw RequestError.invalidParams(
      undefined,
      `${PROVIDER_MODELS_METHOD} candidateModels must be an array of strings`,
    );
  }
  return { candidateModels: candidates };
}

/**
 * The answer of {@link PROVIDER_MODELS_METHOD}. The request needs no session
 * and no provider, and it changes neither. A Claude Code that does not start
 * gives the error of `startupFailureError`, as a session start does: the
 * reason of a Claude Code that refuses to start, or the error of an outdated
 * CLI that `CLAUDE_CODE_EXECUTABLE` names. Every other failure gives an
 * internal error with a generic message.
 */
export async function providerModels(
  request: ProviderModelsRequest,
  logger: Logger,
  options: ProbeOptions = {},
): Promise<ProviderModelsResponse> {
  try {
    const { knownModels, knownCandidates } = await probeKnownModels(
      request.candidateModels ?? [],
      options,
    );
    return { knownModels, knownCandidates };
  } catch (error) {
    logger.error(`[${PROVIDER_MODELS_METHOD}] The probe of Claude Code failed:`, error);
    throw (
      startupFailureError(error) ??
      RequestError.internalError(undefined, "The probe of Claude Code failed")
    );
  }
}

/**
 * The answers of the probes: the built-in models (see {@link BuiltIns}), and
 * the probe row of each probed ID, or undefined when Claude Code
 * gave the ID no row. The answers stay until {@link forgetKnownModels}, so a
 * later call probes only the IDs that no earlier call probed. A failed probe
 * does not stay, so the next call tries again.
 */
type ProbeCache = {
  builtIns: Promise<BuiltIns>;
  rows: Map<string, Promise<ModelInfo | undefined>>;
};

let probeCache: ProbeCache | undefined;

/**
 * Drops the answers of all probes. The built-in rows of Claude Code can
 * depend on the account, so a login, a logout, or another identity in
 * `auth/status` calls it (`AuthStatusReporter`).
 */
export function forgetKnownModels(): void {
  probeCache = undefined;
}

/**
 * Asks Claude Code which of `candidates` it knows, and which models it has
 * itself (see {@link KnownModels}).
 *
 * The first call runs a probe without candidates for the built-in models
 * (see {@link builtInModels}). Each call then probes the candidates that no
 * earlier call probed (see {@link probeCache}), and runs no probe when all
 * are known. A candidate takes one of two cases:
 * - A name that a built-in row has (`opus`, `claude-opus-5-5`):
 *   its built-in model, with no probe.
 * - Any other ID: Claude Code knows it when its picker row has a name that is
 *   not the ID. A known model of the same name is the same model: Claude Code
 *   names `anthropic/claude-opus-5.5` and `claude-opus-5-5` both "Opus 5.5".
 *   Else the candidate becomes a known model itself.
 */
export async function probeKnownModels(
  candidates: readonly string[],
  options: ProbeOptions = {},
): Promise<KnownModels> {
  const query = options.query ?? sdkQuery;
  const cache = probeCacheOf(query);
  const builtIns = await cache.builtIns;
  const uniqueCandidates = [...new Set(candidates)];

  // Read the picker rows of the candidates that no built-in row names.
  const probedIds = uniqueCandidates.filter((id) => !builtIns.modelIdOf.has(id));
  const rowById = await cachedRows(query, cache, probedIds);

  // Start from the built-in models, and the first known model of each name.
  const knownModels = [...builtIns.models];
  const modelIdOfName = new Map<string, string>();
  for (const model of knownModels) {
    if (!modelIdOfName.has(model.name)) modelIdOfName.set(model.name, model.id);
  }

  // Map each candidate to a known model, or make it one.
  const knownCandidates: KnownCandidate[] = [];
  for (const id of uniqueCandidates) {
    let knownId = builtIns.modelIdOf.get(id);
    if (knownId === undefined) {
      const name = catalogName(rowById.get(id));
      // An unknown or retired model.
      if (name === undefined) continue;
      knownId = modelIdOfName.get(name);
      if (knownId === undefined) {
        knownId = id;
        modelIdOfName.set(name, id);
        knownModels.push({ id, name });
      }
    }
    knownCandidates.push({ id, knownId });
  }
  return { knownModels, knownCandidates, rows: rowById };
}

/**
 * The catalog name of a picker row, or undefined when Claude Code does not
 * know its model: it gave the model no row, or its own ID as the name.
 */
function catalogName(row: ModelInfo | undefined): string | undefined {
  return row !== undefined && row.displayName !== row.value ? row.displayName : undefined;
}

/**
 * The built-in models of Claude Code. `modelIdOf` gives the `id` of the
 * built-in model of each name that a built-in row has: its `value` and its
 * `resolvedModel`.
 */
type BuiltIns = { models: KnownModel[]; modelIdOf: Map<string, string> };

/**
 * The built-in models of the `rows` of a probe without candidates: the
 * `resolvedModel` of each row except `default`, once per ID, in the order of
 * the rows. A model takes the versioned name of its first row, the name that
 * the session `model` option gives a row unless two rows share it: "Opus 5.5"
 * for the row `opus`.
 */
function builtInModels(rows: readonly ModelInfo[]): BuiltIns {
  const models: KnownModel[] = [];
  const modelIdOf = new Map<string, string>();
  for (const row of rows) {
    // `default` follows the default model of the account and names no model.
    if (row.value === "default" || !row.resolvedModel) continue;
    if (!modelIdOf.has(row.resolvedModel)) {
      models.push({ id: row.resolvedModel, name: versionedModelDisplayName(row) });
      modelIdOf.set(row.resolvedModel, row.resolvedModel);
    }
    modelIdOf.set(row.value, row.resolvedModel);
  }
  return { models, modelIdOf };
}

function probeCacheOf(query: QueryFunction): ProbeCache {
  if (probeCache !== undefined) return probeCache;
  const builtIns = probeRows(query, undefined).then(builtInModels);
  const cache: ProbeCache = { builtIns, rows: new Map() };
  probeCache = cache;
  builtIns.catch(() => {
    if (probeCache === cache) probeCache = undefined;
  });
  return cache;
}

/**
 * The picker row of each of `ids` that has one. The IDs without a cached
 * answer go into one new probe. The row of an ID is the last row of the
 * probe whose value is the ID: a picker row comes after the built-in rows,
 * and the picker row of `default` after the built-in row `default`.
 */
async function cachedRows(
  query: QueryFunction,
  cache: ProbeCache,
  ids: readonly string[],
): Promise<Map<string, ModelInfo>> {
  const missing = ids.filter((id) => !cache.rows.has(id));
  if (missing.length > 0) {
    const probed = probeRows(query, missing);
    for (const id of missing) {
      const row = probed.then((rows) => rows.findLast((model) => model.value === id));
      cache.rows.set(id, row);
      row.catch(() => {
        if (cache.rows.get(id) === row) cache.rows.delete(id);
      });
    }
  }
  const rowById = new Map<string, ModelInfo>();
  for (const id of ids) {
    const row = await cache.rows.get(id);
    if (row !== undefined) rowById.set(id, row);
  }
  return rowById;
}

/** The picker settings of a probe of `ids`. */
function pickerSettings(ids: readonly string[]) {
  return { modelPicker: { options: ids.map((model) => ({ model })) } };
}

/**
 * The model rows of one start of Claude Code. With `ids`, its settings give
 * each ID a picker row next to the built-in rows. The query always closes,
 * also when the start fails.
 */
async function probeRows(
  query: QueryFunction,
  ids: readonly string[] | undefined,
): Promise<ModelInfo[]> {
  let release!: () => void;
  const closed = new Promise<void>((resolve) => (release = resolve));
  // Keeps the input of Claude Code open, and sends no prompt.
  // eslint-disable-next-line require-yield
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    await closed;
  }
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), PROBE_TIMEOUT_MS);
  let q: ReturnType<QueryFunction> | undefined;
  try {
    const probeOptions: Options = withTokenFileDescriptors({
      ...cliDelivery(undefined),
      settingSources: [],
      env: { ...process.env, ...STARTUP_FAILURE_RESULTS_ENV },
      pathToClaudeCodeExecutable: await claudeCliPath(),
      abortController,
      ...cliProbeOptions(ids !== undefined ? pickerSettings(ids) : undefined),
    });
    q = query({ prompt: prompt(), options: probeOptions });
    return (await q.initializationResult()).models;
  } finally {
    clearTimeout(timeout);
    release();
    q?.close();
  }
}
