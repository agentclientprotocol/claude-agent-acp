import { describe, expect, it, vi } from "vitest";
import type { QuotaStatusUpdateNotification } from "@agentclientprotocol/sdk/unstable";
import {
  QUOTA_EXCEEDED_ERROR_CODE,
  QuotaStatusReporter,
  isQuotaExceeded,
  quotaExceededError,
} from "../quota-status.js";

describe("QuotaStatusReporter", () => {
  it("starts empty and merges rate_limit_event windows into ordered pools", async () => {
    const pushed: QuotaStatusUpdateNotification[] = [];
    const reporter = new QuotaStatusReporter({
      push: async (status) => {
        pushed.push(status);
      },
      logger: { error: vi.fn() },
    });

    expect(reporter.status()).toEqual({ pools: [] });

    reporter.noteRateLimit({
      status: "allowed_warning",
      rateLimitType: "seven_day",
      utilization: 0.64,
      resetsAt: 1700000000,
    });
    reporter.noteRateLimit({
      status: "rejected",
      rateLimitType: "five_hour",
      utilization: 1,
      resetsAt: 1699980000,
    });
    reporter.noteRateLimit({
      status: "allowed",
      rateLimitType: "seven_day_opus",
      utilization: 0.25,
      resetsAt: 1700100000,
    });
    reporter.noteRateLimit({
      status: "allowed",
      rateLimitType: "five_hour",
      utilization: 0.1,
      overageDisabledReason: "org_level_disabled",
    });

    await vi.waitFor(() => expect(pushed).toHaveLength(4));

    const latest = reporter.status();
    expect(pushed.at(-1)).toEqual(latest);
    expect(latest.pools.map((p) => p.poolId)).toEqual(["plan", "seven_day_opus", "extra_usage"]);
    expect(latest.pools[0]).toEqual({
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
    });
    expect(latest.pools[1]).toEqual({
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
    });
    expect(latest.pools[2]).toEqual({
      poolId: "extra_usage",
      label: "Extra usage",
      description: "Disabled by your organization",
      state: "unavailable",
      meters: [],
    });
  });

  it("suppresses duplicate quota/status_update notifications and resets on account change", async () => {
    const pushed: QuotaStatusUpdateNotification[] = [];
    const reporter = new QuotaStatusReporter({
      push: async (status) => {
        pushed.push(status);
      },
      logger: { error: vi.fn() },
    });

    // Reset before any data does not push.
    reporter.reset();

    const event = {
      status: "allowed_warning" as const,
      rateLimitType: "five_hour" as const,
      utilization: 0.9,
      resetsAt: 1700000000,
    };
    reporter.noteRateLimit(event);
    reporter.noteRateLimit(event);
    await vi.waitFor(() => expect(pushed).toHaveLength(1));

    reporter.reset();
    reporter.reset();
    await vi.waitFor(() => expect(pushed).toHaveLength(2));
    expect(pushed[1]).toEqual({ pools: [] });
    expect(reporter.status()).toEqual({ pools: [] });
  });

  it("marks plan pool exhausted when any meter is rejected and handles omitted rateLimitType", () => {
    const reporter = new QuotaStatusReporter({
      push: async () => {},
      logger: { error: vi.fn() },
    });

    reporter.noteRateLimit({
      status: "rejected",
      resetsAt: 1700000000,
      utilization: 1,
    });

    expect(reporter.status()).toEqual({
      pools: [
        {
          poolId: "plan",
          label: "Plan usage",
          state: "exhausted",
          meters: [
            {
              meterId: "plan",
              usedPercent: 100,
              resetsAt: "2023-11-14T22:13:20.000Z",
              status: "exceeded",
            },
          ],
        },
      ],
    });
  });
  it.each([
    ["out of credits", { overageStatus: "rejected", overageDisabledReason: "out_of_credits" }],
    ["a rejected overage window", { overageStatus: "rejected" }],
  ] as const)("marks the extra usage pool exhausted for %s", (_, overage) => {
    const reporter = new QuotaStatusReporter({
      push: async () => {},
      logger: { error: vi.fn() },
    });

    reporter.noteRateLimit({ status: "rejected", rateLimitType: "five_hour", ...overage });

    expect(reporter.status().pools.at(-1)).toEqual({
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
