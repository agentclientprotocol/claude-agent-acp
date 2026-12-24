/**
 * Client-managed LLM routing, shared by the v1 core and the v2 core:
 * the `main` provider of `providers/list`, `providers/set` and
 * `providers/disable`, and the legacy gateway logins (`authenticate` or
 * `auth/login` with `gateway` or `gateway-bedrock`). Each core holds its own
 * {@link ProviderConfig} and gateway login, and builds the query env of its
 * sessions with {@link createEnvForProvider}. It holds that route above the
 * user's and the project's settings with {@link providerRouteSettings} and
 * {@link applyProviderRoute}.
 */
import {
  RequestError,
  type AuthenticateRequest,
  type AuthMethod,
  type ListProvidersResponse,
  type LlmProtocol,
  type ProviderInfo,
  type SetProviderRequest,
} from "@agentclientprotocol/sdk/unstable";
import type { Query, Settings } from "@anthropic-ai/claude-agent-sdk";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type GatewayListing,
  GatewayListingError,
  listBedrockModels,
  listGatewayModels,
  PROVIDER_AUTH_TOKEN_PLACEHOLDER,
  PROVIDER_ID,
  selectBedrockRegion,
} from "./gateway-models.js";
import {
  modelListRevision,
  type ModelList,
  modelListOf,
  type ModelListSettings,
  modelListSettings,
  withKnownIds,
} from "./model-list.js";
import type { ProbeOptions } from "./known-models.js";
import { hasAllowlist } from "./session-model.js";
import { mergeModelSettings } from "./session-effort.js";
import type { SettingsManager } from "./settings.js";

export { PROVIDER_ID };

/**
 * How long a listing waits before it lists once more, when the proxy renders
 * an older model list than the revision of `providers/set`.
 */
const MODEL_LIST_RETRY_DELAY_MS = 500;

type ProviderLogger = { log: (...args: any[]) => void; error: (...args: any[]) => void };

/**
 * Extra metadata for 'gateway' authentication requests.
 */
export type GatewayAuthMeta = {
  /**
   * These parameters are mapped to environment variables to:
   * - Redirect API calls via baseUrl
   * - Inject custom headers
   * - Bypass the default Claude login requirement
   *
   * Both members are optional in the type because the payload arrives
   * unvalidated from the client. `authenticate` rejects a request that lacks a
   * usable `baseUrl`.
   */
  gateway?: {
    baseUrl?: string;
    headers?: Record<string, string>;
  };
};

export type GatewayAuthRequest = AuthenticateRequest & { _meta?: GatewayAuthMeta };

export const SUPPORTED_PROTOCOLS: LlmProtocol[] = ["anthropic", "bedrock", "vertex"];
export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
export const DEFAULT_VERTEX_BASE_URL = "https://aiplatform.googleapis.com";

/**
 * Vertex needs project + region that the standard `providers/set` payload
 * (`apiType`/`baseUrl`/`headers`) does not model, so clients pass them through
 * `_meta.claudeCode.vertex`. Required only when `apiType === "vertex"`.
 */
export type SetProviderMeta = {
  claudeCode?: {
    vertex?: {
      projectId: string;
      region: string;
    };
  };
};

/**
 * Resolved, non-secret + secret routing config for the `main` provider. This is
 * the shared shape produced by both `providers/set` and the legacy gateway auth
 * path, and consumed by {@link createEnvForProvider}. `null` means the provider
 * is unconfigured (no client-managed routing in effect).
 */
