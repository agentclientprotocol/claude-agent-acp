#!/usr/bin/env node

import { cliArgs } from "./agent-command.js";
import { claudeCliPath } from "./claude-cli.js";
import { applyManagedPolicyEnv } from "./managed-policy.js";
import { acpProtocolsFromEnv, serveAcp } from "./serve.js";
import { captureTokenFileDescriptors, prepareTokenFdSpawn } from "./token-file-descriptors.js";
import packageJson from "../package.json" with { type: "json" };
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

// `--cli` is checked first so that `--version`/`-v` (and any other flags) are
// forwarded to the wrapped native CLI rather than swallowed by our own version
// handler below. Our version flag only applies when not delegating.
if (process.argv.includes("--cli")) {
  const { spawn } = await import("node:child_process");
  captureTokenFileDescriptors();
  const args = cliArgs();
  const prepared = prepareTokenFdSpawn(["inherit", "inherit", "inherit"], process.env);
  const child = spawn(await claudeCliPath(), args, {
    stdio: prepared ? prepared.stdio : "inherit",
    env: prepared ? prepared.env : process.env,
  });
  prepared?.writePipes(child);

  const signals =
    process.platform === "win32"
      ? (["SIGINT", "SIGTERM"] as const)
      : (["SIGINT", "SIGTERM", "SIGHUP"] as const);
  for (const sig of signals) {
    process.on(sig, () => {
      if (!child.killed) child.kill(sig);
    });
  }

  child.on("exit", (code, signal) => {
    if (signal && process.platform !== "win32") {
      // Remove our listener so re-raising actually terminates instead of
      // re-entering the no-op handler, which would let us exit with code 0
      // instead of the signal's conventional 128+N.
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 1);
    }
  });
  child.on("error", (err) => {
    console.error(err);
    process.exit(1);
  });
} else if (process.argv.includes("--version") || process.argv.includes("-v")) {
  console.log(packageJson.version);
  process.exit(0);
} else {
  // Apply env vars from the managed-policy tier before any SDK call so the
  // SDK subprocess inherits them. Reading the tier is best-effort: a transient
  // failure leaves the agent running with no policy env instead of aborting
  // module evaluation here, before any ACP traffic.
  await applyManagedPolicyEnv();
  captureTokenFileDescriptors();

  // stdout is used to send messages to the client
  // we redirect everything else to stderr to make sure it doesn't interfere with ACP
  console.log = console.error;
  console.info = console.error;
  console.warn = console.error;
  console.debug = console.error;

  process.on("unhandledRejection", (reason, promise) => {
    console.error("Unhandled Rejection at:", promise, "reason:", reason);
  });

  const logDirectory = process.env.CLAUDE_AGENT_LOGS;
  const logger = logDirectory
    ? (() => {
        mkdirSync(logDirectory, { recursive: true });
        const logFile = join(logDirectory, "agent.log");
        const writeLog = (...args: unknown[]) => {
          const rendered = args
            .map((arg) => (arg instanceof Error ? (arg.stack ?? arg.message) : String(arg)))
            .join(" ");
          appendFileSync(logFile, `${new Date().toISOString()} pid=${process.pid} ${rendered}\n`);
        };
        return {
          log: writeLog,
          error: (...args: unknown[]) => {
            console.error(...args);
            writeLog(...args);
          },
        };
      })()
    : undefined;
  logger?.log("Claude ACP started");

  const acp = serveAcp(logger, {
    protocols: acpProtocolsFromEnv(process.env.CLAUDE_AGENT_ACP_PROTOCOL),
  });

  async function shutdown() {
    await acp.dispose().catch((err) => {
      console.error("Error during cleanup:", err);
    });
    process.exit(0);
  }

  // Exit cleanly when the ACP connection closes (e.g. stdin EOF, transport
  // error). Without this, `process.stdin.resume()` keeps the event loop
  // alive indefinitely, causing orphan process accumulation in oneshot mode.
  acp.closed.then(shutdown);

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  // Keep process alive while connection is open
  process.stdin.resume();
}
