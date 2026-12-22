import type { Options, SDKMessageOrigin } from "@anthropic-ai/claude-agent-sdk";

export type SDKMessageFilter = {
  type: string;
  subtype?: string;
  origin?: SDKMessageOrigin["kind"];
};

/**
 * Extra metadata that can be given when creating a new session.
 */
export type NewSessionMeta = {
  claudeCode?: {
    /**
     * Options forwarded to Claude Code when starting a new session.
     * Those parameters will be ignored and managed by ACP:
     *   - cwd
     *   - includePartialMessages
     *   - permissionMode
     *   - canUseTool
     *   - executable
     * Those parameters will be used and updated to work with ACP:
     *   - hooks (merged with ACP's hooks)
     *   - mcpServers (merged with ACP's mcpServers)
     *   - disallowedTools (merged with ACP's disallowedTools)
     *   - tools (passed through; defaults to claude_code preset if not provided)
     *   - allowDangerouslySkipPermissions (set to `false` to remove bypassPermissions
     *     from this session; repeat it on session/load. `true` cannot override root)
     */
    options?: Options;
    /**
     * When set, raw SDK messages are emitted as extNotification("_claude/sdkMessage", message)
     * in addition to normal processing.
     * - true: emit all messages
     * - false/undefined: emit nothing (default)
     * - SDKMessageFilter[]: emit only messages matching at least one filter
     */
    emitRawSDKMessages?: boolean | SDKMessageFilter[];
    /**
     * When true, thinking goes out delta by delta as `agent_thought_chunk`,
     * and narration stays a thought, live and on a replay. By default, a
     * thinking block goes out whole when it ends, and narration goes out as
     * `agent_message_chunk` (see `isNarration`). Repeat it on session/load.
     */
    streamThinking?: boolean;
  };
  additionalRoots?: string[];
};

/** Whether the session's `_meta.claudeCode.streamThinking` is set. */
export function streamsThinking(meta: unknown): boolean {
  return (meta as NewSessionMeta | undefined)?.claudeCode?.streamThinking === true;
}
