import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Fresh module state per test: the bundled CLI directory is process-wide.
async function load() {
  vi.resetModules();
  return import("../claude-cli.js");
}

describe("claudeCliPath", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-cli-"));
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const cliFileName = process.platform === "win32" ? "claude.exe" : "claude";

  it("prefers CLAUDE_CODE_EXECUTABLE over the bundled CLI", async () => {
    const { claudeCliPath, useBundledClaudeCli } = await load();
    writeFileSync(join(dir, cliFileName), "");
    useBundledClaudeCli(dir);
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "/opt/claude");

    expect(await claudeCliPath()).toBe("/opt/claude");
  });

  it("returns the CLI next to the executable", async () => {
    const { claudeCliPath, useBundledClaudeCli } = await load();
    writeFileSync(join(dir, cliFileName), "");
    useBundledClaudeCli(dir);

    expect(await claudeCliPath()).toBe(join(dir, cliFileName));
  });

  it("throws when the CLI is missing next to the executable", async () => {
    const { claudeCliPath, useBundledClaudeCli } = await load();
    useBundledClaudeCli(dir);

    await expect(claudeCliPath()).rejects.toThrow(
      `The Claude CLI is missing: expected ${join(dir, cliFileName)}. Keep ${cliFileName} from the release archive`,
    );
  });

  it.skipIf(!process.env.RUN_INTEGRATION_TESTS)("finds the installed CLI", async () => {
    const { claudeCliPath } = await load();
    expect(await claudeCliPath()).toMatch(/@anthropic-ai\/claude-agent-sdk-[^/]+\/claude(\.exe)?$/);
  });
});

describe("cliDelivery", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each<{
    name: string;
    cli: string;
    extraArgs?: Record<string, string>;
    mcpServers: string;
    settings: string;
  }>([
    {
      name: "is stdin for the CLI that it ships",
      cli: "",
      mcpServers: "initialize",
      settings: "initialize",
    },
    {
      name: "is stdin for a CLAUDE_CODE_EXECUTABLE",
      cli: "/opt/claude",
      mcpServers: "initialize",
      settings: "initialize",
    },
    {
      name: "keeps settings a flag beside a client's",
      cli: "",
      extraArgs: { settings: "{}" },
      mcpServers: "initialize",
      settings: "argv",
    },
    {
      name: "keeps settings a flag with sdk-url",
      cli: "",
      extraArgs: { "sdk-url": "wss://example.com/session" },
      mcpServers: "initialize",
      settings: "argv",
    },
  ])("$name", async ({ cli, extraArgs, mcpServers, settings }) => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", cli);
    const { cliDelivery } = await load();

    expect(cliDelivery(extraArgs)).toEqual({
      mcpServersDelivery: mcpServers,
      settingsDelivery: settings,
    });
  });
});

describe("outdatedCliError", () => {
  afterEach(() => vi.unstubAllEnvs());

  // As recorded with Claude Code 2.1.323 as the CLAUDE_CODE_EXECUTABLE.
  const failures = [
    {
      name: "MCP servers over stdin",
      text: "This Claude Code (version 2.1.323) is too old to read MCP servers over stdin, which is how this SDK sends them by default, so the session was ended and no further prompt was sent.",
    },
    {
      name: "settings over stdin",
      text: "Claude Code process exited with code 1. stderr: error: unknown option '--initialize-fields=settings'",
    },
  ];

  it.each(failures)("names CLAUDE_CODE_EXECUTABLE for $name", async ({ text }) => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "/opt/claude");
    const { outdatedCliError } = await load();

    expect(outdatedCliError(new Error(text))).toMatchObject({
      code: -32603,
      message:
        "Internal error: The Claude Code that CLAUDE_CODE_EXECUTABLE names (/opt/claude) is too old: it cannot take a session's MCP servers and settings over stdin. Update it to 2.1.328 or newer, or unset CLAUDE_CODE_EXECUTABLE to use the Claude Code that comes with the adapter.",
      data: { details: text },
    });
  });

  it.each([
    { name: "another failure", cli: "/opt/claude", error: new Error("spawn /opt/claude ENOENT") },
    { name: "the CLI that it ships", cli: "", error: new Error(failures[0].text) },
    { name: "a failure that is no Error", cli: "/opt/claude", error: failures[0].text },
  ])("leaves $name as it is", async ({ cli, error }) => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", cli);
    const { outdatedCliError } = await load();

    expect(outdatedCliError(error)).toBeUndefined();
  });
});

describe("isRemoteSession", () => {
  it.each<{ extraArgs: Record<string, string | null> | undefined; remote: boolean }>([
    { extraArgs: undefined, remote: false },
    { extraArgs: {}, remote: false },
    { extraArgs: { settings: "{}" }, remote: false },
    { extraArgs: { "sdk-url": "wss://example.test" }, remote: true },
    { extraArgs: { "sdk-url=wss://example.test": null }, remote: true },
    { extraArgs: { "sdk-urls": "x" }, remote: false },
  ])("is $remote for $extraArgs", async ({ extraArgs, remote }) => {
    const { isRemoteSession } = await load();

    expect(isRemoteSession(extraArgs)).toBe(remote);
  });
});

describe("chromeArgs", () => {
  it.each<{
    enabled: boolean;
    client: Record<string, string | null> | undefined;
    expected: Record<string, null>;
  }>([
    { enabled: true, client: undefined, expected: { chrome: null } },
    { enabled: true, client: { model: "opus" }, expected: { chrome: null } },
    { enabled: false, client: undefined, expected: {} },
    { enabled: true, client: { chrome: null }, expected: {} },
    { enabled: true, client: { "no-chrome": null }, expected: {} },
  ])("enabled=$enabled, client extraArgs $client", async ({ enabled, client, expected }) => {
    const { chromeArgs } = await load();
    expect(chromeArgs(enabled, client)).toEqual(expected);
  });
});
