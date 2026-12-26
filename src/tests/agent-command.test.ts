import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { agentCommand, cliArgs, forwardCliSignal } from "../agent-command.js";

describe("agentCommand", () => {
  it.each([
    {
      runtime: "Node",
      argv: ["/usr/bin/node", "/opt/acp/dist/index.js", "--hide-claude-auth"],
      args: ["/opt/acp/dist/index.js", "--hide-claude-auth"],
    },
    {
      runtime: "a compiled executable",
      argv: ["bun", "/$bunfs/root/claude-agent-acp", "--hide-claude-auth"],
      args: ["--hide-claude-auth"],
    },
    {
      runtime: "a compiled Windows executable",
      argv: ["bun", "B:\\~BUN\\root\\claude-agent-acp.exe", "--hide-claude-auth"],
      args: ["--hide-claude-auth"],
    },
  ])("reruns $runtime with its own flags", ({ argv, args }) => {
    expect(agentCommand(argv)).toEqual({ command: process.execPath, args });
  });
});

describe("cliArgs", () => {
  /**
   * The `--cli` passthrough hands the Claude CLI the adapter's flags without `--cli` and
   * `--hide-claude-auth`, under Node and in a compiled executable, and still forwards `--version`.
   */
  it.each([
    {
      scenario: "Node, terminal-auth login rerun",
      argv: [
        "/usr/bin/node",
        "/opt/acp/dist/index.js",
        "--hide-claude-auth",
        "--cli",
        "auth",
        "login",
        "--console",
      ],
      args: ["auth", "login", "--console"],
    },
    {
      scenario: "a compiled executable",
      argv: [
        "bun",
        "/$bunfs/root/claude-agent-acp",
        "--hide-claude-auth",
        "--cli",
        "auth",
        "status",
      ],
      args: ["auth", "status"],
    },
    {
      scenario: "--version after --cli",
      argv: ["/usr/bin/node", "/opt/acp/dist/index.js", "--cli", "--version"],
      args: ["--version"],
    },
  ])("drops the adapter's own flags for $scenario", ({ argv, args }) => {
    expect(cliArgs(argv)).toEqual(args);
  });
});

describe("forwardCliSignal", () => {
  it("forwards repeated signals until the child exits", () => {
    const child = {
      exitCode: null as number | null,
      signalCode: null as ChildProcess["signalCode"],
      kill: vi.fn(() => true),
    };

    expect(forwardCliSignal(child, "SIGTERM")).toBe(true);
    expect(forwardCliSignal(child, "SIGINT")).toBe(true);
    child.exitCode = 0;
    expect(forwardCliSignal(child, "SIGTERM")).toBe(false);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGINT"]]);
  });

  it.skipIf(process.platform === "win32")(
    "delivers a second signal to a live child even after child.killed becomes true",
    async () => {
      const child = spawn(
        process.execPath,
        [
          "-e",
          [
            "let count = 0;",
            "process.on('SIGTERM', () => {",
            "  count += 1;",
            "  process.stdout.write('TERM:' + count + '\\n');",
            "  if (count >= 2) process.exit(0);",
            "});",
            "process.stdout.write('READY\\n');",
            "setInterval(() => {}, 1000);",
          ].join(" "),
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );

      let output = "";
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      const waitForLine = (expected: string) =>
        new Promise<void>((resolve, reject) => {
          if (output.includes(expected)) {
            resolve();
            return;
          }
          const onData = () => {
            if (output.includes(expected)) {
              cleanup();
              resolve();
            }
          };
          const onClose = (code: number | null, signal: ChildProcess["signalCode"]) => {
            cleanup();
            reject(
              new Error(`Child exited early (${code}/${signal}) before ${expected}: ${output}`),
            );
          };
          const cleanup = () => {
            child.stdout.off("data", onData);
            child.off("close", onClose);
          };
          child.stdout.on("data", onData);
          child.on("close", onClose);
        });

      try {
        await waitForLine("READY\n");
        const firstDone = waitForLine("TERM:1\n");
        expect(forwardCliSignal(child, "SIGTERM")).toBe(true);
        expect(child.killed).toBe(true);
        await firstDone;

        const closePromise = once(child, "close");
        expect(forwardCliSignal(child, "SIGTERM")).toBe(true);
        const [code, signal] = (await closePromise) as [number | null, ChildProcess["signalCode"]];
        expect(code).toBe(0);
        expect(signal).toBeNull();
        expect(output).toContain("TERM:2\n");
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }
    },
  );
});
