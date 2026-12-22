import { afterEach, describe, expect, it, vi } from "vitest";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import {
  forgetKnownModels,
  parseProviderModelsRequest,
  probeKnownModels,
  providerModels,
  type QueryFunction,
} from "../known-models.js";
import { catalogRows, makeMockQuery, pickerModels, startupFailure } from "./helpers.js";

/** Set `real` to start the bundled Claude Code instead of a fake path. */
const cli = vi.hoisted(() => ({ real: false }));
vi.mock("../claude-cli.js", async () => {
  const actual = await vi.importActual<typeof import("../claude-cli.js")>("../claude-cli.js");
  return {
    ...actual,
    claudeCliPath: async () => (cli.real ? actual.claudeCliPath() : "/fake/claude"),
  };
});

/** A fake `query` of Claude Code that answers the rows of `catalogRows`. */
function fakeQuery(overrides: Record<string, unknown> = {}) {
  const close = vi.fn();
  const options: Options[] = [];
  const query = vi.fn(({ options: probeOptions }: { options: Options }) => {
    options.push(probeOptions);
    return makeMockQuery({
      initializationResult: async () => ({
        models: catalogRows(probeOptions),
      }),
      close,
      ...overrides,
    });
  });
  return { query: query as unknown as QueryFunction, calls: query, options, close };
}

afterEach(() => {
  vi.unstubAllEnvs();
  forgetKnownModels();
  cli.real = false;
});

