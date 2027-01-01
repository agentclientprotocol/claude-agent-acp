import { isConfirmQuestion } from "../elicitation.js";

/**
 * The id of a tool call that a Claude Code plugin makes itself, such as
 * `toolu_plugin_6fafa7a43c3542f695f71d426a6d390f`. The plugin gets the result:
 * no tool_use and no tool_result of the stream carry the id.
 */
const PLUGIN_TOOL_CALL_ID = /^toolu_plugin_[0-9a-f]{32}$/;

/**
 * Whether the stream never sends a tool_result for the tool call that a
 * `canUseTool` request names: a SandboxNetworkAccess request, a question that
 * Claude Code asks on its own, or a plugin's own tool call. The answer to the
 * request is the last thing the adapter learns about such a call, so the
 * answer has to end it.
 */
export function isUnstreamedToolCall(toolName: string, toolUseID: string): boolean {
  return (
    toolName === "SandboxNetworkAccess" ||
    isConfirmQuestion(toolUseID) ||
    PLUGIN_TOOL_CALL_ID.test(toolUseID)
  );
}