export type ProviderConfig = {
  apiType: LlmProtocol;
  baseUrl: string;
  headers: Record<string, string>;
  /** Present only for `apiType === "vertex"`. */
  vertex?: {
    projectId: string;
    region: string;
  };
  /**
   * Model ids an `anthropic` or `bedrock` gateway listed when it was set via
   * `providers/set`; the model picker offers only these. Absent when the
   * listing failed or the config came from elsewhere (gateway `authenticate`),
   * so nothing is narrowed.
   */
  listedModels?: string[];
  /**
   * The cross-region prefix of the model ids a `bedrock` gateway
   * listed (`eu` for `eu.anthropic.claude-sonnet-5`), passed to the CLI as
   * `ANTHROPIC_BEDROCK_REGION_PREFIX` so it calls the models under that prefix.
   */
  bedrockRegionPrefix?: string;
  /**
   * The revision of `_meta.jetbrains.air.modelList` of `providers/set`, read
   * from every client by {@link providerConfigFromSetRequest}. AIR raises it
   * when the user edits the model list. {@link withListedModels} reuses the
   * listing of `current` only for the same revision, so a new one lists the
   * same gateway again. It is not a condition of {@link modelList}.
   */
  modelListRevision?: number;
  /**
   * The model list of an `anthropic` gateway listing (`model-list.ts`), with
   * the own match of each entry from the probe of Claude Code
   * (`withKnownIds`). Present only for a listing whose body has a valid
   * `x_air` of version 1, also when no entry has one; see the Model list
   * section of `docs/air-extensions.md`.
   *
   * It lives here, set by {@link withListedModels}, so that it is replaced or
   * cleared together with the route, like {@link listedModels}. The same
   * route and revision reuse it, and probe it again when its probe failed
   * (`unprobed`). Readers:
   * - `routedModels`: the model rows of a session, in place of the narrowed
   *   SDK models.
   * - {@link providerRouteSettings} and {@link routedSettings}: the
   *   `modelPicker` and the allowlist additions at the launch of a session.
   * - {@link modelListFlagSettings}: the same keys for a running session.
   * - {@link refreshesModelsInPlace}: compares it, with the revision, to
   *   choose between a refresh in place and a restart of the sessions.
   */
  modelList?: ModelList;
};

/**
 * Adapt a legacy gateway `authenticate` request into the shared
 * {@link ProviderConfig} shape. Returns `null` when no gateway request is
 * present. `methodId` selects the protocol: `gateway-bedrock` → bedrock,
 * otherwise anthropic.
 */
export function gatewayRequestToProviderConfig(
  request?: GatewayAuthRequest,
): ProviderConfig | null {
  // `authenticate` validates the payload before it stores one, so a stored
  // request always carries a usable gateway. Re-check the shape here anyway:
  // this function decides whether a provider override is active, and the
  // `--hide-claude-auth` guard is off while one is.
  const gateway = request?._meta?.gateway;
  if (!gateway || !isValidBaseUrl(gateway.baseUrl)) {
    return null;
  }
  return {
    apiType: request?.methodId === "gateway-bedrock" ? "bedrock" : "anthropic",
    baseUrl: gateway.baseUrl,
    headers: gateway.headers ?? {},
  };
}

/**
 * Map a resolved provider config into the Claude Code env vars that redirect API
 * traffic and inject headers. Returns an empty object when routing is
 * unconfigured. The token/bypass placeholders (`" "`) are required so the CLI
 * skips its normal login/credential checks when a gateway is in use.
 */
