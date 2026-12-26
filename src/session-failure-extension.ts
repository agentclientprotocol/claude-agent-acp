import type { ClientCapabilities, SessionNotification } from "@agentclientprotocol/sdk/unstable";
import {
  getSessionMessages,
  type SDKAPIRetryMessage,
  type SDKAssistantMessageError,
  type SDKResultMessage,
  USAGE_LIMIT_ERROR_PREFIXES,
} from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import {
  AIR_SESSION_FAILURE_CAPABILITY,
  airCapabilityMeta,
  clientSupportsAirCapability,
  withAirMeta,
} from "./air-extension.js";

export function airSessionFailureCapabilityMeta(...additionalCapabilities: string[]) {
  return airCapabilityMeta(AIR_SESSION_FAILURE_CAPABILITY, ...additionalCapabilities);
}

export type ClaudeFailureKind =
  | "access_denied"
  | "advisory"
  | "auth_required"
  | "bad_request"
  | "budget_exhausted"
  | "context_exhausted"
  | "forbidden"
  | "internal_error"
  | "overloaded"
  | "provider_error"
  | "quota_exhausted"
  | "rate_limited"
  | "transport_lost"
  | "worker_shutdown";

type AirSessionFailureCategory =
  "connection" | "access" | "limit" | "request" | "service" | "unknown";

type AirSessionFailureSeverity = "warning" | "error";
type AirSessionFailureAction = "retry" | "login" | "new_session";

type SessionFailureRecoveryPolicy =
  "never" | "next_attempt" | "real_model_success" | "auth_status" | "runtime_rebind";

export type PublishedSessionFailure = {
  id: string;
  revision: number;
  kind: ClaudeFailureKind;
  category: AirSessionFailureCategory;
  turnId?: string;
  severity: AirSessionFailureSeverity;
  title: string;
  details?: string;
  /** A machine-readable refinement of `kind`, e.g. the `--hide-claude-auth`
   *  subscription guard's reason on an `auth_required` failure. Absent for a
   *  plain sign-out. */
  reason?: string;
  /** When the quota that refused the turn resets, as RFC 3339, e.g.
   *  "2026-12-12T02:10:00.000Z": the earliest time a retry can pass. Only on a
   *  turn that got `-32003` (see `QuotaStatusReporter.exceededReset`). */
  resetsAt?: string;
  actions: AirSessionFailureAction[];
  recoveryPolicy: SessionFailureRecoveryPolicy;
};

type SessionFailureOptions = {
  turnId?: string;
  sessionScoped?: boolean;
  title?: string;
  details?: string;
  severity?: AirSessionFailureSeverity;
  reason?: string;
  resetsAt?: string;
};

export type SessionFailureState = {
  epoch: string;
  revisions: Map<string, number>;
  active: Map<string, PublishedSessionFailure>;
  nextIncident?: number;
  lastNotice?: { title: string; id: string };
};

type Logger = {
  error: (...args: unknown[]) => void;
};

export function createSessionFailureState(): SessionFailureState {
  return {
    epoch: randomUUID(),
    revisions: new Map(),
    active: new Map(),
  };
}

const AIR_FAILURE_POLICY: Record<
  ClaudeFailureKind,
  {
    category: AirSessionFailureCategory;
    actions: AirSessionFailureAction[];
    /** The record's `reason`, unless the failure states its own. */
    reason?: string;
    fallbackTitle: string;
  }
> = {
  // Account or credential blocks that signing in again cannot fix: the
  // organization must complete verification, or the cloud provider's
  // credentials must be refreshed outside Claude. No `login` action, and not
  // sticky like `auth_required` (nothing clears at `auth_status`).
  access_denied: {
    category: "service",
    actions: ["retry"],
    fallbackTitle: "Claude could not access the account or provider credentials.",
  },
  advisory: {
    category: "unknown",
    actions: [],
    fallbackTitle: "Claude reported a notice.",
  },
  auth_required: {
    category: "access",
    actions: ["login"],
    fallbackTitle: "Sign in to continue using Claude.",
  },
  bad_request: {
    category: "request",
    actions: [],
    fallbackTitle: "Claude could not process this request.",
  },
  budget_exhausted: {
    category: "limit",
    actions: ["new_session"],
    fallbackTitle: "This Claude session reached its configured budget.",
  },
  context_exhausted: {
    category: "limit",
    actions: ["new_session"],
    fallbackTitle: "This Claude turn reached its configured limit.",
  },
  // A 403 that signing in again cannot fix (see `isForbidden`).
  forbidden: {
    category: "service",
    actions: ["retry"],
    reason: "forbidden",
    fallbackTitle: "The request to Claude was refused.",
  },
  internal_error: {
    category: "service",
    actions: ["retry", "new_session"],
    fallbackTitle: "Claude Agent encountered an internal error.",
  },
  overloaded: {
    category: "service",
    actions: ["retry"],
    fallbackTitle: "Claude is temporarily overloaded.",
  },
  provider_error: {
    category: "service",
    actions: ["retry"],
    fallbackTitle: "The model provider reported an error.",
  },
  quota_exhausted: {
    category: "limit",
    actions: [],
    fallbackTitle: "The Claude account has no available quota.",
  },
  rate_limited: {
    category: "limit",
    actions: ["retry"],
    fallbackTitle: "Claude is temporarily rate limited.",
  },
  transport_lost: {
    category: "connection",
    actions: ["new_session"],
    fallbackTitle: "The connection to Claude was lost.",
  },
  worker_shutdown: {
    category: "connection",
    actions: ["new_session"],
    fallbackTitle: "The Claude worker is shutting down.",
  },
};

