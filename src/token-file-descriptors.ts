/**
 * Passes Claude Code credential file descriptors (`CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`
 * and `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR`) to every child Claude Code process
 * the adapter starts.
 *
 * The Claude Agent SDK's default local spawner uses `stdio: ["pipe", "pipe", "pipe"]`,
 * and `execFile` inherits only fds 0–2, so an extra fd given to `claude-agent-acp`
 * never reaches Claude Code. Even inheriting one pipe would only serve the first
 * child before the pipe drains. Instead, the adapter reads each configured fd
 * once into memory, closes it, and feeds a fresh pipe to every child whose env
 * still names that descriptor—without ever placing the token in any process's
 * environment.
 */

import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { closeSync, readFileSync } from "node:fs";
import type { Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { Options, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";

export const TOKEN_FILE_DESCRIPTOR_ENV_VARS = [
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
] as const;

export type TokenFileDescriptorEnvVar = (typeof TOKEN_FILE_DESCRIPTOR_ENV_VARS)[number];

type CapturedDescriptor = {
  /** Trimmed numeric fd string as originally read from `process.env`. */
  sourceFd: string;
  /** Raw bytes read from the descriptor at startup. */
  token: Buffer;
};

type StdioEntry = "pipe" | "ignore" | "inherit";

export type PreparedTokenFdSpawn = {
  stdio: StdioOptions;
  env: Record<string, string | undefined>;
  writePipes: (child: ChildProcess) => void;
};

let captured = false;
const capturedTokens = new Map<TokenFileDescriptorEnvVar, CapturedDescriptor>();

/** Parses a positive user-supplied fd number (>= 3 so stdio 0–2 are never read). */
function parseDescriptor(raw: string | undefined): { sourceFd: string; fd: number } | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const fd = Number(trimmed);
  if (!Number.isSafeInteger(fd) || fd < 3) return undefined;
  return { sourceFd: trimmed, fd };
}

/**
 * Reads any configured token file descriptors once into memory and closes them.
 * Idempotent: later calls are no-ops until {@link resetTokenFileDescriptors}.
 */
export function captureTokenFileDescriptors(
  env: Record<string, string | undefined> = process.env,
  logger?: { error: (...args: unknown[]) => void },
): void {
  if (captured) return;
  captured = true;

  // Deduplicate by fd number in case both vars point to the same descriptor.
  const readByFd = new Map<number, Buffer | null>();
  for (const envVar of TOKEN_FILE_DESCRIPTOR_ENV_VARS) {
    const parsed = parseDescriptor(env[envVar]);
    if (!parsed) continue;

    let token = readByFd.get(parsed.fd);
    if (token === undefined) {
      try {
        token = readFileSync(parsed.fd);
      } catch (error) {
        const code =
          typeof error === "object" && error && "code" in error
            ? String((error as { code: unknown }).code)
            : error instanceof Error
              ? error.message
              : String(error);
        logger?.error(`Failed to read ${envVar} (fd ${parsed.fd}): ${code}`);
        token = null;
      } finally {
        try {
          closeSync(parsed.fd);
        } catch {
          // Descriptor was never open or already closed.
        }
      }
      readByFd.set(parsed.fd, token);
    }

    if (token && token.length > 0) {
      capturedTokens.set(envVar, { sourceFd: parsed.sourceFd, token });
    }
  }
}

/** Clears captured descriptors. For tests only. */
export function resetTokenFileDescriptors(): void {
  captured = false;
  capturedTokens.clear();
}

function ensureCaptured(): void {
  if (!captured) {
    captureTokenFileDescriptors(process.env);
  }
}

/**
 * Builds child `stdio`, `env`, and pipe-writer for any captured token
 * descriptors that `env` still requests. Returns `undefined` when no captured
 * descriptor applies to this child, so callers can keep their default path.
 */
export function prepareTokenFdSpawn(
  baseStdio: readonly [StdioEntry, StdioEntry, StdioEntry],
  env: Record<string, string | undefined> = process.env,
): PreparedTokenFdSpawn | undefined {
  ensureCaptured();
  if (capturedTokens.size === 0) return undefined;

  const active: Array<{ envVar: TokenFileDescriptorEnvVar; token: Buffer }> = [];
  for (const [envVar, entry] of capturedTokens) {
    if (env[envVar]?.trim() === entry.sourceFd) {
      active.push({ envVar, token: entry.token });
    }
  }
  if (active.length === 0) return undefined;

  const stdio: StdioEntry[] = [...baseStdio];
  const childEnv: Record<string, string | undefined> = { ...env };
  const pipes: Array<{ fd: number; token: Buffer }> = [];

  for (const { envVar, token } of active) {
    const childFd = stdio.length;
    stdio.push("pipe");
    childEnv[envVar] = String(childFd);
    pipes.push({ fd: childFd, token });
  }

  return {
    stdio,
    env: childEnv,
    writePipes: (child: ChildProcess) => {
      for (const { fd, token } of pipes) {
        const stream = child.stdio[fd] as Writable | null | undefined;
        if (stream) {
          // Child may exit before reading the descriptor (e.g. startup error).
          stream.on("error", () => {});
          stream.end(token);
        }
      }
    },
  };
}

type ProcessExitHook = {
  onProcessExit?: (code: number | null) => void;
};

/**
 * Wraps SDK `query()` options with a local `spawnClaudeCodeProcess` that feeds
 * captured token file descriptors on fresh pipes. Returns `options` unchanged
 * when no captured descriptor applies or when the caller already supplied a
 * custom `spawnClaudeCodeProcess`.
 */
export function withTokenFileDescriptors(options: Options): Options {
  if (options.spawnClaudeCodeProcess) return options;
  const env = options.env ?? process.env;
  if (!prepareTokenFdSpawn(["pipe", "pipe", "pipe"], env)) {
    return options;
  }

  const result: Options = { ...options };
  result.spawnClaudeCodeProcess = (spawnOptions): SpawnedProcess => {
    const prepared = prepareTokenFdSpawn(["pipe", "pipe", "pipe"], spawnOptions.env);
    const child = spawn(spawnOptions.command, spawnOptions.args, {
      cwd: spawnOptions.cwd,
      stdio: prepared ? prepared.stdio : ["pipe", "pipe", "pipe"],
      signal: spawnOptions.signal,
      env: prepared ? prepared.env : spawnOptions.env,
      windowsHide: true,
    });
    prepared?.writePipes(child);

    if (child.stderr) {
      const decoder = new StringDecoder("utf8");
      child.stderr.on("data", (chunk: Buffer) => {
        const text = decoder.write(chunk);
        if (text) result.stderr?.(text);
      });
      child.stderr.once("end", () => {
        const tail = decoder.end();
        if (tail) result.stderr?.(tail);
      });
      child.stderr.on("error", () => {});
    }

    // Read `onProcessExit` at exit time so callers that wrap it after
    // `withTokenFileDescriptors` (e.g. v2's `session.processExit`) still run.
    child.once("exit", (code) => {
      (result as Options & ProcessExitHook).onProcessExit?.(code);
    });

    return child as SpawnedProcess;
  };
  return result;
}

export type ExecFileWithTokenFdsOptions = {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeout?: number;
};

/**
 * Runs `file` with `args` while feeding any active captured token descriptors
 * on extra pipes. Returns `undefined` when no captured descriptor applies, so
 * the caller can fall back to `execFile`.
 */
export function execFileWithTokenFds(
  file: string,
  args: readonly string[],
  options: ExecFileWithTokenFdsOptions = {},
): Promise<{ stdout: string; stderr: string }> | undefined {
  const prepared = prepareTokenFdSpawn(["ignore", "pipe", "pipe"], options.env ?? process.env);
  if (!prepared) return undefined;

  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: prepared.env,
      stdio: prepared.stdio,
      windowsHide: true,
    });
    prepared.writePipes(child);

    let stdout = "";
    let stderr = "";
    let killed = false;
    let settled = false;

    const timer =
      options.timeout && options.timeout > 0
        ? setTimeout(() => {
            killed = true;
            child.kill("SIGTERM");
          }, options.timeout)
        : undefined;

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(Object.assign(err, { stdout, stderr, killed }));
    });

    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (code === 0 && !killed) {
        resolve({ stdout, stderr });
        return;
      }
      const err = new Error(
        killed
          ? `Command timed out: ${file}`
          : `Command failed with exit code ${code ?? signal ?? "unknown"}: ${file}`,
      );
      reject(Object.assign(err, { code, signal, killed, stdout, stderr }));
    });
  });
}