export function createEnvForProvider(config: ProviderConfig | null): Record<string, string> {
  if (!config) {
    return {};
  }
  const resetRouting = {
    ANTHROPIC_BASE_URL: "",
    ANTHROPIC_BEDROCK_BASE_URL: "",
    ANTHROPIC_VERTEX_BASE_URL: "",
    CLAUDE_CODE_USE_BEDROCK: "0",
    CLAUDE_CODE_USE_VERTEX: "0",
    ANTHROPIC_VERTEX_PROJECT_ID: "",
    CLOUD_ML_REGION: "",
    AWS_REGION: "",
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_AUTH_TOKEN: "",
    CLAUDE_CODE_OAUTH_TOKEN: "",
  };
  const customHeaders = Object.entries(config.headers)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");

  if (config.apiType === "bedrock") {
    return {
      ...resetRouting,
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_BEARER_TOKEN_BEDROCK: PROVIDER_AUTH_TOKEN_PLACEHOLDER, // Bypass local AWS credential checks
      ANTHROPIC_BEDROCK_BASE_URL: config.baseUrl,
      ANTHROPIC_CUSTOM_HEADERS: customHeaders,
      ...(config.bedrockRegionPrefix
        ? { ANTHROPIC_BEDROCK_REGION_PREFIX: config.bedrockRegionPrefix }
        : {}),
    };
  }

  if (config.apiType === "vertex") {
    // `config.vertex` is guaranteed present for vertex by `unstable_setProvider`
    // validation; fall back to empty strings defensively.
    // Leaving ANTHROPIC_VERTEX_BASE_URL empty for the default endpoint lets
    // Claude Code use its native Vertex endpoint/model resolution. Supplying
    // even the default host marks the session as a custom Vertex deployment and
    // can hide otherwise-valid models.
    return {
      ...resetRouting,
      CLAUDE_CODE_USE_VERTEX: "1",
      ...(config.baseUrl !== DEFAULT_VERTEX_BASE_URL
        ? { ANTHROPIC_VERTEX_BASE_URL: config.baseUrl }
        : {}),
      ANTHROPIC_VERTEX_PROJECT_ID: config.vertex?.projectId ?? "",
      CLOUD_ML_REGION: config.vertex?.region ?? "",
      ANTHROPIC_CUSTOM_HEADERS: customHeaders,
    };
  }

  return {
    ...resetRouting,
    ANTHROPIC_BASE_URL: config.baseUrl,
    ANTHROPIC_CUSTOM_HEADERS: customHeaders,
    ANTHROPIC_AUTH_TOKEN: PROVIDER_AUTH_TOKEN_PLACEHOLDER, // Bypass local Claude login checks
  };
}

/** A provider's route as settings of Claude Code (see {@link providerRouteSettings}). */
export type ProviderRouteSettings = {
  apiKeyHelper: "";
  env: Record<string, string>;
} & Partial<ModelListSettings>;

/**
 * The route of a provider as settings of Claude Code, for the tier of the
 * `settings` option. `env` is the result of {@link createEnvForProvider}.
 *
 * Claude Code applies the `env` of settings files after the process env, so
 * without this tier the user's or the project's settings could restore another
 * `ANTHROPIC_BASE_URL`. The empty `apiKeyHelper` turns off a helper of theirs.
 * A config with a model list adds the `allowlistAdditions` and the
 * `modelPicker` of the model list (`modelListSettings`).
 */
export function providerRouteSettings(
  env: Record<string, string>,
  config?: ProviderConfig | null,
): ProviderRouteSettings {
  return {
    apiKeyHelper: "",
    env,
    ...(config?.modelList ? modelListSettings(config.modelList) : {}),
  };
}

/**
 * The `settings` option of a session: the client's and the environment's
 * `configured` settings under `route`. The route wins key by key in `env`.
 * The `allowlistAdditions` of the route come first in `availableModels`,
 * then the configured ones, but only when `allowlisted` is true: a settings
 * file or `configured` has an allowlist. Claude Code unions the allowlists of
 * these tiers, so the listed ids join that allowlist. Without one, they would
 * make an allowlist that removes the built-in rows. A managed allowlist stays
 * the whole allowlist. The picker rows of the route come first, then the
 * configured rows of other models. The picker drops a `replaceBuiltInOptions`
 * of `configured`: the model list needs the built-in rows
 * (`modelListSettings`). Every other key of the route replaces the configured
 * one.
 */
export function routedSettings(
  configured: Settings | undefined,
  route: ProviderRouteSettings,
  allowlisted = Array.isArray(configured?.availableModels),
): Settings {
  const { allowlistAdditions, ...routeSettings } = route;
  const settings: Settings = {
    ...configured,
    ...routeSettings,
    env: { ...configured?.env, ...route.env },
  };
  if (allowlisted && allowlistAdditions) {
    settings.availableModels = [
      ...new Set([...allowlistAdditions, ...(configured?.availableModels ?? [])]),
    ];
  }
  if (route.modelPicker && configured?.modelPicker) {
    const models = new Set(route.modelPicker.options.map((option) => option.model));
    settings.modelPicker = {
      options: [
        ...route.modelPicker.options,
        ...configured.modelPicker.options.filter((option) => !models.has(option.model)),
      ],
    };
  }
  return settings;
}

