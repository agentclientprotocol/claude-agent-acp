import { describe, expect, it } from "vitest";
import type { ClientCapabilities, SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import {
  buildConfigOptions,
  clientSupportsRecommendedConfigValue,
  configOptionValue,
  orderedConfigOptions,
} from "../session-config-options.js";
import { AIR_RECOMMENDED_CONFIG_VALUE_CAPABILITY } from "../air-extension.js";
import { recommendedEffortLevel, withEffortSet } from "../session-effort.js";

const MODES = {
  currentModeId: "default",
  availableModes: [
    { id: "default", name: "Manual", description: "Always ask before making changes" },
    { id: "plan", name: "Plan", description: "Create a plan before making changes" },
  ],
};

const MODELS = {
  currentModelId: "default",
  availableModels: [
    { modelId: "default", name: "Default" },
    { modelId: "opus", name: "Claude Opus" },
    { modelId: "sonnet", name: "Claude Sonnet" },
    { modelId: "haiku", name: "Claude Haiku" },
  ],
};

const MODEL_INFOS: ModelInfo[] = [
  {
    value: "default",
    displayName: "Default",
    description: "",
    resolvedModel: "claude-sonnet-4-6",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high"],
  },
  {
    value: "opus",
    displayName: "Claude Opus",
    description: "Most capable",
    resolvedModel: "claude-opus-4-6",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high"],
  },
  {
    value: "sonnet",
    displayName: "Claude Sonnet",
    description: "Balanced",
    resolvedModel: "claude-sonnet-4-6",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high"],
  },
  {
    value: "haiku",
    displayName: "Claude Haiku",
    description: "Fastest",
    resolvedModel: "claude-haiku-4-5",
  },
];

const RECOMMENDED_PRESENTATION = { useRecommendedValue: true };

function recommendedMeta(value: string) {
  return { jetbrains: { air: { version: 1, recommendedValue: value } } };
}

function selectOption(options: ReturnType<typeof buildConfigOptions>, id: string) {
  const option = options.find((candidate) => candidate.id === id);
  expect(option).toMatchObject({ id, type: "select" });
  return option as Extract<(typeof options)[number], { type: "select" }>;
}

describe("recommended config value capability", () => {
  it("is enabled through the common AIR capability list", () => {
    const capabilities: ClientCapabilities = {
      _meta: {
        jetbrains: {
          air: {
            version: 1,
            capabilities: [AIR_RECOMMENDED_CONFIG_VALUE_CAPABILITY],
          },
        },
      },
    };

    expect(clientSupportsRecommendedConfigValue(capabilities)).toBe(true);
  });

  it("keeps legacy behavior for omitted and malformed AIR metadata", () => {
    expect(clientSupportsRecommendedConfigValue(undefined)).toBe(false);
    expect(clientSupportsRecommendedConfigValue(null)).toBe(false);
    expect(clientSupportsRecommendedConfigValue({})).toBe(false);
    expect(
      clientSupportsRecommendedConfigValue({
        _meta: {
          jetbrains: {
            air: { version: 1, capabilities: ["someOtherCapability"] },
          },
        },
      }),
    ).toBe(false);
    expect(
      clientSupportsRecommendedConfigValue({
        _meta: {
          jetbrains: {
            air: {
              version: "1",
              capabilities: [AIR_RECOMMENDED_CONFIG_VALUE_CAPABILITY],
            },
          },
        },
      }),
    ).toBe(false);
  });
});

describe("buildConfigOptions recommended values presentation", () => {
  it("shows concrete model and effort values without the capability, with no recommendation _meta", () => {
    const options = buildConfigOptions(MODES, MODELS, MODEL_INFOS, undefined);

    const model = selectOption(options, "model");
    expect(model.currentValue).toBe("sonnet");
    expect(model.options).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ value: "default" })]),
    );
    expect(model._meta).toBeUndefined();

    const effort = selectOption(options, "effort");
    expect(effort.currentValue).toBe("medium");
    expect(effort.options).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ value: "default" })]),
    );
    expect(effort._meta).toBeUndefined();
  });

  it("omits default entries and advertises concrete recommendations", () => {
    const options = buildConfigOptions(
      MODES,
      MODELS,
      MODEL_INFOS,
      undefined,
      [],
      "default",
      undefined,
      RECOMMENDED_PRESENTATION,
    );

    const mode = selectOption(options, "mode");
    expect(mode.currentValue).toBe("default");
    expect(mode.options).toEqual(
      expect.arrayContaining([expect.objectContaining({ value: "default" })]),
    );
    expect(mode._meta).toBeUndefined();

    const model = selectOption(options, "model");
    expect(model.currentValue).toBe("sonnet");
    expect(model.options).toHaveLength(3);
    expect(model.options.map((option) => ("value" in option ? option.value : undefined))).toEqual([
      "opus",
      "sonnet",
      "haiku",
    ]);
    expect(model.options).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ value: "default" })]),
    );
    expect(model._meta).toEqual(recommendedMeta("sonnet"));

    const effort = selectOption(options, "effort");
    expect(effort.currentValue).toBe("medium");
    expect(effort.options).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ value: "default" })]),
    );
    expect(effort._meta).toEqual(recommendedMeta("medium"));
  });

  it("preserves explicit selections while keeping independent recommendations", () => {
    const options = buildConfigOptions(
      MODES,
      { ...MODELS, currentModelId: "opus" },
      MODEL_INFOS,
      "high",
      [],
      "default",
      undefined,
      RECOMMENDED_PRESENTATION,
    );

    expect(selectOption(options, "model")).toMatchObject({
      currentValue: "opus",
      _meta: recommendedMeta("sonnet"),
    });
    expect(selectOption(options, "effort")).toMatchObject({
      currentValue: "high",
      _meta: recommendedMeta("medium"),
    });
  });

  it("keeps the legacy model sentinel when the SDK recommendation is not selectable", () => {
    const options = buildConfigOptions(
      MODES,
      MODELS,
      MODEL_INFOS.filter((model) => model.value === "default"),
      undefined,
      [],
      "default",
      undefined,
      RECOMMENDED_PRESENTATION,
    );

    const model = selectOption(options, "model");
    expect(model.currentValue).toBe("default");
    expect(model.options).toEqual(
      expect.arrayContaining([expect.objectContaining({ value: "default" })]),
    );
    expect(model._meta).toBeUndefined();
  });

  it.each(["claude-sonnet-4-6[1m]", "claude-sonnet-5"])(
    "does not substitute a similar model for the unavailable default %s",
    (resolvedModel) => {
      const infos = MODEL_INFOS.map((model) =>
        model.value === "default" ? { ...model, resolvedModel } : model,
      );
      const options = buildConfigOptions(
        MODES,
        MODELS,
        infos,
        undefined,
        [],
        "default",
        undefined,
        RECOMMENDED_PRESENTATION,
      );
      expect(selectOption(options, "model")).toMatchObject({ currentValue: "default" });
      expect(selectOption(options, "model")._meta).toBeUndefined();
    },
  );

  it("matches equivalent SDK context suffix spellings exactly", () => {
    const infos = MODEL_INFOS.map((model) => ({
      ...model,
      resolvedModel:
        model.value === "default"
          ? "claude-sonnet-4-6-1m"
          : model.value === "sonnet"
            ? "claude-sonnet-4-6[1m]"
            : model.resolvedModel,
    }));
    const options = buildConfigOptions(
      MODES,
      MODELS,
      infos,
      undefined,
      [],
      "default",
      undefined,
      RECOMMENDED_PRESENTATION,
    );
    expect(selectOption(options, "model")).toMatchObject({
      currentValue: "sonnet",
      _meta: recommendedMeta("sonnet"),
    });
  });

  it("uses an available effort when medium is not supported", () => {
    const infos = MODEL_INFOS.map((model) => ({
      ...model,
      supportedEffortLevels: ["high", "max"] as ModelInfo["supportedEffortLevels"],
    }));
    const options = buildConfigOptions(
      MODES,
      MODELS,
      infos,
      undefined,
      [],
      "default",
      undefined,
      RECOMMENDED_PRESENTATION,
    );
    expect(selectOption(options, "effort")).toMatchObject({
      currentValue: "high",
      _meta: recommendedMeta("high"),
    });
  });
});