export function sessionFailureMeta(failure: PublishedSessionFailure) {
  return withAirMeta(undefined, AIR_SESSION_FAILURE_CAPABILITY, {
    id: failure.id,
    revision: failure.revision,
    category: failure.category,
    severity: failure.severity,
    title: failure.title,
    ...(failure.details ? { details: failure.details } : {}),
    ...(failure.reason ? { reason: failure.reason } : {}),
    ...(failure.resetsAt ? { resetsAt: failure.resetsAt } : {}),
    actions: failure.actions,
  });
}

/** Joins the text blocks of an API message, leaving out non-text content. */
export function messageText(apiMessage: unknown): string | undefined {
  if (!apiMessage || typeof apiMessage !== "object") return undefined;
  const { content } = apiMessage as { content?: unknown };
  if (typeof content === "string") return content || undefined;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((block) =>
      block &&
      typeof block === "object" &&
      "type" in block &&
      block.type === "text" &&
      "text" in block &&
      typeof block.text === "string"
        ? block.text
        : "",
    )
    .join("");
  return text || undefined;
}

/** `getSessionMessages` deliberately exposes only the API message and strips
 *  transcript-level `error` / `isApiErrorMessage` fields. The SDK exports the
 *  exact stable prefixes used by its synthetic usage-limit errors, so replay
 *  can recover this one typed failure without matching arbitrary model prose. */
export function isSyntheticUsageLimitMessage(apiMessage: unknown): boolean {
  if (!apiMessage || typeof apiMessage !== "object") return false;
  const { model } = apiMessage as { model?: unknown };
  if (model !== "<synthetic>") return false;
  const text = messageText(apiMessage);
  if (!text) return false;
  return USAGE_LIMIT_ERROR_PREFIXES.some((prefix) => text.startsWith(prefix));
}

export function activeUsageLimitMessage(
  messages: Awaited<ReturnType<typeof getSessionMessages>>,
): { uuid: string; title: string } | undefined {
  let active: { uuid: string; title: string } | undefined;
  for (const message of messages) {
    if (message.type !== "assistant" || message.parent_tool_use_id !== null) continue;
    if (isSyntheticUsageLimitMessage(message.message)) {
      const title = messageText(message.message);
      if (title) active = { uuid: message.uuid, title };
      continue;
    }
    const model =
      message.message && typeof message.message === "object" && "model" in message.message
        ? message.message.model
        : undefined;
    // A later real model answer proves the account recovered. Synthetic
    // local-command/interruption messages do not: they can be appended while
    // the provider remains unavailable.
    if (model !== undefined && model !== "<synthetic>") active = undefined;
  }
  return active;
}

export function supportsAirSessionFailures(capabilities?: ClientCapabilities): boolean {
  return clientSupportsAirCapability(capabilities, AIR_SESSION_FAILURE_CAPABILITY);
}

function sessionFailureRecoveryPolicy(
  kind: ClaudeFailureKind,
  turnId?: string,
): SessionFailureRecoveryPolicy {
  switch (kind) {
    case "advisory":
      return "never";
    case "auth_required":
      return "auth_status";
    case "transport_lost":
    case "worker_shutdown":
      return "runtime_rebind";
    case "quota_exhausted":
      return "real_model_success";
    default:
      return turnId ? "next_attempt" : "real_model_success";
  }
}

