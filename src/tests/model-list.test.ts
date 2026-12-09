import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelInfo, Options, Settings } from "@anthropic-ai/claude-agent-sdk";
import {
  modelListRevision,
  type ModelList,
  type ModelListEntry,
  modelListOf,
  modelListSettings,
  resolveModelList,
  routedModels,
  withKnownIds,
} from "../model-list.js";
import {
  type ProviderConfig,
  providerConfigFromSetRequest,
  providerRouteSettings,
  refreshesModelsInPlace,
  routedSettings,
  withListedModels,
} from "../providers.js";
import { type ModelRefresh, refreshedSessionModels } from "../model-list-refresh.js";
import { narrowToGatewayModels, sessionModelRows } from "../session-model.js";
import { forgetKnownModels, type QueryFunction } from "../known-models.js";
import { catalogRows, makeMockQuery, pickerModels } from "./helpers.js";

vi.mock("../claude-cli.js", async () => ({
  ...(await vi.importActual<typeof import("../claude-cli.js")>("../claude-cli.js")),
  claudeCliPath: async () => "/fake/claude",
}));

// Each test probes Claude Code with a fresh cache.
afterEach(() => forgetKnownModels());

function testLogger() {
  return { log: vi.fn(), error: vi.fn(), warn: vi.fn() };
}

const logger = testLogger();

/** A session without settings files: the allowlist is that of the settings of the query. */
const NO_SETTINGS_FILES = {
  getModelSelectionSettings: (querySettings?: Settings) => ({
    availableModels: querySettings?.availableModels,
    modelOverrides: undefined,
  }),
  getManagedDeniedModels: () => [],
};

const GATEWAY: ProviderConfig = {
  apiType: "anthropic",
  baseUrl: "https://gateway.example",
  headers: {},
};

function entry(id: string, fields: Partial<ModelListEntry> = {}): ModelListEntry {
  return { id, key: id, ...fields };
}

function list(...entries: ModelListEntry[]): ModelList {
  return { entries, onlyCompatible: false, keepOrder: false };
}

function listWith(
  flags: Partial<Pick<ModelList, "onlyCompatible" | "keepOrder">>,
  ...entries: ModelListEntry[]
): ModelList {
  return { ...list(...entries), ...flags };
}

/**
 * A fake `query` of Claude Code for a probe: the built-in rows of Opus and
 * Sonnet, then the rows that `catalogRows` gives each picker row.
 */
function probeQuery() {
  const probed: string[][] = [];
  const query = vi.fn(({ options }: { options: Options }) => {
    probed.push(pickerModels(options));
    return makeMockQuery({
      initializationResult: async () => ({ models: catalogRows(options, PROBE_BUILT_INS) }),
    });
  });
  return { query: query as unknown as QueryFunction, probed };
}

/** The built-in rows of the Claude Code of {@link probeQuery}. */
const PROBE_BUILT_INS: ModelInfo[] = [
  {
    value: "opus",
    resolvedModel: "claude-opus-5-5",
    displayName: "Opus",
    description: "Opus 5.5 · Best",
  },
  {
    value: "sonnet",
    resolvedModel: "claude-sonnet-5",
    displayName: "Sonnet",
    description: "Sonnet 5 · Fast",
  },
];

const X_AIR = { v: 1 };

// The rows of Claude Code under the picker of a model list: the Default row,
// the built-in rows, and a row for each picker row.
const MODELS: ModelInfo[] = [
  {
    value: "default",
    resolvedModel: "claude-fable-5-2",
    displayName: "Default",
    description: "Fable 5.2",
  },
  {
    value: "opus",
    resolvedModel: "claude-opus-5-5",
    displayName: "Opus",
    description: "Opus 5.5",
    supportsEffort: true,
    supportedEffortLevels: ["low", "high", "max"],
  },
  {
    value: "sonnet",
    resolvedModel: "claude-sonnet-5",
    displayName: "Sonnet",
    description: "Sonnet 5",
    supportsEffort: true,
    supportedEffortLevels: ["low", "high"],
  },
  {
    value: "sonnet[1m]",
    resolvedModel: "claude-sonnet-5[1m]",
    displayName: "Sonnet (1M context)",
    description: "Sonnet 5 with 1M context",
    supportsEffort: true,
    supportedEffortLevels: ["high"],
  },
  {
    value: "my-opus",
    resolvedModel: "my-opus",
    displayName: "My Opus",
    description: "Opus 5.5 via the gateway",
    supportsEffort: true,
    supportedEffortLevels: ["low", "high", "max"],
  },
];