describe("probeKnownModels", () => {
  it("knows a candidate whose picker row has a name that is not its ID", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query } = fakeQuery();

    const { knownCandidates } = await probeKnownModels(
      [
        "anthropic/claude-opus-5.5",
        "us.anthropic.claude-opus-5-5-v1:0",
        // Unknown: Claude Code gives them their own ID as the name.
        "claude-opus-99",
        "gpt-6",
        "default",
        // Claude Code gives them no row.
        "claude-3-5-haiku",
        "opus[1m]",
        "sonnet[1m]",
        "anthropic/claude-opus-5.5",
      ],
      { query },
    );

    expect(knownCandidates).toEqual([
      { id: "anthropic/claude-opus-5.5", knownId: "claude-opus-5-5" },
      { id: "us.anthropic.claude-opus-5-5-v1:0", knownId: "claude-opus-5-5" },
    ]);
  });

  it("gives each known candidate the id of a known model as its knownId", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query } = fakeQuery();

    const { knownModels, knownCandidates } = await probeKnownModels(
      [
        // A dated spelling, which Claude Code names like the built-in model.
        "claude-sonnet-5-5-20260101",
        // The names that a built-in row has: its resolvedModel and its value.
        "claude-opus-5-5",
        "fable",
        "sonnet",
        // The known model of the same catalog name.
        "anthropic/claude-opus-5.5",
        // Claude Code knows it, and no known model has its name: it becomes a known model.
        "anthropic/claude-opus-4.8",
        // Another spelling of that model.
        "claude-opus-4-8",
        "anthropic/claude-sonnet-4.6",
      ],
      { query },
    );

    expect(knownCandidates).toEqual([
      { id: "claude-sonnet-5-5-20260101", knownId: "claude-sonnet-5-5" },
      { id: "claude-opus-5-5", knownId: "claude-opus-5-5" },
      { id: "fable", knownId: "claude-fable-5-2" },
      { id: "sonnet", knownId: "claude-sonnet-5-5" },
      { id: "anthropic/claude-opus-5.5", knownId: "claude-opus-5-5" },
      { id: "anthropic/claude-opus-4.8", knownId: "anthropic/claude-opus-4.8" },
      { id: "claude-opus-4-8", knownId: "anthropic/claude-opus-4.8" },
      { id: "anthropic/claude-sonnet-4.6", knownId: "anthropic/claude-sonnet-4.6" },
    ]);
    expect(knownModels).toEqual([
      { id: "claude-opus-5-5", name: "Opus 5.5" },
      { id: "claude-fable-5-2", name: "Fable 5.2" },
      { id: "claude-sonnet-5-5", name: "Sonnet 5.5" },
      { id: "claude-haiku-5-5", name: "Haiku 5.5" },
      { id: "anthropic/claude-opus-4.8", name: "Opus 4.8" },
      { id: "anthropic/claude-sonnet-4.6", name: "Sonnet 4.6" },
    ]);
  });

  it("gives each built-in model once, with the versioned name of its first row", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query } = fakeQuery();

    const { knownModels } = await probeKnownModels([], { query });

    expect(knownModels).toEqual([
      { id: "claude-opus-5-5", name: "Opus 5.5" },
      { id: "claude-fable-5-2", name: "Fable 5.2" },
      { id: "claude-sonnet-5-5", name: "Sonnet 5.5" },
      { id: "claude-haiku-5-5", name: "Haiku 5.5" },
    ]);
  });

  it("runs the probe of the built-in models once, and probes only the new IDs that no built-in row names", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query, calls, options } = fakeQuery();

    await probeKnownModels(["gpt-6", "opus"], { query });
    await probeKnownModels(["claude-opus-99", "gpt-6", "claude-opus-5-5"], { query });

    expect(calls).toHaveBeenCalledTimes(3);
    expect(options.map(pickerModels)).toEqual([[], ["gpt-6"], ["claude-opus-99"]]);
  });

  it("gives the cached answer of a probed ID without a new probe", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query, calls } = fakeQuery();
    const candidates = ["anthropic/claude-opus-5.5", "gpt-6", "anthropic/claude-sonnet-4.6"];

    const first = await probeKnownModels(candidates, { query });
    const probes = calls.mock.calls.length;
    const second = await probeKnownModels([...candidates].reverse(), { query });

    expect(calls).toHaveBeenCalledTimes(probes);
    expect(second.knownCandidates).toEqual([...first.knownCandidates].reverse());
  });

  it("probes the built-in models and the IDs again after forgetKnownModels", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query, options } = fakeQuery();

    await probeKnownModels(["gpt-6"], { query });
    forgetKnownModels();
    await probeKnownModels(["gpt-6"], { query });

    expect(options.map(pickerModels).slice(2)).toEqual([[], ["gpt-6"]]);
  });

  it("probes an ID again after its probe failed", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    let fail = false;
    const { query, options } = fakeQuery();
    const failing = vi.fn((params: { options: Options }) => {
      if (fail) {
        return makeMockQuery({
          initializationResult: async () => {
            throw new Error("spawn failed");
          },
        });
      }
      return (query as unknown as (params: { options: Options }) => unknown)(params);
    }) as unknown as QueryFunction;

    await probeKnownModels([], { query: failing });
    fail = true;
    await expect(probeKnownModels(["gpt-6"], { query: failing })).rejects.toThrow("spawn failed");
    fail = false;
    await probeKnownModels(["gpt-6"], { query: failing });

    expect(options.map(pickerModels).at(-1)).toEqual(["gpt-6"]);
  });

  it("starts Claude Code without settings files, without a session file and with the user env", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    vi.stubEnv("USER_VAR", "1");
    const { query, options } = fakeQuery();

    await probeKnownModels(["gpt-6"], { query });

    for (const probe of options) {
      expect(probe).toMatchObject({
        settingSources: [],
        settings: { disableAllHooks: true },
        strictMcpConfig: true,
        persistSession: false,
        pathToClaudeCodeExecutable: "/fake/claude",
        settingsDelivery: "initialize",
      });
      expect(probe.mcpServers).toEqual({});
      expect(probe.env).toMatchObject({ USER_VAR: "1", CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1" });
    }
  });

  it("closes the query when Claude Code fails to start, and tries the built-in probe again on the next call", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const failure = new Error("spawn failed");
    const { query, calls, close } = fakeQuery({
      initializationResult: async () => {
        throw failure;
      },
    });

    await expect(probeKnownModels(["gpt-6"], { query })).rejects.toBe(failure);
    await expect(probeKnownModels(["gpt-6"], { query })).rejects.toBe(failure);

    expect(calls).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("closes the query after a probe that succeeds", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query, calls, close } = fakeQuery();

    await probeKnownModels(["gpt-6"], { query });

    expect(close).toHaveBeenCalledTimes(calls.mock.calls.length);
  });

  // Checks against the real CLI what `catalogRows` assumes. It needs no
  // sign-in and no network.
  it.skipIf(!process.env.RUN_INTEGRATION_TESTS)(
    "the real Claude Code names a known spelling from its catalog, an unknown ID by the ID, and a built-in ID by its built-in name",
    async () => {
      cli.real = true;

      const { knownModels, knownCandidates } = await probeKnownModels([
        "anthropic/claude-opus-4.8",
        "claude-opus-99",
        "claude-opus-5-5",
      ]);

      expect(knownModels).toContainEqual({
        id: "claude-opus-5-5",
        name: expect.stringMatching(/^Opus 5\.5\b/),
      });
      // The model that Claude Code names "Opus 4.8" is the candidate itself, or
      // the built-in row `claude-opus-4-8` on an account whose picker lists it.
      const opus48 = knownCandidates.find(({ id }) => id === "anthropic/claude-opus-4.8");
      expect(["anthropic/claude-opus-4.8", "claude-opus-4-8"]).toContain(opus48?.knownId);
      expect(knownModels).toContainEqual({
        id: opus48?.knownId,
        name: expect.stringMatching(/^Opus 4\.8\b/),
      });
      expect(knownCandidates).toEqual([
        opus48,
        { id: "claude-opus-5-5", knownId: "claude-opus-5-5" },
      ]);
    },
    65_000,
  );
});

