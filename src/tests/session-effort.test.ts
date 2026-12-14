import { describe, expect, it, vi } from "vitest";
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { withEffortInEffect } from "../session-effort.js";

describe("withEffortInEffect", () => {
  /** A query whose Claude Code runs the effort `inEffect`. */
  const queryRunning = (inEffect: string | undefined) => ({
    getSettings: vi.fn(async () => ({
      applied: inEffect === undefined ? {} : { effort: inEffect },
    })),
  });
  const options = (currentValue: string): SessionConfigOption[] => [
    { id: "model", name: "Model", type: "select", currentValue: "default", options: [] },
    {
      id: "effort",
      name: "Effort",
      type: "select",
      currentValue,
      options: ["default", "low", "medium", "high"].map((value) => ({ value, name: value })),
    },
  ];
  const shown = (configOptions: SessionConfigOption[]) =>
    configOptions.find((option) => option.id === "effort")?.currentValue;

  it.each([
    { name: "shows the level that Claude Code runs", inEffect: "medium", then: "medium" },
    { name: "keeps the level when Claude Code reports none", inEffect: undefined, then: "high" },
    // The model's option does not list `max`.
    { name: "keeps the level for one that it does not list", inEffect: "max", then: "high" },
  ])("$name", async ({ inEffect, then }) => {
    expect(shown(await withEffortInEffect(queryRunning(inEffect), () => options("high")))).toBe(
      then,
    );
  });

  it.each([
    { name: "a listed level", query: queryRunning("medium"), description: "medium" },
    { name: "no level", query: queryRunning(undefined), description: undefined },
    { name: "an unlisted level", query: queryRunning("max"), description: undefined },
    {
      name: "a failed lookup",
      query: { getSettings: vi.fn().mockRejectedValue(new Error()) },
      description: undefined,
    },
  ])("updates Default for $name", async ({ query, description }) => {
    const input = options("default");
    const effort = input[1];
    if (effort.type !== "select" || !("value" in effort.options[0])) throw new Error();
    effort.options[0].description = "old";
    const result = await withEffortInEffect(query, () => input);
    expect(shown(result)).toBe("default");
    expect(result[1]).toMatchObject({
      options: expect.arrayContaining([{ value: "default", name: "default", description }]),
    });
  });

  it("keeps a level picked while Claude Code answers", async () => {
    let current = options("default");
    const query = {
      getSettings: vi.fn(async () => {
        current = options("low");
        return { applied: { effort: "high" } };
      }),
    };
    expect(await withEffortInEffect(query, () => current)).toBe(current);
  });

  it("does not ask without an effort option", async () => {
    const query = queryRunning("high");
    const input = options("high").slice(0, 1);
    expect(await withEffortInEffect(query, () => input)).toBe(input);
    expect(query.getSettings).not.toHaveBeenCalled();
  });
});