describe("model reasoning efforts", () => {
  const AIR_RECOMMENDED = { useRecommendedValue: true, airClient: true };
  const EFFORTS_PRESENTATION = { useRecommendedValue: false, airClient: true };

  function effortsMeta(values: string[], recommended: string) {
    return { jetbrains: { air: { version: 1, reasoningEfforts: { values, recommended } } } };
  }

  function entries(options: ReturnType<typeof buildConfigOptions>) {
    return selectOption(options, "model").options as Array<{
      value: string;
      _meta?: Record<string, unknown>;
    }>;
  }

  function entry(options: ReturnType<typeof buildConfigOptions>, value: string) {
    return entries(options).find((candidate) => candidate.value === value);
  }

  it("recommends medium when offered, else the first level", () => {
    expect(recommendedEffortLevel(["low", "medium", "high"])).toBe("medium");
    expect(recommendedEffortLevel(["high", "max"])).toBe("high");
    expect(recommendedEffortLevel([])).toBeUndefined();
  });

  it("names each model's levels in SDK order with the recommended one", () => {
    const infos = MODEL_INFOS.map((model) =>
      model.value === "opus"
        ? {
            ...model,
            supportedEffortLevels: [
              "low",
              "medium",
              "high",
              "xhigh",
              "max",
            ] as ModelInfo["supportedEffortLevels"],
          }
        : model.value === "sonnet"
          ? {
              ...model,
              supportedEffortLevels: ["high", "max"] as ModelInfo["supportedEffortLevels"],
            }
          : model,
    );
    const options = buildConfigOptions(
      MODES,
      MODELS,
      infos,
      undefined,
      [],
      "default",
      undefined,
      EFFORTS_PRESENTATION,
    );
    expect(entry(options, "opus")?._meta).toEqual(
      effortsMeta(["low", "medium", "high", "xhigh", "max"], "medium"),
    );
    expect(entry(options, "sonnet")?._meta).toEqual(effortsMeta(["high", "max"], "high"));
  });

  it("gives a model without effort support no metadata", () => {
    const options = buildConfigOptions(
      MODES,
      MODELS,
      [
        ...MODEL_INFOS.filter((model) => model.value !== "opus"),
        { ...MODEL_INFOS[1], supportsEffort: false },
      ],
      undefined,
      [],
      "default",
      undefined,
      EFFORTS_PRESENTATION,
    );
    expect(entry(options, "haiku")).not.toHaveProperty("_meta");
    expect(entry(options, "opus")).not.toHaveProperty("_meta");
  });

  it("gives the row that stands in for the default row the efforts of its model", () => {
    const options = buildConfigOptions(
      MODES,
      MODELS,
      MODEL_INFOS,
      undefined,
      [],
      "default",
      undefined,
      EFFORTS_PRESENTATION,
    );
    // The listed model the default runs stands in for the `default` row.
    expect(entry(options, "default")).toBeUndefined();
    expect(entry(options, "sonnet")?._meta).toEqual(
      effortsMeta(["low", "medium", "high"], "medium"),
    );
    const effort = selectOption(options, "effort");
    expect(effort.options).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ value: "default" })]),
    );
  });

  it("gives the default row no metadata when it resolves to no listed model", () => {
    const options = buildConfigOptions(
      MODES,
      MODELS,
      MODEL_INFOS.map((model) =>
        model.value === "default" ? { ...model, resolvedModel: "claude-sonnet-9" } : model,
      ),
      undefined,
      [],
      "default",
      undefined,
      EFFORTS_PRESENTATION,
    );
    expect(entry(options, "default")).not.toHaveProperty("_meta");
    expect(entry(options, "opus")?._meta).toEqual(effortsMeta(["low", "medium", "high"], "medium"));
  });

  it("gives a running model that the picker does not list its efforts", () => {
    const options = buildConfigOptions(
      MODES,
      {
        currentModelId: "opus",
        availableModels: MODELS.availableModels.filter((model) => model.modelId !== "opus"),
      },
      MODEL_INFOS,
      undefined,
      [],
      "default",
      undefined,
      EFFORTS_PRESENTATION,
    );
    expect(entry(options, "opus")?._meta).toEqual(effortsMeta(["low", "medium", "high"], "medium"));
  });

  it("matches the effort option's recommendation for the current model", () => {
    const infos = MODEL_INFOS.map((model) =>
      model.value === "opus"
        ? { ...model, supportedEffortLevels: ["high", "max"] as ModelInfo["supportedEffortLevels"] }
        : model,
    );
    for (const currentModelId of ["opus", "sonnet"]) {
      const options = buildConfigOptions(
        MODES,
        { ...MODELS, currentModelId },
        infos,
        undefined,
        [],
        "default",
        undefined,
        AIR_RECOMMENDED,
      );
      const recommended = (
        entry(options, currentModelId)?._meta as {
          jetbrains: { air: { reasoningEfforts: { recommended: string } } };
        }
      ).jetbrains.air.reasoningEfforts.recommended;
      expect(selectOption(options, "effort")._meta).toEqual(recommendedMeta(recommended));
    }
  });

  it("keeps both recommendations next to each other", () => {
    const options = buildConfigOptions(
      MODES,
      MODELS,
      MODEL_INFOS,
      undefined,
      [],
      "default",
      undefined,
      AIR_RECOMMENDED,
    );
    const model = selectOption(options, "model");
    expect(model._meta).toEqual(recommendedMeta("sonnet"));
    expect(entries(options).map((candidate) => candidate.value)).toEqual([
      "opus",
      "sonnet",
      "haiku",
    ]);
    expect(entry(options, "sonnet")?._meta).toEqual(
      effortsMeta(["low", "medium", "high"], "medium"),
    );
  });

  it.each([
    ["with recommendedValue", AIR_RECOMMENDED, true],
    ["for a client that is not AIR", undefined, false],
    ["for a client that is not AIR, with recommendedValue", RECOMMENDED_PRESENTATION, false],
  ])("names the efforts only for an AIR client, %s", (_name, presentation, airClient) => {
    const options = buildConfigOptions(
      MODES,
      MODELS,
      MODEL_INFOS,
      undefined,
      [],
      "default",
      undefined,
      presentation,
    );
    if (airClient) {
      expect(entry(options, "opus")?._meta).toEqual(
        effortsMeta(["low", "medium", "high"], "medium"),
      );
    } else {
      for (const candidate of entries(options)) expect(candidate).not.toHaveProperty("_meta");
    }
    expect(entry(options, "haiku")).not.toHaveProperty("_meta");
  });
});