describe("parseProviderModelsRequest", () => {
  it("reads the candidates and ignores the other fields", () => {
    expect(
      parseProviderModelsRequest({ candidateModels: ["gpt-6"], apiType: "anthropic", headers: {} }),
    ).toEqual({ candidateModels: ["gpt-6"] });
    expect(parseProviderModelsRequest({})).toEqual({});
  });

  it.each([
    ["no params", undefined],
    ["an array", []],
    ["a string", "gpt-6"],
    ["candidates that are not an array", { candidateModels: "gpt-6" }],
    ["a candidate that is not a string", { candidateModels: [6] }],
  ])("refuses %s with invalid params", (_, params) => {
    expect(() => parseProviderModelsRequest(params)).toThrow(
      expect.objectContaining({ code: -32602 }),
    );
  });
});

describe("providerModels", () => {
  const logger = { log: vi.fn(), error: vi.fn() };

  it("gives the known models and the known candidates", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query } = fakeQuery();

    expect(await providerModels({ candidateModels: ["gpt-6"] }, logger, { query })).toEqual({
      knownModels: [
        { id: "claude-opus-5-5", name: "Opus 5.5" },
        { id: "claude-fable-5-2", name: "Fable 5.2" },
        { id: "claude-sonnet-5-5", name: "Sonnet 5.5" },
        { id: "claude-haiku-5-5", name: "Haiku 5.5" },
      ],
      knownCandidates: [],
    });
  });

  it("gives the error of a Claude Code that refuses to start", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query } = fakeQuery({
      initializationResult: async () => {
        throw startupFailure("proxy_invalid", "Invalid proxy URL in HTTPS_PROXY");
      },
    });

    await expect(providerModels({}, logger, { query })).rejects.toMatchObject({
      code: -32603,
      message: expect.stringContaining("Invalid proxy URL"),
      data: { startupFailureReason: "proxy_invalid" },
    });
  });

  it("gives the error of an outdated Claude Code that CLAUDE_CODE_EXECUTABLE names", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "/old/claude");
    const failure = "error: unknown option '--initialize-fields=settings'";
    const { query } = fakeQuery({
      initializationResult: async () => {
        throw new Error(failure);
      },
    });

    await expect(providerModels({}, logger, { query })).rejects.toMatchObject({
      code: -32603,
      message: expect.stringContaining("(/old/claude) is too old"),
      data: { details: failure },
    });
  });

  it("gives an internal error for another failure", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query } = fakeQuery({
      initializationResult: async () => {
        throw new Error("spawn failed");
      },
    });

    await expect(providerModels({}, logger, { query })).rejects.toMatchObject({
      code: -32603,
      message: expect.stringContaining("The probe of Claude Code failed"),
    });
    expect(logger.error).toHaveBeenCalled();
  });
});
