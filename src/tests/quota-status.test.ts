import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QuotaStatusUpdateNotification } from "@agentclientprotocol/sdk/unstable";
import type { Query, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import { QuotaStatusReporter, isQuotaExceeded } from "../quota-status.js";
import { usageRead } from "./helpers.js";

/** Unix seconds of the fake clock: before every reset below. */
const NOW = 1699900000;

/** The rate limits of a Max account with a Fable weekly window, as Claude Code 2.1.337 reads them. */
const MAX_LIMITS = {
  five_hour: null,
  seven_day: {
    utilization: 45,
    utilization_precise: 44.8,
    resets_at: "2023-11-14T22:13:20.480732+00:00",
  },
  seven_day_opus: null,
  seven_day_sonnet: null,
  model_scoped: [
    {
      display_name: "Fable",
      utilization: 67,
      utilization_precise: 66.8,
      resets_at: "2023-11-14T22:13:20.480904+00:00",
    },
  ],
  extra_usage: {
    is_enabled: true,
    monthly_limit: 5000,
    used_credits: 1240,
    utilization: 25,
    currency: "USD",
  },
};

/** A query whose usage reads answer `answers` in turn, then the last one again. */
function usageQuery(...answers: Array<() => Promise<unknown>>) {
  const read = vi.fn(() => (answers.length > 1 ? answers.shift()! : answers[0]!)());
  return {
    query: { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: read } as unknown as Query,
    read,
  };
}

function reporter(liveQuery: () => Query | undefined = () => undefined) {
  const pushed: QuotaStatusUpdateNotification[] = [];
  const error = vi.fn();
  const quota = new QuotaStatusReporter({
    push: async (status) => {
      pushed.push(status);
    },
    logger: { error },
    liveQuery,
  });
  return { quota, pushed, error };
}

describe("QuotaStatusReporter", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW * 1000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the latest event of each window, in display order", async () => {
    const { quota } = reporter();

    quota.noteRateLimit({
      status: "allowed_warning",
      rateLimitType: "seven_day",
      utilization: 0.64,
      resetsAt: 1700000000,
    });
    quota.noteRateLimit({
      status: "rejected",
      rateLimitType: "five_hour",
      utilization: 1,
      resetsAt: 1699980000,
    });
    quota.noteRateLimit({
      status: "allowed",
      rateLimitType: "seven_day_opus",
      utilization: 0.25,
      resetsAt: 1700100000,
    });
    // As Claude Code sends it when the organization turned extra usage off.
    quota.noteRateLimit({
      status: "allowed",
      rateLimitType: "five_hour",
      utilization: 0.1,
      overageStatus: "rejected",
      overageDisabledReason: "org_level_disabled",
    });

    expect(await quota.status()).toEqual({
      pools: [
        {
          poolId: "plan",
          label: "Plan usage",
          url: "https://claude.ai/settings/usage",
          state: "available",
          meters: [
            {
              meterId: "five_hour",
              label: "5-hour limit",
              usedPercent: 10,
              window: "PT5H",
              status: "ok",
            },
            {
              meterId: "seven_day",
              label: "Weekly limit",
              usedPercent: 64,
              window: "P7D",
              resetsAt: "2023-11-14T22:13:20.000Z",
              status: "warning",
            },
          ],
        },
        {
          poolId: "seven_day_opus",
          label: "Opus weekly",
          state: "available",
          meters: [
            {
              meterId: "seven_day",
              label: "Weekly limit",
              usedPercent: 25,
              window: "P7D",
              resetsAt: "2023-11-16T02:00:00.000Z",
              status: "ok",
            },
          ],
        },
        {
          poolId: "extra_usage",
          label: "Extra usage",
          description: "Disabled by your organization",
          state: "unavailable",
          meters: [],
        },
      ],
    });
  });

  it("reads the usage of every window after an event, and takes the status from the event", async () => {
    const { query } = usageQuery(async () => usageRead(MAX_LIMITS));
    const { quota, pushed } = reporter(() => query);

    quota.noteRateLimit({ status: "allowed", rateLimitType: "seven_day", resetsAt: 1700000000 });

    await vi.waitFor(() => expect(pushed).toHaveLength(2));
    expect(pushed[1]).toEqual({
      pools: [
        {
          poolId: "plan",
          label: "Plan usage",
          url: "https://claude.ai/settings/usage",
          state: "available",
          meters: [
            {
              meterId: "seven_day",
              label: "Weekly limit",
              usedPercent: 44.8,
              window: "P7D",
              resetsAt: "2023-11-14T22:13:20.000Z",
              status: "ok",
            },
          ],
        },
        {
          poolId: "seven_day_fable",
          label: "Fable weekly",
          state: "available",
          meters: [
            {
              meterId: "seven_day",
              label: "Weekly limit",
              usedPercent: 66.8,
              window: "P7D",
              resetsAt: "2023-11-14T22:13:20.000Z",
            },
          ],
        },
        {
          poolId: "extra_usage",
          label: "Extra usage",
          state: "available",
          meters: [
            {
              meterId: "monthly_cap",
              label: "Monthly spend limit",
              usedPercent: 25,
              used: 12.4,
              limit: 50,
              unit: "USD",
            },
          ],
        },
      ],
    });
  });

  it("answers quota/status after a read through a live session, and marks a full window exceeded", async () => {
    const limits = {
      ...MAX_LIMITS,
      model_scoped: [{ ...MAX_LIMITS.model_scoped[0], utilization: 100, utilization_precise: 100 }],
    };
    const { query, read } = usageQuery(async () => usageRead(limits));
    const { quota } = reporter(() => query);

    const status = await quota.status();

    expect(read).toHaveBeenCalledWith({ skipBehaviors: true });
    expect(status.pools[1]).toMatchObject({
      poolId: "seven_day_fable",
      state: "exhausted",
      meters: [{ meterId: "seven_day", usedPercent: 100, status: "exceeded" }],
    });
  });

  it.each([
    ["a failed read", () => Promise.reject(new Error("CLI gone"))],
    ["a response of another shape", async () => ({ rate_limits: "full" })],
  ])("keeps the last good read after %s", async (_, failure) => {
    const { query } = usageQuery(async () => usageRead(MAX_LIMITS), failure);
    const { quota, error } = reporter(() => query);

    const good = await quota.status();
    expect(good.pools).toHaveLength(3);
    expect(await quota.status()).toEqual(good);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to read the account usage, keeping the last read"),
    );
  });

  it("does not let an earlier read replace a later one, or a read from before a reset land", async () => {
    const answers = [
      Promise.withResolvers<unknown>(),
      Promise.withResolvers<unknown>(),
      Promise.withResolvers<unknown>(),
    ];
    const { query } = usageQuery(...answers.map((answer) => () => answer.promise));
    let live: Query | undefined = query;
    const { quota } = reporter(() => live);
    const weekly = (utilization: number) =>
      usageRead({ seven_day: { utilization, resets_at: "2023-11-14T22:13:20Z" } });

    const earlier = quota.status();
    const later = quota.status();
    answers[1]!.resolve(weekly(50));
    answers[0]!.resolve(weekly(40));
    await Promise.all([earlier, later]);
    live = undefined;
    expect((await quota.status()).pools[0]?.meters[0]?.usedPercent).toBe(50);

    live = query;
    const beforeReset = quota.status();
    quota.reset();
    answers[2]!.resolve(weekly(90));
    expect(await beforeReset).toEqual({ pools: [] });
  });

  it("keeps a warning's percentage over a read already in flight until a newer read succeeds", async () => {
    const pending = Promise.withResolvers<unknown>();
    const limits = (utilization: number) =>
      usageRead({
        five_hour: { utilization, resets_at: "2023-11-14T22:13:20Z" },
        seven_day: MAX_LIMITS.seven_day,
      });
    const { query } = usageQuery(
      () => pending.promise,
      () => Promise.reject(new Error("usage unavailable")),
      async () => limits(93),
    );
    const { quota } = reporter(() => query);

    const beforeWarning = quota.status();
    quota.noteRateLimit({
      status: "allowed_warning",
      rateLimitType: "five_hour",
      utilization: 0.9,
      resetsAt: 1700000000,
    });
    pending.resolve(limits(30));

    expect((await beforeWarning).pools[0]?.meters.map((m) => m.usedPercent)).toEqual([90, 44.8]);
    expect((await quota.status()).pools[0]?.meters[0]?.usedPercent).toBe(93);
  });

  it("keeps the last snapshot when Claude Code reports a new window type", async () => {
    const { quota, pushed } = reporter();
    quota.noteRateLimit({ status: "allowed", rateLimitType: "five_hour" });
    const before = await quota.status();

    const event = {
      status: "allowed_warning",
      rateLimitType: "seven_day_future",
      resetsAt: 1700000000,
    };
    quota.noteRateLimit(event as SDKRateLimitInfo);

    expect(await quota.status()).toEqual(before);
    expect(pushed).toEqual([before]);
  });

  it("takes each window of unifiedWindows when the read has no plan windows", async () => {
    const { query } = usageQuery(async () => usageRead(null));
    const { quota } = reporter(() => query);

    // Windows without a status, as #1830 reports them, a warning as Claude Code
    // 2.1.341 sends it, a malformed window and one of an unknown type.
    quota.noteRateLimit({
      status: "allowed",
      rateLimitType: "five_hour",
      resetsAt: 1700000000,
      unifiedWindows: {
        five_hour: { utilization: 0.125, resetsAt: 1700000000 },
        seven_day: { utilization: 0.37, resetsAt: 1700438400 },
        seven_day_opus: { utilization: 0.9, resetsAt: 1700438400, status: "allowed_warning" },
        seven_day_sonnet: { utilization: "high", status: "allowed" },
        seven_day_fable: { utilization: 0.5, resetsAt: 1700438400, status: "allowed" },
      },
    } as SDKRateLimitInfo);

    expect(await quota.status()).toEqual({
      pools: [
        {
          poolId: "plan",
          label: "Plan usage",
          url: "https://claude.ai/settings/usage",
          state: "available",
          meters: [
            {
              meterId: "five_hour",
              label: "5-hour limit",
              usedPercent: 12.5,
              window: "PT5H",
              resetsAt: "2023-11-14T22:13:20.000Z",
              status: "ok",
            },
            {
              meterId: "seven_day",
              label: "Weekly limit",
              usedPercent: 37,
              window: "P7D",
              resetsAt: "2023-11-20T00:00:00.000Z",
            },
          ],
        },
        {
          poolId: "seven_day_opus",
          label: "Opus weekly",
          state: "available",
          meters: [
            {
              meterId: "seven_day",
              label: "Weekly limit",
              usedPercent: 90,
              window: "P7D",
              resetsAt: "2023-11-20T00:00:00.000Z",
              status: "warning",
            },
          ],
        },
      ],
    });
  });

  it.each([
    ["an allowed window", { status: "allowed" }],
    ["a window without a status", {}],
  ])("keeps the read's percentage over the whole percent of %s", async (_, window) => {
    const { query } = usageQuery(async () => usageRead(MAX_LIMITS));
    const { quota, pushed } = reporter(() => query);
    await quota.status();

    quota.noteRateLimit({
      status: "allowed",
      rateLimitType: "seven_day_opus",
      unifiedWindows: { seven_day: { utilization: 0.45, resetsAt: 1700000000, ...window } },
    } as SDKRateLimitInfo);
    await quota.status();

    expect(pushed.map((status) => status.pools[0]?.meters[0]?.usedPercent)).toEqual([44.8, 44.8]);
  });

  it("drops a window once it resets", async () => {
    const { query } = usageQuery(async () =>
      usageRead({
        model_scoped: [
          {
            display_name: "Fable",
            utilization: 67,
            resets_at: new Date((NOW + 60) * 1000).toISOString(),
          },
        ],
      }),
    );
    const { quota } = reporter(() => query);
    quota.noteRateLimit({ status: "rejected", rateLimitType: "five_hour", resetsAt: NOW + 60 });
    expect((await quota.status()).pools.map((pool) => [pool.poolId, pool.state])).toEqual([
      ["plan", "exhausted"],
      ["seven_day_fable", "available"],
    ]);

    vi.setSystemTime((NOW + 60) * 1000);
    expect(await quota.status()).toEqual({ pools: [] });
  });

  it("does not push an unchanged snapshot, and starts over at reset", async () => {
    const { quota, pushed } = reporter();

    // A reset before any data, and an event without a window, push nothing.
    quota.reset();
    quota.noteRateLimit({ status: "rejected", resetsAt: 1700000000 });

    const event = {
      status: "allowed_warning" as const,
      rateLimitType: "five_hour" as const,
      utilization: 0.9,
      resetsAt: 1700000000,
    };
    quota.noteRateLimit(event);
    quota.noteRateLimit(event);
    await vi.waitFor(() => expect(pushed).toHaveLength(1));

    quota.reset();
    quota.reset();
    await vi.waitFor(() => expect(pushed).toHaveLength(2));
    expect(pushed[1]).toEqual({ pools: [] });
  });

  it.each([
    ["out of credits", { overageDisabledReason: "out_of_credits" }, []],
    [
      "a rejected extra usage window",
      { overageStatus: "rejected" },
      [{ meterId: "monthly_cap", label: "Monthly spend limit", status: "exceeded" }],
    ],
  ] as const)("marks the extra usage pool exhausted for %s", async (_, overage, meters) => {
    const { quota } = reporter();

    quota.noteRateLimit({ status: "rejected", rateLimitType: "five_hour", ...overage });

    expect((await quota.status()).pools.at(-1)).toEqual({
      poolId: "extra_usage",
      label: "Extra usage",
      state: "exhausted",
      meters,
    });
  });

  /** Unix seconds of a reset, and of a later one. */
  const EARLY = 1700000000;
  const LATE = 1700438400;
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const usage = (utilization: number, resetsAt: number) => ({
    utilization,
    resets_at: iso(resetsAt),
  });

  it.each(["seven_day_future", "constructor"])(
    "ignores the unknown window %s but keeps the rest of the event",
    async (rateLimitType) => {
      const { quota } = reporter();
      const rateLimit = {
        status: "rejected",
        rateLimitType,
        resetsAt: EARLY,
        unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: LATE } },
        overageStatus: "allowed",
      } as SDKRateLimitInfo;

      await quota.noteRateLimit(rateLimit);

      expect((await quota.status()).pools).toMatchObject([
        { poolId: "plan", meters: [{ meterId: "five_hour", usedPercent: 25 }] },
        { poolId: "extra_usage", meters: [{ status: "ok" }] },
      ]);
      expect(quota.exceededError(rateLimit).data).toEqual({
        errorKind: "rate_limit",
        rateLimit,
        resetsAt: iso(EARLY),
      });
    },
  );

  it.each([
    [
      "a full weekly window that resets after the rejected one",
      "five_hour",
      EARLY,
      { seven_day: usage(100, LATE) },
      "seven_day",
      LATE,
    ],
    [
      "a full 5-hour window that resets after the rejected one",
      "seven_day",
      EARLY,
      { five_hour: usage(100, LATE) },
      "five_hour",
      LATE,
    ],
    [
      "the rejected window when the other full window resets first",
      "seven_day",
      LATE,
      { five_hour: usage(100, EARLY) },
      "seven_day",
      LATE,
    ],
    [
      "the rejected window when the window that resets later is not full",
      "five_hour",
      EARLY,
      { seven_day: usage(80, LATE) },
      "five_hour",
      EARLY,
    ],
    [
      "the rejected window when only another pool is full",
      "five_hour",
      EARLY,
      { model_scoped: [{ display_name: "Fable", ...usage(100, LATE) }] },
      "five_hour",
      EARLY,
    ],
  ] as const)("names %s", async (_, rejected, resetsAt, limits, meterId, namedReset) => {
    const { query } = usageQuery(async () => usageRead(limits));
    const { quota } = reporter(() => query);
    const rateLimit = { status: "rejected" as const, rateLimitType: rejected, resetsAt };
    // The usage read that the rejected event started.
    await quota.noteRateLimit(rateLimit);

    expect(quota.exceededError(rateLimit).data).toEqual({
      poolId: "plan",
      meterId,
      resetsAt: iso(namedReset),
      errorKind: "rate_limit",
      rateLimit,
    });
  });

  it("names no pool or meter without a window", () => {
    const rateLimit = { status: "rejected" as const };
    const error = reporter().quota.exceededError(rateLimit);
    expect([error.code, error.message]).toEqual([-32003, "Quota exceeded"]);
    expect(error.data).toEqual({ errorKind: "rate_limit", rateLimit });
  });
});

// The v1 and v2 turn tests cover the `-32003` of a rejected window and the
// `-32603` of a 429 without a `rate_limit_event`.
describe("isQuotaExceeded", () => {
  it.each([
    ["a 429 while the window still allows requests", "rate_limit", "allowed_warning"],
    ["another failure after a rejected window", "server_error", "rejected"],
  ] as const)("is not Quota exceeded for %s", (_, errorKind, status) => {
    expect(isQuotaExceeded(errorKind, { status, rateLimitType: "five_hour" })).toBe(false);
  });
});