/** Owns the AIR failure lifecycle for both the live consumer and history replay.
 *  Published revisions become active only after delivery succeeds; recovery only
 *  removes internal active state because transcript records are historical. */
export class SessionFailureController {
  private readonly sessionId: string;
  private readonly state: SessionFailureState;
  private readonly capabilities?: ClientCapabilities;
  private readonly isCurrent: () => boolean;
  private readonly sendUpdate: (notification: SessionNotification) => Promise<void>;
  private readonly logger: Logger;

  constructor(options: {
    sessionId: string;
    state: SessionFailureState;
    capabilities?: ClientCapabilities;
    isCurrent: () => boolean;
    sendUpdate: (notification: SessionNotification) => Promise<void>;
    logger: Logger;
  }) {
    this.sessionId = options.sessionId;
    this.state = options.state;
    this.capabilities = options.capabilities;
    this.isCurrent = options.isCurrent;
    this.sendUpdate = options.sendUpdate;
    this.logger = options.logger;
  }

  private isSupported(): boolean {
    return supportsAirSessionFailures(this.capabilities);
  }

  private async emit(failure: PublishedSessionFailure): Promise<boolean> {
    if (!this.isCurrent()) {
      this.logger.error(
        `Session ${this.sessionId}: ignored AIR session failure from a stale consumer`,
      );
      return false;
    }
    try {
      await this.sendUpdate({
        sessionId: this.sessionId,
        update: {
          sessionUpdate: "session_info_update",
          _meta: sessionFailureMeta(failure),
        },
      });
      return true;
    } catch (error) {
      this.logger.error(
        `Session ${this.sessionId}: failed to publish AIR session failure: ${error}`,
      );
      return false;
    }
  }

  /** Whether a session-scoped error of `kind` is active. A turn-scoped
   *  warning of the same kind (an `api_retry` notice) does not count: it
   *  reports a retry in progress, not the state the error would publish.
   *
   *  `reason` refines `kind`, so the active record must carry the same one,
   *  and an omitted `reason` matches only a record with no reason. A plain
   *  sign-out and the `--hide-claude-auth` subscription refusal are both
   *  `auth_required`, but they tell the user different things. Neither may
   *  suppress the other. */
  hasActiveSessionError(kind: ClaudeFailureKind, reason?: string): boolean {
    for (const failure of this.state.active.values()) {
      if (
        failure.kind === kind &&
        failure.severity === "error" &&
        failure.turnId === undefined &&
        failure.reason === reason
      ) {
        return true;
      }
    }
    return false;
  }

  recordActive(failure: PublishedSessionFailure): void {
    this.state.revisions.set(failure.id, failure.revision);
    this.state.active.set(failure.id, failure);
    this.state.lastNotice =
      failure.kind === "advisory" ? { title: failure.title, id: failure.id } : undefined;
  }

  async clear(
    shouldClear: (failure: PublishedSessionFailure) => boolean = () => true,
  ): Promise<boolean> {
    if (!this.isSupported()) return true;
    this.state.lastNotice = undefined;
    for (const failure of [...this.state.active.values()]) {
      if (!shouldClear(failure)) continue;
      this.state.active.delete(failure.id);
    }
    return true;
  }

  async prepare(
    kind: ClaudeFailureKind,
    failureOptions: SessionFailureOptions = {},
  ): Promise<PublishedSessionFailure | undefined> {
    if (!this.isSupported() || !this.isCurrent()) return undefined;
    const policy = AIR_FAILURE_POLICY[kind];
    const title = failureOptions.title || policy.fallbackTitle;
    const reason = failureOptions.reason ?? policy.reason;
    if (kind === "advisory") {
      const id =
        this.state.lastNotice?.title === title
          ? this.state.lastNotice.id
          : `${this.sessionId}:notice:${this.state.epoch}:${this.state.nextIncident ?? 1}`;
      if (this.state.lastNotice?.title !== title) {
        this.state.nextIncident = (this.state.nextIncident ?? 1) + 1;
      }
      return {
        id,
        revision: (this.state.revisions.get(id) ?? 0) + 1,
        kind,
        category: policy.category,
        severity: "warning",
        title,
        ...(failureOptions.details ? { details: failureOptions.details } : {}),
        actions: policy.actions,
        recoveryPolicy: sessionFailureRecoveryPolicy(kind),
      };
    }
    const id =
      failureOptions.turnId && !failureOptions.sessionScoped
        ? `${failureOptions.turnId}:error`
        : `${this.sessionId}:session-error:${this.state.epoch}:${this.state.nextIncident ?? 1}`;
    if (!failureOptions.turnId || failureOptions.sessionScoped) {
      this.state.nextIncident = (this.state.nextIncident ?? 1) + 1;
    }
    return {
      id,
      revision: (this.state.revisions.get(id) ?? 0) + 1,
      kind,
      category: policy.category,
      severity: failureOptions.severity ?? "error",
      title,
      ...(failureOptions.details ? { details: failureOptions.details } : {}),
      ...(reason ? { reason } : {}),
      ...(failureOptions.resetsAt ? { resetsAt: failureOptions.resetsAt } : {}),
      actions: failureOptions.severity === "warning" ? [] : policy.actions,
      recoveryPolicy: sessionFailureRecoveryPolicy(
        kind,
        failureOptions.turnId && !failureOptions.sessionScoped ? failureOptions.turnId : undefined,
      ),
      ...(failureOptions.turnId && !failureOptions.sessionScoped
        ? { turnId: failureOptions.turnId }
        : {}),
    };
  }

