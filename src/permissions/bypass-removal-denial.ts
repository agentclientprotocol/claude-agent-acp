import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk";

/**
 * `decisionReasonType` is the control request's `decision_reason_type`. The
 * SDK passes it to `canUseTool`, but its `CanUseTool` type leaves it out
 * (0.3.355).
 */
type RemovalAsk = Pick<
  Parameters<CanUseTool>[2],
  "decisionReason" | "matchedAskRule" | "signal" | "toolUseID"
> & { decisionReasonType?: string };

/** A compound command, such as `cd /tmp; rm -rf /x`, gives the check's reason as `subcommandResults`. */
const CHECK_REASON_TYPES = new Set(["safetyCheck", "subcommandResults"]);

/**
 * How each reason of Claude Code's `dangerousRemoval` check starts. It is the
 * only check that Claude Code denies by itself in bypass mode (read in the
 * source of 2.1.325; 2.1.355 has the same reasons). No field of the request
 * names it: `decision_reason_code: "wide_removal"` is absent for
 * `rm -rf $DIR/build`.
 */
const DANGEROUS_REMOVAL =
  /^(Dangerous rm(dir)? operation\b|This shell -c script runs rm and could not be checked|A permission rule denies a command in this shell -c script)/;

/**
 * Denies a dangerous `rm` or `rmdir` in `bypassPermissions` mode, such as
 * `rm -rf $DIR/build`, where an empty `$DIR` removes `/build`. Claude Code
 * does it itself in its Desktop app and VS Code (2.1.309), so that Claude
 * rewrites the command, but asks an SDK host.
 *
 * Returns undefined for an ask that still goes to the user, as in Desktop: one
 * of another mode, one under the user's own ask rule, and any ask with another
 * reason, such as a hook, another safety check, a question or a plan. An
 * aborted ask is left to the caller, which ends it as aborted.
 *
 * `mode` is the root session's mode, also for a subagent's ask: a subagent runs
 * in it whatever `permissionMode` its definition has (2.1.355).
 */
export function bypassRemovalDenial(mode: string, ask: RemovalAsk): PermissionResult | undefined {
  if (mode !== "bypassPermissions" || ask.matchedAskRule || ask.signal.aborted) {
    return undefined;
  }
  if (!CHECK_REASON_TYPES.has(ask.decisionReasonType ?? "")) return undefined;
  if (!DANGEROUS_REMOVAL.test(ask.decisionReason ?? "")) return undefined;
  return {
    behavior: "deny",
    toolUseID: ask.toolUseID,
    message:
      `A built-in Claude Code safety check denied this command, not the user: ${ask.decisionReason}\n\n` +
      "The command did not run. If the check could not resolve the target, rewrite it: use a " +
      'literal path, guard a variable as "${VAR:?}"/path, or run a command substitution on its ' +
      "own first and remove the paths it prints. The rewrite goes through the same check. Do not " +
      "get around the check with another tool, shell or script. " +
      "Without a safe rewrite, go on with the rest of the task and tell the user what you wanted " +
      "to delete and why. The user can run it themselves, or switch to another permission mode to " +
      "be asked about it.",
  };
}
