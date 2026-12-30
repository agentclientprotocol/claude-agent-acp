import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { query, type ModelInfo, type Query } from "@anthropic-ai/claude-agent-sdk";
import {
  applyAvailableModelsAllowlist,
  buildModelConfigOption,
  getAvailableModels,
  modelRows,
} from "../session-model.js";
import { cliSettingsReport } from "./helpers.js";

const OPUS: ModelInfo = {
  value: "opus[1m]",
  resolvedModel: "claude-opus-5[1m]",
  displayName: "Opus (1M context)",
  description: "Opus 5 with 1M context · Best for everyday, complex tasks",
};

describe("versioned model display names", () => {
  beforeEach(() => vi.stubEnv("ANTHROPIC_MODEL", undefined));
  afterEach(() => vi.unstubAllEnvs());

  it("adds standard-family versions and preserves model identity and recommendation", async () => {
    const models: ModelInfo[] = [
      { ...OPUS, value: "default", displayName: "Default (recommended)" },
      OPUS,
      { value: "sonnet[1m]", displayName: "Sonnet 5 (1M context)", description: "" },
      { value: "custom", displayName: "Custom Opus (1M context)", description: "" },
    ];
    const setModel = vi.fn();
    const state = await getAvailableModels(
      { setModel } as unknown as Query,
      models,
      models,
      { getSettings: () => ({}) },
      { log: vi.fn(), error: vi.fn() },
      false,
      "model-presentation-test",
    );

    expect(state.availableModels).toEqual(
      models.map((model) => ({
        modelId: model.value,
        name: model === OPUS ? "Opus 5" : model.displayName,
        description: model.description,
      })),
    );
    expect(buildModelConfigOption(state, models, true)).toMatchObject({
      currentValue: "opus[1m]",
      _meta: { jetbrains: { air: { recommendedValue: "opus[1m]" } } },
      options: expect.arrayContaining([
        { value: "opus[1m]", name: "Opus 5", description: OPUS.description },
      ]),
    });
    expect(OPUS.displayName).toBe("Opus (1M context)");
    expect(setModel).not.toHaveBeenCalled();
  });

  it("adds major and minor versions without changing custom or already-versioned names", async () => {
    const models: ModelInfo[] = [
      {
        value: "sonnet",
        resolvedModel: "claude-sonnet-5",
        displayName: "Sonnet",
        description: "Sonnet 5 · Efficient for routine tasks",
      },
      {
        value: "haiku",
        resolvedModel: "claude-haiku-4-5-20251001",
        displayName: "Claude Haiku",
        description: "Fast",
      },
      {
        value: "fable",
        resolvedModel: "claude-fable-5-1",
        displayName: "Fable",
        description: "Fable 5.1 · Creative model",
      },
      {
        value: "opus[1m]",
        resolvedModel: "claude-opus-5[1m]",
        displayName: "Opus 5 (1M context)",
        description: "",
      },
      { value: "custom", displayName: "My Sonnet", description: "" },
      { value: "future", displayName: "Haiku (1M context)", description: "" },
      { value: "custom-versioned", displayName: "Fable 5.1 (1M context)", description: "" },
    ];
    const state = await getAvailableModels(
      {} as Query,
      models,
      models,
      { getSettings: () => ({}) },
      { log: vi.fn(), error: vi.fn() },
      false,
      "model-presentation-test",
    );

    expect(state.availableModels.map((model) => model.name)).toEqual([
      "Sonnet 5",
      "Claude Haiku 4.5",
      "Fable 5.1",
      "Opus 5 (1M context)",
      "My Sonnet",
      "Haiku (1M context)",
      "Fable 5.1 (1M context)",
    ]);
  });

  it("does not override a present resolved model with conflicting fallback metadata", async () => {
    const models: ModelInfo[] = [
      {
        value: "sonnet-9",
        resolvedModel: "provider-default",
        displayName: "Sonnet",
        description: "Sonnet 8 · Stale description",
      },
      {
        value: "haiku-9",
        resolvedModel: "claude-opus-5",
        displayName: "Haiku",
        description: "Haiku 8 · Different resolved family",
      },
      {
        value: "fable-9",
        resolvedModel:
          "arn:aws:bedrock:us-east-1:123456789012:inference-profile/custom-provider-route",
        displayName: "Fable",
        description: "Fable 8 · Opaque provider route",
      },
    ];
    const originalModels = structuredClone(models);

    const state = await getAvailableModels(
      {} as Query,
      models,
      models,
      { getSettings: () => ({}) },
      { log: vi.fn(), error: vi.fn() },
      false,
      "model-presentation-test",
    );

    expect(state.availableModels).toEqual(
      models.map((model) => ({
        modelId: model.value,
        name: model.displayName,
        description: model.description,
      })),
    );
    expect(models).toEqual(originalModels);
  });

  it("keeps description and value fallbacks when resolvedModel is absent", async () => {
    const models: ModelInfo[] = [
      {
        value: "sonnet-alias",
        displayName: "Sonnet",
        description: "Sonnet 5 · Description fallback",
      },
      {
        value: "claude-haiku-4-5",
        displayName: "Claude Haiku",
        description: "",
      },
    ];
    const originalModels = structuredClone(models);

    const state = await getAvailableModels(
      {} as Query,
      models,
      models,
      { getSettings: () => ({}) },
      { log: vi.fn(), error: vi.fn() },
      false,
      "model-presentation-test",
    );

    expect(state.availableModels).toEqual([
      {
        modelId: "sonnet-alias",
        name: "Sonnet 5",
        description: "Sonnet 5 · Description fallback",
      },
      {
        modelId: "claude-haiku-4-5",
        name: "Claude Haiku 4.5",
        description: "",
      },
    ]);
    expect(models).toEqual(originalModels);
  });

  it("only moves the context hint out of the name when the description retains it", async () => {
    const models: ModelInfo[] = [
      {
        value: "opus-described[1m]",
        resolvedModel: "claude-opus-5[1m]",
        displayName: "Opus 5 (1M context)",
        description: "Opus 5 with 1M context",
      },
      {
        value: "opus-undescribed[1m]",
        resolvedModel: "claude-opus-5[1m]",
        displayName: "Opus 5 (1M context)",
        description: "",
      },
      {
        value: "fable-undescribed[1m]",
        resolvedModel: "claude-fable-5-1[1m]",
        displayName: "Fable (1M context)",
        description: "",
      },
    ];
    const state = await getAvailableModels(
      {} as Query,
      models,
      models,
      { getSettings: () => ({}) },
      { log: vi.fn(), error: vi.fn() },
      false,
      "model-presentation-test",
    );

    expect(state.availableModels.map((model) => model.name)).toEqual([
      "Opus 5",
      "Opus 5 (1M context)",
      "Fable 5.1 (1M context)",
    ]);
  });

  it("keeps the suffix if another selectable model is already named Opus", async () => {
    const models = [OPUS, { ...OPUS, value: "opus", displayName: "Opus" }];
    const state = await getAvailableModels(
      {} as Query,
      models,
      models,
      { getSettings: () => ({}) },
      { log: vi.fn(), error: vi.fn() },
      false,
      "model-presentation-test",
    );
    expect(state.availableModels.map((model) => model.name)).toEqual(["Opus (1M context)", "Opus"]);
  });

  it("describes the default row by the versioned name of the model it runs", () => {
    // The rows of Claude Code 2.1.355 for an API key.
    const models: ModelInfo[] = [
      {
        value: "default",
        resolvedModel: "claude-opus-5-6",
        displayName: "Default (recommended)",
        description: "Use the default model (currently Opus 5.6) · $4/$20 per Mtok",
      },
      {
        value: "opus",
        resolvedModel: "claude-opus-5-6",
        displayName: "Opus",
        description: "Opus 5.6 · For complex work and everyday tasks · $4/$20 per Mtok",
      },
    ];
    expect(
      buildModelConfigOption(
        { availableModels: modelRows(models), currentModelId: "default" },
        models,
        false,
      ),
    ).toMatchObject({
      options: [
        { value: "default", name: "Default (recommended)", description: "Opus 5.6" },
        { value: "opus", name: "Opus 5.6" },
      ],
    });
  });

  it("distinguishes allowlisted aliases and pins that inherit the same SDK label", async () => {
    const sdkModels: ModelInfo[] = [
      { value: "default", displayName: "Default (recommended)", description: "" },
      {
        value: "opus",
        resolvedModel: "claude-opus-5-5",
        displayName: "Opus 5.5",
        description: "For complex work and everyday tasks",
      },
      { value: "haiku", displayName: "Haiku", description: "Fast" },
    ];
    const ids = ["claude-opus-5-5[1m]", "claude-opus-5-5", "opus[1m]", "opus", "haiku"];
    const models = await applyAvailableModelsAllowlist(sdkModels, ids);
    const setModel = vi.fn();
    const state = await getAvailableModels(
      { setModel } as unknown as Query,
      models,
      sdkModels,
      { getSettings: () => ({}) },
      { log: vi.fn(), error: vi.fn() },
      false,
      "model-presentation-test",
    );

    const expected = [
      "Default (recommended)",
      ...ids.slice(0, 4).map((id) => `Opus 5.5 (${id})`),
      "Haiku",
    ];
    expect(state.availableModels.map((model) => model.name)).toEqual(expected);
    expect(state.availableModels.map((model) => model.modelId)).toEqual(["default", ...ids]);
    expect(state.currentModelId).toBe("default");
    expect(state.availableModels.slice(1, 5).map((model) => model.description)).toEqual(
      Array(4).fill(sdkModels[1].description),
    );
    const option = buildModelConfigOption(state, models, false);
    expect(option).toMatchObject({ currentValue: "default" });
    expect(option.type === "select" && option.options.map((model) => model.name)).toEqual(expected);
    expect(sdkModels[1].displayName).toBe("Opus 5.5");
    expect(setModel).not.toHaveBeenCalled();
  });

  it("distinguishes identical custom labels without changing their model IDs", async () => {
    const models: ModelInfo[] = [
      { value: "provider-a", displayName: "My model", description: "First endpoint" },
      { value: "provider-b", displayName: "My model", description: "Second endpoint" },
    ];
    const state = await getAvailableModels(
      {} as Query,
      models,
      models,
      { getSettings: () => ({}) },
      { log: vi.fn(), error: vi.fn() },
      false,
      "model-presentation-test",
    );
    expect(state.availableModels).toEqual([
      { modelId: "provider-a", name: "My model (provider-a)", description: "First endpoint" },
      { modelId: "provider-b", name: "My model (provider-b)", description: "Second endpoint" },
    ]);
  });
});

