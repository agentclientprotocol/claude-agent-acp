import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk";

/**
 * `decisionReasonType` is the control request's `decision_reason_type`. The
 * SDK passes it to `canUseTool`, but its `CanUseTool` type leaves it out
 * (0.3.355).
 */
type SafetyAsk = Pick<
  Parameters<CanUseTool>[2],
  "decisionReason" | "matchedAskRule" | "toolUseID"
> & { decisionReasonType?: string };

/**
 * Denies a call that a built-in safety check of Claude Code stopped in
 * `bypassPermissions` mode, such as `rm -rf $DIR/build`, where an empty `$DIR`
 * removes `/build`. The user chose bypass to not be asked, and Claude can
 * rewrite the command from the reason. Claude Code does the same for a
 * dangerous `rm` in its Desktop app and VS Code (2.1.309), but asks an SDK host.
 *
 * Returns undefined for an ask that still goes to the user: one of another
 * mode, one that the user's own ask rule or hook forced (`rule`, `hook`), and
 * one that gives no `safetyCheck` reason, such as a question or a plan.
 *
 * `mode` is the session's mode as Claude Code last reported it.
 */
export function bypassSafetyDenial(mode: string, ask: SafetyAsk): PermissionResult | undefined {
  if (mode !== "bypassPermissions") return undefined;
  if (ask.decisionReasonType !== "safetyCheck" || ask.matchedAskRule) return undefined;
  const reason = ask.decisionReason ? `: ${ask.decisionReason}` : ".";
  return {
    behavior: "deny",
    toolUseID: ask.toolUseID,
    message:
      `A built-in Claude Code safety check denied this call, not the user${reason}\n\n` +
      "The call did not run. If the reason suggests a safe rewrite, run that instead: it goes " +
      "through the same check. Do not get around the check with another tool, shell or script. " +
      "Without a safe rewrite, go on with the rest of the task and tell the user what you left " +
      "out and why. The user can run it themselves, or switch to another permission mode to be " +
      "asked about it.",
  };
}