describe("modelListOf", () => {
  it("reads the key, the behavesAs and the display_name of each listed model, in the listed order", () => {
    expect(
      modelListOf(
        {
          xAir: X_AIR,
          models: [
            {
              id: "google/gemini-3",
              displayName: "Gemini 3",
              xAir: {
                v: 1,
                key: "gemini",
                behavesAs: "claude-sonnet-5",
                rank: 0,
                canonical: "gemini-3",
                label: "Not the label",
              },
            },
            { id: "claude-opus-5-5", xAir: { v: 1, key: "opus", behavesAs: 5 } },
          ],
        },
        logger,
      ),
    ).toEqual({
      entries: [
        { id: "google/gemini-3", key: "gemini", behavesAs: "claude-sonnet-5", label: "Gemini 3" },
        { id: "claude-opus-5-5", key: "opus" },
      ],
      onlyCompatible: false,
      keepOrder: false,
    });
  });

  it.each([
    ["true values", { v: 1, onlyCompatible: true, keepOrder: true }, true, true],
    ["no values", { v: 1 }, false, false],
    ["values that are not true", { v: 1, onlyCompatible: "yes", keepOrder: 1 }, false, false],
  ])(
    "reads onlyCompatible and keepOrder of a body with %s",
    (_name, xAir, onlyCompatible, keepOrder) => {
      expect(
        modelListOf(
          { xAir, models: [{ id: "claude-sonnet-5", xAir: { v: 1, key: "sonnet" } }] },
          logger,
        ),
      ).toMatchObject({ onlyCompatible, keepOrder });
    },
  );

  it.each([
    ["a string", "x"],
    ["null", null],
    ["an array", []],
    ["version 2", { v: 2, key: "k", rank: 0 }],
    ["another version", { v: 3, key: "k" }],
    ["no key", { v: 1 }],
    ["an empty key", { v: 1, key: " " }],
  ])("leaves out a model whose x_air is %s", (_name, xAir) => {
    expect(
      modelListOf(
        {
          xAir: X_AIR,
          models: [
            { id: "bad", xAir },
            { id: "good", xAir: { v: 1, key: "good" } },
          ],
        },
        logger,
      )?.entries.map((listed) => listed.id),
    ).toEqual(["good"]);
    expect(modelListOf({ xAir: X_AIR, models: [{ id: "bad", xAir }] }, logger)).toEqual({
      entries: [],
      onlyCompatible: false,
      keepOrder: false,
    });
  });

  it("gives a model list without entries when no model has a valid x_air", () => {
    expect(
      modelListOf(
        { xAir: { v: 1, onlyCompatible: true }, models: [{ id: "claude-sonnet-5" }] },
        logger,
      ),
    ).toEqual({ entries: [], onlyCompatible: true, keepOrder: false });
  });

  it("keeps the first entry of a repeated key or id, and logs a warning", () => {
    const warnings = testLogger();

    const modelList = modelListOf(
      {
        xAir: X_AIR,
        models: [
          { id: "claude-sonnet-5", xAir: { v: 1, key: "sonnet" } },
          { id: "anthropic/claude-sonnet-5", xAir: { v: 1, key: "sonnet" } },
          { id: "claude-sonnet-5", xAir: { v: 1, key: "other" } },
          { id: "claude-opus-5-5", xAir: { v: 1, key: "opus" } },
        ],
      },
      warnings,
    );

    expect(modelList?.entries.map((listed) => listed.id)).toEqual([
      "claude-sonnet-5",
      "claude-opus-5-5",
    ]);
    expect(warnings.warn).toHaveBeenCalledTimes(2);
    expect(warnings.warn).toHaveBeenCalledWith(
      expect.stringContaining('"anthropic/claude-sonnet-5"'),
    );
  });

  it.each([
    ["no x_air", undefined],
    ["a string", "x"],
    ["version 2", { v: 2, ifUnknown: "show" }],
    ["another version", { v: 3 }],
    ["no version", {}],
  ])("gives no model list when the body has %s", (_name, xAir) => {
    expect(
      modelListOf(
        {
          ...(xAir !== undefined ? { xAir } : {}),
          models: [{ id: "claude-sonnet-5", xAir: { v: 1, key: "sonnet" } }],
        },
        logger,
      ),
    ).toBe(undefined);
  });
});