/**
 * Sends the `apiKeyHelper` and the `env` of `route` to the running session,
 * into the tier of the `settings` option (`applyFlagSettings`). The model
 * keys of `route` stay in the `settings` option only, where
 * {@link routedSettings} merged them with the configured ones. Call it right
 * after the query's initialize
 * response, before a request of the session reaches the provider:
 * `getContextUsage()` sends one (`count_tokens`).
 *
 * The `settings` option holds the route too, in one object with the client's
 * settings and the model configuration. Claude Code loads that object as a
 * whole or not at all: one value that fails validation, e.g.
 * `permissions.allow: "Bash"`, leaves all of it out. This call does not depend
 * on that object. When the object did load, the call changes nothing: Claude
 * Code merges `env` key by key.
 *
 * Throws when Claude Code refuses the route. The caller must close the query.
 */
export async function applyProviderRoute(
  query: Pick<Query, "applyFlagSettings">,
  route: ProviderRouteSettings,
): Promise<void> {
  try {
    await query.applyFlagSettings({ apiKeyHelper: route.apiKeyHelper, env: route.env });
  } catch (error) {
    throw RequestError.internalError(
      { details: error instanceof Error ? error.message : String(error) },
      "The session was not started, because Claude Code did not take its provider or gateway route. Try again, or set the provider or the gateway login again.",
    );
  }
}

/**
 * Whether the live sessions take `next` without a restart: `current` and
 * `next` give the same env (`createEnvForProvider`), and only the model list
 * revision or the model list changed. Claude Code reads the env once, when its
 * process starts. Call it after {@link withListedModels}: the listing of
 * `bedrock` sets the region prefix of the env. Without `current` or `next`, the
 * route changes. The same configuration again, with the same revision and the
 * same model list, restarts the sessions, as before. A probe of Claude Code
 * that failed for the current model list runs again (`listProviderModels`).
 * When it succeeds, the probed list differs, and the sessions take it in
 * place. When it fails again, the list is the same, and the sessions restart.
 */
export function refreshesModelsInPlace(
  current: ProviderConfig | null | undefined,
  next: ProviderConfig | null | undefined,
): boolean {
  return (
    current != null &&
    next != null &&
    sameHeaders(createEnvForProvider(current), createEnvForProvider(next)) &&
    (current.modelListRevision !== next.modelListRevision ||
      JSON.stringify(current.modelList) !== JSON.stringify(next.modelList))
  );
}

/**
 * The `settings` option of a session under `route`: the `configured` settings
 * merged with the route (`routedSettings`), whose listed ids join an
 * allowlist of the settings files or of `configured` (`hasAllowlist`).
 * Partial programmatic `modelSettings` entries (e.g. setting only
 * `autoCompactWindow`) inherit unspecified fields such as `effortLevel` from
 * `settings.getSettings().modelSettings` so the SDK's tier replacement does
 * not drop them. `configured` with that merge applied is returned without a
 * route.
 */
export function sessionSettings(
  configured: Settings | undefined,
  route: ProviderRouteSettings | undefined,
  settings: Pick<SettingsManager, "getModelSelectionSettings"> &
    Partial<Pick<SettingsManager, "getSettings">>,
): Settings | undefined {
  let effectiveConfigured = configured;
  if (configured?.modelSettings) {
    const mergedModelSettings = mergeModelSettings(
      settings.getSettings?.().modelSettings,
      configured.modelSettings,
      { includeBase: false },
    );
    if (mergedModelSettings) {
      effectiveConfigured = { ...configured, modelSettings: mergedModelSettings };
    }
  }
  return route
    ? routedSettings(effectiveConfigured, route, hasAllowlist(settings, effectiveConfigured))
    : effectiveConfigured;
}

