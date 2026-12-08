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
import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import type { AcpClient } from "../../acp-client.js";
import { ClaudeAcpAgent } from "../../v1/acp-agent.js";
import { LiveSessionRegistry } from "../../session-index/live-registry.js";
import { computeSessionFingerprint } from "../../v1/session-fingerprint.js";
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

describe("the writer guard", () => {
  let configDir: string;
  let originalConfigDir: string | undefined;
  let agent: ClaudeAcpAgent;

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
      vi.spyOn(agent as any, "getOrCreateSessionLocked").mockRejectedValue(started),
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
  /**
   * Gives `pid` to the spawn hook of query options, as the SDK does when it
   * spawns a Claude Code process of this agent. `exit` calls the exit hook.
   */
  const spawnedHere = (pid: number) => {
    const options = {} as Options & {
      onProcessSpawned: (pid: number, info: object) => void;
      onProcessExit: (code: number | null) => void;
    };
    (agent as any).sessionWriters.trackProcesses(options);
    options.onProcessSpawned(pid, { spawnSyncMs: 0 });
    return { exit: () => options.onProcessExit(0) };
  };
  /** A live process with a registry record of the session. */
  const liveProcess = async (extra: Record<string, unknown> = {}) => {
    const child = spawn("sleep", ["30"]);
    await new Promise((resolve) => child.once("spawn", resolve));
    await register(child.pid!, { entrypoint: "sdk-ts", ...extra });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    let stopped: Promise<void> | undefined;
    return {
      pid: child.pid!,
      stop: () =>
        (stopped ??= (async () => {
          child.kill();
          await exited;
        })()),
    };
  };
  /** A live Claude Code process of this agent with a registry record of the session. */
  const ownProcess = async (extra: Record<string, unknown> = {}) => {
    const process = await liveProcess(extra);
    const hooks = spawnedHere(process.pid);
    return {
      stop: async () => {
        await process.stop();
        hooks.exit();
      },
    };
  };
  it("admits a prompt during a replacement of the query: the old and the new process are of this agent", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    sessions[sessionId] = openSession();
    const teardown = vi.spyOn(agent as any, "teardownSession").mockResolvedValue(undefined);
    // The old process of this agent still ends, and the new one has started.
    const old = await ownProcess({ statusUpdatedAt: Date.now() - 1000 });
    const fresh = await ownProcess();
    const { end, running } = startReplacement();
    try {
      const admission = (agent as any).admitPromptWriter(sessionId) as Promise<void>;
      await expect(admission).resolves.toBeUndefined();
      expect(teardown).not.toHaveBeenCalled();
    } finally {
      end();
      await running;
      await old.stop();
      await fresh.stop();
      delete sessions[sessionId];
    }
  });

  it("refuses a resume during a replacement of the query when a terminal holds the session", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    sessions[sessionId] = openSession();
    const old = await ownProcess({ statusUpdatedAt: Date.now() - 1000 });
    const terminal = await liveProcess({ entrypoint: "cli" });
    const { end, running } = startReplacement();
    const starts = stubStart();
    try {
      await expect(resume()).rejects.toMatchObject(refusal);
      expect(starts[1]).not.toHaveBeenCalled();
    } finally {
      end();
      await running;
      await old.stop();
      await terminal.stop();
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

  it("admits a prompt after a sign-out at once while the closed process of this agent lives", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    const session = openSession();
    session.creationParams = { cwd, mcpServers: [] };
    sessions[sessionId] = session;
    const teardown = vi.spyOn(agent as any, "teardownSession").mockResolvedValue(undefined);
    // The process of this agent that the sign-out closes.
    const closed = await ownProcess();
    try {
      signOut(session);
      const admission = (agent as any).admitPromptWriter(sessionId) as Promise<void>;
      await expect(admission).resolves.toBeUndefined();
      expect(teardown).not.toHaveBeenCalled();
    } finally {
      await closed.stop();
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
    // The closed process of this agent still lives.
    const closed = await ownProcess();
    signOut(session);
    // A terminal resumed the session after the sign-out.
    const terminal = await liveProcess({ entrypoint: "cli", statusUpdatedAt: Date.now() + 1000 });
    try {
      const startedAt = performance.now();
      await expect(
        (agent as any).admitPromptWriter(sessionId) as Promise<void>,
      ).rejects.toMatchObject(refusal);
      // A registry read can take a second under load.
      expect(performance.now() - startedAt).toBeLessThan(3000);
      expect(teardown).toHaveBeenCalledWith(sessionId);
    } finally {
      await closed.stop();
      await terminal.stop();
      delete sessions[sessionId];
    }
  });

  it("admits a prompt right after a replacement at once while the old process of this agent lives", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    sessions[sessionId] = openSession();
    const teardown = vi.spyOn(agent as any, "teardownSession").mockResolvedValue(undefined);
    // The process of this agent that the replacement closes.
    const old = await ownProcess({ statusUpdatedAt: Date.now() - 1000 });
    const { end, running } = startReplacement();
    const fresh = await ownProcess();
    try {
      end();
      await running;
      // The new query is ready, and the old process has not ended yet.
      const admission = (agent as any).admitPromptWriter(sessionId) as Promise<void>;
      await expect(admission).resolves.toBeUndefined();
      expect(teardown).not.toHaveBeenCalled();
    } finally {
      end();
      await old.stop();
      await fresh.stop();
      delete sessions[sessionId];
    }
  });

  it("goes on with a load right after a close while the closed process of this agent lives", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    sessions[sessionId] = openSession();
    const own = await ownProcess();
    stubStart();
    try {
      await agent.closeSession({ sessionId });
      expect(sessions[sessionId]).toBeUndefined();

      await expect(load()).rejects.toThrow("the session starts");
    } finally {
      await own.stop();
    }
  });

  it("refuses a load right after a refused prompt at once and names the other process", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    sessions[sessionId] = openSession();
    const own = await ownProcess({ statusUpdatedAt: Date.now() + 2000 });
    // A terminal resumed the session. The own process reports a status after it.
    const terminal = await liveProcess({ entrypoint: "cli", status: "idle" });
    const starts = stubStart();
    try {
      await expect(
        (agent as any).admitPromptWriter(sessionId) as Promise<void>,
      ).rejects.toMatchObject({ data: { reason: "thread_active_writer" } });
      expect(sessions[sessionId]).toBeUndefined();

      // The closed process of this agent still lives.
      const startedAt = performance.now();
      await expect(load()).rejects.toMatchObject({
        data: { reason: "thread_active_writer", held: { entrypoint: "cli", status: "idle" } },
      });
      // A registry read can take a second under load.
      expect(performance.now() - startedAt).toBeLessThan(3000);
      for (const start of starts) expect(start).not.toHaveBeenCalled();
    } finally {
      await own.stop();
      await terminal.stop();
    }
  });

  it("admits a prompt after a load with other params at once while the old process of this agent lives", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    // Its params differ from the params of the load, so the load replaces its query.
    const original = (sessions[sessionId] = openSession());
    vi.spyOn(agent as any, "validateCwd").mockResolvedValue(undefined);
    const old = await ownProcess({ statusUpdatedAt: Date.now() - 1000 });
    let fresh: Awaited<ReturnType<typeof ownProcess>> | undefined;
    vi.spyOn(agent as any, "createSession").mockImplementation(async () => {
      fresh = await ownProcess();
      sessions[sessionId] = openSession();
      return { sessionId };
    });
    try {
      await (agent as any).getOrCreateSession({ sessionId, cwd, mcpServers: [] });
      expect(fresh).toBeDefined();

      const admission = (agent as any).admitPromptWriter(sessionId) as Promise<void>;
      await expect(admission).resolves.toBeUndefined();
      expect(sessions[sessionId]).not.toBe(original);
      expect(sessions[sessionId]?.queryClosed).not.toBe(true);
    } finally {
      await old.stop();
      await fresh?.stop();
      delete sessions[sessionId];
    }
  });

  it("goes on with a writer check during a fresh query that keeps the id of an unprompted session", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    // Its params differ from the params of the load, so the load replaces its query.
    sessions[sessionId] = openSession();
    vi.spyOn(agent as any, "validateCwd").mockResolvedValue(undefined);
    let fresh: Awaited<ReturnType<typeof ownProcess>> | undefined;
    let freshStarted!: () => void;
    const started = new Promise<void>((resolve) => (freshStarted = resolve));
    let end!: () => void;
    const ended = new Promise<void>((resolve) => (end = resolve));
    vi.spyOn(agent as any, "createSession").mockImplementation(
      async (_params: unknown, creation: any) => {
        // The session was never prompted, so it has no transcript to resume.
        if (creation.resume) throw RequestError.sessionNotFound(sessionId);
        expect(creation.reuseSessionId).toBe(sessionId);
        fresh = await ownProcess();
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
      await expect(check).resolves.toBeUndefined();

      end();
      await recreating;
    } finally {
      end();
      await fresh?.stop();
      delete sessions[sessionId];
    }
  });

  it("lets a writer check wait for a running start of the query of the session", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const start = vi
      .spyOn(agent as any, "startSessionAroundRefusedMcpServers")
      .mockImplementation(async () => {
        await gate;
        sessions[sessionId] = openSession();
        return { sessionId };
      });
    try {
      // A load starts the query of the session.
      const starting = (agent as any).createSession(
        { cwd, mcpServers: [] },
        { resume: sessionId },
      ) as Promise<unknown>;
      // The writer check of a second load comes during the start.
      let checked = false;
      const check = ((agent as any).assertSoleWriter(sessionId) as Promise<void>).then(
        () => (checked = true),
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(checked).toBe(false);

      release();
      await starting;
      await check;
      // The second load then finds the session of the first.
      expect(sessions[sessionId]).toBeDefined();
      expect(start).toHaveBeenCalledOnce();
    } finally {
      release();
      delete sessions[sessionId];
    }
  });

  it.each([
    ["loads", () => load()],
    ["resumes", () => resume()],
  ])(
    "starts one Claude Code process for two %s of a session in the same tick",
    async (_name, open) => {
      await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
      const sessions = (agent as any).sessions;
      vi.spyOn(agent as any, "validateCwd").mockResolvedValue(undefined);
      vi.spyOn(agent as any, "withInitialConfigOptions").mockImplementation(
        async (r: unknown) => r,
      );
      vi.spyOn(agent as any, "afterSetupResponse").mockImplementation(() => {});
      const params = { sessionId, cwd, mcpServers: [] };
      const start = vi
        .spyOn(agent as any, "startSessionAroundRefusedMcpServers")
        .mockImplementation(async () => {
          // The process starts for a while.
          await new Promise((resolve) => setTimeout(resolve, 100));
          const session = openSession();
          session.sessionFingerprint = computeSessionFingerprint(params);
          sessions[sessionId] = session;
          return { sessionId };
        });
      try {
        const results = await Promise.allSettled([open(), open()]);
        expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
        expect(start).toHaveBeenCalledOnce();
      } finally {
        delete sessions[sessionId];
      }
    },
  );

  it("lets a writer check during a failed start go on after the start fails", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    let fail!: () => void;
    const failed = new Promise<void>((resolve) => (fail = resolve));
    vi.spyOn(agent as any, "startSessionAroundRefusedMcpServers").mockImplementation(async () => {
      await failed;
      throw new Error("the start fails");
    });
    const starting = (agent as any).createSession(
      { cwd, mcpServers: [] },
      { reuseSessionId: sessionId },
    ) as Promise<unknown>;
    let checked = false;
    const check = ((agent as any).assertSoleWriter(sessionId) as Promise<void>).then(
      () => (checked = true),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(checked).toBe(false);

    fail();
    await expect(starting).rejects.toThrow("the start fails");
    await check;
    expect(checked).toBe(true);
  });

  it("names the other process, not the newer record of its own process, in a refusal", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    sessions[sessionId] = mockSessionState({}, agent, sessionId);
    vi.spyOn(agent as any, "teardownSession").mockResolvedValue(undefined);
    // The record of its own Claude Code process: the session is not held.
    spawnedHere(process.pid);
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
    spawnedHere(process.pid);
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
      delete sessions[sessionId];
    }
  });

  it("refuses a prompt after a sign-out at once when a terminal holds the client's session id of a cleared-context query", async () => {
    await newAgent(["nativeSubagentSessions", "sessionWriterGuard"]);
    const sessions = (agent as any).sessions;
    const claudeSessionId = "55555555-5555-4555-8555-555555555555";
    const session = openSession();
    session.claudeSessionId = claudeSessionId;
    session.creationParams = { cwd, mcpServers: [] };
    sessions[sessionId] = session;
    const teardown = vi.spyOn(agent as any, "teardownSession").mockResolvedValue(undefined);
    // The process of the query of this agent.
    const own = await ownProcess({ sessionId: claudeSessionId });
    await expect(
      (agent as any).assertSoleWriter(sessionId) as Promise<void>,
    ).resolves.toBeUndefined();
    // A terminal holds the client's session id, the transcript before the clear.
    const terminal = await liveProcess({ entrypoint: "cli" });
    try {
      signOut(session);
      const startedAt = performance.now();
      await expect(
        (agent as any).admitPromptWriter(sessionId) as Promise<void>,
      ).rejects.toMatchObject(refusal);
      // A registry read can take a second under load.
      expect(performance.now() - startedAt).toBeLessThan(3000);
      expect(teardown).toHaveBeenCalledWith(sessionId);
    } finally {
      await own.stop();
      await terminal.stop();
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
    spawnedHere(process.pid);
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
    spawnedHere(process.pid);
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

describe("SessionWriters with the processes that the agent spawned", () => {
  const children: ReturnType<typeof spawn>[] = [];
  /** The pid of a new live process. */
  const live = async () => {
    const child = spawn("sleep", ["30"]);
    children.push(child);
    await new Promise((resolve) => child.once("spawn", resolve));
    return child.pid!;
  };
  const recordOf = (pid: number, entrypoint: string, procStart?: string) => ({
    pid,
    sessionId,
    entrypoint,
    status: "busy",
    ...(procStart !== undefined ? { procStart } : {}),
  });
  /** Query options with the spawn hooks of `writers`, as the SDK reads them. */
  const trackedOptions = (writers: SessionWriters, options: Record<string, unknown> = {}) => {
    const tracked = writers.trackProcesses(options as Options);
    return Object.assign(
      options as {
        onProcessSpawned: (pid: number, info: { spawnSyncMs: number }) => void;
        onProcessExit: (code: number | null) => void;
        spawnClaudeCodeProcess?: (options: unknown) => unknown;
      },
      { initialized: tracked.initialized },
    );
  };
  const held = {
    data: { reason: "thread_active_writer", held: { entrypoint: "cli", status: "busy" } },
  };

  afterEach(() => {
    for (const child of children.splice(0)) child.kill();
  });

  it("refuses a session when a record of another process is next to the record of its own process", async () => {
    const own = await live();
    const terminal = await live();
    let records = [recordOf(own, "sdk-ts")];
    const writers = new SessionWriters({ recordsOf: async () => records });
    trackedOptions(writers).onProcessSpawned(own, { spawnSyncMs: 0 });

    await expect(writers.assertWritable(sessionId)).resolves.toBeUndefined();
    records = [recordOf(own, "sdk-ts"), recordOf(terminal, "cli")];
    await expect(writers.assertWritable(sessionId)).rejects.toMatchObject(held);
  });

  it("counts a record of a process that it spawned after the process exits", async () => {
    const pid = await live();
    const writers = new SessionWriters({ recordsOf: async () => [recordOf(pid, "cli")] });
    const options = trackedOptions(writers);
    options.onProcessSpawned(pid, { spawnSyncMs: 0 });
    await expect(writers.assertWritable(sessionId)).resolves.toBeUndefined();

    // The process exits. A record with its pid is then of another process.
    options.onProcessExit(0);
    await expect(writers.assertWritable(sessionId)).rejects.toMatchObject(held);
  });

  it("counts a record with the pid of a process that it spawned and another start time", async () => {
    const pid = await live();
    let records = [recordOf(pid, "cli", "Mon Dec  7 10:00:00 2026")];
    const writers = new SessionWriters(
      { recordsOf: async () => records },
      async () => "Mon Dec  7 10:00:00 2026",
    );
    trackedOptions(writers).onProcessSpawned(pid, { spawnSyncMs: 0 });
    await expect(writers.assertWritable(sessionId)).resolves.toBeUndefined();

    // A new process got the pid, as after an exit that the agent did not see.
    records = [recordOf(pid, "cli", "Mon Dec  7 11:00:00 2026")];
    await expect(writers.assertWritable(sessionId)).rejects.toMatchObject(held);
  });

  it("matches the start time at the spawn with the start time that Claude Code records", async () => {
    const pid = await live();
    const dir = await mkdtemp(path.join(os.tmpdir(), "claude-acp-writers-start-"));
    try {
      await writeFile(
        path.join(dir, `${pid}.json`),
        JSON.stringify({ ...recordOf(pid, "sdk-ts", processStart(pid)), startedAt: Date.now() }),
      );
      const writers = new SessionWriters(new LiveSessionRegistry({ dir: () => dir }));
      // The registry reads the record as live.
      await expect(writers.assertWritable(sessionId)).rejects.toMatchObject({
        data: { reason: "thread_active_writer" },
      });
      trackedOptions(writers).onProcessSpawned(pid, { spawnSyncMs: 0 });
      await expect(writers.assertWritable(sessionId)).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("skips the record of the pid of the initialize response when a launcher has another pid", async () => {
    const launcher = await live();
    const cli = await live();
    const writers = new SessionWriters({ recordsOf: async () => [recordOf(cli, "cli")] });
    const options = trackedOptions(writers);
    options.onProcessSpawned(launcher, { spawnSyncMs: 0 });
    await expect(writers.assertWritable(sessionId)).rejects.toMatchObject(held);

    options.initialized(cli);
    await expect(writers.assertWritable(sessionId)).resolves.toBeUndefined();

    // The launcher exits, and the process of the initialize pid lives on.
    options.onProcessExit(0);
    await expect(writers.assertWritable(sessionId)).rejects.toMatchObject(held);
  });

  it("counts a record of the pid of an initialize response that comes after the exit", async () => {
    const pid = await live();
    const writers = new SessionWriters({ recordsOf: async () => [recordOf(pid, "cli")] });
    const options = trackedOptions(writers);
    options.onProcessSpawned(await live(), { spawnSyncMs: 0 });
    options.onProcessExit(0);
    // The query answered before the exit, and the agent reads the answer after it.
    options.initialized(pid);
    await expect(writers.assertWritable(sessionId)).rejects.toMatchObject(held);
  });

  it("skips the record of a process that exits while a writer check reads the registry", async () => {
    const pid = await live();
    const writers = new SessionWriters({
      recordsOf: async () => {
        // The exit hook runs, and the record is still on the disk.
        options.onProcessExit(0);
        return [recordOf(pid, "sdk-ts")];
      },
    });
    const options = trackedOptions(writers);
    options.onProcessSpawned(pid, { spawnSyncMs: 0 });
    await expect(writers.assertWritable(sessionId)).resolves.toBeUndefined();
  });

  it("keeps the spawn hooks of the options and the pid of a spawnClaudeCodeProcess", async () => {
    const pid = await live();
    const spawned = vi.fn();
    const exited = vi.fn();
    const writers = new SessionWriters({ recordsOf: async () => [recordOf(pid, "cli")] });
    const child = children.at(-1)!;
    const options = trackedOptions(writers, {
      onProcessSpawned: spawned,
      onProcessExit: exited,
      spawnClaudeCodeProcess: () => child,
    });
    options.onProcessSpawned(1, { spawnSyncMs: 2 });
    options.onProcessExit(0);
    expect(spawned).toHaveBeenCalledWith(1, { spawnSyncMs: 2 });
    expect(exited).toHaveBeenCalledWith(0);

    // A custom spawn has no spawn hook: the agent reads the pid of its process.
    expect(options.spawnClaudeCodeProcess!({})).toBe(child);
    await expect(writers.assertWritable(sessionId)).resolves.toBeUndefined();
    const exit = new Promise((resolve) => child.once("exit", resolve));
    child.kill();
    await exit;
    await expect(writers.assertWritable(sessionId)).rejects.toMatchObject(held);
  });
});