  async publish(
    kind: ClaudeFailureKind,
    failureOptions: SessionFailureOptions = {},
  ): Promise<void> {
    const failure = await this.prepare(kind, failureOptions);
    if (!failure) return;
    if (await this.emit(failure)) this.recordActive(failure);
  }

  async restore(
    id: string,
    kind: ClaudeFailureKind,
    title: string,
    active = true,
  ): Promise<boolean> {
    if (!this.isSupported() || !this.isCurrent()) return false;
    const policy = AIR_FAILURE_POLICY[kind];
    const failure: PublishedSessionFailure = {
      id,
      revision: (this.state.revisions.get(id) ?? 0) + 1,
      kind,
      category: policy.category,
      severity: "error",
      title,
      actions: policy.actions,
      recoveryPolicy: sessionFailureRecoveryPolicy(kind),
    };
    if (!(await this.emit(failure))) return false;
    this.state.revisions.set(failure.id, failure.revision);
    if (active) {
      this.state.active.set(failure.id, failure);
    } else {
      this.state.active.delete(failure.id);
    }
    return true;
  }
}

/** Formats a wait in whole seconds, at least 1s: `8000` → `"8s"`. */
function retrySeconds(ms: number): string {
  return `${Math.max(1, Math.round(ms / 1000))}s`;
}

/** The wait before the next attempt: `0` → `"now"`, `8000` → `"in 8s"`, and
 *  from 120 s whole minutes rounded up: `1_800_000` → `"in 30m"`. The CLI sends
 *  `0` for a `no_response` retry and minutes for a background rate-limit wait. */
function nextAttemptDelay(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds <= 0) return "now";
  if (seconds < 120) return `in ${seconds}s`;
  return `in ${Math.ceil(ms / 60_000)}m`;
}

/** Plain-English names of the SDK error kinds. `unknown` has none: it adds
 *  nothing to the HTTP status or the connection error. */
const RETRY_ERROR_KIND_LABELS: Record<Exclude<SDKAssistantMessageError, "unknown">, string> = {
  authentication_failed: "authentication failed",
  oauth_org_not_allowed: "organization not allowed",
  account_on_hold: "account on hold",
  verification_required: "verification required",
  billing_error: "billing error",
  rate_limit: "rate limited",
  overloaded: "overloaded",
  invalid_request: "invalid request",
  model_not_found: "model not found",
  server_error: "server error",
  max_output_tokens: "output token limit",
  cloud_credential_error: "cloud credential error",
};

/** The `api_retry` message fields the warning reads. `error` is optional
 *  because an older CLI can omit it; the warning then treats it as `unknown`. */
type ApiRetryWarningInput = Pick<
  SDKAPIRetryMessage,
  "attempt" | "max_retries" | "error_status" | "retry_delay_ms" | "no_response"
> & { error?: SDKAssistantMessageError };

/** The cause of a retry. A null `error_status` with a kind is not always a
 *  lost connection: the CLI maps an SSE `overloaded_error` event after HTTP 200
 *  to `overloaded` with no status. */
function apiRetryCause(message: ApiRetryWarningInput): string {
  const kind = message.error ?? "unknown";
  const label =
    kind === "unknown"
      ? undefined
      : (RETRY_ERROR_KIND_LABELS[kind] ?? String(kind).replaceAll("_", " "));
  if (message.error_status !== null) {
    return `HTTP ${message.error_status}${label ? ` (${label})` : ""}.`;
  }
  return label ? `No HTTP status (${label}).` : "Connection error: no HTTP response.";
}

