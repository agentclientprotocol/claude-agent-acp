import { describe, expect, it, vi } from "vitest";
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { withEffortInEffect } from "../session-effort.js";

describe("withEffortInEffect", () => {
  /** A query whose Claude Code runs the effort `inEffect`. */
  const queryRunning = (inEffect: string | undefined) => ({
    getSettings: vi.fn(async () => ({ applied: { effort: inEffect } })),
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
    expect(shown(await withEffortInEffect(queryRunning(inEffect), options("high")))).toBe(then);
  });

  it("keeps Default without asking which level runs", async () => {
    const query = queryRunning("medium");

    expect(shown(await withEffortInEffect(query, options("default")))).toBe("default");
    expect(query.getSettings).not.toHaveBeenCalled();
  });
});
