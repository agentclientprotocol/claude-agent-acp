import type { SDKThinkingTokensMessage } from "@anthropic-ai/claude-agent-sdk";

/**
 * The `_meta` key of a `usage_update` with Claude Code's estimate of the tokens
 * in the thinking block that the model is writing.
 */
export const THINKING_TOKENS_META_KEY = "_claude/thinkingTokens";

/**
 * The `usage_update` that tells the client how far the model's thinking got.
 * Recent models stream no thinking text by default, so during a long think
 * this is all the client receives.
 *
 * `contextUsed` is the context that the response's last usage reported, null
 * before the first one. `used` adds the estimate to it until the response
 * reports its own usage again. Undefined when there is nothing to report.
 */
export function thinkingUsageUpdate(
  message: SDKThinkingTokensMessage,
  contextUsed: number | null,
  contextWindow: number,
) {
  const estimate = message.estimated_tokens;
  if (contextUsed === null || !(estimate > 0)) return undefined;
  return {
    sessionUpdate: "usage_update" as const,
    used: contextUsed + estimate,
    size: contextWindow,
    _meta: { [THINKING_TOKENS_META_KEY]: estimate },
  };
}
