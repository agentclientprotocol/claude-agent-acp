/**
 * The connection's account quota, shared by the v1 and v2 cores: the
 * `quota/status` answer, the `quota/status_update` pushes, and the `-32003`
 * (Quota exceeded) error of a turn that a rate limit rejected.
 *
 * Two sources fill one snapshot:
 *
 * - Claude Code's `rate_limit_event`, on the turns of every session. Each event
 *   reports one window and its status: the window that limits the request, or
 *   one that crossed a warning threshold. Only a warning carries the usage.
 * - The usage read (`/usage`'s data), through a live session's query after
 *   each event and at each `quota/status`. It reports the usage of every
 *   window, the weekly windows of each model, and the extra usage credits.
 *
 * The SDK marks the usage read experimental. A read that fails, times out or
 * returns another shape keeps the last good read. A window leaves the snapshot
 * once it resets. Before the first session, there is no query to read
 * through, and the snapshot has no pools until the first event or read. The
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
import type {
  Query,
  SDKControlGetUsageResponse,
  SDKRateLimitInfo,
} from "@anthropic-ai/claude-agent-sdk";
import { modelWeeklyWindows, parseUsageResponse, type UsageWindow } from "./usage-markdown.js";
import { raceTimeoutAndAbort } from "./utils.js";

/** The JSON-RPC code of ACP's Quota exceeded error. */
export const QUOTA_EXCEEDED_ERROR_CODE = -32003;

/** How long a usage read can take before the snapshot keeps the last one. */
const USAGE_READ_TIMEOUT_MS = 5_000;

type RateLimitType = NonNullable<SDKRateLimitInfo["rateLimitType"]>;
type RateLimits = NonNullable<SDKControlGetUsageResponse["rate_limits"]>;
type Pool = { poolId: string; label: string };
type Meter = {
  pool: Pool;
  meterId: string;
  label: string;
  /** ISO 8601 duration. */
  window?: string;
};

const PLAN: Pool = { poolId: "plan", label: "Plan usage" };
const EXTRA_USAGE: Pool = { poolId: "extra_usage", label: "Extra usage" };

/** The weekly window of one model, such as "Opus" or "Fable". */
function weekly(model: string): Meter {
  const slug = model.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  return {
    pool: { poolId: `seven_day_${slug}`, label: `${model} weekly` },
    meterId: "seven_day",
    label: "Weekly limit",
    window: "P7D",
  };
}

/** The meter of each window that a `rate_limit_event` names, in display order. */
const WINDOWS: Record<RateLimitType, Meter> = {
  five_hour: { pool: PLAN, meterId: "five_hour", label: "5-hour limit", window: "PT5H" },
  seven_day: { pool: PLAN, meterId: "seven_day", label: "Weekly limit", window: "P7D" },
  seven_day_overage_included: {
    pool: PLAN,
    meterId: "seven_day_overage_included",
    label: "Weekly limit (overage included)",
    window: "P7D",
  },
  seven_day_opus: weekly("Opus"),
  seven_day_sonnet: weekly("Sonnet"),
  overage: { pool: EXTRA_USAGE, meterId: "monthly_cap", label: "Monthly spend limit" },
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

/** The digits of `currency`'s minor unit, such as 2 for USD. Undefined for an unknown code. */
function minorDigits(currency: string): number | undefined {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions()
      .maximumFractionDigits;
  } catch {
    return undefined;
  }
}