describe("config option order", () => {
  const TOGGLE = { supported: true, enabled: false, useBooleanOption: true };
  /** The options of a root session that has all six. */
  const allSix = () =>
    buildConfigOptions(
      MODES,
      MODELS,
      MODEL_INFOS,
      undefined,
      [{ name: "reviewer", description: "Reviews code" }],
      "default",
      TOGGLE,
      undefined,
      TOGGLE,
    );

  it("builds a root session's options as model, effort, Fast mode, ultracode, mode, agent", () => {
    expect(allSix().map((option) => option.id)).toEqual([
      "model",
      "effort",
      "fast",
      "ultracode",
      "mode",
      "agent",
    ]);
  });

  it("orders options by id, and puts other ids last in the order they came", () => {
    const other = (id: string): SessionConfigOption => ({
      id,
      name: id,
      type: "boolean",
      currentValue: false,
    });
    const options = [other("zeta"), ...allSix().reverse(), other("alpha")];
    expect(orderedConfigOptions(options).map((option) => option.id)).toEqual([
      "model",
      "effort",
      "fast",
      "ultracode",
      "mode",
      "agent",
      "zeta",
      "alpha",
    ]);
  });
});

describe("the legacy default value", () => {
  const options = buildConfigOptions(MODES, MODELS, MODEL_INFOS, undefined);
  const set = (configId: string, value: string, infos: ModelInfo[] = MODEL_INFOS) =>
    configOptionValue(
      options.find((option) => option.id === configId)!,
      { sessionId: "session", configId, value },
      infos,
    );

  it("is accepted for model and effort, though neither option lists it", () => {
    expect(set("model", "default")).toEqual({ value: "default" });
    expect(set("effort", "default")).toEqual({ value: "default" });
  });

  it("is refused for the model when Claude Code has no default model", () => {
    expect(() =>
      set(
        "model",
        "default",
        MODEL_INFOS.filter((model) => model.value !== "default"),
      ),
    ).toThrow("Invalid value for config option model: default");
  });

  it("shows the effort that Claude Code runs once the pin is cleared", async () => {
    const pinned = options.map((option) =>
      option.id === "effort" && option.type === "select"
        ? { ...option, currentValue: "high" }
        : option,
    );
    const effort = (shown: SessionConfigOption[]) =>
      shown.find((option) => option.id === "effort")?.currentValue;

    const query = { getSettings: async () => ({ applied: { effort: "low" } }) };
    expect(effort(await withEffortSet(query, pinned, "default"))).toBe("low");
    // Claude Code reports no level: the recommendation.
    expect(effort(await withEffortSet({}, pinned, "default"))).toBe("medium");
    expect(effort(await withEffortSet(query, pinned, "high"))).toBe("high");
  });
});
