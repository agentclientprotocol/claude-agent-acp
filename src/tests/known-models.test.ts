import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelInfo, Options } from "@anthropic-ai/claude-agent-sdk";
import {
  forgetKnownModels,
  parseProviderModelsRequest,
  probeKnownModels,
  providerModels,
  type QueryFunction,
} from "../known-models.js";
import { makeMockQuery, startupFailure } from "./helpers.js";

vi.mock("../claude-cli.js", async () => ({
  ...(await vi.importActual<typeof import("../claude-cli.js")>("../claude-cli.js")),
  claudeCliPath: async () => "/fake/claude",
}));

/** The catalog names of the models that the fake Claude Code knows. */
const CATALOG: Record<string, string> = {
  "anthropic/claude-opus-5.5": "Opus 5.5",
  "us.anthropic.claude-opus-5-5-v1:0": "Opus 5.5",
  "claude-sonnet-5-5-20260101": "Sonnet 5.5 (2026-01-01)",
  "anthropic/claude-opus-4.8": "Opus 4.8",
  "claude-opus-4-8": "Opus 4.8",
  "anthropic/claude-sonnet-4.6": "Sonnet 4.6",
};

/** The `resolvedModel` that the fake Claude Code gives the row of a picker row. */
const RESOLVED: Record<string, string> = {
  "claude-sonnet-5-5-20260101": "claude-sonnet-5-5",
};

/** The models that the fake Claude Code retired: they get no row. */
const RETIRED = new Set(["claude-3-5-haiku"]);

/**
 * The rows of the real Claude Code: an alias name, and the catalog name at
 * the start of the description. The description of Haiku has another form.
 */
const BUILT_IN_ROWS: ModelInfo[] = [
  {
    value: "default",
    resolvedModel: "claude-opus-5-5",
    displayName: "Default (recommended)",
    description: "Use the default model (currently Opus 5.5) · $4/$20 per Mtok",
  },
  {
    value: "opus",
    resolvedModel: "claude-opus-5-5",
    displayName: "Opus",
    description: "Opus 5.5 · Best for everyday, complex tasks · $4/$20 per Mtok",
  },
  {
    value: "opus[1m]",
    resolvedModel: "claude-opus-5-5",
    displayName: "Opus",
    description: "Opus 5.5 with 1M context · $4/$20 per Mtok",
  },
  {
    value: "sonnet",
    resolvedModel: "claude-sonnet-5-5",
    displayName: "Sonnet",
    description: "Sonnet 5.5 · Efficient for routine tasks",
  },
  { value: "haiku", resolvedModel: "claude-haiku-5", displayName: "Haiku", description: "Fastest" },
];

/** The real Claude Code gives a picker row of a built-in model no row. */
const BUILT_IN_IDS = new Set(BUILT_IN_ROWS.map((row) => row.resolvedModel));

function pickerModels(options: Options): string[] {
  const settings = options.settings as { modelPicker?: { options: { model: string }[] } };
  return settings?.modelPicker?.options.map((option) => option.model) ?? [];
}

/**
 * A fake `query` of Claude Code: the built-in rows, then a row for each picker
 * row of its settings. A known model gets its catalog name, an unknown model
 * its ID, and a retired model no row.
 */
function fakeQuery(overrides: Record<string, unknown> = {}) {
  const close = vi.fn();
  const options: Options[] = [];
  const query = vi.fn(({ options: probeOptions }: { options: Options }) => {
    options.push(probeOptions);
    return makeMockQuery({
      initializationResult: async () => ({
        models: [
          ...BUILT_IN_ROWS,
          ...pickerModels(probeOptions)
            .filter((model) => !RETIRED.has(model) && !BUILT_IN_IDS.has(model))
            .map((model) => ({
              value: model,
              ...(RESOLVED[model] !== undefined ? { resolvedModel: RESOLVED[model] } : {}),
              displayName: CATALOG[model] ?? model,
              description: "",
            })),
        ],
      }),
      close,
      ...overrides,
    });
  });
  return { query: query as unknown as QueryFunction, calls: query, options, close };
}

afterEach(() => vi.unstubAllEnvs());