describe("modelListRevision", () => {
  it.each([
    [{ jetbrains: { air: { modelList: { revision: 3 } } } }, 3],
    [{ jetbrains: { air: { modelList: { revision: 0 } } } }, 0],
    [{ jetbrains: { air: { modelList: { revision: -1 } } } }, undefined],
    [{ jetbrains: { air: { modelList: { revision: 1.5 } } } }, undefined],
    [{ jetbrains: { air: { modelList: { revision: "3" } } } }, undefined],
    [{ jetbrains: { air: { modelList: null } } }, undefined],
    [{ jetbrains: { air: {} } }, undefined],
    [undefined, undefined],
  ])("reads %j as %s", (meta, revision) => {
    expect(modelListRevision(meta)).toBe(revision);
  });

  it("does not reject a providers/set with a malformed model list", () => {
    const config = providerConfigFromSetRequest({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://gateway.example",
      _meta: { jetbrains: { air: { modelList: "new" } } },
    });

    expect(config).not.toHaveProperty("modelListRevision");
  });
});

describe("resolveModelList", () => {
  it.each([
    ["without flags", {}],
    ["with onlyCompatible", { onlyCompatible: true }],
    ["with onlyCompatible and keepOrder", { onlyCompatible: true, keepOrder: true }],
  ])("offers no row for a model list without entries %s", (_name, flags) => {
    expect(resolveModelList(MODELS, listWith(flags), logger)).toEqual([]);
  });

  it("takes the settings of the Claude Code row of exactly the behavesAs id, and keeps the listed name and id", () => {
    const [labelled, unlabelled, ownRow] = resolveModelList(
      MODELS,
      list(
        entry("openrouter/sonnet-1m", {
          behavesAs: "claude-sonnet-5[1m]",
          label: "Sonnet 1M via OpenRouter",
        }),
        entry("anthropic/claude-opus-5.5", { behavesAs: "claude-opus-5-5" }),
        entry("my-opus", { behavesAs: "my-opus", label: "Mine" }),
      ),
      logger,
    );

    expect(labelled).toEqual({
      value: "openrouter/sonnet-1m",
      resolvedModel: "openrouter/sonnet-1m",
      displayName: "Sonnet 1M via OpenRouter",
      description: "",
      supportsEffort: true,
      supportedEffortLevels: ["high"],
    });
    expect(unlabelled).toEqual({
      value: "anthropic/claude-opus-5.5",
      resolvedModel: "anthropic/claude-opus-5.5",
      displayName: "anthropic/claude-opus-5.5",
      description: "",
      supportsEffort: true,
      supportedEffortLevels: ["low", "high", "max"],
    });
    expect(ownRow).toEqual({ ...MODELS[4], displayName: "Mine" });
  });

  it.each([
    ["an id that Claude Code does not know", "claude-opus-99"],
    ["another spelling of a known id", "anthropic/claude-sonnet-5"],
    ["the model of the Default row alone", "claude-fable-5-2"],
  ])(
    "logs a stale behavesAs of %s and gives the settings of an unknown model",
    (_name, behavesAs) => {
      const warnings = testLogger();

      const rows = resolveModelList(MODELS, list(entry("my-model", { behavesAs })), warnings);

      expect(rows).toEqual([
        { value: "my-model", resolvedModel: "my-model", displayName: "my-model", description: "" },
      ]);
      expect(warnings.warn).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`"${behavesAs}".*"my-model"`)),
      );
    },
  );

  it("gives an entry without behavesAs and without an own match the settings of an unknown model, also for an id that Claude Code knows", () => {
    expect(
      resolveModelList(MODELS, list(entry("claude-sonnet-5", { label: "Sonnet" })), logger),
    ).toEqual([
      {
        value: "claude-sonnet-5",
        resolvedModel: "claude-sonnet-5",
        displayName: "Sonnet",
        description: "",
      },
    ]);
  });
});

