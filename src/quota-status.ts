/**
 * The connection's account quota, shared by the v1 and v2 cores: the
 * `quota/status` answer, the `quota/status_update` pushes, and the `-32003`
 * (Quota exceeded) error of a turn that a rate limit rejected.
 *
 * The data comes from Claude Code's `rate_limit_event`. Each event reports one
 * window: the one that limits the request, or one that crossed a warning
 * threshold. The snapshot keeps the latest event of each window until that
 * window resets, and has no pools before the first event. The
 * `_claude/rateLimit` metadata and the `errorKind` and `rateLimit` error data
 * stay for clients that read them.
 */
import {
  RequestError,
  type QuotaMeter,
  type QuotaMeterStatus,
  type QuotaPool,
  type QuotaStatusResponse,
  type QuotaStatusUpdateNotification,
} from "@agentclientprotocol/sdk/unstable";
import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";

/** The JSON-RPC code of ACP's Quota exceeded error. */
export const QUOTA_EXCEEDED_ERROR_CODE = -32003;

type RateLimitType = NonNullable<SDKRateLimitInfo["rateLimitType"]>;
type Window = {
  pool: { poolId: string; label: string };
  meterId: string;
  label: string;
  /** ISO 8601 duration. */
  window?: string;
};

const PLAN = { poolId: "plan", label: "Plan usage" };
const EXTRA_USAGE = { poolId: "extra_usage", label: "Extra usage" };

/** The pool and meter of each window, in display order. */
const WINDOWS: Record<RateLimitType, Window> = {
  five_hour: { pool: PLAN, meterId: "five_hour", label: "5-hour limit", window: "PT5H" },
  seven_day: { pool: PLAN, meterId: "seven_day", label: "Weekly limit", window: "P7D" },
  seven_day_overage_included: {
    pool: PLAN,
    meterId: "seven_day_overage_included",
    label: "Weekly limit (overage included)",
    window: "P7D",
  },
  seven_day_opus: {
    pool: { poolId: "seven_day_opus", label: "Opus weekly" },
    meterId: "seven_day",
    label: "Weekly limit",
    window: "P7D",
  },
  seven_day_sonnet: {
    pool: { poolId: "seven_day_sonnet", label: "Sonnet weekly" },
    meterId: "seven_day",
    label: "Weekly limit",
    window: "P7D",
  },
  overage: { pool: EXTRA_USAGE, meterId: "overage", label: "Extra usage" },
};

/** The description of an `unavailable` extra usage pool, by the reason Claude Code gave. */
const OVERAGE_UNAVAILABLE: Record<
  NonNullable<SDKRateLimitInfo["overageDisabledReason"]>,
  string | undefined
> = {
  overage_not_provisioned: "Extra usage is not set up",
  org_level_disabled: "Disabled by your organization",
  org_level_disabled_until: "Temporarily disabled by your organization",
  org_service_level_disabled: "Disabled by your organization",
  seat_tier_level_disabled: "Disabled for your seat tier",
  member_level_disabled: "Disabled for your account",
  seat_tier_zero_credit_limit: "Zero credit limit for your seat tier",
  group_zero_credit_limit: "Zero credit limit for your group",
  member_zero_credit_limit: "Zero credit limit for your account",
  no_limits_configured: "No extra usage limits configured",
  // Makes the pool `exhausted` instead.
  out_of_credits: undefined,
  // Say nothing about whether extra usage can be used.
  fetch_error: undefined,
  unknown: undefined,
};

const METER_STATUS: Record<SDKRateLimitInfo["status"], QuotaMeterStatus> = {
  allowed: "ok",
  allowed_warning: "warning",
  rejected: "exceeded",
};

/** Unix seconds as RFC 3339. Undefined when Claude Code sent no time. */
function isoTime(seconds: number | undefined): string | undefined {
  return seconds !== undefined && Number.isFinite(seconds)
    ? new Date(seconds * 1000).toISOString()
    : undefined;
}

