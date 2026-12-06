import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RequestError,
  type ClientCapabilities,
  type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { AcpClient } from "../../acp-client.js";
import { ClaudeAcpAgent } from "../../v1/acp-agent.js";
import { SessionWriters } from "../../v1/session-writers.js";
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

  /**
   * The start time of `pid` as the CLI records it in the live registry:
   * field 22 of `/proc/<pid>/stat` on Linux, `ps -o lstart=` elsewhere.
   */
  const processStart = (pid: number) => {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]!;
    }
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    })
      .toString()
      .trim();
  };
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

  /** A session with a query that a replacement can close. */
  const openSession = () =>
    mockSessionState({ input: { end: vi.fn() }, query: { close: vi.fn() } }, agent, sessionId);
  /**
   * A replacement of the query of the session, as a rewind or a sign-out
   * respawn runs it. The new query starts when `end` is called.
   */
  const startReplacement = () => {
    const sessions = (agent as any).sessions;
    let end!: () => void;
    const started = new Promise<void>((resolve) => (end = resolve));
    vi.spyOn(agent as any, "recreateLiveSession").mockImplementation(async () => {
      await started;
      sessions[sessionId] = openSession();
    });
    vi.spyOn(agent as any, "restoreSessionChoices").mockResolvedValue(undefined);
    vi.spyOn(agent as any, "ensureConsumer").mockImplementation(() => {});
    vi.spyOn(agent as any, "connectRemoteControlAtStartup").mockResolvedValue(undefined);
    const session = sessions[sessionId];
    const running = (agent as any).replaceSessionQuery(
      sessionId,
      session,
      session.creationParams ?? { cwd, mcpServers: [] },
    ) as Promise<void>;
    return { end, running };
  };
  /** A live process with a registry record of the session, as a Claude Code process of this agent has. */
  const liveProcess = async (extra: Record<string, unknown> = {}) => {
    const child = spawn("sleep", ["30"]);
    await new Promise((resolve) => child.once("spawn", resolve));
    await register(child.pid!, { entrypoint: "sdk-ts", ...extra });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    let stopped: Promise<void> | undefined;
    return {
      stop: () =>
        (stopped ??= (async () => {
          child.kill();
          await exited;
        })()),
    };
  };

  it("admits a prompt during a replacement of the query after the replacement ends", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    sessions[sessionId] = openSession();
    const teardown = vi.spyOn(agent as any, "teardownSession").mockResolvedValue(undefined);
    // The old process of this agent still ends, and the new one has started.
    const old = await liveProcess({ statusUpdatedAt: Date.now() - 1000 });
    const fresh = await liveProcess();
    const { end, running } = startReplacement();
    try {
      let admitted = false;
      const admission = ((agent as any).admitPromptWriter(sessionId) as Promise<void>).then(
        () => (admitted = true),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(admitted).toBe(false);

      await old.stop();
      end();
      await running;
      await admission;
      expect(admitted).toBe(true);
      expect(teardown).not.toHaveBeenCalled();
    } finally {
      end();
      await old.stop();
      await fresh.stop();
      delete sessions[sessionId];
    }
  });

  it("waits for a replacement of the query before the writer check of a resume", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    sessions[sessionId] = openSession();
    const old = await liveProcess({ statusUpdatedAt: Date.now() - 1000 });
    const fresh = await liveProcess();
    const { end, running } = startReplacement();
    const starts = stubStart();
    try {
      const resuming = resume();
      await new Promise((resolve) => setTimeout(resolve, 50));
      await old.stop();
      end();
      await running;
      // The check sees the new query of this agent and one live record: the resume goes on.
      await expect(resuming).rejects.toThrow("the session starts");
      expect(starts[1]).toHaveBeenCalled();
    } finally {
      end();
      await old.stop();
      await fresh.stop();
      delete sessions[sessionId];
    }
  });

  it("admits a prompt right after a sign-out without a wait", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    const session = openSession();
    session.creationParams = { cwd, mcpServers: [] };
    sessions[sessionId] = session;
    process.argv.push("--hide-claude-auth");
    try {
      (agent as any).markSessionForSignOutRespawn(sessionId, session);
      expect(session.queryClosed).toBe(true);

      // No live record: the writer check of the prompt answers at once.
      const admitted = (agent as any).admitPromptWriter(sessionId) as Promise<void>;
      const late = new Promise((resolve) => setTimeout(() => resolve("late"), 1000));
      expect(await Promise.race([admitted.then(() => "admitted"), late])).toBe("admitted");
    } finally {
      process.argv.splice(process.argv.indexOf("--hide-claude-auth"), 1);
      clearTimeout((agent as any).closingHandovers?.get(sessionId)?.timer);
      delete sessions[sessionId];
    }
  });

  /** A session of this agent whose query a sign-out closes. */
  const signOut = (session: any) => {
    process.argv.push("--hide-claude-auth");
    try {
      (agent as any).markSessionForSignOutRespawn(sessionId, session);
    } finally {
      process.argv.splice(process.argv.indexOf("--hide-claude-auth"), 1);
    }
  };

  it("lets a prompt after a sign-out wait for the closed process of this agent to end", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    const session = openSession();
    session.creationParams = { cwd, mcpServers: [] };
    sessions[sessionId] = session;
    const teardown = vi.spyOn(agent as any, "teardownSession").mockResolvedValue(undefined);
    // The process of this agent that the sign-out closes.
    const closed = await liveProcess();
    try {
      signOut(session);
      let admitted = false;
      const admission = ((agent as any).admitPromptWriter(sessionId) as Promise<void>).then(
        () => (admitted = true),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(admitted).toBe(false);

      await closed.stop();
      await admission;
      expect(teardown).not.toHaveBeenCalled();
    } finally {
      await closed.stop();
      clearTimeout((agent as any).closingHandovers.get(sessionId)?.timer);
      delete sessions[sessionId];
    }
  });

  it("refuses a prompt after a sign-out at once when another process has the session", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    const session = openSession();
    session.creationParams = { cwd, mcpServers: [] };
    sessions[sessionId] = session;
    const teardown = vi.spyOn(agent as any, "teardownSession").mockResolvedValue(undefined);
    signOut(session);
    // A terminal resumed the session after the sign-out.
    const terminal = await liveProcess({ entrypoint: "cli" });
    try {
      const startedAt = performance.now();
      await expect(
        (agent as any).admitPromptWriter(sessionId) as Promise<void>,
      ).rejects.toMatchObject({ data: { reason: "thread_active_writer" } });
      expect(performance.now() - startedAt).toBeLessThan(1000);
      expect(teardown).toHaveBeenCalledWith(sessionId);
    } finally {
      await terminal.stop();
      clearTimeout((agent as any).closingHandovers.get(sessionId)?.timer);
      delete sessions[sessionId];
    }
  });

  /** Waits `ms`, then tells whether `promise` settled: "pending", "resolved" or "rejected". */
  const stateAfter = async (promise: Promise<unknown>, ms: number) => {
    let state = "pending";
    promise.then(
      () => (state = "resolved"),
      () => (state = "rejected"),
    );
    await new Promise((resolve) => setTimeout(resolve, ms));
    return state;
  };

  it("lets a prompt right after a replacement wait for the old process of this agent to end", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    sessions[sessionId] = openSession();
    const teardown = vi.spyOn(agent as any, "teardownSession").mockResolvedValue(undefined);
    // The process of this agent that the replacement closes.
    const old = await liveProcess({ statusUpdatedAt: Date.now() - 1000 });
    const { end, running } = startReplacement();
    const fresh = await liveProcess();
    try {
      end();
      await running;
      // The new query is ready, and the old process has not ended yet.
      const admission = (agent as any).admitPromptWriter(sessionId) as Promise<void>;
      expect(await stateAfter(admission, 300)).toBe("pending");

      await old.stop();
      await admission;
      expect(teardown).not.toHaveBeenCalled();
    } finally {
      end();
      await old.stop();
      await fresh.stop();
      delete sessions[sessionId];
    }
  });

  it("lets a load right after a close wait for the closed process of this agent to end", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    sessions[sessionId] = openSession();
    const own = await liveProcess();
    stubStart();
    try {
      await agent.closeSession({ sessionId });
      expect(sessions[sessionId]).toBeUndefined();

      const loading = load();
      expect(await stateAfter(loading, 300)).toBe("pending");

      await own.stop();
      await expect(loading).rejects.toThrow("the session starts");
    } finally {
      await own.stop();
    }
  });

  it("lets a prompt after a load with other params wait for the old process of this agent to end", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    // Its params differ from the params of the load, so the load replaces its query.
    const original = (sessions[sessionId] = openSession());
    vi.spyOn(agent as any, "validateCwd").mockResolvedValue(undefined);
    const old = await liveProcess({ statusUpdatedAt: Date.now() - 1000 });
    let fresh: Awaited<ReturnType<typeof liveProcess>> | undefined;
    vi.spyOn(agent as any, "startSessionAroundRefusedMcpServers").mockImplementation(async () => {
      fresh = await liveProcess();
      sessions[sessionId] = openSession();
      return { sessionId };
    });
    try {
      await (agent as any).getOrCreateSession({ sessionId, cwd, mcpServers: [] });
      expect(fresh).toBeDefined();

      const admission = (agent as any).admitPromptWriter(sessionId) as Promise<void>;
      expect(await stateAfter(admission, 300)).toBe("pending");

      await old.stop();
      await admission;
      expect(sessions[sessionId]).not.toBe(original);
      expect(sessions[sessionId]?.queryClosed).not.toBe(true);
    } finally {
      await old.stop();
      await fresh?.stop();
      delete sessions[sessionId];
    }
  });

  it("waits for a fresh query that keeps the id of an unprompted session before a writer check", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    // Its params differ from the params of the load, so the load replaces its query.
    sessions[sessionId] = openSession();
    vi.spyOn(agent as any, "validateCwd").mockResolvedValue(undefined);
    let fresh: Awaited<ReturnType<typeof liveProcess>> | undefined;
    let freshStarted!: () => void;
    const started = new Promise<void>((resolve) => (freshStarted = resolve));
    let end!: () => void;
    const ended = new Promise<void>((resolve) => (end = resolve));
    vi.spyOn(agent as any, "startSessionAroundRefusedMcpServers").mockImplementation(
      async (_params: unknown, creation: any) => {
        // The session was never prompted, so it has no transcript to resume.
        if (creation.resume) throw RequestError.sessionNotFound(sessionId);
        expect(creation.reuseSessionId).toBe(sessionId);
        fresh = await liveProcess({ entrypoint: "sdk-ts" });
        freshStarted();
        await ended;
        sessions[sessionId] = openSession();
        return { sessionId };
      },
    );
    try {
      const recreating = (agent as any).getOrCreateSession({
        sessionId,
        cwd,
        mcpServers: [],
      }) as Promise<unknown>;
      await started;
      // The fresh process has a record, and the session is not in the map yet.
      const check = (agent as any).assertSoleWriter(sessionId) as Promise<void>;
      expect(await stateAfter(check, 300)).toBe("pending");

      end();
      await recreating;
      await expect(check).resolves.toBeUndefined();
    } finally {
      end();
      await fresh?.stop();
      clearTimeout((agent as any).closingHandovers.get(sessionId)?.timer);
      delete sessions[sessionId];
    }
  });

  it("names the other process, not the newer record of its own process, in a refusal", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    sessions[sessionId] = mockSessionState({}, agent, sessionId);
    vi.spyOn(agent as any, "teardownSession").mockResolvedValue(undefined);
    // The record of its own Claude Code process: the session is not held.
    await register(process.pid, { entrypoint: "sdk-ts", status: "busy" });
    await expect(
      (agent as any).assertSoleWriter(sessionId) as Promise<void>,
    ).resolves.toBeUndefined();
    const terminal = await liveProcess({
      entrypoint: "cli",
      status: "idle",
      statusUpdatedAt: Date.now() - 5000,
    });
    try {
      // Its own process reports a status after the terminal does.
      await register(process.pid, {
        entrypoint: "sdk-ts",
        status: "busy",
        statusUpdatedAt: Date.now(),
      });
      await expect(
        (agent as any).admitPromptWriter(sessionId) as Promise<void>,
      ).rejects.toMatchObject({ data: { held: { entrypoint: "cli", status: "idle" } } });
    } finally {
      await terminal.stop();
      delete sessions[sessionId];
    }
  });

  it("checks the Claude Code session of the query after a clear-context restart", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    const claudeSessionId = "55555555-5555-4555-8555-555555555555";
    sessions[sessionId] = mockSessionState({ claudeSessionId }, agent, sessionId);
    const teardown = vi.spyOn(agent as any, "teardownSession").mockResolvedValue(undefined);
    // The record of its own Claude Code process, which runs the new Claude session.
    await register(process.pid, { sessionId: claudeSessionId, entrypoint: "sdk-ts" });
    await expect(
      (agent as any).assertSoleWriter(sessionId) as Promise<void>,
    ).resolves.toBeUndefined();
    // A terminal resumed the transcript of the query, not the client's session id.
    const terminal = await liveProcess({
      sessionId: claudeSessionId,
      entrypoint: "cli",
      statusUpdatedAt: Date.now() + 1000,
    });
    try {
      await expect(
        (agent as any).admitPromptWriter(sessionId) as Promise<void>,
      ).rejects.toMatchObject(refusal);
      expect(teardown).toHaveBeenCalledWith(sessionId);
    } finally {
      await terminal.stop();
      delete sessions[sessionId];
    }
  });

  it("checks the session that a sign-out respawn resumes after a clear-context restart", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    const claudeSessionId = "55555555-5555-4555-8555-555555555555";
    const session = openSession();
    session.claudeSessionId = claudeSessionId;
    session.creationParams = { cwd, mcpServers: [] };
    sessions[sessionId] = session;
    const teardown = vi.spyOn(agent as any, "teardownSession").mockResolvedValue(undefined);
    signOut(session);
    // The respawn resumes the client's session id, and a terminal holds it.
    const terminal = await liveProcess({ entrypoint: "cli" });
    try {
      await expect(
        (agent as any).admitPromptWriter(sessionId) as Promise<void>,
      ).rejects.toMatchObject(refusal);
      expect(teardown).toHaveBeenCalledWith(sessionId);
    } finally {
      await terminal.stop();
      clearTimeout((agent as any).closingHandovers.get(sessionId)?.timer);
      delete sessions[sessionId];
    }
  });

  it("hands over the process of the cleared-context query at a sign-out, not a terminal on the client's session id", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    const claudeSessionId = "55555555-5555-4555-8555-555555555555";
    const session = openSession();
    session.claudeSessionId = claudeSessionId;
    session.creationParams = { cwd, mcpServers: [] };
    sessions[sessionId] = session;
    const teardown = vi.spyOn(agent as any, "teardownSession").mockResolvedValue(undefined);
    // The process of the query of this agent, which a writer check sees.
    const own = await liveProcess({ sessionId: claudeSessionId });
    await expect(
      (agent as any).assertSoleWriter(sessionId) as Promise<void>,
    ).resolves.toBeUndefined();
    // A terminal holds the client's session id, the transcript before the clear.
    const terminal = await liveProcess({ entrypoint: "cli" });
    try {
      signOut(session);
      // The terminal is not the process that ends: the refusal comes at once.
      const startedAt = performance.now();
      await expect(
        (agent as any).admitPromptWriter(sessionId) as Promise<void>,
      ).rejects.toMatchObject(refusal);
      expect(performance.now() - startedAt).toBeLessThan(1000);
      expect(teardown).toHaveBeenCalledWith(sessionId);
    } finally {
      await own.stop();
      await terminal.stop();
      clearTimeout((agent as any).closingHandovers.get(sessionId)?.timer);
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

  it("refuses an idle steer after a sign-out before the respawn starts a second writer", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    const session = openSession();
    session.creationParams = { cwd, mcpServers: [] };
    sessions[sessionId] = session;
    const teardown = vi
      .spyOn(agent as any, "teardownSession")
      .mockImplementation(async (id: unknown) => {
        delete sessions[id as string];
      });
    // The respawn would start a new Claude Code process of this agent.
    const respawn = vi
      .spyOn(agent as any, "recreateSignedOutQuery")
      .mockImplementation(async () => {
        sessions[sessionId] = openSession();
      });
    const prompt = vi.spyOn(agent, "prompt").mockResolvedValue({ stopReason: "end_turn" });
    signOut(session);
    // A terminal resumed the session after the sign-out.
    const terminal = await liveProcess({ entrypoint: "cli" });
    try {
      await expect(
        agent.steer({ sessionId, prompt: [{ type: "text", text: "Hi" }] }),
      ).rejects.toMatchObject(refusal);
      expect(respawn).not.toHaveBeenCalled();
      expect(teardown).toHaveBeenCalledWith(sessionId);
      expect(prompt).not.toHaveBeenCalled();
    } finally {
      await terminal.stop();
      clearTimeout((agent as any).closingHandovers.get(sessionId)?.timer);
      delete sessions[sessionId];
    }
  });

  it("steers into a running turn of a session marked for a sign-out respawn without a writer check", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    const push = vi.fn();
    const session = mockSessionState(
      { input: { end: vi.fn(), push }, query: { close: vi.fn() } },
      agent,
      sessionId,
    );
    session.creationParams = { cwd, mcpServers: [] };
    // A probe marked the session during the turn: the respawn waits for the turn to end.
    session.needsSignOutRespawn = true;
    session.turnQueue = [{ settled: false }];
    sessions[sessionId] = session;
    const teardown = vi.spyOn(agent as any, "teardownSession").mockResolvedValue(undefined);
    const writerCheck = vi.spyOn(agent as any, "admitPromptWriter");
    vi.spyOn(agent as any, "publishGoalFromPrompt").mockResolvedValue(undefined);
    const terminal = await liveProcess({ entrypoint: "cli" });
    try {
      await expect(
        agent.steer({ sessionId, prompt: [{ type: "text", text: "Hi" }] }),
      ).resolves.toEqual({ outcome: "injected" });
      expect(push).toHaveBeenCalledOnce();
      expect(writerCheck).not.toHaveBeenCalled();
      expect(teardown).not.toHaveBeenCalled();
    } finally {
      await terminal.stop();
      delete sessions[sessionId];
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

describe("SessionWriters with the processes that the agent started", () => {
  const children: ReturnType<typeof spawn>[] = [];
  /** The pid of a new live process. */
  const live = async () => {
    const child = spawn("sleep", ["30"]);
    children.push(child);
    await new Promise((resolve) => child.once("spawn", resolve));
    return child.pid!;
  };
  const recordOf = (pid: number, entrypoint: string) => ({
    pid,
    sessionId,
    entrypoint,
    status: "busy",
  });

  afterEach(() => {
    for (const child of children.splice(0)) child.kill();
  });

  it("refuses a session that runs here when a record of another process is next to the record of its own process", async () => {
    const own = await live();
    const terminal = await live();
    let records = [recordOf(own, "sdk-ts")];
    const writers = new SessionWriters({ recordsOf: async () => records });
    writers.startedProcess(own);

    await expect(writers.assertWritable(sessionId, true)).resolves.toBeUndefined();
    records = [recordOf(own, "sdk-ts"), recordOf(terminal, "cli")];
    await expect(writers.assertWritable(sessionId, true)).rejects.toMatchObject({
      data: { reason: "thread_active_writer", held: { entrypoint: "cli", status: "busy" } },
    });
  });

  it("counts a record of a process that it started and that ended", async () => {
    const child = spawn("sleep", ["30"]);
    await new Promise((resolve) => child.once("spawn", resolve));
    const pid = child.pid!;
    const writers = new SessionWriters({ recordsOf: async () => [recordOf(pid, "cli")] });
    writers.startedProcess(pid);
    await expect(writers.assertWritable(sessionId, false)).resolves.toBeUndefined();

    // The process ends. A live record with its pid is of a new process.
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill();
    await exited;
    const writersAfter = writers as unknown as { forgetEndedProcesses(): void };
    writersAfter.forgetEndedProcesses();
    expect((writers as unknown as { started: Set<number> }).started.has(pid)).toBe(false);
  });
});