describe("resolveModelList with the own match", () => {
  it("takes the settings of the own match when the entry has no behavesAs", () => {
    expect(
      resolveModelList(
        MODELS,
        list(entry("anthropic/claude-opus-5.5", { knownId: "claude-opus-5-5" })),
        logger,
      ),
    ).toEqual([
      {
        value: "anthropic/claude-opus-5.5",
        resolvedModel: "anthropic/claude-opus-5.5",
        displayName: "anthropic/claude-opus-5.5",
        description: "",
        supportsEffort: true,
        supportedEffortLevels: ["low", "high", "max"],
      },
    ]);
  });

  it("uses the own match when Claude Code has no row of the behavesAs", () => {
    const warnings = testLogger();

    const [row] = resolveModelList(
      MODELS,
      list(entry("my-sonnet", { behavesAs: "claude-opus-99", knownId: "claude-sonnet-5" })),
      warnings,
    );

    expect(row).toMatchObject({ value: "my-sonnet", supportedEffortLevels: ["low", "high"] });
    expect(warnings.warn).toHaveBeenCalledWith(expect.stringContaining('"claude-opus-99"'));
  });

  it("keeps the description of a built-in row whose resolvedModel is the listed id", () => {
    const [row] = resolveModelList(
      MODELS,
      list(entry("claude-opus-5-5", { knownId: "claude-opus-5-5" })),
      logger,
    );

    expect(row).toMatchObject({ value: "claude-opus-5-5", description: "Opus 5.5" });
  });

  it("keeps an entry without a target in the listed order when onlyCompatible is false", () => {
    expect(
      resolveModelList(
        MODELS,
        list(entry("gpt-6"), entry("my-sonnet", { knownId: "claude-sonnet-5" })),
        logger,
      ).map((row) => [row.value, row.supportsEffort]),
    ).toEqual([
      ["gpt-6", undefined],
      ["my-sonnet", true],
    ]);
  });

  it("drops an entry without a target when onlyCompatible is true", () => {
    expect(
      resolveModelList(
        MODELS,
        listWith(
          { onlyCompatible: true, keepOrder: true },
          entry("gpt-6"),
          entry("my-sonnet", { knownId: "claude-sonnet-5" }),
          entry("stale", { behavesAs: "claude-opus-99" }),
        ),
        logger,
      ).map((row) => row.value),
    ).toEqual(["my-sonnet"]);
  });

  const MIXED = [
    entry("sonnet-a", { knownId: "claude-sonnet-5" }),
    entry("gateway-opus", { behavesAs: "my-opus" }),
    entry("opus-a", { knownId: "claude-opus-5-5" }),
    entry("sonnet-b", { behavesAs: "claude-sonnet-5" }),
    entry("opus-b", { behavesAs: "claude-opus-5-5" }),
  ];

  it("sorts the rows in the picker order of Claude Code, stable, when keepOrder is false", () => {
    expect(
      resolveModelList(MODELS, listWith({ onlyCompatible: true }, ...MIXED), logger).map(
        (row) => row.value,
      ),
    ).toEqual(["opus-a", "opus-b", "sonnet-a", "sonnet-b", "gateway-opus"]);
  });

  it("keeps the listed order when keepOrder is true", () => {
    expect(
      resolveModelList(
        MODELS,
        listWith({ onlyCompatible: true, keepOrder: true }, ...MIXED),
        logger,
      ).map((row) => row.value),
    ).toEqual(["sonnet-a", "gateway-opus", "opus-a", "sonnet-b", "opus-b"]);
  });

  it("gives the result of noCompatibleModels when onlyCompatible leaves no row", () => {
    expect(() =>
      resolveModelList(MODELS, listWith({ onlyCompatible: true }, entry("gpt-6")), logger),
    ).toThrow(/no compatible Claude models/);
  });
});

