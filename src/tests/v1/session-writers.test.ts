import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientCapabilities, SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { AcpClient } from "../../acp-client.js";
import { ClaudeAcpAgent } from "../../v1/acp-agent.js";
import { initializeClient } from "../helpers.js";
import { mockSessionState } from "./session-doubles.js";

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return {
    ...actual,
    query: vi.fn(() => {
      throw new Error("The writer guard must not start Claude Code");
    }),
  };
});

const sessionId = "44444444-4444-4444-8444-444444444444";
const cwd = "/tmp/proj";
const record = {
  type: "user",
  uuid: "u1",
  parentUuid: null,
  sessionId,
  cwd,
  version: "2.0.0",
  userType: "external",
  isSidechain: false,
  timestamp: "2026-09-24T00:00:00.000Z",
  message: { role: "user", content: "Hi" },
};

describe("the writer guard", () => {
  let configDir: string;
  let originalConfigDir: string | undefined;
  let agent: ClaudeAcpAgent;

  /** The start time of `pid` as the CLI records it in the live registry. */
  const processStart = (pid: number) =>
    execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    })
      .toString()
      .trim();
  /** Writes the live registry record of `pid` for the session, as Claude Code writes it. */
  const register = (pid: number, extra: Record<string, unknown> = {}) =>
    writeFile(
      path.join(configDir, "sessions", `${pid}.json`),
      JSON.stringify({
        pid,
        sessionId,
        cwd,
        kind: "interactive",
        entrypoint: "cli",
        status: "busy",
        procStart: "procStart" in extra ? extra.procStart : processStart(pid),
        startedAt: Date.now(),
        updatedAt: Date.now(),
        ...extra,
      }),
    );
  /** A pid of a process that ended. */
  const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;
  const newAgent = async (capabilities: string[]) => {
    await agent?.dispose();
    agent = new ClaudeAcpAgent(
      { sessionUpdate: async (_update: SessionNotification) => {} } as unknown as AcpClient,
      { log: () => {}, error: () => {} },
    );
    await initializeClient(agent, {
      _meta: { jetbrains: { air: { version: 1, capabilities } } },
    } as ClientCapabilities);
  };
  const load = () => agent.loadSession({ sessionId, cwd, mcpServers: [] });
  const resume = () => agent.resumeSession({ sessionId, cwd, mcpServers: [] });
  /** The session start of a load and a resume, which the guard comes before. */
  const stubStart = () => {
    const started = new Error("the session starts");
    return [
      vi.spyOn(agent as any, "createSessionWhileReplaying").mockRejectedValue(started),
      vi.spyOn(agent as any, "getOrCreateSession").mockRejectedValue(started),
    ];
  };
  const refusal = {
    code: -32600,
    data: {
      reason: "thread_active_writer",
      sessionId,
      held: { entrypoint: "cli", status: "busy" },
      details: `session ${sessionId} already has an active writer`,
    },
  };

  beforeEach(async () => {
    configDir = await mkdtemp(path.join(os.tmpdir(), "claude-acp-session-writers-"));
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const projectDir = path.join(configDir, "projects", "-tmp-proj");
    await mkdir(projectDir, { recursive: true });
    await mkdir(path.join(configDir, "sessions"));
    await writeFile(path.join(projectDir, `${sessionId}.jsonl`), JSON.stringify(record) + "\n");
  });

  afterEach(async () => {
    expect(vi.mocked(query)).not.toHaveBeenCalled();
    await agent.dispose();
    vi.restoreAllMocks();
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    await rm(configDir, { recursive: true, force: true });
  });

  it("refuses a load and a resume of a held session for a client that declared it", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    await register(process.pid);
    const starts = stubStart();

    await expect(load()).rejects.toMatchObject(refusal);
    await expect(resume()).rejects.toMatchObject(refusal);
    for (const start of starts) expect(start).not.toHaveBeenCalled();
  });

  it("refuses a load of a session that a live terminal process holds", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const terminal = spawn("sleep", ["30"]);
    try {
      await new Promise((resolve) => terminal.once("spawn", resolve));
      await register(terminal.pid!);
      const starts = stubStart();

      await expect(load()).rejects.toMatchObject(refusal);
      for (const start of starts) expect(start).not.toHaveBeenCalled();
    } finally {
      terminal.kill();
    }
  });

  it("starts a held session for a client that did not declare it", async () => {
    await newAgent(["nativeSubagentSessions"]);
    await register(process.pid);
    stubStart();

    await expect(load()).rejects.toThrow("the session starts");
    await expect(resume()).rejects.toThrow("the session starts");
  });

  it("starts a free session for a client that declared it", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    await register(deadPid(), { procStart: "Thu Jan  1 00:00:00 2026" });
    stubStart();

    await expect(load()).rejects.toThrow("the session starts");
  });

  it("counts a session whose query closed as not run here: a live record holds it", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    sessions[sessionId] = mockSessionState({}, agent, sessionId);
    sessions[sessionId].queryClosed = true;
    // The process of the closed query ended, so this record is of a terminal.
    await register(process.pid);
    const starts = stubStart();
    try {
      await expect(load()).rejects.toMatchObject(refusal);
      await expect(resume()).rejects.toMatchObject(refusal);
      for (const start of starts) expect(start).not.toHaveBeenCalled();
    } finally {
      delete sessions[sessionId];
    }
  });

  it("refuses an idle steer before it reports a new turn when a second process resumed the session", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    sessions[sessionId] = mockSessionState({}, agent, sessionId);
    const teardown = vi
      .spyOn(agent as any, "teardownSession")
      .mockImplementation(async (id: unknown) => {
        delete sessions[id as string];
      });
    const prompt = vi.spyOn(agent, "prompt");
    await register(process.pid, { entrypoint: "sdk-ts", status: "idle" });
    const terminal = spawn("sleep", ["30"]);
    try {
      await new Promise((resolve) => terminal.once("spawn", resolve));
      await register(terminal.pid!, { statusUpdatedAt: Date.now() + 1000 });
      await expect(
        agent.steer({ sessionId, prompt: [{ type: "text", text: "Hi" }] }),
      ).rejects.toMatchObject(refusal);
      expect(teardown).toHaveBeenCalledWith(sessionId);
      expect(prompt).not.toHaveBeenCalled();
    } finally {
      terminal.kill();
    }
  });

  it("refuses a prompt and closes its own Claude Code process when a second process resumed the session", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    sessions[sessionId] = mockSessionState({}, agent, sessionId);
    const teardown = vi
      .spyOn(agent as any, "teardownSession")
      .mockImplementation(async (id: unknown) => {
        delete sessions[id as string];
      });
    // The record of its own Claude Code process: the session is not held.
    await register(process.pid, { entrypoint: "sdk-ts", status: "idle" });
    await expect(
      (agent as any).assertSoleWriter(sessionId) as Promise<void>,
    ).resolves.toBeUndefined();

    // A terminal resumed the session.
    const terminal = spawn("sleep", ["30"]);
    try {
      await new Promise((resolve) => terminal.once("spawn", resolve));
      await register(terminal.pid!, { statusUpdatedAt: Date.now() + 1000 });
      await expect(
        agent.prompt({ sessionId, prompt: [{ type: "text", text: "Hi" }] }),
      ).rejects.toMatchObject(refusal);
      expect(teardown).toHaveBeenCalledWith(sessionId);
      expect(sessions[sessionId]).toBeUndefined();
    } finally {
      terminal.kill();
    }
  });
});
