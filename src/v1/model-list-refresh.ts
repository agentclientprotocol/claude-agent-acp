/**
 * The refresh of a running v1 session's models after its route got another
 * model list and kept its env (`refreshesModelsInPlace`), besides what both
 * cores share (`../model-list-refresh.ts`). The session keeps its query.
 */
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import type { ModelInfo, Settings } from "@anthropic-ai/claude-agent-sdk";
import type { Logger } from "../logger.js";
import { type ModelRefresh, refreshedSessionModels } from "../model-list-refresh.js";
import type { ProviderConfig } from "../providers.js";
import type { ModelSelectionSettings, SessionModelState } from "../session-model.js";

/** What a refresh reads and sets of a v1 session. */
export type RefreshSession = {
  query: ModelRefresh["query"];
  settingsManager: ModelSelectionSettings;
  /** The settings of the client and the environment that the session started with. */
  effortSettingsOverride?: Settings;
  models: SessionModelState;
  modelInfos: ModelInfo[];
  resumedModel?: string;
  modelsNarrowedByGateway?: boolean;
  configOptions: SessionConfigOption[];
  queryClosed?: boolean;
  tornDown?: boolean;
};

/** What a refresh needs of the v1 agent. */
export type RefreshAgent = {
  /** The session of `sessionId` now: a restart or a close replaces or drops it. */
  current(): RefreshSession | undefined;
  /** Sets the `model` option to `modelId`, as a client choice does (`applyConfigOptionValue`). */
  applyModel(modelId: string): Promise<void>;
  /** Starts a new query for the session under the new provider (`restartSessionForProvider`). */
  restart(): Promise<void>;
  /** Sends the options of the session as a `config_option_update`. */
  sendOptions(configOptions: SessionConfigOption[]): Promise<void>;
  logger: Logger;
};

/**
 * Gives the running query of the session `sessionId` the models of `config`,
 * which has the route of the query (`refreshedSessionModels`), and sends the
 * new options. The caller runs it when Claude is not working in the session,
 * so that the `config_option_update` and a model switch do not land in its
 * work (see {@link DeferredModelListRefreshes}). When the refresh fails, the
 * session restarts, as for another route: also when Claude Code took the new
 * model and the options of the session could not follow it. A session that
 * was closed or replaced meanwhile gets no update.
 */
export async function refreshSessionModelList(
  sessionId: string,
  config: ProviderConfig,
  agent: RefreshAgent,
): Promise<void> {
  const session = agent.current();
  if (!session || session.queryClosed || session.tornDown) return;
  const replaced = () => agent.current() !== session || session.tornDown;
  const restart = async (error: unknown) => {
    if (replaced()) return;
    (agent.logger.warn ?? agent.logger.error).call(
      agent.logger,
      `Session ${sessionId}: could not take the new model list; restarting the session:`,
      error,
    );
    await agent.restart();
  };
  let refreshed;
  try {
    refreshed = await refreshedSessionModels(
      {
        query: session.query,
        config,
        settings: session.settingsManager,
        configured: session.effortSettingsOverride,
        resumedModel: session.resumedModel,
        sessionId,
        logger: agent.logger,
      },
      session.models.currentModelId,
    );
  } catch (error) {
    return restart(error);
  }
  if (replaced()) return;
  session.modelInfos = refreshed.modelInfos;
  session.modelsNarrowedByGateway = config.listedModels !== undefined;
  // The previous current model, so that a switch seeds the context window again.
  session.models = { ...refreshed.models, currentModelId: session.models.currentModelId };
  try {
    await agent.applyModel(refreshed.models.currentModelId);
  } catch (error) {
    // The options still have the rows of the previous model list.
    return restart(error);
  }
  // A close or replacement waits for this refresh in the agent's lifecycle
  // queue. The check is for a caller that runs it outside that queue.
  if (replaced()) return;
  await agent.sendOptions(session.configOptions).catch((error: unknown) => {
    agent.logger.error(
      `Session ${sessionId}: could not publish the options of the new model list:`,
      error,
    );
  });
}

/**
 * The model list refreshes of the sessions where Claude was working when the
 * model list came, such as in a cycle that Claude Code started on its own.
 * Each one waits for that work alone, so the provider update that deferred it
 * ends without it and holds no other session. The prompts of its session wait
 * for it ({@link of}).
 */
export class DeferredModelListRefreshes {
  private readonly waiting = new Map<string, Promise<void>>();

  constructor(private readonly failed: (sessionId: string, error: unknown) => void) {}

  /**
   * Runs `refresh` for the session `sessionId`, after the refreshes of the
   * session that wait already. `refresh` waits for the work of Claude itself.
   */
  defer(sessionId: string, refresh: () => Promise<void>): void {
    const run: Promise<void> = (this.waiting.get(sessionId) ?? Promise.resolve())
      .then(refresh)
      .catch((error: unknown) => this.failed(sessionId, error))
      .finally(() => {
        if (this.waiting.get(sessionId) === run) this.waiting.delete(sessionId);
      });
    this.waiting.set(sessionId, run);
  }

  /** The refreshes of the session `sessionId` that wait or run: resolves once they are done. */
  of(sessionId: string): Promise<void> | undefined {
    return this.waiting.get(sessionId);
  }
}