describe("withKnownIds", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("does not probe Claude Code for a model list without entries", async () => {
    const { query, probed } = probeQuery();

    expect(await withKnownIds(list(), logger, { query })).toEqual(list());
    expect(probed).toEqual([]);
  });

  it("adds the own match of each listed id and gives a known behavesAs as its known model", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query } = probeQuery();

    const modelList = await withKnownIds(
      list(
        entry("anthropic/claude-opus-5.5"),
        entry("gateway/fast", { behavesAs: "sonnet" }),
        entry("gateway/sonnet", { behavesAs: "anthropic/claude-sonnet-5" }),
        entry("gpt-6"),
      ),
      logger,
      { query },
    );

    expect(modelList.entries).toEqual([
      {
        id: "anthropic/claude-opus-5.5",
        key: "anthropic/claude-opus-5.5",
        knownId: "claude-opus-5-5",
      },
      { id: "gateway/fast", key: "gateway/fast", behavesAs: "claude-sonnet-5" },
      { id: "gateway/sonnet", key: "gateway/sonnet", behavesAs: "claude-sonnet-5" },
      { id: "gpt-6", key: "gpt-6" },
    ]);
    expect(modelList.targetRows).toBeUndefined();
    expect(
      resolveModelList(MODELS, modelList, logger).map((row) => row.supportedEffortLevels),
    ).toEqual([["low", "high", "max"], ["low", "high"], ["low", "high"], undefined]);
  });

  it("keeps the probe row of a target that is not built in, for a session without its row", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query } = probeQuery();

    const modelList = await withKnownIds(
      listWith(
        { onlyCompatible: true },
        entry("claude-fable-4"),
        entry("gateway/fable", { behavesAs: "claude-fable-4" }),
        entry("gateway/opus", { behavesAs: "opus" }),
      ),
      logger,
      { query },
    );

    expect(modelList.targetRows).toEqual({
      "claude-fable-4": {
        value: "claude-fable-4",
        resolvedModel: "claude-fable-4",
        displayName: "Fable 4",
        description: "Custom model (claude-fable-4)",
      },
    });
    expect(resolveModelList(MODELS, modelList, logger).map((row) => row.value)).toEqual([
      "gateway/opus",
      "claude-fable-4",
      "gateway/fable",
    ]);
  });

  it("removes a behavesAs that Claude Code does not know, so the entry uses its own match", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query } = probeQuery();
    const warnings = testLogger();

    const modelList = await withKnownIds(
      list(entry("anthropic/claude-sonnet-5", { behavesAs: "my-unknown-model" })),
      warnings,
      { query },
    );

    expect(modelList.entries).toEqual([
      {
        id: "anthropic/claude-sonnet-5",
        key: "anthropic/claude-sonnet-5",
        knownId: "claude-sonnet-5",
      },
    ]);
    expect(warnings.warn).toHaveBeenCalledWith(expect.stringContaining('"my-unknown-model"'));
    expect(resolveModelList(MODELS, modelList, logger)[0]).toMatchObject({
      supportedEffortLevels: ["low", "high"],
    });
  });

  it("probes only the ids that no earlier listing probed", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const { query, probed } = probeQuery();

    await withKnownIds(list(entry("anthropic/claude-opus-5.5"), entry("gpt-6")), logger, { query });
    const probes = probed.length;
    await withKnownIds(list(entry("gpt-6"), entry("anthropic/claude-opus-5.5")), logger, { query });
    expect(probed).toHaveLength(probes);

    await withKnownIds(list(entry("gpt-6"), entry("claude-fable-4")), logger, { query });
    expect(probed.slice(probes)).toEqual([["claude-fable-4"]]);
  });

  it("marks the model list as unprobed when the probe fails, and probes it again", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const query = vi.fn(() =>
      makeMockQuery({
        initializationResult: async () => {
          throw new Error("spawn failed");
        },
      }),
    ) as unknown as QueryFunction;
    const errors = testLogger();
    const modelList = list(entry("gpt-6", { behavesAs: "claude-sonnet-5" }));

    const unprobed = await withKnownIds(modelList, errors, { query });
    expect(unprobed).toEqual({ ...modelList, unprobed: true });
    expect(errors.error).toHaveBeenCalled();

    const probed = await withKnownIds(unprobed, logger, { query: probeQuery().query });
    expect(probed).toEqual({
      ...modelList,
      entries: [{ id: "gpt-6", key: "gpt-6", behavesAs: "claude-sonnet-5" }],
    });
  });
});

describe("routedModels", () => {
  it("gives the rows of the model list, without the Default and alias rows of Claude Code", () => {
    const modelList = list(entry("gpt-6"), entry("my-sonnet", { behavesAs: "claude-sonnet-5" }));

    expect(routedModels({ modelList }, MODELS, logger).map((row) => row.value)).toEqual([
      "gpt-6",
      "my-sonnet",
    ]);
  });

  it("gives the narrowed models of main for a route without a model list", () => {
    const listedModels = ["claude-sonnet-5-20260101"];

    expect(routedModels({ listedModels }, MODELS, logger)).toEqual(
      narrowToGatewayModels(MODELS, listedModels),
    );
    expect(routedModels(null, MODELS, logger)).toBe(MODELS);
  });
});