describe("model option currentValue is one of its options", () => {
  const DEFAULT: ModelInfo = { ...OPUS, value: "default", displayName: "Default (recommended)" };
  const SONNET: ModelInfo = {
    value: "sonnet",
    resolvedModel: "claude-sonnet-5",
    displayName: "Sonnet 5",
    description: "Sonnet",
  };
  const listed = [DEFAULT, OPUS, SONNET];
  const availableModels = listed.map((model) => ({
    modelId: model.value,
    name: model.displayName,
    description: model.description,
  }));
  const values = (option: ReturnType<typeof buildModelConfigOption>) =>
    option.type === "select"
      ? option.options.map((entry) => ("value" in entry ? entry.value : entry.group))
      : [];

  it("lists an off-list current model after the listed models", () => {
    const offList: ModelInfo = {
      value: "claude-opus-4-1",
      displayName: "claude-opus-4-1",
      description: "",
    };
    for (const useRecommendedValue of [false, true]) {
      const option = buildModelConfigOption(
        { availableModels, currentModelId: offList.value },
        [...listed, offList],
        useRecommendedValue,
      );
      expect(option.currentValue).toBe("claude-opus-4-1");
      expect(option.type === "select" && option.options.at(-1)).toEqual({
        value: "claude-opus-4-1",
        name: "claude-opus-4-1",
        description: undefined,
      });
    }
  });

  it("names an off-list current model with no model info by its id", () => {
    const option = buildModelConfigOption(
      { availableModels, currentModelId: "claude-haiku-9" },
      listed,
      false,
    );
    expect(option.currentValue).toBe("claude-haiku-9");
    expect(values(option)).toEqual(["default", "opus[1m]", "sonnet", "claude-haiku-9"]);
  });

  it("adds no entry while the current model is listed", () => {
    const option = buildModelConfigOption(
      { availableModels, currentModelId: "sonnet" },
      listed,
      false,
    );
    expect(values(option)).toEqual(["default", "opus[1m]", "sonnet"]);
  });

  it("maps a current default onto the listed recommended model", () => {
    const option = buildModelConfigOption(
      { availableModels, currentModelId: "default" },
      listed,
      true,
    );
    expect(option.currentValue).toBe("opus[1m]");
    expect(values(option)).toEqual(["opus[1m]", "sonnet"]);
  });
});