describe("probeKnownModels", () => {
  it("knows a candidate that has a row with a display name that is not its ID", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query } = fakeQuery();

    const { knownCandidates } = await probeKnownModels(
      [
        "anthropic/claude-opus-5.5",
        "us.anthropic.claude-opus-5-5-v1:0",
        "claude-opus-99",
        "gpt-6",
        "claude-3-5-haiku",
        "anthropic/claude-opus-5.5",
      ],
      { query },
    );

    expect(knownCandidates).toEqual([
      { id: "anthropic/claude-opus-5.5", name: "Opus 5.5", knownId: "claude-opus-5-5" },
      { id: "us.anthropic.claude-opus-5-5-v1:0", name: "Opus 5.5", knownId: "claude-opus-5-5" },
    ]);
  });

  it("gives each known candidate the id of a known model as its knownId", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query } = fakeQuery();

    const { knownModels, knownCandidates } = await probeKnownModels(
      [
        // The resolvedModel of its row.
        "claude-sonnet-5-5-20260101",
        // The candidate itself: a built-in model, which gets no row.
        "claude-opus-5-5",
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
      {
        id: "claude-sonnet-5-5-20260101",
        name: "Sonnet 5.5 (2026-01-01)",
        knownId: "claude-sonnet-5-5",
      },
      { id: "claude-opus-5-5", name: "Opus 5.5", knownId: "claude-opus-5-5" },
      { id: "anthropic/claude-opus-5.5", name: "Opus 5.5", knownId: "claude-opus-5-5" },
      { id: "anthropic/claude-opus-4.8", name: "Opus 4.8", knownId: "anthropic/claude-opus-4.8" },
      { id: "claude-opus-4-8", name: "Opus 4.8", knownId: "anthropic/claude-opus-4.8" },
      {
        id: "anthropic/claude-sonnet-4.6",
        name: "Sonnet 4.6",
        knownId: "anthropic/claude-sonnet-4.6",
      },
    ]);
    expect(knownModels).toEqual([
      { id: "claude-opus-5-5", name: "Opus 5.5" },
      { id: "claude-sonnet-5-5", name: "Sonnet 5.5" },
      { id: "claude-haiku-5", name: "Haiku" },
      { id: "anthropic/claude-opus-4.8", name: "Opus 4.8" },
      { id: "anthropic/claude-sonnet-4.6", name: "Sonnet 4.6" },
    ]);
  });

  it("gives each built-in model once, with the catalog name of the description of its alias row", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query } = fakeQuery();

    const { knownModels } = await probeKnownModels([], { query });

    // The description of haiku does not start with "Haiku": the model keeps the name of its alias row.
    expect(knownModels).toEqual([
      { id: "claude-opus-5-5", name: "Opus 5.5" },
      { id: "claude-sonnet-5-5", name: "Sonnet 5.5" },
      { id: "claude-haiku-5", name: "Haiku" },
    ]);
  });

  it("runs the probe of the built-in models once for each query function, and probes only the new IDs", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query, calls, options } = fakeQuery();

    await probeKnownModels(["gpt-6"], { query });
    await probeKnownModels(["claude-opus-99", "gpt-6"], { query });

    expect(calls).toHaveBeenCalledTimes(3);
    expect(pickerModels(options[0])).toEqual([]);
    expect(pickerModels(options[1])).toEqual([
      "gpt-6",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5",
    ]);
    expect(pickerModels(options[2])).toEqual(["claude-opus-99"]);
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

  it.each([
    [
      "another env",
      (query: QueryFunction) => probeKnownModels(["gpt-6"], { query, env: { A: "1" } }),
    ],
    [
      "forgetKnownModels",
      (query: QueryFunction) => {
        forgetKnownModels();
        return probeKnownModels(["gpt-6"], { query });
      },
    ],
  ])("probes the built-in models and the IDs again after %s", async (_, again) => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query, options } = fakeQuery();

    await probeKnownModels(["gpt-6"], { query });
    await again(query);

    expect(options.map(pickerModels).slice(2)).toEqual([
      [],
      ["gpt-6", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5"],
    ]);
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
    const { query, options } = fakeQuery();

    await probeKnownModels(["gpt-6"], { query, env: { USER_VAR: "1" } });

    for (const probe of options) {
      expect(probe).toMatchObject({
        settingSources: [],
        persistSession: false,
        pathToClaudeCodeExecutable: "/fake/claude",
        settingsDelivery: "initialize",
      });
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
        { id: "claude-sonnet-5-5", name: "Sonnet 5.5" },
        { id: "claude-haiku-5", name: "Haiku" },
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