describe("sessionModelRows with a model list", () => {
  it("finds the target of an entry among the rows that the allowlist removed, and drops an entry outside the allowlist", async () => {
    const warnings = testLogger();
    const modelList = listWith(
      { onlyCompatible: true },
      entry("openai/gpt-6", { behavesAs: "claude-sonnet-5" }),
      entry("openai/gpt-7", { behavesAs: "claude-opus-5-5" }),
    );

    // The allowlist of the user, with the one listed id that joined it.
    const { models: rows } = await sessionModelRows(
      MODELS,
      NO_SETTINGS_FILES,
      { availableModels: ["openai/gpt-6", "opus"] },
      (allowed, targets) => routedModels({ modelList }, allowed, warnings, targets),
    );

    expect(rows).toEqual([
      expect.objectContaining({ value: "openai/gpt-6", supportedEffortLevels: ["low", "high"] }),
    ]);
    expect(warnings.warn).not.toHaveBeenCalled();
  });
});

describe("refreshedSessionModels", () => {
  it("keeps the model of a session that has no row", async () => {
    const setModel = vi.fn();

    const refreshed = await refreshedSessionModels(
      {
        query: {
          applyFlagSettings: async () => {},
          initializationResult: async () => ({ models: MODELS }),
          setModel,
        } as unknown as ModelRefresh["query"],
        config: { ...GATEWAY, modelList: list() },
        settings: NO_SETTINGS_FILES,
        configured: undefined,
        sessionId: "session",
        logger,
      },
      "opus",
    );

    expect(refreshed.models).toEqual({ availableModels: [], currentModelId: "opus" });
    expect(setModel).not.toHaveBeenCalled();
  });
});

describe("refreshesModelsInPlace", () => {
  const sonnet = list(entry("claude-sonnet-5"));
  const config = (fields: Partial<ProviderConfig> = {}): ProviderConfig => ({
    ...GATEWAY,
    modelListRevision: 1,
    modelList: sonnet,
    ...fields,
  });

  it.each<[string, ProviderConfig | undefined, ProviderConfig | undefined, boolean]>([
    ["another revision", config(), config({ modelListRevision: 2 }), true],
    [
      "the same revision and another model list",
      config(),
      config({ modelList: list(entry("claude-opus-5")) }),
      true,
    ],
    [
      "the same revision after a failed probe",
      config({ modelList: { ...sonnet, unprobed: true } }),
      config(),
      true,
    ],
    ["the same revision and the same model list", config(), config(), false],
    [
      "the same revision and a probe that failed again",
      config({ modelList: { ...sonnet, unprobed: true } }),
      config({ modelList: { ...sonnet, unprobed: true } }),
      false,
    ],
    [
      "another base URL",
      config(),
      config({ baseUrl: "https://other.example", modelListRevision: 2 }),
      false,
    ],
    ["no provider before", undefined, config(), false],
  ])("%s", (_name, current, next, inPlace) => {
    expect(refreshesModelsInPlace(current, next)).toBe(inPlace);
  });
});

describe("modelListSettings", () => {
  it("gives no picker and no allowlist additions for a model list without entries", () => {
    expect(modelListSettings(list())).toEqual({});
  });

  it("gives a picker row for each entry in the listed order, keeps the built-in rows, and makes no allowlist", () => {
    expect(
      modelListSettings(
        list(
          entry("google/gemini-3", { behavesAs: "claude-sonnet-5" }),
          entry("anthropic/claude-opus-5.5", { behavesAs: "claude-opus-5-5", label: "Opus" }),
          entry("gpt-6"),
        ),
      ),
    ).toEqual({
      allowlistAdditions: ["google/gemini-3", "anthropic/claude-opus-5.5", "gpt-6"],
      modelPicker: {
        options: [
          { model: "google/gemini-3", behavesAs: "claude-sonnet-5" },
          { model: "anthropic/claude-opus-5.5", label: "Opus", behavesAs: "claude-opus-5-5" },
          { model: "gpt-6" },
        ],
      },
    });
  });

  it("gives the own match as behavesAs of an entry without behavesAs, but not an own match that is the listed id", () => {
    expect(
      modelListSettings(
        list(
          entry("anthropic/claude-opus-5.5", { knownId: "claude-opus-5-5" }),
          entry("claude-fable-4", { knownId: "claude-fable-4" }),
          entry("my-sonnet", { behavesAs: "claude-sonnet-5", knownId: "claude-opus-5-5" }),
        ),
      ).modelPicker?.options,
    ).toEqual([
      { model: "anthropic/claude-opus-5.5", behavesAs: "claude-opus-5-5" },
      { model: "claude-fable-4" },
      { model: "my-sonnet", behavesAs: "claude-sonnet-5" },
    ]);
  });
});