// Account-dependent model availability requires the same authenticated environment
// as the adapter. No prompt is sent: inspect only the SDK initialization response.
it.skipIf(!process.env.RUN_INTEGRATION_TESTS)(
  "the real SDK exposes one plain Opus row",
  async () => {
    let finishInput!: () => void;
    const inputGate = new Promise<void>((resolve) => {
      finishInput = resolve;
    });
    // Keep stdin open for initialization without ever submitting a prompt.
    // eslint-disable-next-line require-yield
    async function* input() {
      await inputGate;
    }
    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), 25000);
    const q = query({ prompt: input(), options: { persistSession: false, abortController } });
    try {
      const { models } = await q.initializationResult();
      // Only alias rows ("opus", "opus[1m]"). The catalogue also lists pinned
      // older versions such as "claude-opus-4-8"; those are separate models.
      const opusModels = models.filter((model) => /^opus\b/i.test(model.value));
      expect(opusModels).toHaveLength(1);
      // CLI 2.1.283 dropped the "[1m]" / "(1M context)" spelling from the Opus
      // row: Opus is natively 1M, so the row names the plain model.
      expect(opusModels[0]).toMatchObject({
        value: "opus",
        displayName: expect.stringMatching(/^Opus\b/),
        resolvedModel: expect.stringMatching(/^claude-opus-[\d-]+$/),
      });
      expect(opusModels[0].displayName).not.toMatch(/\b1m\b/i);
      expect(opusModels[0].description).not.toMatch(/\b1m\b/i);
    } finally {
      clearTimeout(timeout);
      finishInput();
      q.close();
    }
  },
  30000,
);