/**
 * The model keys of the `settings` option of a session (`sessionSettings`),
 * for the flag settings layer of a running session. The `modelPicker` is
 * `null` when the settings have none: `null` clears the picker of the
 * previous model list. The `availableModels` key is present only when the
 * settings have an allowlist. Claude Code unions the allowlists, so an ID of
 * the previous list stays allowed, but no row offers it.
 */
export function modelListFlagSettings(
  querySettings: Settings | undefined,
): Pick<Settings, "availableModels"> & { modelPicker: Settings["modelPicker"] | null } {
  return {
    modelPicker: querySettings?.modelPicker ?? null,
    ...(querySettings?.availableModels ? { availableModels: querySettings.availableModels } : {}),
  };
}

function sameHeaders(a: Record<string, string>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a);
  return aKeys.length === Object.keys(b).length && aKeys.every((key) => b[key] === a[key]);
}

/**
 * A provider base URL as logs may show it: its origin only. The URL can come
 * from the env or the client and can carry credentials (`https://user:key@host`)
 * or a key in its path or query, so a log line must not print it whole.
 */
export function loggableBaseUrl(baseUrl: string | undefined): string {
  if (baseUrl === undefined) return "native";
  try {
    return new URL(baseUrl).origin;
  } catch {
    return "invalid";
  }
}

/**
 * Validate a provider base URL: must be a non-empty absolute http(s) URL.
 */
export function isValidBaseUrl(baseUrl: string | undefined): baseUrl is string {
  if (typeof baseUrl !== "string" || baseUrl.trim() === "") {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return false;
  }
  return parsed.protocol === "http:" || parsed.protocol === "https:";
}

/** The gateway login methods, advertised to a client with `auth._meta.gateway`. */
export function gatewayAuthMethods(): AuthMethod[] {
  return (["anthropic", "bedrock"] as const).map((protocol) => ({
    id: protocol === "anthropic" ? "gateway" : "gateway-bedrock",
    name: "Custom model gateway",
    description: "Use a custom gateway to authenticate and access models",
    _meta: { gateway: { protocol } },
  }));
}

export function isGatewayAuthMethod(methodId: string): boolean {
  return methodId === "gateway" || methodId === "gateway-bedrock";
}

/**
 * The gateway login `params` asks for, once its payload is usable: the same
 * base URL rule as `providers/set`. An unchecked payload either throws a
 * `TypeError` deep in session creation, or installs an empty base URL that
 * silently turns the `--hide-claude-auth` subscription guard off.
 *
 * A request that carries no gateway payload at all keeps its historical
 * meaning: it installs no override and succeeds. A client that probes the
 * method this way must keep working. Only a payload that IS present has to be
 * usable.
 */
export function validatedGatewayAuthRequest(params: AuthenticateRequest): GatewayAuthRequest {
  const gateway = (params as GatewayAuthRequest)._meta?.gateway;
  if (gateway !== undefined && gateway !== null) {
    if (typeof gateway !== "object" || !isValidBaseUrl(gateway.baseUrl)) {
      throw RequestError.invalidParams(
        { baseUrl: (gateway as { baseUrl?: unknown }).baseUrl },
        "_meta.gateway.baseUrl must be a non-empty absolute http(s) URL.",
      );
    }
    if (gateway.headers !== undefined && typeof gateway.headers !== "object") {
      throw RequestError.invalidParams(
        undefined,
        "_meta.gateway.headers must be an object of header names to values.",
      );
    }
  }
  return params as GatewayAuthRequest;
}