describe("routedSettings", () => {
  const env = { ANTHROPIC_BASE_URL: "https://gateway.example" };
  const sonnetList = list(entry("claude-sonnet-5", { label: "Sonnet" }));

  it.each<[string, Settings | undefined, ProviderConfig["modelList"], Settings]>([
    [
      "the route alone without configured settings, without an allowlist",
      undefined,
      sonnetList,
      {
        apiKeyHelper: "",
        env,
        modelPicker: { options: [{ model: "claude-sonnet-5", label: "Sonnet" }] },
      },
    ],
    [
      "the listed ids in the configured allowlist, and the configured picker rows after those of the model list",
      {
        env: { USER_VAR: "1", ANTHROPIC_BASE_URL: "https://user.example" },
        availableModels: ["claude-opus-5"],
        modelPicker: {
          options: [
            { model: "claude-opus-5", label: "Mine" },
            { model: "claude-sonnet-5", label: "Other" },
          ],
        },
        permissions: { allow: ["Read"] },
      },
      sonnetList,
      {
        apiKeyHelper: "",
        env: { USER_VAR: "1", ...env },
        availableModels: ["claude-sonnet-5", "claude-opus-5"],
        modelPicker: {
          options: [
            { model: "claude-sonnet-5", label: "Sonnet" },
            { model: "claude-opus-5", label: "Mine" },
          ],
        },
        permissions: { allow: ["Read"] },
      },
    ],
    [
      "a picker that keeps the built-in rows under a configured replaceBuiltInOptions",
      { modelPicker: { options: [{ model: "claude-opus-5" }], replaceBuiltInOptions: true } },
      sonnetList,
      {
        apiKeyHelper: "",
        env,
        modelPicker: {
          options: [{ model: "claude-sonnet-5", label: "Sonnet" }, { model: "claude-opus-5" }],
        },
      },
    ],
    [
      "the configured model keys as they are without a model list",
      {
        env: { USER_VAR: "1" },
        availableModels: ["claude-opus-5"],
        modelPicker: { options: [{ model: "claude-opus-5" }] },
      },
      undefined,
      {
        apiKeyHelper: "",
        env: { USER_VAR: "1", ...env },
        availableModels: ["claude-opus-5"],
        modelPicker: { options: [{ model: "claude-opus-5" }] },
      },
    ],
  ])("gives %s", (_name, configured, modelList, expected) => {
    const route = providerRouteSettings(env, {
      apiType: "anthropic",
      baseUrl: "https://gateway.example",
      headers: {},
      ...(modelList ? { modelList } : {}),
    });

    expect(routedSettings(configured, route)).toEqual(expected);
  });

  it("adds the listed ids to the allowlist of a settings file", () => {
    // The user's settings.json has the allowlist: `configured` does not.
    const route = providerRouteSettings(env, {
      apiType: "anthropic",
      baseUrl: "https://gateway.example",
      headers: {},
      modelList: list(entry("anthropic/claude-haiku-5.5[1m]", { behavesAs: "claude-haiku-5-5" })),
    });

    expect(routedSettings(undefined, route, true).availableModels).toEqual([
      "anthropic/claude-haiku-5.5[1m]",
    ]);
  });
});

