/**
 * The models that Claude Code knows, as Claude Code itself tells them at run
 * time. The adapter has no list of its own.
 *
 * A probe starts Claude Code with a prompt that never yields, reads the model
 * rows of its `initialize` answer, and closes it at once. The settings of the
 * probe give each model to test a picker row. Claude Code gives a row of a
 * model that it knows the display name of its catalog, such as "Opus 4.8".
 * It gives an unknown model its own ID as the display name, and a retired
 * model no row. So a model is known when its row exists and the display
 * name is not the ID.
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
import { claudeCliPath, cliDelivery } from "./claude-cli.js";
import type { Logger } from "./logger.js";
import { STARTUP_FAILURE_RESULTS_ENV, startupFailureError } from "./startup-failure.js";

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

/** A model and its Claude Code display name. */
export type KnownModel = { id: string; name: string };

/**
 * A candidate that Claude Code knows. `knownId` is the `id` of the entry of
 * `knownModels` that is the same model in Claude Code (see
 * {@link probeKnownModels}).
 */
export type KnownCandidate = KnownModel & { knownId: string };

/** The params of {@link PROVIDER_MODELS_METHOD}. */
export type ProviderModelsRequest = { candidateModels?: string[] };

/** The answer of {@link PROVIDER_MODELS_METHOD}. */
export type ProviderModelsResponse = Pick<KnownModels, "knownModels" | "knownCandidates">;

/** What a probe needs beyond the models to test. */
export type ProbeOptions = {
  /** The SDK `query` by default. */
  query?: QueryFunction;
  /** Added to the process env. Give no provider env here. */
  env?: Record<string, string | undefined>;
};

