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
     * When set, raw SDK messages are emitted as the extension notification
     * `_claude/sdkMessage` with the params `{ sessionId, message }`, in addition
     * to normal processing. Each `session/new`, `session/load` (v1 only),
     * `session/resume` and `session/fork` sets it, also for a session that is
     * already running.
     * - true: emit all messages
     * - false/undefined: emit nothing (default)
     * - SDKMessageFilter[]: emit only messages matching at least one filter
     * A filter needs a string `type`, and its `subtype` and `origin` must be
     * strings if given. ACP v2 rejects any other value; v1 emits nothing for a
     * value that is no boolean or array, and skips the filters that are invalid.
     */
    emitRawSDKMessages?: boolean | SDKMessageFilter[];
  };
  additionalRoots?: string[];
};
