import { describe, expect, it } from "vitest";
import { readContextWindow } from "../context-window.js";

/** A `getContextUsage` answer, with only the fields the read needs. */
function usage(overrides: Record<string, unknown> = {}) {
  return {
    getContextUsage: async () => ({
      totalTokens: 0,
      rawMaxTokens: 500000,
      ...overrides,
    }),
  } as any;
}

describe("readContextWindow", () => {
  it("returns the window and the auto-compact point from one call", async () => {
    expect(
      await readContextWindow(usage({ autoCompactThreshold: 467000, isAutoCompactEnabled: true })),
    ).toEqual({
      window: 500000,
      autoCompact: { enabled: true, threshold: 467000 },
    });
  });

  it("leaves autoCompact out when Claude Code reports no threshold", async () => {
    expect(await readContextWindow(usage())).toEqual({ window: 500000 });
  });

  it("leaves autoCompact out when the threshold is not positive", async () => {
    expect(
      await readContextWindow(usage({ autoCompactThreshold: 0, isAutoCompactEnabled: true })),
    ).toEqual({ window: 500000 });
  });

  it("keeps the auto-compact point even when no window is reported", async () => {
    expect(
      await readContextWindow(
        usage({
          rawMaxTokens: 0,
          autoCompactThreshold: 467000,
          isAutoCompactEnabled: true,
        }),
      ),
    ).toEqual({
      window: undefined,
      autoCompact: { enabled: true, threshold: 467000 },
    });
  });

  it("reports a disabled auto-compact with its threshold", async () => {
    expect(
      await readContextWindow(usage({ autoCompactThreshold: 467000, isAutoCompactEnabled: false })),
    ).toEqual({
      window: 500000,
      autoCompact: { enabled: false, threshold: 467000 },
    });
  });
});