/** The title and the `details` of an `api_retry` warning. The title says the
 *  attempt and, for a `no_response` retry, how long the CLI waited and will
 *  wait. The details say the cause and the wait before the next attempt, e.g.
 *  "HTTP 529 (overloaded). Next attempt in 8s." The details do not repeat the
 *  `no_response` wait. */
export function apiRetryWarning(message: ApiRetryWarningInput): {
  title: string;
  details: string;
} {
  // `no_response` (SDK 0.3.261+): the API sent no response headers
  // within the first-byte window, so this retry waits longer for
  // them. Say so — "attempt 1 of 1" alone reads like a final
  // failure, and the wait is what the user is about to sit through.
  const noResponse = message.no_response
    ? ` No response after ${retrySeconds(message.no_response.waited_ms)}; waiting up to ${retrySeconds(message.no_response.retry_wait_ms)}.`
    : "";
  const title =
    message.error_status === null
      ? `Reconnecting to Claude, attempt ${message.attempt} of ${message.max_retries}.${noResponse}`
      : `Retrying Claude, attempt ${message.attempt} of ${message.max_retries}.${noResponse}`;
  const delay = nextAttemptDelay(message.retry_delay_ms);
  return { title, details: `${apiRetryCause(message)} Next attempt ${delay}.` };
}

/** How a failed request was answered: its HTTP status, and Claude Code's text for the failure. */
type FailedResponse = { status?: number | null; text?: string };

/**
 * Whether the request was refused for something other than the sign-in. Claude
 * Code reports `authentication_failed` for a 403 as for a 401. But a 403 also
 * comes from a firewall in front of the API, such as Cloudflare's "Attention
 * Required!" page, and from the access rules of a gateway or a cloud provider,
 * and these refuse the request after a new sign-in too. A new sign-in fixes
 * only the 403 of a revoked token, which Claude Code's text names ("OAuth token
 * revoked. Please log in again or contact your administrator.").
 */
function isForbidden(
  errorKind: SDKAssistantMessageError | undefined,
  { status, text }: FailedResponse,
): boolean {
  return (
    errorKind === "authentication_failed" && status === 403 && !/\brevoked\b/i.test(text ?? "")
  );
}

export function providerFailureCategory(
  errorKind?: SDKAssistantMessageError,
  isUsageLimit = false,
  response: FailedResponse = {},
): ClaudeFailureKind {
  if (isUsageLimit) return "quota_exhausted";
  if (isForbidden(errorKind, response)) return "forbidden";
  switch (errorKind) {
    case "authentication_failed":
    case "oauth_org_not_allowed":
      return "auth_required";
    case "billing_error":
    case "account_on_hold":
      return "quota_exhausted";
    // 403 `permission_error` with error_code `verification_required` (the
    // organization must verify at the console), and a Bedrock/Vertex/Foundry
    // credential the CLI could not load (transient: it retries, and asks the
    // user to check or refresh the credentials). Both are access failures
    // `/login` does not repair, so they get their own lane rather than
    // `auth_required`'s login action and sticky auth_status recovery.
    case "verification_required":
    case "cloud_credential_error":
      return "access_denied";
    case "rate_limit":
      return "rate_limited";
    case "overloaded":
      return "overloaded";
    case "invalid_request":
    case "model_not_found":
      return "bad_request";
    case "max_output_tokens":
      return "context_exhausted";
    case "server_error":
    case "unknown":
    case undefined:
      return "provider_error";
    default:
      return "provider_error";
  }
}

/** The session failure of an error result at one of Claude Code's limits. */
const LIMIT_FAILURE_CATEGORY = {
  error_max_budget_usd: "budget_exhausted",
  error_max_turns: "context_exhausted",
  error_max_structured_output_retries: "provider_error",
} as const satisfies Record<string, ClaudeFailureKind>;

/** The session failure of a result that failed its work (see `resultEnd`).
 *  `errorKind` and `isUsageLimit` tell of the last assistant message. */
export function resultFailureKind(
  result: SDKResultMessage,
  ended: { error: string; loginRequired: boolean },
  errorKind: SDKAssistantMessageError | undefined,
  isUsageLimit: boolean,
): ClaudeFailureKind {
  if (ended.loginRequired) return "auth_required";
  switch (result.subtype) {
    case "success":
      return providerFailureCategory(errorKind, isUsageLimit, {
        status: result.api_error_status,
        text: ended.error,
      });
    case "error_during_execution":
      return providerFailureCategory(errorKind, isUsageLimit);
    default:
      return LIMIT_FAILURE_CATEGORY[result.subtype];
  }
}
