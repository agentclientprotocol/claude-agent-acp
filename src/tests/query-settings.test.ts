import { describe, expect, it, vi } from "vitest";
import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { cliPolicySettings, followQueryPolicy } from "../query-settings.js";
import { cliSettingsReport } from "./helpers.js";

describe("cliPolicySettings", () => {
  it.each([
    ["no report", undefined],
    ["a report without sources", { applied: {} }],
    ["a report without a policy tier", cliSettingsReport({ user: { model: "fable" } })],
    [
      "an empty policy tier",
      { ...cliSettingsReport(), sources: [{ source: "policySettings", settings: {} }] },
    ],
  ])("is undefined for %s", (_report, report) => {
    expect(cliPolicySettings(report)).toBeUndefined();
  });
});

describe("followQueryPolicy", () => {
  const follow = async (getSettings: () => Promise<unknown>) => {
    const followCliPolicy = vi.fn(async () => {});
    const logger = { error: vi.fn() };
    const report = await followQueryPolicy(
      { getSettings } as unknown as Query,
      { followCliPolicy },
      logger,
    );
    const [read, current] = followCliPolicy.mock.calls[0] as unknown as [
      () => Promise<unknown>,
      unknown,
    ];
    return { report, read, current, logger };
  };

  it("follows the policy tier of each answer, from one request at the start", async () => {
    const answers = [
      cliSettingsReport({ user: { model: "fable" }, policy: { model: "sonnet" } }),
      cliSettingsReport({ user: { model: "fable" }, policy: { model: "opus" } }),
      cliSettingsReport({ user: { model: "fable" } }),
    ];
    const getSettings = vi.fn(async () => answers.shift());
    const first = answers[0];
    const { report, read, current } = await follow(getSettings);

    expect(report).toBe(first);
    expect(current).toEqual({ model: "sonnet" });
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(await read()).toEqual({ model: "opus" });
    // The policy is gone.
    expect(await read()).toBeUndefined();
  });

  it("logs a request that fails and reports no policy", async () => {
    const failure = new Error("get_settings is not available on this connection");
    const { report, read, current, logger } = await follow(async () => {
      throw failure;
    });

    expect(report).toBeUndefined();
    expect(current).toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), failure);
    expect(await read()).toBeUndefined();
  });
});