/** The native routing of the agent: a gateway login, else the process env. */
export function defaultProviderConfig(gatewayAuthRequest?: GatewayAuthRequest): ProviderConfig {
  const gatewayConfig = gatewayRequestToProviderConfig(gatewayAuthRequest);
  if (gatewayConfig) {
    return gatewayConfig;
  }
  if (process.env.CLAUDE_CODE_USE_BEDROCK) {
    return {
      apiType: "bedrock",
      baseUrl: process.env.ANTHROPIC_BEDROCK_BASE_URL ?? "https://bedrock-runtime.amazonaws.com",
      headers: {},
    };
  }
  if (process.env.CLAUDE_CODE_USE_VERTEX) {
    return {
      apiType: "vertex",
      baseUrl: process.env.ANTHROPIC_VERTEX_BASE_URL ?? DEFAULT_VERTEX_BASE_URL,
      headers: {},
    };
  }
  return {
    apiType: "anthropic",
    baseUrl: process.env.ANTHROPIC_BASE_URL ?? DEFAULT_ANTHROPIC_BASE_URL,
    headers: {},
  };
}

/** The `providers/list` response for the `main` provider routed by `config`. */
export function listProvidersResponse(config: ProviderConfig): ListProvidersResponse {
  const provider: ProviderInfo = {
    providerId: PROVIDER_ID,
    supported: SUPPORTED_PROTOCOLS,
    required: false,
    current: { apiType: config.apiType, baseUrl: config.baseUrl },
  };
  return { providers: [provider] };
}

/**
 * The configuration a `providers/set` request asks for. Rejects unknown IDs,
 * unsupported protocols, empty or invalid base URLs, and a `vertex` request
 * without its project and region, with `invalid_params`.
 */
export function providerConfigFromSetRequest(params: SetProviderRequest): ProviderConfig {
  if (params.providerId !== PROVIDER_ID) {
    throw RequestError.invalidParams(
      { providerId: params.providerId },
      `Unknown provider ID "${params.providerId}"; expected "${PROVIDER_ID}".`,
    );
  }
  if (!SUPPORTED_PROTOCOLS.includes(params.apiType)) {
    throw RequestError.invalidParams(
      { apiType: params.apiType, supported: SUPPORTED_PROTOCOLS },
      `Unsupported apiType "${params.apiType}" for provider "${PROVIDER_ID}".`,
    );
  }
  if (!isValidBaseUrl(params.baseUrl)) {
    throw RequestError.invalidParams(
      { baseUrl: params.baseUrl },
      "baseUrl must be a non-empty absolute http(s) URL.",
    );
  }

  const config: ProviderConfig = {
    apiType: params.apiType,
    baseUrl: params.baseUrl,
    headers: params.headers ?? {},
  };

  // Vertex requires project + region, which the standard payload cannot
  // carry, so they arrive via `_meta.claudeCode.vertex`.
  if (params.apiType === "vertex") {
    const vertex = (params._meta as SetProviderMeta | undefined)?.claudeCode?.vertex;
    if (
      !vertex ||
      typeof vertex.projectId !== "string" ||
      vertex.projectId.trim() === "" ||
      typeof vertex.region !== "string" ||
      vertex.region.trim() === ""
    ) {
      throw RequestError.invalidParams(
        undefined,
        "vertex apiType requires non-empty _meta.claudeCode.vertex.projectId and _meta.claudeCode.vertex.region.",
      );
    }
    config.vertex = { projectId: vertex.projectId, region: vertex.region };
  }
  const revision = modelListRevision(params._meta);
  if (revision !== undefined) {
    config.modelListRevision = revision;
  }
  return config;
}

/**
 * Adds to `config` the model ids its gateway lists, and for `bedrock` the
 * region prefix picked from them, so the sessions it routes offer only those.
 * It also adds the model list of a listing with a valid `x_air` of version 1,
 * with the own match of each entry (`withKnownIds`). `probe` goes to that
 * probe of Claude Code. Setting the same gateway with the same revision as `current` again reuses
 * its listing, and probes again when the probe of its model list failed. `vertex` gateways are not listed. A failed listing throws an
 * `internal_error`.
 */