describe("the current model under Claude Code's settings report", () => {
  beforeEach(() => vi.stubEnv("ANTHROPIC_MODEL", undefined));
  afterEach(() => vi.unstubAllEnvs());

  const SONNET_4_6: ModelInfo = {
    value: "claude-sonnet-4-6",
    resolvedModel: "claude-sonnet-4-6",
    displayName: "Sonnet 4.6",
    description: "",
  };
  const models: ModelInfo[] = [
    { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default", description: "" },
    { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet", description: "" },
    { value: "fable", resolvedModel: "claude-fable-5-2", displayName: "Fable", description: "" },
    SONNET_4_6,
  ];
  const currentModel = async (
    cliSettings: Parameters<typeof getAvailableModels>[9],
    resumedModel?: string,
    clientModel?: string,
  ) => {
    const setModel = vi.fn();
    const state = await getAvailableModels(
      { setModel } as unknown as Query,
      models,
      models,
      // This process resolved the user's pin and no policy.
      { getSettings: () => ({ model: "fable" }) },
      { log: vi.fn(), error: vi.fn() },
      resumedModel !== undefined,
      "model-settings-test",
      resumedModel,
      false,
      cliSettings,
      clientModel,
    );
    return { current: state.currentModelId, setModel };
  };

  it.each([
    { report: "no report", cliSettings: undefined, expected: "fable" },
    {
      report: "a report without effective settings",
      cliSettings: { applied: {} },
      expected: "fable",
    },
    {
      report: "a report without a model pin",
      cliSettings: cliSettingsReport(),
      expected: "default",
    },
    {
      report: "a report of the resolved model of another row",
      cliSettings: cliSettingsReport({ model: "claude-fable-5-2" }),
      expected: "fable",
    },
    {
      report: "a report of a model that no row runs",
      cliSettings: cliSettingsReport({ model: "claude-haiku-5-5" }),
      expected: "default",
    },
  ])("takes the model pin from $report", async ({ cliSettings, expected }) => {
    const { current, setModel } = await currentModel(cliSettings);
    expect(current).toBe(expected);
    // Neither the pin of this process nor the default is set again.
    expect(setModel).not.toHaveBeenCalled();
  });

  it("keeps the client's model for a resumed session over ANTHROPIC_MODEL", async () => {
    const { current, setModel } = await currentModel(
      cliSettingsReport({
        user: { env: { ANTHROPIC_MODEL: "fable" } },
        model: "claude-sonnet-5-5",
      }),
      "claude-opus-5-5",
      "sonnet",
    );
    expect(current).toBe("sonnet");
    expect(setModel).not.toHaveBeenCalled();
  });

  it("shows the model that the CLI reports for a resumed session over its transcript's", async () => {
    // A managed `deniedModels` bars Opus.
    const { current, setModel } = await currentModel(
      cliSettingsReport({ model: "claude-fable-5-2" }),
      "claude-opus-5-5",
    );
    expect(current).toBe("fable");
    expect(setModel).not.toHaveBeenCalled();
  });

  it.each([
    {
      session: "a new session on the pin's model",
      pin: "claude-sonnet-5-5[1m]",
      runs: "claude-sonnet-5-5",
      resumedModel: undefined,
      current: "sonnet",
      sets: [],
    },
    {
      session: "a resumed session on the pin's model",
      pin: "claude-sonnet-4-6",
      runs: "claude-sonnet-4-6",
      resumedModel: "claude-sonnet-4-6",
      current: "claude-sonnet-4-6",
      sets: [],
    },
    {
      // The pin and the transcript name the same model on two context lanes.
      session: "a resumed session on the 1M lane of the pin's model",
      pin: "claude-sonnet-4-6",
      runs: "claude-sonnet-4-6[1m]",
      resumedModel: "claude-sonnet-4-6[1m]",
      current: "claude-sonnet-4-6",
      sets: [["claude-sonnet-4-6"]],
    },
  ])("sets an ANTHROPIC_MODEL pin only where needed for $session", async (scenario) => {
    const { current, setModel } = await currentModel(
      cliSettingsReport({
        user: { env: { ANTHROPIC_MODEL: scenario.pin } },
        model: scenario.runs,
      }),
      scenario.resumedModel,
    );
    expect(current).toBe(scenario.current);
    expect(setModel.mock.calls).toEqual(scenario.sets);
  });

  it("uses ANTHROPIC_MODEL from settings.env over settings.model when process.env is unset", async () => {
    const setModel = vi.fn();
    const gatewayModels: ModelInfo[] = [
      { value: "opusplan", displayName: "Opus Plan", description: "" },
      { value: "us.anthropic.claude-opus-5-5", displayName: "Opus 5.5", description: "" },
      { value: "us.anthropic.claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "" },
    ];
    const state = await getAvailableModels(
      { setModel } as unknown as Query,
      gatewayModels,
      gatewayModels,
      {
        getSettings: () => ({
          model: "opusplan",
          env: { ANTHROPIC_MODEL: "claude-opus-5-5" },
        }),
      },
      { log: vi.fn(), error: vi.fn() },
      false,
      "settings-env-model-test",
    );

    expect(state.currentModelId).toBe("us.anthropic.claude-opus-5-5");
    expect(setModel.mock.calls).toEqual([["us.anthropic.claude-opus-5-5"]]);
  });

  it("prefers settings.env.ANTHROPIC_MODEL over launch process.env.ANTHROPIC_MODEL", async () => {
    vi.stubEnv("ANTHROPIC_MODEL", "claude-sonnet-4-6");
    const setModel = vi.fn();
    const state = await getAvailableModels(
      { setModel } as unknown as Query,
      models,
      models,
      {
        getSettings: () => ({
          model: "sonnet",
          env: { ANTHROPIC_MODEL: "fable" },
        }),
      },
      { log: vi.fn(), error: vi.fn() },
      false,
      "settings-env-precedence-test",
    );

    expect(state.currentModelId).toBe("fable");
    expect(setModel).not.toHaveBeenCalled();
  });

  it("skips setModel when cliSettings.effective.env.ANTHROPIC_MODEL matches applied.model", async () => {
    const { current, setModel } = await currentModel({
      effective: {
        model: "sonnet",
        env: { ANTHROPIC_MODEL: "claude-fable-5-2" },
      },
      applied: { model: "claude-fable-5-2" },
    });

    expect(current).toBe("fable");
    expect(setModel).not.toHaveBeenCalled();
  });

  it("falls through to settings.model when settings.env.ANTHROPIC_MODEL is empty", async () => {
    vi.stubEnv("ANTHROPIC_MODEL", "claude-sonnet-4-6");
    const setModel = vi.fn();
    const state = await getAvailableModels(
      { setModel } as unknown as Query,
      models,
      models,
      {
        getSettings: () => ({
          model: "sonnet",
          env: { ANTHROPIC_MODEL: "" },
        }),
      },
      { log: vi.fn(), error: vi.fn() },
      false,
      "settings-env-empty-test",
    );

    expect(state.currentModelId).toBe("sonnet");
    expect(setModel).not.toHaveBeenCalled();
  });
});