/** The result of {@link probeKnownModels}. */
export type KnownModels = {
  /**
   * The models of Claude Code. First the built-in models: the
   * `resolvedModel` of each built-in row except `default`, once per ID, in
   * the order of the built-in rows, with the catalog name of that model.
   * Then each known candidate that no earlier entry covers, in the order of
   * the request, with its own ID and its catalog name.
   */
  knownModels: KnownModel[];
  /**
   * Each candidate that Claude Code knows and that has a `knownId`, once, in
   * the order of the request, with its Claude Code display name.
   */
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
 * The answers of the probes of each `query` function and `env`: the built-in
 * models, and the probe row of each probed ID, or undefined when Claude Code
 * gave the ID no row. The answers stay until {@link forgetKnownModels}, so a
 * later call probes only the IDs that no earlier call probed. A failed probe
 * does not stay, so the next call tries again.
 */
type ProbeCache = {
  builtIns: Promise<KnownModel[]>;
  rows: Map<string, Promise<ModelInfo | undefined>>;
};

let probeCache = new WeakMap<QueryFunction, Map<string, ProbeCache>>();

/**
 * Drops the answers of all probes. The built-in rows of Claude Code can
 * depend on the account, so a login, a logout, or another identity in
 * `auth/status` calls it (`AuthStatusReporter`).
 */
export function forgetKnownModels(): void {
  probeCache = new WeakMap();
}

/**
 * Asks Claude Code which of `candidates` it knows, and which models it has
 * itself (see {@link KnownModels}).
 *
 * The first call runs a probe without candidates: its rows give the built-in
 * models (see {@link builtInModels}). Each call then probes those of the
 * candidates and the built-in IDs that no earlier call with the same `query`
 * probed (see {@link probeCache}), and runs no probe when all are known.
 * Claude Code gives a picker row of a built-in ID no row of its own, so a
 * candidate that is a built-in ID is known with the name of its built-in
 * model.
 *
 * The `knownId` of a known candidate is the first of:
 * 1. The `resolvedModel` of the probe row of the candidate, when it is the
 *    `id` of a known model. An alias such as `opus` resolves to
 *    `claude-opus-5-5`.
 * 2. The candidate itself, when it is the `id` of a known model.
 * 3. The `id` of the first known model whose `name` is the name of the
 *    candidate: Claude Code gives two spellings of one model one catalog
 *    name. `anthropic/claude-opus-5.5` and `claude-opus-5-5` both get
 *    "Opus 5.5".
 * 4. The candidate itself. The candidate then becomes a known model, after
 *    the built-in models and the earlier candidates of this kind.
 * So every `knownId` is an `id` of `knownModels`, and two spellings of one
 * model that is not built in share one known model.
 */
export async function probeKnownModels(
  candidates: readonly string[],
  options: ProbeOptions = {},
): Promise<KnownModels> {
  const query = options.query ?? sdkQuery;
  const cache = probeCacheOf(query, options);
  const builtIns = await cache.builtIns;
  const builtInIds = builtIns.map((model) => model.id);
  const ids = [...new Set([...candidates, ...builtInIds])];
  const rows = new Map<string, ModelInfo>();
  for (const [id, row] of await cachedRows(query, options, cache, ids)) {
    if (row !== undefined) rows.set(id, row);
  }
  const knownName = (id: string) => {
    const row = rows.get(id);
    return row !== undefined && row.displayName !== row.value ? row.displayName : undefined;
  };
  const knownModels = builtIns.map((model) => ({
    id: model.id,
    name: knownName(model.id) ?? model.name,
  }));
  const knownIds = new Set(builtInIds);
  const knownCandidates = [...new Set(candidates)].flatMap((id) => {
    // Claude Code gives a built-in ID no row of its own.
    const name = knownName(id) ?? knownModels.find((model) => model.id === id)?.name;
    if (name === undefined) return [];
    const knownId =
      [rows.get(id)?.resolvedModel, id].find(
        (model): model is string => model !== undefined && knownIds.has(model),
      ) ?? knownModels.find((model) => model.name === name)?.id;
    if (knownId !== undefined) return [{ id, name, knownId }];
    knownModels.push({ id, name });
    knownIds.add(id);
    return [{ id, name, knownId: id }];
  });
  return { knownModels, knownCandidates, rows };
}

/**
 * The built-in models of the `rows` of a probe without candidates: the
 * `resolvedModel` of each row except `default`, once per ID, in the order of
 * the rows. A built-in row has an alias name such as "Opus". The catalog name
 * such as "Opus 5.5" starts its `description`, before the first " · ". The
 * name is that text when it starts with the alias name, else the alias name.
 */
function builtInModels(rows: readonly ModelInfo[]): KnownModel[] {
  const models = new Map<string, string>();
  for (const row of rows) {
    if (row.value === "default" || !row.resolvedModel || models.has(row.resolvedModel)) continue;
    const catalogName = row.description?.split(" · ", 1)[0]?.trim();
    const name =
      catalogName && catalogName.startsWith(row.displayName) ? catalogName : row.displayName;
    models.set(row.resolvedModel, name);
  }
  return [...models].map(([id, name]) => ({ id, name }));
}

function probeCacheOf(query: QueryFunction, options: ProbeOptions): ProbeCache {
  let caches = probeCache.get(query);
  if (caches === undefined) {
    caches = new Map();
    probeCache.set(query, caches);
  }
  const envKey = JSON.stringify(options.env ?? {});
  let cache = caches.get(envKey);
  if (cache === undefined) {
    const builtIns = probeRows(query, options, undefined).then(builtInModels);
    const created: ProbeCache = { builtIns, rows: new Map() };
    const owner = caches;
    owner.set(envKey, created);
    builtIns.catch(() => {
      if (owner.get(envKey) === created) owner.delete(envKey);
    });
    cache = created;
  }
  return cache;
}

/**
 * The probe row of each of `ids`. The IDs without a cached answer go into one
 * new probe. The row of an ID is the last row of the probe whose value is the
 * ID: a candidate row comes after the built-in rows.
 */
async function cachedRows(
  query: QueryFunction,
  options: ProbeOptions,
  cache: ProbeCache,
  ids: readonly string[],
): Promise<[string, ModelInfo | undefined][]> {
  const missing = ids.filter((id) => !cache.rows.has(id));
  if (missing.length > 0) {
    const probed = probeRows(query, options, missing);
    for (const id of missing) {
      const row = probed.then((rows) => rows.findLast((model) => model.value === id));
      cache.rows.set(id, row);
      row.catch(() => {
        if (cache.rows.get(id) === row) cache.rows.delete(id);
      });
    }
  }
  return Promise.all(
    ids.map(async (id) => [id, await cache.rows.get(id)] as [string, ModelInfo | undefined]),
  );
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
  options: ProbeOptions,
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
    const probeOptions: Options = {
      ...cliDelivery(undefined),
      settingSources: [],
      persistSession: false,
      ...(ids !== undefined ? { settings: pickerSettings(ids) } : {}),
      env: { ...process.env, ...options.env, ...STARTUP_FAILURE_RESULTS_ENV },
      pathToClaudeCodeExecutable: await claudeCliPath(),
      abortController,
    };
    q = query({ prompt: prompt(), options: probeOptions });
    return (await q.initializationResult()).models;
  } finally {
    clearTimeout(timeout);
    release();
    q?.close();
  }
}