export async function withListedModels(
  config: ProviderConfig,
  current: ProviderConfig | undefined,
  logger: ProviderLogger,
  probe: ProbeOptions = {},
): Promise<ProviderConfig> {
  try {
    Object.assign(config, await listProviderModels(config, current, logger, probe));
  } catch (error) {
    if (error instanceof GatewayListingError) {
      throw RequestError.internalError(
        { providerId: PROVIDER_ID, apiType: config.apiType, baseUrl: config.baseUrl },
        `Model discovery for provider "${PROVIDER_ID}" failed: ${error.message}`,
      );
    }
    throw error;
  }
  logger.log(
    `[providers/set] listedModels=${config.listedModels?.length ?? "none"} bedrockRegionPrefix=${config.bedrockRegionPrefix ?? "none"} modelList=${config.modelList?.entries.length ?? "none"}`,
  );
  return config;
}

async function listProviderModels(
  config: ProviderConfig,
  current: ProviderConfig | undefined,
  logger: ProviderLogger,
  probe: ProbeOptions,
): Promise<Pick<ProviderConfig, "listedModels" | "bedrockRegionPrefix" | "modelList">> {
  // Reuse needs the very same headers, so a rotated token lists again, and a
  // failed listing then fails that `providers/set`. Deliberate: AIR keeps its
  // proxy key for the IDE's lifetime and does not rotate it. A new model list
  // revision lists the same gateway again: AIR changed its model list.
  if (
    current?.listedModels &&
    current.apiType === config.apiType &&
    current.baseUrl === config.baseUrl &&
    sameHeaders(current.headers, config.headers) &&
    current.modelListRevision === config.modelListRevision
  ) {
    // A probe of Claude Code that failed for the current model list runs again.
    const modelList = current.modelList?.unprobed
      ? await withKnownIds(current.modelList, logger, probe)
      : current.modelList;
    return {
      listedModels: current.listedModels,
      bedrockRegionPrefix: current.bedrockRegionPrefix,
      modelList,
    };
  }
  if (config.apiType === "anthropic") {
    const listing = await listAnthropicGateway(config, logger);
    if (!listing) return {};
    const modelList = modelListOf(listing, logger);
    return {
      listedModels: listing.models.map((model) => model.id),
      ...(modelList ? { modelList: await withKnownIds(modelList, logger, probe) } : {}),
    };
  }
  if (config.apiType === "bedrock") {
    const modelIds = await listBedrockModels(config.baseUrl, config.headers, logger);
    if (!modelIds) return {};
    const region = selectBedrockRegion(modelIds);
    if (region.modelIds.length < modelIds.length) {
      logger.log(
        `[providers/set] Bedrock models span several region prefixes; using ${region.regionPrefix} and dropping ${modelIds.length - region.modelIds.length} id(s) of other prefixes`,
      );
    }
    return { listedModels: region.modelIds, bedrockRegionPrefix: region.regionPrefix };
  }
  return {};
}

/**
 * Lists an `anthropic` gateway. The AIR proxy can still render an older model
 * list than the `modelListRevision` of `config`: its
 * `X-Air-Model-List-Revision` header is lower. The listing then runs once
 * more after 500 ms, and its result is used, whatever its revision.
 */
async function listAnthropicGateway(
  config: ProviderConfig,
  logger: ProviderLogger,
): Promise<GatewayListing | undefined> {
  const listing = await listGatewayModels(config.baseUrl, config.headers, logger);
  const revision = config.modelListRevision;
  if (
    revision === undefined ||
    listing?.modelListRevision === undefined ||
    listing.modelListRevision >= revision
  ) {
    return listing;
  }
  logger.log(
    `[providers/set] Model listing has model list revision ${listing.modelListRevision}, expected ${revision}; listing again in ${MODEL_LIST_RETRY_DELAY_MS} ms`,
  );
  await sleep(MODEL_LIST_RETRY_DELAY_MS);
  return listGatewayModels(config.baseUrl, config.headers, logger);
}
