/**
 * The refresh of a running session's models after its route got another model
 * list and kept its env (`refreshesModelsInPlace`). The v1 core
 * (`src/v1/model-list-refresh.ts`) and the v2 core (`SessionConfig.refreshModels`)
 * both call {@link refreshedSessionModels}.
 */
import type { ModelInfo, Query, Settings } from "@anthropic-ai/claude-agent-sdk";
import type { Logger } from "./logger.js";
import { routedModels } from "./model-list.js";
import {
  createEnvForProvider,
  modelListFlagSettings,
  type ProviderConfig,
  providerRouteSettings,
  sessionSettings,
} from "./providers.js";
import {
  type ModelSelectionSettings,
  modelRows,
  type SessionModelState,
  sessionModelRows,
  withCurrentModelInfo,
} from "./session-model.js";

/** What {@link refreshedSessionModels} needs of the running session. */
export type ModelRefresh = {
  query: Pick<Query, "applyFlagSettings" | "initializationResult" | "setModel">;
  /** The provider with the new model list, and the env of the query. */
  config: ProviderConfig;
  /** The settings files of the session: the allowlist of the user is in them. */
  settings: ModelSelectionSettings;
  /** The settings of the client and the environment that the session started with. */
  configured: Settings | undefined;
  /** The model of the transcript that the session resumed, unless it is pinned (`modelToAlias`). */
  resumedModel?: string;
  sessionId: string;
  logger: Pick<Logger, "log" | "error" | "warn">;
};

/**
 * The models of a running session after its route got another model list, as
 * a new session picks them. The flag settings layer of the query takes the
 * model keys of the new route first (`modelListFlagSettings`). Then the rows
 * come from the SDK models of the session, narrowed by the allowlist of the
 * new settings and by the new route (`sessionModelRows`). A resumed Fable 5.2
 * session keeps its `fable` row there, as at its setup.
 *
 * The SDK models are those of the first `initialize` answer: they have the
 * built-in rows, which do not change, but no row of a model that is not built
 * in and that only the new model list names. A model list row of such a model
 * takes the settings of its probe row (`targetRows`, `resolveModelList`).
 * `reinitialize()` would give the new rows, but it also re-registers the hooks
 * of the query, and that cancels a hook that a running turn waits for.
 *
 * A session whose current model is not in the new rows switches to the first
 * row with `setModel`. A session that has no row keeps its model. Throws when
 * Claude Code refuses the settings or the switch, and when the new route has
 * no compatible model (`noCompatibleModels`): the caller then restarts the
 * session.
 */
export async function refreshedSessionModels(
  refresh: ModelRefresh,
  currentModelId: string,
): Promise<{
  models: SessionModelState;
  modelInfos: ModelInfo[];
  currentModelInfo: ModelInfo | undefined;
}> {
  const { query, config, settings, configured, resumedModel, logger, sessionId } = refresh;
  const querySettings = sessionSettings(
    configured,
    providerRouteSettings(createEnvForProvider(config), config),
    settings,
  );
  await query.applyFlagSettings(modelListFlagSettings(querySettings));
  const { models, sdkModels } = await sessionModelRows(
    (await query.initializationResult()).models,
    settings,
    querySettings,
    (allowed, beforeAllowlist) => routedModels(config, allowed, logger, beforeAllowlist),
    resumedModel,
  );
  let current = currentModelId;
  const first = models[0];
  if (first !== undefined && !models.some((model) => model.value === current)) {
    await query.setModel(first.value);
    logger.log(
      `[session/models] sessionId=${sessionId} phase=model-list-refresh model=${first.value} previous=${current}`,
    );
    current = first.value;
  }
  return {
    models: { availableModels: modelRows(models), currentModelId: current },
    ...withCurrentModelInfo(models, sdkModels, current),
  };
}
