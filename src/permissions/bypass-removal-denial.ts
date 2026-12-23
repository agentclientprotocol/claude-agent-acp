import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk";

/**
 * `decisionReasonType` is the control request's `decision_reason_type`. The
 * SDK passes it to `canUseTool`, but its `CanUseTool` type leaves it out
 * (0.3.355).
 */
type RemovalAsk = Pick<
  Parameters<CanUseTool>[2],
  "decisionReason" | "matchedAskRule" | "toolUseID"
> & { decisionReasonType?: string };

/** A compound command, such as `cd /tmp; rm -rf /x`, gives the check's reason as `subcommandResults`. */
const CHECK_REASON_TYPES = new Set(["safetyCheck", "subcommandResults"]);

/**
 * How the reason of the dangerous `rm` and `rmdir` check starts (Claude Code
 * 2.1.355). No field names the check: `decision_reason_code: "wide_removal"`
 * is absent for `rm -rf $DIR/build`.
 */
const DANGEROUS_REMOVAL = /^Dangerous rm(dir)? operation\b/;

/**
 * Denies a dangerous `rm` or `rmdir` in `bypassPermissions` mode, such as
 * `rm -rf $DIR/build`, where an empty `$DIR` removes `/build`. Claude Code
 * does it itself in its Desktop app and VS Code (2.1.309), so that Claude
 * rewrites the command, but asks an SDK host.
 *
 * Returns undefined for an ask that still goes to the user, as in Desktop: one
 * of another mode, one under the user's own ask rule, and any ask with another
 * reason, such as a hook, another safety check, a question or a plan.
 *
 * `mode` is the session's mode as Claude Code last reported it.
 */
export function bypassRemovalDenial(mode: string, ask: RemovalAsk): PermissionResult | undefined {
  if (mode !== "bypassPermissions" || ask.matchedAskRule) return undefined;
  if (!CHECK_REASON_TYPES.has(ask.decisionReasonType ?? "")) return undefined;
  if (!DANGEROUS_REMOVAL.test(ask.decisionReason ?? "")) return undefined;
  return {
    behavior: "deny",
    toolUseID: ask.toolUseID,
    message:
      `A built-in Claude Code safety check denied this command, not the user: ${ask.decisionReason}\n\n` +
      "The command did not run. If the reason suggests a safe rewrite, run that instead: it goes " +
      "through the same check. Do not get around the check with another tool, shell or script. " +
      "Without a safe rewrite, go on with the rest of the task and tell the user what you wanted " +
      "to delete and why. The user can run it themselves, or switch to another permission mode to " +
      "be asked about it.",
  };
}
