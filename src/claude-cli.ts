import { existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type { Options, SDKAssistantMessage, Settings } from "@anthropic-ai/claude-agent-sdk";
import packageJson from "../package.json" with { type: "json" };

const CLI_FILE_NAME = process.platform === "win32" ? "claude.exe" : "claude";

let bundledCliDirectory: string | undefined;

/**
 * Called by the executable's entry (`src/binary-entry.ts`) before the agent
 * starts. A `bun build --compile` executable has no `node_modules` to resolve
 * the SDK's platform package from, so the release archive ships the Claude CLI
 * next to it. The CLI isn't embedded: a child process can't run a file inside
 * Bun's `$bunfs`, so an embedded copy would have to be extracted to disk first.
 */
export function useBundledClaudeCli(directory: string): void {
  bundledCliDirectory = directory;
}

/**
 * The Claude CLI binary to spawn: `CLAUDE_CODE_EXECUTABLE` if set, then the CLI
 * shipped next to the executable, then the SDK's platform-specific package.
 */
export async function claudeCliPath(): Promise<string> {
  const named = process.env.CLAUDE_CODE_EXECUTABLE;
  if (named) {
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(named))
      return windowsBatchCliPath(named);
    return named;
  }
  if (bundledCliDirectory !== undefined) {
    return bundledClaudeCliPath(bundledCliDirectory);
  }
  return installedClaudeCliPath();
}

// Node can't spawn a batch file (EINVAL). npm's `claude.cmd` only runs the
// package's `bin/claude.exe`, which npm installs at a fixed path from the shim:
// `node_modules\` beside a global shim, `..\` from a project's `node_modules\.bin\`.
// Another batch file may set up the environment or select a different CLI.
async function windowsBatchCliPath(named: string): Promise<string> {
  if (basename(named).toLowerCase() === "claude.cmd") {
    for (const modules of ["node_modules", ".."]) {
      const exe = join(dirname(named), modules, "@anthropic-ai/claude-code/bin/claude.exe");
      try {
        // A skipped Claude Code postinstall leaves a text placeholder at bin/claude.exe.
        const file = await open(exe);
        const header = Buffer.alloc(2);
        await file.read(header).finally(() => file.close());
        if (header.toString() === "MZ") return exe;
      } catch {
        // No Claude Code install at this path.
      }
    }
  }
  throw RequestError.internalError(
    undefined,
    `Cannot launch the Windows batch file named by CLAUDE_CODE_EXECUTABLE (${named}). Set CLAUDE_CODE_EXECUTABLE to the native claude.exe, or unset CLAUDE_CODE_EXECUTABLE to use the Claude Code that comes with the adapter.`,
  );
}

/** Whether the client's `extraArgs` name `sdk-url`: a remote session. */
export function isRemoteSession(clientExtraArgs: Options["extraArgs"]): boolean {
  return Object.keys(clientExtraArgs ?? {}).some(
    (name) => name === "sdk-url" || name.startsWith("sdk-url="),
  );
}

/**
 * The SDK options that say how a session's MCP servers and its `settings`
 * reach the CLI of {@link claudeCliPath}. A client's own options replace them.
 *
 * - `'initialize'`: over stdin, in the SDK's initialize request. That needs
 *   Claude Code 2.1.326 for the MCP servers and 2.1.327 for the settings. The
 *   CLI that the adapter ships is newer. An older CLI that
 *   `CLAUDE_CODE_EXECUTABLE` names fails the session at startup, with the
 *   error of {@link outdatedCliError}.
 * - `settings` are `'argv'`, in the `--settings` flag, when the client's
 *   `extraArgs` hold `settings`: Claude Code refuses to start with both
 *   ("--initialize-fields=settings cannot be used with --settings"), and in
 *   the flag the `settings` option replaces that argument. They are `'argv'`
 *   too with `sdk-url` in the `extraArgs`: such a session cannot read the
 *   request at launch, and the SDK sends its MCP servers in the flag for the
 *   same reason.
 *
 * Both are set whatever the SDK's defaults are (`'initialize'` for the MCP
 * servers since 0.3.333, `'argv'` for the settings in 0.3.347, to change in a
 * later release): the delivery then does not change with them.
 */
export function cliDelivery(
  clientExtraArgs: Options["extraArgs"],
): Required<Pick<Options, "mcpServersDelivery" | "settingsDelivery">> {
  const settingsInFlag = "settings" in (clientExtraArgs ?? {}) || isRemoteSession(clientExtraArgs);
  return {
    mcpServersDelivery: "initialize",
    settingsDelivery: settingsInFlag ? "argv" : "initialize",
  };
}

/** The settings that name a command Claude Code runs for credentials or request headers. */
const HELPER_SETTINGS = [
  "apiKeyHelper",
  "customHeadersHelper",
  "proxyAuthHelper",
  "awsCredentialExport",
  "awsAuthRefresh",
  "gcpAuthRefresh",
  "otelHeadersHelper",
] as const;

/**
 * SDK overrides for `session/options` and model discovery. Apply them last.
 * Each probe keeps its own settings sources. Managed hooks still apply.
 *
 * They turn off the helper commands that the settings files of the probe's
 * folder name (`.claude/settings.json`, `.claude/settings.local.json`): each
 * key of {@link HELPER_SETTINGS} is set to its value in `settings`, else in
 * `userSettings` (`SettingsManager.getUserSettings`), else to "", which turns
 * the helper off. A helper of the managed settings still runs: they outrank
 * the `settings` option.
 */
