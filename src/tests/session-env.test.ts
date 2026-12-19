import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionEnv } from "../session-env.js";

describe("createSessionEnv", () => {
  const upper = "CLAUDE_CODE_ENABLE_TODO_TOOLS";
  const lower = upper.toLowerCase();

  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [{}, { [lower]: "0" }, "0"],
    [{ [upper]: "1" }, { [lower]: "" }, ""],
    [{ [lower]: "false" }, {}, "false"],
    [{ [lower]: "0" }, { [upper]: "1" }, "1"],
  ] as const)(
    "passes one Windows todo switch for process %j and client %j",
    (inherited, client, expected) => {
      vi.stubGlobal("process", {
        ...process,
        platform: "win32",
        env: { ...inherited, Other: "a" },
      });
      const env = createSessionEnv({ ...client, other: "b" }, {});

      expect(env[upper]).toBe(expected);
      expect(env).not.toHaveProperty(lower);
      expect(env).toMatchObject({ Other: "a", other: "b" });
    },
  );

  it("keeps differently cased names distinct on Linux", () => {
    vi.stubGlobal("process", { ...process, platform: "linux", env: {} });
    expect(createSessionEnv({ [lower]: "0" }, {})).toMatchObject({ [upper]: "1", [lower]: "0" });
  });
});
