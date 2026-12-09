/**
 * Connection-scoped account quota reporting for the ACP Quotas and Limits RFD
 * (`quota/status`, `quota/status_update`, and the `-32003` Quota exceeded
 * error), shared by the v1 and v2 cores.
 *
 * Maps Claude Agent SDK `rate_limit_event` payloads into ACP `QuotaPool` /
 * `QuotaMeter` snapshots. Each event carries one window (`five_hour`,
 * `seven_day`, `seven_day_opus`, `seven_day_sonnet`,
 * `seven_day_overage_included`, `overage`) plus optional overage fields, so
 * {@link QuotaStatusReporter} merges observed windows into a full snapshot in
 * display order (`plan`, model-scoped weekly pools, `extra_usage`) and pushes
 * `quota/status_update` only when the snapshot changes.
 *
 * Existing `_claude/rateLimit` session-update metadata and `errorKind` /
 * `rateLimit` error-data keys are preserved alongside the ACP quota fields for
 * clients that still read them during the transition period.
 */
import {
  RequestError,
  type QuotaCapabilities,
  type QuotaMeter,
  type QuotaMeterStatus,
  type QuotaPool,
  type QuotaPoolState,
  type QuotaStatusResponse,
  type QuotaStatusUpdateNotification,
} from "@agentclientprotocol/sdk/unstable";
import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";

/** Empty capability object advertised under `quota` in `initialize`. */
export const QUOTA_CAPABILITY: QuotaCapabilities = {};

/** JSON-RPC error code for ACP `Quota exceeded` (unstable_quota). */
export const QUOTA_EXCEEDED_ERROR_CODE = -32003;

type ReporterLogger = { error: (...args: unknown[]) => void };

export interface QuotaStatusReporterOptions {
  /** Sends `quota/status_update` to the client. */
  push: (params: QuotaStatusUpdateNotification) => Promise<void>;
  logger: ReporterLogger;
}

export interface QuotaTarget {
  poolId: string;
  meterId: string;
}

const PLAN_POOL_ID = "plan";
const EXTRA_USAGE_POOL_ID = "extra_usage";

const PLAN_METER_ORDER = ["five_hour", "seven_day", "seven_day_overage_included", "plan"] as const;

const WINDOW_META: Record<
  NonNullable<SDKRateLimitInfo["rateLimitType"]>,
  { poolId: string; poolLabel: string; meterId: string; meterLabel: string; window?: string }
> = {
  five_hour: {
    poolId: PLAN_POOL_ID,
    poolLabel: "Plan usage",
    meterId: "five_hour",
    meterLabel: "5-hour limit",
    window: "PT5H",
  },
  seven_day: {
    poolId: PLAN_POOL_ID,
    poolLabel: "Plan usage",
    meterId: "seven_day",
    meterLabel: "Weekly limit",
    window: "P7D",
  },
  seven_day_overage_included: {
    poolId: PLAN_POOL_ID,
    poolLabel: "Plan usage",
    meterId: "seven_day_overage_included",
    meterLabel: "Weekly limit (overage included)",
    window: "P7D",
  },
  seven_day_opus: {
    poolId: "seven_day_opus",
    poolLabel: "Opus weekly",
    meterId: "seven_day",
    meterLabel: "Weekly limit",
    window: "P7D",
  },
  seven_day_sonnet: {
    poolId: "seven_day_sonnet",
    poolLabel: "Sonnet weekly",
    meterId: "seven_day",
    meterLabel: "Weekly limit",
    window: "P7D",
  },
  overage: {
    poolId: EXTRA_USAGE_POOL_ID,
    poolLabel: "Extra usage",
    meterId: "overage",
    meterLabel: "Extra usage",
  },
};

const OVERAGE_DISABLED_DESCRIPTIONS: Record<string, string> = {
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
};

const RATE_LIMIT_STATUS_MAP: Record<SDKRateLimitInfo["status"], QuotaMeterStatus> = {
  allowed: "ok",
  allowed_warning: "warning",
  rejected: "exceeded",
};

