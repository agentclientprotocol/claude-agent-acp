import { existsSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type { Options, Settings } from "@anthropic-ai/claude-agent-sdk";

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

// Node can't spawn batch files directly. Only unwrap npm's complete native-bin
// shim: a custom script may set up the environment or select a different CLI.
async function windowsBatchCliPath(named: string): Promise<string> {
  if (basename(named).toLowerCase() === "claude.cmd") {
    try {
      const script = (await readFile(named, "utf8")).replaceAll("\r\n", "\n");
      for (const prefix of ["node_modules", ".."]) {
        const target = `${prefix}/@anthropic-ai/claude-code/bin/claude.exe`;
        const npmShim = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
"%dp0%\\${target.replaceAll("/", "\\")}"   %*
`;
        if (script !== npmShim) continue;
        const exe = resolve(dirname(named), target);
        // A skipped Claude Code postinstall leaves a text placeholder at bin/claude.exe.
        const file = await open(exe);
        const header = Buffer.alloc(2);
        await file.read(header).finally(() => file.close());
        if (header.toString() === "MZ") return exe;
      }
    } catch {
      // A missing or unreadable shim or target gets the same configuration error below.
    }
  }
  throw RequestError.internalError(
    undefined,
    `Cannot launch the Windows batch file named by CLAUDE_CODE_EXECUTABLE (${named}). Set CLAUDE_CODE_EXECUTABLE to the native claude.exe, or unset CLAUDE_CODE_EXECUTABLE to use the Claude Code that comes with the adapter.`,
  );
}

/** How an option reaches the Claude CLI: in a flag, or over stdin in the SDK's initialize request. */
type Delivery = NonNullable<Options["mcpServersDelivery"]>;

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
 *   Claude Code 2.1.326 for the MCP servers and 2.1.328 for the settings. The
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
 * The SDK reads `settingsDelivery` (0.3.328) but does not declare it in
 * `sdk.d.ts`, so nothing fails to compile if a later SDK drops it. The v2
 * integration tests check the delivery against the real CLI.
 *
 * `mcpServersDelivery` is set although `'initialize'` is the SDK's default
 * since 0.3.333: the delivery then does not change with the SDK's default.
 */
export function cliDelivery(clientExtraArgs: Options["extraArgs"]): {
  mcpServersDelivery: Delivery;
  settingsDelivery: Delivery;
} {
  const settingsInFlag = "settings" in (clientExtraArgs ?? {}) || isRemoteSession(clientExtraArgs);
  return {
    mcpServersDelivery: "initialize",
    settingsDelivery: settingsInFlag ? "argv" : "initialize",
  };
}

/**
 * SDK overrides for `session/options` and model discovery. Apply them last.
 * Each probe keeps its own settings sources. Managed hooks still apply.
 */
export function cliProbeOptions(settings?: Settings, managedSettings?: Settings) {
  return {
    persistSession: false,
    settings: { ...settings, disableAllHooks: true },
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
 * - before 2.1.328, with settings: the CLI exits, "error: unknown option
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
    `The Claude Code that CLAUDE_CODE_EXECUTABLE names (${named}) is too old: it cannot take a session's MCP servers and settings over stdin. Update it to 2.1.328 or newer, or unset CLAUDE_CODE_EXECUTABLE to use the Claude Code that comes with the adapter.`,
  );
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