export function cliProbeOptions(
  settings?: Settings,
  managedSettings?: Settings,
  userSettings?: Settings,
) {
  const helpers: Settings = {};
  for (const key of HELPER_SETTINGS) helpers[key] = settings?.[key] ?? userSettings?.[key] ?? "";
  return {
    persistSession: false,
    settings: { ...settings, ...helpers, disableAllHooks: true },
    // Where policy accepts parent settings, this applies even when the CLI
    // skips invalid inline settings.
    managedSettings: { ...managedSettings, allowManagedHooksOnly: true },
    hooks: undefined,
    strictMcpConfig: true,
    mcpServers: {},
  } satisfies Options;
}

/**
 * How the start of a Claude Code that cannot take a session's MCP servers or
 * settings over stdin fails:
 * - before 2.1.326, with MCP servers: the SDK ends the session, "This Claude
 *   Code (version 2.1.323) is too old to read MCP servers over stdin, …";
 * - before 2.1.327, with settings: the CLI exits, "error: unknown option
 *   '--initialize-fields=settings'".
 */
const OUTDATED_CLI = /is too old to read MCP servers|unknown option '--initialize-fields/;

/**
 * The error for a session that did not start because the CLI that
 * `CLAUDE_CODE_EXECUTABLE` names is too old (see {@link cliDelivery}), with
 * the failure's own text in `data.details`. Undefined for any other failure,
 * and without `CLAUDE_CODE_EXECUTABLE`.
 */
export function outdatedCliError(error: unknown): RequestError | undefined {
  const named = process.env.CLAUDE_CODE_EXECUTABLE;
  if (!named || !(error instanceof Error) || !OUTDATED_CLI.test(error.message)) return undefined;
  return RequestError.internalError(
    { details: error.message },
    `The Claude Code that CLAUDE_CODE_EXECUTABLE names (${named}) is too old: it cannot take a session's MCP servers and settings over stdin. Update it to ${packageJson.minimumClaudeCodeVersion} or newer, or unset CLAUDE_CODE_EXECUTABLE to use the Claude Code that comes with the adapter.`,
  );
}

// Only the diagnostic reported in #1178. A different API error can also
// recommend updating Claude Code.
const MODEL_VERSION_ERROR =
  /^((?:API Error: 400 )?Claude Code \d+\.\d+\.\d+[\w.-]* does not support this model; version \d+\.\d+\.\d+[\w.-]* or newer is required\.) Run 'claude update', or update the Claude desktop app, then try again\.$/;

/** Updating a standalone CLI cannot update the one shipped with the adapter. */
export function explainModelVersionError(text: string): string {
  if (process.env.CLAUDE_CODE_EXECUTABLE) return text;
  return text.replace(
    MODEL_VERSION_ERROR,
    "$1 Update " +
      packageJson.name +
      " or set CLAUDE_CODE_EXECUTABLE to the path of a newer, supported Claude Code executable.",
  );
}

/** The same API error can appear as an assistant message before the result. */
export function explainAssistantError(message: SDKAssistantMessage): SDKAssistantMessage {
  if (!message.error || message.parent_tool_use_id !== null) return message;
  const { content } = message.message;
  const block = content[0];
  if (content.length !== 1 || block?.type !== "text") return message;
  const text = explainModelVersionError(block.text);
  if (text === block.text) return message;
  return { ...message, message: { ...message.message, content: [{ ...block, text }] } };
}

function bundledClaudeCliPath(directory: string): string {
  const path = join(directory, CLI_FILE_NAME);
  // Without this check, spawning a missing CLI fails with a bare ENOENT.
  if (!existsSync(path)) {
    throw new Error(
      `The Claude CLI is missing: expected ${path}. Keep ${CLI_FILE_NAME} from the release archive ` +
        "in the same directory as claude-agent-acp, or set CLAUDE_CODE_EXECUTABLE to a Claude CLI binary.",
    );
  }
  return path;
}

async function installedClaudeCliPath(): Promise<string> {
  // The SDK's CLI is a native binary shipped as a platform-specific optional
  // dependency of @anthropic-ai/claude-agent-sdk. Resolve via a require bound
  // to the SDK so nested installs are found even when npm doesn't hoist.
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.resolve("@anthropic-ai/claude-agent-sdk"));
  const ext = process.platform === "win32" ? ".exe" : "";
  // On linux, both glibc and musl variants may be installed side-by-side
  // (e.g. bunx hydrates every optional dep), so picking one by trial is
  // unreliable: the wrong binary segfaults at runtime instead of failing to
  // spawn. Detect the runtime libc and prefer the matching variant, falling
  // back to the other only if the preferred one isn't installed.
  const candidates =
    process.platform === "linux"
      ? isMuslLibc()
        ? [
            `@anthropic-ai/claude-agent-sdk-linux-${process.arch}-musl/claude${ext}`,
            `@anthropic-ai/claude-agent-sdk-linux-${process.arch}/claude${ext}`,
          ]
        : [
            `@anthropic-ai/claude-agent-sdk-linux-${process.arch}/claude${ext}`,
            `@anthropic-ai/claude-agent-sdk-linux-${process.arch}-musl/claude${ext}`,
          ]
      : [`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude${ext}`];
  for (const candidate of candidates) {
    try {
      return req.resolve(candidate);
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    `Claude native binary not found for ${process.platform}-${process.arch}. ` +
      `Reinstall @anthropic-ai/claude-agent-sdk without --omit=optional, or set CLAUDE_CODE_EXECUTABLE.`,
  );
}

function isMuslLibc(): boolean {
  // process.report.getReport().header.glibcVersionRuntime is populated when
  // Node is dynamically linked against glibc, and absent on musl.
  const report = process.report?.getReport() as
    { header?: { glibcVersionRuntime?: string } } | undefined;
  return !report?.header?.glibcVersionRuntime;
}