/** Maps a Claude SDK rate-limit status to an ACP `QuotaMeterStatus`. */
export function mapRateLimitStatus(status: SDKRateLimitInfo["status"]): QuotaMeterStatus {
  return RATE_LIMIT_STATUS_MAP[status];
}

/** Converts a Unix-seconds timestamp to RFC 3339, or undefined when absent/invalid. */
export function resetsAtIso(resetsAt: number | undefined): string | undefined {
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= 0) {
    return undefined;
  }
  return new Date(resetsAt * 1000).toISOString();
}

/** Converts a 0..1 fraction (or >1 over-limit fraction) to a 0..100 percentage. */
export function utilizationToPercent(utilization: number | undefined): number | undefined {
  if (typeof utilization !== "number" || !Number.isFinite(utilization) || utilization < 0) {
    return undefined;
  }
  return Math.round(utilization * 1000) / 10;
}

/** Returns the ACP `(poolId, meterId)` that `info` maps to. */
export function rateLimitTarget(info: SDKRateLimitInfo): QuotaTarget {
  const mapped = info.rateLimitType ? WINDOW_META[info.rateLimitType] : undefined;
  if (mapped) return { poolId: mapped.poolId, meterId: mapped.meterId };
  return { poolId: PLAN_POOL_ID, meterId: PLAN_POOL_ID };
}

/**
 * Whether a turn that failed with `errorKind` is reported as `-32003`: Claude
 * Code reported `rate_limit` and the turn's `rate_limit_event` rejected the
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
 * Builds the `data` payload for a `-32003` (`Quota exceeded`) error from the
 * rejected window. Includes ACP `QuotaExceededErrorData` fields (`poolId`,
 * `meterId`, `resetsAt`) alongside the transition keys (`errorKind`,
 * `rateLimit`) read by existing clients.
 */
export function quotaExceededErrorData(rateLimit: SDKRateLimitInfo): Record<string, unknown> {
  const target = rateLimitTarget(rateLimit);
  const resetsAt = resetsAtIso(rateLimit.resetsAt);
  return {
    poolId: target.poolId,
    meterId: target.meterId,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    errorKind: "rate_limit",
    rateLimit,
  };
}

/**
 * Builds a `-32003` (`Quota exceeded`) {@link RequestError} for a turn that
 * {@link isQuotaExceeded}.
 */
export function quotaExceededError(rateLimit: SDKRateLimitInfo, detail?: string): RequestError {
  return new RequestError(
    QUOTA_EXCEEDED_ERROR_CODE,
    detail || "Quota exceeded",
    quotaExceededErrorData(rateLimit),
  );
}

interface PoolRecord {
  poolId: string;
  label: string;
  description?: string;
  stateOverride?: QuotaPoolState;
  meters: Map<string, QuotaMeter>;
}

/**
 * Holds the connection's latest quota snapshot, updated from Claude SDK
 * `rate_limit_event` messages and reset on account changes.
 */
export class QuotaStatusReporter {
  private readonly pools = new Map<string, PoolRecord>();
  private lastPushedJson: string | undefined;

  constructor(private readonly options: QuotaStatusReporterOptions) {}

  /** Returns the current full snapshot for `quota/status`. */
  status(): QuotaStatusResponse {
    return this.buildSnapshot();
  }

  /**
   * Merges a Claude SDK `rate_limit_event` payload into the connection's
   * snapshot and pushes `quota/status_update` if the snapshot changed.
   */
  noteRateLimit(info: SDKRateLimitInfo): void {
    const mapped = info.rateLimitType ? WINDOW_META[info.rateLimitType] : undefined;
    const poolId = mapped?.poolId ?? PLAN_POOL_ID;
    const poolLabel = mapped?.poolLabel ?? "Plan usage";
    const meterId = mapped?.meterId ?? PLAN_POOL_ID;
    const meterLabel = mapped?.meterLabel;

    const pool = this.ensurePool(poolId, poolLabel);
    const usedPercent = utilizationToPercent(info.utilization);
    const resetsAt = resetsAtIso(info.resetsAt);
    const meter: QuotaMeter = {
      meterId,
      ...(meterLabel ? { label: meterLabel } : {}),
      ...(usedPercent !== undefined ? { usedPercent } : {}),
      ...(mapped?.window ? { window: mapped.window } : {}),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      status: mapRateLimitStatus(info.status),
    };
    pool.meters.set(meterId, meter);

    this.applyOverage(info);
    this.pushIfChanged();
  }

