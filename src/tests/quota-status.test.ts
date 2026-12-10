import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QuotaStatusUpdateNotification } from "@agentclientprotocol/sdk/unstable";
import {
  QUOTA_EXCEEDED_ERROR_CODE,
  QuotaStatusReporter,
  isQuotaExceeded,
  quotaExceededError,
} from "../quota-status.js";

/** Unix seconds of the fake clock: before every `resetsAt` below. */
const NOW = 1699900000;

function reporter() {
  const pushed: QuotaStatusUpdateNotification[] = [];
  const quota = new QuotaStatusReporter({
    push: async (status) => {
      pushed.push(status);
    },
    logger: { error: vi.fn() },
  });
  return { quota, pushed };
}

describe("QuotaStatusReporter", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW * 1000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts empty and keeps the latest event of each window, in display order", async () => {
    const { quota, pushed } = reporter();

    expect(quota.status()).toEqual({ pools: [] });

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
    quota.noteRateLimit({
      status: "allowed",
      rateLimitType: "five_hour",
      utilization: 0.1,
      overageDisabledReason: "org_level_disabled",
    });

    await vi.waitFor(() => expect(pushed).toHaveLength(4));
    expect(pushed[1]?.pools[0]?.state).toBe("exhausted");

    const latest = quota.status();
    expect(pushed.at(-1)).toEqual(latest);
    expect(latest).toEqual({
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

  it("drops a window once it resets", async () => {
    const { quota, pushed } = reporter();
    quota.noteRateLimit({ status: "rejected", rateLimitType: "five_hour", resetsAt: NOW + 60 });
    expect(quota.status().pools[0]?.state).toBe("exhausted");

    vi.setSystemTime((NOW + 60) * 1000);
    expect(quota.status()).toEqual({ pools: [] });

    // The next event can name another window.
    quota.noteRateLimit({ status: "allowed", rateLimitType: "seven_day", resetsAt: NOW + 3600 });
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
              window: "P7D",
              resetsAt: "2023-11-13T19:26:40.000Z",
              status: "ok",
            },
          ],
        },
      ],
    });
  });

  it("does not push an unchanged snapshot, and starts over at reset", async () => {
    const { quota, pushed } = reporter();

    // A reset before any data, and an event without a window, push nothing.
    quota.reset();
    quota.noteRateLimit({ status: "rejected", resetsAt: 1700000000 });
    expect(quota.status()).toEqual({ pools: [] });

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
    expect(quota.status()).toEqual({ pools: [] });
  });

  it.each([
    ["out of credits", { overageStatus: "rejected", overageDisabledReason: "out_of_credits" }],
    ["a rejected overage window", { overageStatus: "rejected" }],
  ] as const)("marks the extra usage pool exhausted for %s", (_, overage) => {
    const { quota } = reporter();

    quota.noteRateLimit({ status: "rejected", rateLimitType: "five_hour", ...overage });

    expect(quota.status().pools.at(-1)).toEqual({
      poolId: "extra_usage",
      label: "Extra usage",
      state: "exhausted",
      meters: [{ meterId: "overage", label: "Extra usage", status: "exceeded" }],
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