/** The meter of a window, from its latest event and its last usage read. */
function quotaMeter(
  meter: Meter,
  event: SDKRateLimitInfo | undefined,
  usage: UsageWindow | undefined,
): QuotaMeter {
  // Usage reads give a percentage, events a fraction: 0.9 is 90%.
  const percent =
    usage?.utilization_precise ??
    usage?.utilization ??
    (event?.utilization !== undefined ? event.utilization * 100 : undefined);
  // The usage read's reset times move by under a second between reads
  // (09:59:59.780, then 10:00:00.066). Whole seconds match the events and keep
  // a repeated read from pushing a new snapshot.
  const resetsMs = usage?.resets_at ? Date.parse(usage.resets_at) : NaN;
  const resetsAt =
    isoTime(event?.resetsAt) ??
    (Number.isFinite(resetsMs) ? isoTime(Math.round(resetsMs / 1000)) : undefined);
  // Claude Code reads a usage of 100 as the limit reached.
  const status = event
    ? METER_STATUS[event.status]
    : (usage?.utilization ?? 0) >= 100
      ? "exceeded"
      : undefined;
  return {
    meterId: meter.meterId,
    label: meter.label,
    ...(percent !== undefined ? { usedPercent: Math.round(percent * 10) / 10 } : {}),
    ...(meter.window ? { window: meter.window } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(status ? { status } : {}),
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
  /** The rate limits of the last good usage read. */
  private usage?: RateLimits;
  /** Aborts the usage reads that started under the previous account. */
  private account = new AbortController();
  /** Numbers the usage reads in start order. */
  private reads = 0;
  /** The latest-started read that stored its answer. */
  private storedRead = 0;
  /** The last snapshot pushed. A client that got none holds no pools. */
  private pushed = JSON.stringify({ pools: [] });

  constructor(
    private readonly options: {
      push: (status: QuotaStatusUpdateNotification) => Promise<void>;
      logger: { error: (...args: unknown[]) => void };
      /** The query of a live session to read the usage through, if any. */
      liveQuery: () => Query | undefined;
    },
  ) {}

  /** `quota/status`: the snapshot after a usage read through a live session. */
  async status(): Promise<QuotaStatusResponse> {
    await this.readUsage(this.options.liveQuery());
    return this.snapshot();
  }

  /**
   * Takes in a `rate_limit_event` of `query`'s session, pushes the snapshot if
   * it changed, and reads the usage that the limits moved to.
   */
  noteRateLimit(info: SDKRateLimitInfo, query: Query | undefined): void {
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
    // Before the read, so that the status reaches the client ahead of a
    // `-32003` for the same event.
    this.push();
    void this.readUsage(query);
  }

  /** The traffic bills another account: the snapshot starts over. */
  reset(): void {
    this.account.abort();
    this.account = new AbortController();
    this.windows.clear();
    this.overage = undefined;
    this.usage = undefined;
    this.push();
  }

  private async readUsage(query: Query | undefined): Promise<void> {
    if (!query) return;
    const run = ++this.reads;
    const { signal } = this.account;
    try {
      const outcome = await raceTimeoutAndAbort(
        // The method name stays visible, so an SDK upgrade that renames or
        // removes it fails to compile.
        query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
        USAGE_READ_TIMEOUT_MS,
        signal,
      );
      if (outcome.type === "aborted") return;
      if (outcome.type === "timeout") throw new Error(`no answer in ${USAGE_READ_TIMEOUT_MS} ms`);
      const usage = parseUsageResponse(outcome.value);
      if (!usage) throw new Error("the response has an unknown shape");
      // An earlier read must not replace the answer of a later one.
      if (run < this.storedRead) return;
      this.storedRead = run;
      this.usage = usage.rate_limits ?? undefined;
      this.push();
    } catch (error) {
      this.options.logger.error(
        `Failed to read the account usage, keeping the last read: ${error}`,
      );
    }
  }

  private snapshot(): QuotaStatusResponse {
    const now = Date.now();
    const rows = new Map<string, { meter: Meter; event?: SDKRateLimitInfo; usage?: UsageWindow }>();
    const row = (meter: Meter) => {
      const key = `${meter.pool.poolId} ${meter.meterId}`;
      let found = rows.get(key);
      if (!found) rows.set(key, (found = { meter }));
      return found;
    };
    // The display order: the plan's windows, then the weekly window of each model.
    for (const meter of Object.values(WINDOWS)) if (meter.pool !== EXTRA_USAGE) row(meter);
    // A window that reset says nothing about the new one. Claude Code likewise
    // drops a rejected event once its window reset.
    for (const [type, info] of this.windows) {
      if (type === "overage" || (info.resetsAt !== undefined && info.resetsAt * 1000 <= now)) {
        continue;
      }
      row(WINDOWS[type]).event = info;
    }
    for (const [meter, window] of this.usageWindows()) {
      if (window.resets_at && Date.parse(window.resets_at) <= now) continue;
      row(meter).usage = window;
    }

    const pools = new Map<string, QuotaPool>();
    for (const { meter, event, usage } of rows.values()) {
      if (!event && !usage) continue;
      let pool = pools.get(meter.pool.poolId);
      if (!pool) {
        pool = { ...meter.pool, state: "available", meters: [] };
        pools.set(pool.poolId, pool);
      }
      const quota = quotaMeter(meter, event, usage);
      pool.meters.push(quota);
      if (quota.status === "exceeded") pool.state = "exhausted";
    }
    const extra = this.extraUsage(now);
    return { pools: [...pools.values(), ...(extra ? [extra] : [])] };
  }

  /** The meter of each window in the last usage read. */
  private usageWindows(): [Meter, UsageWindow][] {
    if (!this.usage) return [];
    const windows: [Meter, UsageWindow | null | undefined][] = [
      [WINDOWS.five_hour, this.usage.five_hour],
      [WINDOWS.seven_day, this.usage.seven_day],
      ...modelWeeklyWindows(this.usage).map(
        ({ model, window }): [Meter, UsageWindow | null | undefined] => [weekly(model), window],
      ),
    ];
    return windows.filter(
      (entry): entry is [Meter, UsageWindow] => entry[1] != null && entry[1].utilization !== null,
    );
  }

  /** The extra usage pool, from the events' overage fields and the read's credits. */
  private extraUsage(now: number): QuotaPool | undefined {
    const credits = this.usage?.extra_usage ?? undefined;
    const reason = this.overage?.overageDisabledReason;
    const unavailable = reason && OVERAGE_UNAVAILABLE[reason];
    let event = this.windows.get("overage");
    if (event?.resetsAt !== undefined && event.resetsAt * 1000 <= now) event = undefined;
    if (unavailable || credits?.is_enabled === false) {
      return {
        ...EXTRA_USAGE,
        ...(unavailable ? { description: unavailable } : {}),
        state: "unavailable",
        meters: [],
      };
    }
    if (!credits && !event && reason !== "out_of_credits" && !this.overage?.overageEnabled) {
      return undefined;
    }
    const meters: QuotaMeter[] = [];
    if (credits || event) {
      const meter = quotaMeter(
        WINDOWS.overage,
        event,
        credits && { utilization: credits.utilization, resets_at: null },
      );
      // The credits are in the currency's minor unit: 1240 is 12.40 USD.
      const currency = credits?.currency ?? undefined;
      const digits = currency ? minorDigits(currency) : undefined;
      const amount = (minor: number | null | undefined) =>
        digits === undefined || minor == null ? undefined : minor / 10 ** digits;
      const used = amount(credits?.used_credits);
      const limit = amount(credits?.monthly_limit);
      meters.push({
        ...meter,
        ...(used !== undefined ? { used } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(currency && (used !== undefined || limit !== undefined)
          ? { unit: currency.toUpperCase() }
          : {}),
      });
    }
    const exhausted = reason === "out_of_credits" || meters[0]?.status === "exceeded";
    return { ...EXTRA_USAGE, state: exhausted ? "exhausted" : "available", meters };
  }

  private push(): void {
    const status = this.snapshot();
    const json = JSON.stringify(status);
    if (json === this.pushed) return;
    this.pushed = json;
    void Promise.resolve()
      .then(() => this.options.push(status))
      .catch((error) => this.options.logger.error("Failed to send quota/status_update:", error));
  }
}
