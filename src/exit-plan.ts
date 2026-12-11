import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { parseToolResultMeta } from "./tool-result-meta.js";

function containsToolResultFor(content: unknown, toolUseId: string): boolean {
  return (
    Array.isArray(content) &&
    content.some(
      (block) =>
        typeof block === "object" &&
        block !== null &&
        (block as { type?: unknown }).type === "tool_result" &&
        (block as { tool_use_id?: unknown }).tool_use_id === toolUseId,
    )
  );
}

type ExitPlanState = {
  toolUseCache: Record<string, { name: string } | undefined>;
  pendingExitPlanModeInterruption?: { toolUseId: string; toolResultSeen: boolean };
};

function rejectedExitPlanToolUseId(
  content: unknown,
  toolUseCache: ExitPlanState["toolUseCache"],
  rawToolResultMeta: unknown,
): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const toolResultMeta = parseToolResultMeta(rawToolResultMeta);
  if (!toolResultMeta) return undefined;
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const { type, tool_use_id: toolUseId, is_error: isError } = block as Record<string, unknown>;
    if (
      type === "tool_result" &&
      typeof toolUseId === "string" &&
      isError === true &&
      toolResultMeta.get(toolUseId)?.nonExecutionKind === "user-rejected" &&
      toolUseCache[toolUseId]?.name === "ExitPlanMode"
    ) {
      return toolUseId;
    }
  }
  return undefined;
}

/** Record in `state` the tool result of an ExitPlanMode that the user
 * rejected with "No, keep planning". */
export function observeExitPlanToolResults(
  message: { type: string; tool_result_meta?: unknown },
  content: unknown,
  state: ExitPlanState,
): void {
  if (message.type !== "user") return;

  const rejectedToolUseId = rejectedExitPlanToolUseId(
    content,
    state.toolUseCache,
    message.tool_result_meta,
  );
  if (rejectedToolUseId) {
    // The stream is authoritative: resumed queries can lose the short-lived
    // marker installed by canUseTool, while metadata preserves correlation.
    state.pendingExitPlanModeInterruption = {
      toolUseId: rejectedToolUseId,
      toolResultSeen: true,
    };
  }

  const pendingInterruption = state.pendingExitPlanModeInterruption;
  if (pendingInterruption && containsToolResultFor(content, pendingInterruption.toolUseId)) {
    pendingInterruption.toolResultSeen = true;
  }
}

export function executionDiagnostic(message: SDKResultMessage): string | undefined {
  if (message.subtype === "success") {
    return message.result.startsWith("[ede_diagnostic]") ? message.result : undefined;
  }
  return message.errors.find((error) => error.startsWith("[ede_diagnostic]"));
}

/** Whether `message` is the error-shaped diagnostic Claude emits for the cycle
 * a recorded ExitPlanMode `interrupt: true` answer stopped. */
export function isExitPlanInterruptionResult(
  message: SDKResultMessage,
  pending: ExitPlanState["pendingExitPlanModeInterruption"],
): boolean {
  if (!pending?.toolResultSeen || !message.is_error) return false;
  const diagnostic = executionDiagnostic(message);
  return (
    !!diagnostic &&
    /(?:^|\s)result_type=user(?:\s|$)/.test(diagnostic) &&
    /(?:^|\s)stop_reason=tool_use(?:\s|$)/.test(diagnostic)
  );
}

/** The base ID of an approved plan. AIR appends the review ID to keep each
 * approval in the transcript. Other clients replace one plan per session.
 * The TodoWrite checklist is a separate plan. */
export const PLAN_MODE_PLAN_ID = "plan-mode";

/** The plan, trimmed, that a successful ExitPlanMode result approved: the plan
 * of the structured `output`, which includes the user's edits, else the plan
 * that Claude Code adds to the tool's `input`. Replay has only the input: the
 * SDK's `getSessionMessages` drops the structured output that the transcript
 * keeps. Undefined for a subagent's plan, one that waits for its team lead
 * (both only known from the output), and an empty plan. */
export function approvedPlan(input: unknown, output: unknown): string | undefined {
  const result = output as
    { plan?: unknown; isAgent?: unknown; awaitingLeaderApproval?: unknown } | undefined;
  if (result?.isAgent === true || result?.awaitingLeaderApproval === true) return undefined;
  const plan =
    typeof result?.plan === "string"
      ? result.plan
      : (input as { plan?: unknown } | undefined)?.plan;
  return typeof plan === "string" && plan.trim() !== "" ? plan.trim() : undefined;
}

/** The update that shows an approved plan to a client that supports plan
 * operations (the `plan` client capability, which every v2 client has).
 * For AIR, pass the review ID to join the plan to its approval card. */
export function planModeUpdate(
  plan: string,
  reviewToolCallId?: string,
): SessionNotification["update"] {
  return {
    sessionUpdate: "plan_update",
    plan: {
      type: "markdown",
      planId: reviewToolCallId ? `${PLAN_MODE_PLAN_ID}:${reviewToolCallId}` : PLAN_MODE_PLAN_ID,
      content: plan,
    },
  };
}

/** Claude wraps a rejected ExitPlanMode explanation in a Markdown code fence.
 * Strip exactly one complete outer fence for that tool only. */
export function exitPlanModeRawOutput(toolName: string, content: unknown): unknown {
  if (toolName !== "ExitPlanMode" || typeof content !== "string") {
    return content;
  }
  const fenced = /^\s*```[^\r\n]*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(content);
  return fenced?.[1] ?? content;
}
