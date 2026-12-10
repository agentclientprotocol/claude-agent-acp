import type { PermissionMode, Settings } from "@anthropic-ai/claude-agent-sdk";

interface PermissionModeLogger {
  error: (...args: unknown[]) => void;
}

// Bypass Permissions doesn't work if we are a root/sudo user.
const IS_ROOT = (process.geteuid?.() ?? process.getuid?.()) === 0;
export const ALLOW_BYPASS = !IS_ROOT || !!process.env.IS_SANDBOX;

const PERMISSION_MODE_ALIASES: Record<string, PermissionMode> = {
  // Settings use user-facing, case-insensitive spellings while the SDK uses
  // camel-cased wire values. Keep legacy shorthand accepted by Claude Code too.
  auto: "auto",
  default: "default",
  // Claude Code 2.1.200 renamed the "default" mode to "Manual" and accepts
  // `"defaultMode": "manual"` in settings.json; honor the same alias here.
  manual: "default",
  acceptedits: "acceptEdits",
  dontask: "dontAsk",
  plan: "plan",
  bypasspermissions: "bypassPermissions",
  bypass: "bypassPermissions",
};

/** When `allowBypass` is false, `bypassPermissions` clamps to `default` so the SDK
 *  is never spawned in a mode it would reject. */
export function resolvePermissionMode(
  defaultMode?: unknown,
  logger: PermissionModeLogger = console,
  allowBypass: boolean = ALLOW_BYPASS,
): PermissionMode {
  if (defaultMode === undefined) {
    return "default";
  }

  if (typeof defaultMode !== "string") {
    logger.error("Ignoring permissions.defaultMode from settings: expected a string.");
    return "default";
  }

  const normalized = defaultMode.trim().toLowerCase();
  if (normalized === "") {
    logger.error("Ignoring permissions.defaultMode from settings: expected a non-empty string.");
    return "default";
  }

  const mapped = PERMISSION_MODE_ALIASES[normalized];
  if (!mapped) {
    logger.error(`Ignoring permissions.defaultMode from settings: unknown value '${defaultMode}'.`);
    return "default";
  }

  if (mapped === "bypassPermissions" && !allowBypass) {
    logger.error("Ignoring permission mode bypassPermissions: not available in this session.");
    return "default";
  }

  return mapped;
}

/**
 * Where auto mode's safety check does not run, as behind a gateway that drops
 * it, Claude Code sends an action that needs the check to `canUseTool`
 * instead of refusing it (SDK 0.3.339), and the client shows the request to
 * the user. The request allows that one call only: Claude Code sets
 * `suppressAlwaysAllowRule` and `defaultToNo` on it, and gives the reason.
 *
 * The SDK asks for the option only where a person answers. A client that
 * answers permission requests by itself passes `false`.
 */
export const AUTO_MODE_ASKS = { askWhenAutoModeCannotCheck: true } as const;

/** Claude Code reads `disableAutoMode` both at the top level and under `permissions`. */
export function autoModeDisabled(settings: Settings): boolean {
  return (
    settings.disableAutoMode === "disable" || settings.permissions?.disableAutoMode === "disable"
  );
}
