import type { Query, SDKSettingsParseError, Settings } from "@anthropic-ai/claude-agent-sdk";
import type { SettingsManager } from "./settings.js";

/** The fields used from Claude Code's `get_settings` control response. */
export type QuerySettings = {
  effective?: Settings;
  sources?: Array<{ source?: unknown; settings?: Settings }>;
  applied?: {
    model?: unknown;
    effort?: unknown;
    ultracodeAvailable?: unknown;
    ultracodeRequested?: unknown;
  };
  errors?: SDKSettingsParseError[];
};

// Query.getSettings exists at runtime but is missing from the SDK's types
// as of 0.3.333. Older SDKs/CLIs may not serve it.
type SettingsQuery = { getSettings?: () => Promise<QuerySettings | undefined> };

/**
 * Claude Code's answer to `get_settings`. Undefined when the SDK has no
 * `getSettings` or the request fails; a failure is logged when a `logger` is
 * given.
 */
export async function readQuerySettings(
  query: object,
  logger?: { error: (...args: unknown[]) => void },
): Promise<QuerySettings | undefined> {
  const getSettings = (query as SettingsQuery).getSettings;
  if (typeof getSettings !== "function") return undefined;
  try {
    return await getSettings.call(query);
  } catch (error) {
    logger?.error("Failed to read the settings that Claude Code applies:", error);
    return undefined;
  }
}

/**
 * The policy tier the running CLI applies: its managed settings, remote ones
 * included. Undefined when the CLI reports none.
 */
export function cliPolicySettings(report: QuerySettings | undefined): Settings | undefined {
  const sources = Array.isArray(report?.sources) ? report.sources : [];
  const policy = sources.find((entry) => entry?.source === "policySettings")?.settings;
  if (!policy || typeof policy !== "object" || Object.keys(policy).length === 0) return undefined;
  return policy;
}

/**
 * Reads the settings that the query's Claude Code applies, once it has
 * answered `initialize`, and has `settings` follow its policy tier from then
 * on (see `SettingsManager.followCliPolicy`). Call it before the first reader
 * of a value that a policy can set, such as the `apiKeyHelper` of the
 * session's identity. Returns the answer that it read, for the start's other
 * readers (`getAvailableModels`), or undefined without one: the settings then
 * stay those of this process, and the failure is logged.
 */
export async function followQueryPolicy(
  query: Query,
  settings: Pick<SettingsManager, "followCliPolicy">,
  logger: { error: (...args: unknown[]) => void },
): Promise<QuerySettings | undefined> {
  const read = () => readQuerySettings(query, logger);
  const report = await read();
  await settings.followCliPolicy(
    async () => cliPolicySettings(await read()),
    cliPolicySettings(report),
  );
  return report;
}