describe("withListedModels with a model list", () => {
  // Each listing probes Claude Code for the own match of each entry.
  const probe = { query: probeQuery().query };

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const X_AIR_LISTING = {
    data: [
      { id: "claude-sonnet-5", x_air: { v: 1, key: "sonnet" } },
      { id: "claude-opus-5", x_air: { v: 1, key: "opus", behavesAs: "claude-opus-5" } },
    ],
    has_more: false,
    x_air: X_AIR,
  };

  function stubListing(revisions: (string | undefined)[], body: unknown = X_AIR_LISTING) {
    const fetchMock = vi.fn(async () => {
      const revision = revisions.length > 1 ? revisions.shift() : revisions[0];
      return new Response(JSON.stringify(body), {
        headers: revision === undefined ? {} : { "X-Air-Model-List-Revision": revision },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function configWith(revision: number | undefined): ProviderConfig {
    return providerConfigFromSetRequest({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://gateway.example",
      headers: { authorization: "Bearer key" },
      ...(revision !== undefined
        ? { _meta: { jetbrains: { air: { modelList: { revision } } } } }
        : {}),
    });
  }

  it.each<[string, { data: { id: string; x_air?: unknown }[]; x_air?: unknown }]>([
    ["a listing without x_air", { data: [{ id: "claude-sonnet-5" }] }],
    ["a listing whose body has no x_air", { data: X_AIR_LISTING.data }],
    [
      "a listing of version 2",
      {
        data: [{ id: "claude-sonnet-5", x_air: { v: 2, key: "sonnet", rank: 0 } }],
        x_air: { v: 2, ifUnknown: "show" },
      },
    ],
  ])("gives the listed models of main for %s", async (_name, body) => {
    stubListing(["1"], body);

    const config = await withListedModels(configWith(1), undefined, logger, probe);

    expect(config.listedModels).toEqual(body.data.map((model) => model.id));
    expect(config).not.toHaveProperty("modelList");
  });

  it("reads the model list of a listing with x_air", async () => {
    stubListing(["1"]);

    const config = await withListedModels(configWith(1), undefined, logger, probe);

    expect(config.modelList).toEqual({
      entries: [
        { id: "claude-sonnet-5", key: "sonnet", knownId: "claude-sonnet-5" },
        { id: "claude-opus-5", key: "opus" },
      ],
      onlyCompatible: false,
      keepOrder: false,
    });
    expect(config.modelListRevision).toBe(1);
  });

  it("reads the model list of a listing with x_air when providers/set has no revision", async () => {
    stubListing(["1"]);

    const config = await withListedModels(configWith(undefined), undefined, logger, probe);

    expect(config.modelList?.entries.map((listed) => listed.key)).toEqual(["sonnet", "opus"]);
    expect(config).not.toHaveProperty("modelListRevision");
  });

  it.each([
    ["a new revision lists again", 2, 2],
    ["the same revision reuses the listing", 1, 1],
  ])("on the same route, %s", async (_name, revision, calls) => {
    const fetchMock = stubListing(["1", "2"]);
    const current = await withListedModels(configWith(1), undefined, logger, probe);

    await withListedModels(configWith(revision), current, logger, probe);

    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });

  it("on the same route and revision, probes again a model list whose probe failed", async () => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
    const fetchMock = stubListing(["1"]);
    const failing = vi.fn(() =>
      makeMockQuery({
        initializationResult: async () => {
          throw new Error("spawn failed");
        },
      }),
    ) as unknown as QueryFunction;
    const current = await withListedModels(configWith(1), undefined, testLogger(), {
      query: failing,
    });
    expect(current.modelList?.unprobed).toBe(true);

    const config = await withListedModels(configWith(1), current, logger, probe);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(config.modelList).not.toHaveProperty("unprobed");
    expect(config.modelList?.entries[0]).toMatchObject({ knownId: "claude-sonnet-5" });
    vi.unstubAllEnvs();
  });

  it.each<[string, (string | undefined)[], number]>([
    ["lists once more after 500 ms when the header is lower than the revision", ["1", "1"], 2],
    ["lists once when the header is the revision", ["2"], 1],
    ["lists once when the header is higher than the revision", ["3"], 1],
    ["lists once without the header", [undefined], 1],
  ])("%s", async (_name, revisions, calls) => {
    vi.useFakeTimers();
    const fetchMock = stubListing(revisions);

    const listing = withListedModels(configWith(2), undefined, logger, probe);
    await vi.advanceTimersByTimeAsync(499);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const config = await listing;

    expect(fetchMock).toHaveBeenCalledTimes(calls);
    expect(config.modelList?.entries).toHaveLength(2);
  });
});