function meter(window: Window, info: SDKRateLimitInfo): QuotaMeter {
  const resetsAt = isoTime(info.resetsAt);
  return {
    meterId: window.meterId,
    label: window.label,
    // A fraction: 0.9 is 90%.
    ...(info.utilization !== undefined
      ? { usedPercent: Math.round(info.utilization * 1000) / 10 }
      : {}),
    ...(window.window ? { window: window.window } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    status: METER_STATUS[info.status],
  };
}

/**
 * Whether a turn that failed with `errorKind` gets `-32003`: Claude Code
 * reported `rate_limit` and the turn's `rate_limit_event` rejected the
 * request. Any other `rate_limit` failure keeps the internal error: an API 429
 * from a burst of requests is not a used-up quota, and a limit message that
 * came without a `rate_limit_event` names no window to report.
 */
export function isQuotaExceeded(
  errorKind: string | undefined,
  rateLimit: SDKRateLimitInfo | undefined,
): rateLimit is SDKRateLimitInfo {
  return errorKind === "rate_limit" && rateLimit?.status === "rejected";
}

/**
 * The `-32003` error of a turn that {@link isQuotaExceeded}. Its data names the
 * pool and meter of the rejected window, when the event named one, and keeps
 * the `errorKind` and `rateLimit` keys of the internal error it replaces.
 */
export function quotaExceededError(rateLimit: SDKRateLimitInfo, message?: string): RequestError {
  const window = rateLimit.rateLimitType && WINDOWS[rateLimit.rateLimitType];
  const resetsAt = isoTime(rateLimit.resetsAt);
  return new RequestError(QUOTA_EXCEEDED_ERROR_CODE, message || "Quota exceeded", {
    ...(window ? { poolId: window.pool.poolId, meterId: window.meterId } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    errorKind: "rate_limit",
    rateLimit,
  });
}

/** The connection's quota snapshot (see the module comment). */
export class QuotaStatusReporter {
  /** The latest event of each window. */
  private readonly windows = new Map<RateLimitType, SDKRateLimitInfo>();
  /** The latest event that reported on extra usage. */
  private overage?: SDKRateLimitInfo;
  /** The last snapshot pushed. A client that got none holds no pools. */
  private pushed = JSON.stringify({ pools: [] });

  constructor(
    private readonly options: {
      push: (status: QuotaStatusUpdateNotification) => Promise<void>;
      logger: { error: (...args: unknown[]) => void };
    },
  ) {}

  /** The `quota/status` answer: the windows that have not reset yet. */
  status(): QuotaStatusResponse {
    const now = Date.now();
    const pools = new Map<string, QuotaPool>();
    const poolOf = ({ poolId, label }: Window["pool"]) => {
      let pool = pools.get(poolId);
      if (!pool) pools.set(poolId, (pool = { poolId, label, state: "available", meters: [] }));
      return pool;
    };
    for (const [type, window] of Object.entries(WINDOWS) as [RateLimitType, Window][]) {
      const info = this.windows.get(type);
      // A window that reset says nothing about the new one. Claude Code likewise
      // drops a rejected event once its window reset.
      if (!info || (info.resetsAt !== undefined && info.resetsAt * 1000 <= now)) continue;
      const pool = poolOf(window.pool);
      pool.meters.push(meter(window, info));
      if (info.status === "rejected") pool.state = "exhausted";
    }
    const reason = this.overage?.overageDisabledReason;
    const unavailable = reason && OVERAGE_UNAVAILABLE[reason];
    if (reason === "out_of_credits") {
      poolOf(EXTRA_USAGE).state = "exhausted";
    } else if (unavailable) {
      const pool = poolOf(EXTRA_USAGE);
      if (pool.state !== "exhausted") {
        pool.state = "unavailable";
        pool.description = unavailable;
      }
    } else if (this.overage?.overageEnabled) {
      poolOf(EXTRA_USAGE);
    }
    return { pools: [...pools.values()] };
  }

  /** Takes in a `rate_limit_event` and pushes the snapshot if it changed. */
  noteRateLimit(info: SDKRateLimitInfo): void {
    // An event without a window only reports on extra usage.
    if (info.rateLimitType) this.windows.set(info.rateLimitType, info);
    if (
      info.overageStatus !== undefined ||
      info.overageDisabledReason !== undefined ||
      info.overageEnabled !== undefined
    ) {
      this.overage = info;
      // Any event can carry the status and reset of the extra usage window.
      if (info.rateLimitType !== "overage" && info.overageStatus !== undefined) {
        this.windows.set("overage", { status: info.overageStatus, resetsAt: info.overageResetsAt });
      }
    }
    this.push();
  }

  /** The traffic bills another account: the snapshot starts over. */
  reset(): void {
    this.windows.clear();
    this.overage = undefined;
    this.push();
  }

  private push(): void {
    const status = this.status();
    const json = JSON.stringify(status);
    if (json === this.pushed) return;
    this.pushed = json;
    void Promise.resolve()
      .then(() => this.options.push(status))
      .catch((error) => this.options.logger.error("Failed to send quota/status_update:", error));
  }
}