  /**
   * Clears cached quota pools after an account change (`auth/login`,
   * `auth/logout`, or provider switch) and pushes an empty snapshot if a
   * non-empty snapshot was previously sent.
   */
  reset(): void {
    if (this.pools.size === 0) return;
    this.pools.clear();
    this.pushIfChanged();
  }

  private ensurePool(poolId: string, label: string): PoolRecord {
    let pool = this.pools.get(poolId);
    if (!pool) {
      pool = { poolId, label, meters: new Map() };
      this.pools.set(poolId, pool);
    }
    return pool;
  }

  private applyOverage(info: SDKRateLimitInfo): void {
    const hasOverageSignal =
      info.overageStatus !== undefined ||
      info.overageResetsAt !== undefined ||
      info.overageDisabledReason !== undefined ||
      info.rateLimitType === "overage";
    if (!hasOverageSignal) return;

    const extra = this.ensurePool(EXTRA_USAGE_POOL_ID, "Extra usage");
    const reason = info.overageDisabledReason;
    if (reason === "out_of_credits" || info.overageStatus === "rejected") {
      extra.stateOverride = "exhausted";
      extra.description = undefined;
    } else if (reason && reason !== "unknown" && reason !== "fetch_error") {
      extra.stateOverride = "unavailable";
      extra.description = OVERAGE_DISABLED_DESCRIPTIONS[reason];
    } else if (
      info.overageStatus === "allowed" ||
      info.overageStatus === "allowed_warning" ||
      info.overageEnabled === true
    ) {
      extra.stateOverride = "available";
      extra.description = undefined;
    }

    if (info.overageStatus !== undefined || info.overageResetsAt !== undefined) {
      const existing = extra.meters.get("overage");
      const resetsAt = resetsAtIso(info.overageResetsAt) ?? existing?.resetsAt;
      const status = info.overageStatus ? mapRateLimitStatus(info.overageStatus) : existing?.status;
      extra.meters.set("overage", {
        ...(existing ?? { meterId: "overage", label: "Extra usage" }),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(status !== undefined ? { status } : {}),
      });
    }
  }

  private buildSnapshot(): QuotaStatusResponse {
    const orderedPools: QuotaPool[] = [];
    const poolIds = [...this.pools.keys()].sort(
      (a, b) => poolRank(a) - poolRank(b) || a.localeCompare(b),
    );
    for (const id of poolIds) {
      const record = this.pools.get(id)!;
      const meters =
        id === PLAN_POOL_ID
          ? [...record.meters.values()].sort(
              (a, b) => planMeterRank(a.meterId) - planMeterRank(b.meterId),
            )
          : [...record.meters.values()];
      const state: QuotaPoolState =
        record.stateOverride ??
        (meters.some((m) => m.status === "exceeded") ? "exhausted" : "available");
      orderedPools.push({
        poolId: record.poolId,
        label: record.label,
        ...(record.description ? { description: record.description } : {}),
        state,
        meters,
      });
    }
    return { pools: orderedPools };
  }

  private pushIfChanged(): void {
    const snapshot = this.buildSnapshot();
    const serialized = JSON.stringify(snapshot);
    if (serialized === this.lastPushedJson) return;
    this.lastPushedJson = serialized;
    void Promise.resolve()
      .then(() => this.options.push(snapshot))
      .catch((error) => {
        this.options.logger.error("Failed to send quota/status_update:", error);
      });
  }
}

function poolRank(poolId: string): number {
  if (poolId === PLAN_POOL_ID) return 0;
  if (poolId === EXTRA_USAGE_POOL_ID) return 2;
  return 1;
}

function planMeterRank(meterId: string): number {
  const idx = PLAN_METER_ORDER.indexOf(meterId as (typeof PLAN_METER_ORDER)[number]);
  return idx === -1 ? PLAN_METER_ORDER.length : idx;
}
