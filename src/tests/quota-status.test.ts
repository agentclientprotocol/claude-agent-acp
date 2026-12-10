import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QuotaStatusUpdateNotification } from "@agentclientprotocol/sdk/unstable";
import type { Query } from "@anthropic-ai/claude-agent-sdk";
import {
  QUOTA_EXCEEDED_ERROR_CODE,
  QuotaStatusReporter,
  isQuotaExceeded,
  quotaExceededError,
} from "../quota-status.js";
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
    const { quota, pushed } = reporter();

    expect(await quota.status()).toEqual({ pools: [] });

    quota.noteRateLimit(
      {
        status: "allowed_warning",
        rateLimitType: "seven_day",
        utilization: 0.64,
        resetsAt: 1700000000,
      },
      undefined,
    );
    quota.noteRateLimit(
      { status: "rejected", rateLimitType: "five_hour", utilization: 1, resetsAt: 1699980000 },
      undefined,
    );
    quota.noteRateLimit(
      {
        status: "allowed",
        rateLimitType: "seven_day_opus",
        utilization: 0.25,
        resetsAt: 1700100000,
      },
      undefined,
    );
    // As Claude Code sends it when the organization turned extra usage off.
    quota.noteRateLimit(
      {
        status: "allowed",
        rateLimitType: "five_hour",
        utilization: 0.1,
        overageStatus: "rejected",
        overageDisabledReason: "org_level_disabled",
      },
      undefined,
    );

    await vi.waitFor(() => expect(pushed).toHaveLength(4));
    expect(pushed[1]?.pools[0]?.state).toBe("exhausted");
    expect(pushed.at(-1)).toEqual({
      pools: [
        {
          poolId: "plan",
          label: "Plan usage",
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
    const { quota, pushed } = reporter();

    quota.noteRateLimit(
      { status: "allowed", rateLimitType: "seven_day", resetsAt: 1700000000 },
      query,
    );

    await vi.waitFor(() => expect(pushed).toHaveLength(2));
    expect(pushed[1]).toEqual({
      pools: [
        {
          poolId: "plan",
          label: "Plan usage",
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
    const { quota, pushed } = reporter(() => query);

    const status = await quota.status();

    expect(read).toHaveBeenCalledWith({ skipBehaviors: true });
    expect(status.pools[1]).toMatchObject({
      poolId: "seven_day_fable",
      state: "exhausted",
      meters: [{ meterId: "seven_day", usedPercent: 100, status: "exceeded" }],
    });
    await vi.waitFor(() => expect(pushed).toEqual([status]));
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
    quota.noteRateLimit(
      { status: "rejected", rateLimitType: "five_hour", resetsAt: NOW + 60 },
      undefined,
    );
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
    quota.noteRateLimit({ status: "rejected", resetsAt: 1700000000 }, undefined);

    const event = {
      status: "allowed_warning" as const,
      rateLimitType: "five_hour" as const,
      utilization: 0.9,
      resetsAt: 1700000000,
    };
    quota.noteRateLimit(event, undefined);
    quota.noteRateLimit(event, undefined);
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

    quota.noteRateLimit({ status: "rejected", rateLimitType: "five_hour", ...overage }, undefined);

    expect((await quota.status()).pools.at(-1)).toEqual({
      poolId: "extra_usage",
      label: "Extra usage",
      state: "exhausted",
      meters,
    });
  });
});

describe("quotaExceededError", () => {
  it("builds a -32003 RequestError with QuotaExceededErrorData and transition keys", () => {
    const rateLimit = {
      status: "rejected" as const,
      rateLimitType: "five_hour" as const,
      resetsAt: 1700000000,
    };
    const error = quotaExceededError(rateLimit, "You've hit your 5-hour limit");
    expect(error.code).toBe(QUOTA_EXCEEDED_ERROR_CODE);
    expect(error.message).toBe("You've hit your 5-hour limit");
    expect(error.data).toEqual({
      poolId: "plan",
      meterId: "five_hour",
      resetsAt: "2023-11-14T22:13:20.000Z",
      errorKind: "rate_limit",
      rateLimit,
    });

    // Without a window, there is no pool or meter to name.
    const windowless = { status: "rejected" as const };
    expect(quotaExceededError(windowless).data).toEqual({
      errorKind: "rate_limit",
      rateLimit: windowless,
    });
  });

  it.each([
    ["a rejected window", "rate_limit", "rejected", true],
    ["a 429 while the window still allows requests", "rate_limit", "allowed_warning", false],
    ["a 429 without a rate_limit_event", "rate_limit", undefined, false],
    ["another failure after a rejected window", "server_error", "rejected", false],
  ] as const)("isQuotaExceeded: %s", (_, errorKind, status, expected) => {
    const rateLimit = status && { status, rateLimitType: "five_hour" as const };
    expect(isQuotaExceeded(errorKind, rateLimit)).toBe(expected);
  });
});
