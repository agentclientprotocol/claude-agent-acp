import { describe, expect, it, vi } from "vitest";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { ClaudeAcpAgent } from "../../v1/acp-agent.js";
import type { AcpClient } from "../../acp-client.js";
import { computeSessionFingerprint } from "../../v1/session-fingerprint.js";
import { mockSessionState, wrapQuery } from "./session-doubles.js";
import { Pushable } from "../../utils.js";

vi.mock("../../resumed-session.js", async () => ({
  ...(await vi.importActual<typeof import("../../resumed-session.js")>("../../resumed-session.js")),
  readResumedSession: vi.fn(async () => ({ messages: [] })),
}));

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

function fixture() {
  const agent = new ClaudeAcpAgent(
    {
      sessionUpdate: async () => {},
      extNotification: async () => {},
    } as unknown as AcpClient,
    { log: () => {}, error: () => {} },
  );
  const validateCwd = vi.spyOn(agent as any, "validateCwd").mockResolvedValue(undefined);
  vi.spyOn(agent as any, "replaySessionHistory").mockResolvedValue(undefined);
  vi.spyOn(agent as any, "sendAvailableCommandsUpdate").mockResolvedValue(undefined);
  const queries: ReturnType<typeof wrapQuery>[] = [];
  function install(sessionId: string, cwd = "/new") {
    const params = { cwd, mcpServers: [] };
    const query = wrapQuery((async function* () {})());
    queries.push(query);
    const session = mockSessionState({
      input: new Pushable(),
      query,
      creationParams: params,
      cwd,
      sessionFingerprint: computeSessionFingerprint(params),
    });
    agent.sessions[sessionId] = session;
    return session;
  }
  const started = gate();
  const creation = gate();
  const create = vi
    .spyOn(agent as any, "createSession")
    .mockImplementation(async (params: any, options: any = {}) => {
      started.release();
      await creation.promise;
      const sessionId = options.resume ?? options.publicSessionId ?? "new-session";
      const session = install(sessionId, params.cwd);
      return { sessionId, modes: session.modes, configOptions: session.configOptions };
    });
  return { agent, install, queries, started, creation, create, validateCwd };
}

describe("session lifecycle serialization", () => {
  it.each(["new", "resume", "load"] as const)(
    "waits for initial config options before closing a session during %s",
    async (operation) => {
      const f = fixture();
      const configuring = gate();
      const configuration = gate();
      const events: string[] = [];
      const sessionId = operation === "new" ? "new-session" : "s1";
      const select = vi
        .spyOn(f.agent as any, "selectSessionConfigOption")
        .mockImplementation(async () => {
          configuring.release();
          await configuration.promise;
          events.push("configured");
          return { configOptions: f.agent.sessions[sessionId].configOptions };
        });
      const teardownSession = (f.agent as any).teardownSession.bind(f.agent);
      vi.spyOn(f.agent as any, "teardownSession").mockImplementation(async (id) => {
        events.push("teardown");
        return teardownSession(id);
      });
      const params = {
        cwd: "/new",
        mcpServers: [],
        configOptions: [{ configId: "mode", value: "plan" }],
      };
      const setup =
        operation === "new"
          ? f.agent.newSession(params)
          : operation === "resume"
            ? f.agent.resumeSession({ ...params, sessionId })
            : f.agent.loadSession({ ...params, sessionId });
      let close: ReturnType<ClaudeAcpAgent["closeSession"]> | undefined;
      try {
        f.creation.release();
        await configuring.promise;
        expect(select).toHaveBeenCalledWith({ sessionId, configId: "mode", value: "plan" }, true);
        close = f.agent.closeSession({ sessionId });
        configuration.release();
        await Promise.all([setup, close]);
        expect(events).toEqual(["configured", "teardown"]);
        expect(f.agent.sessions).toEqual({});
        expect(f.queries[0].close).toHaveBeenCalledTimes(1);
      } finally {
        configuration.release();
        f.creation.release();
        await Promise.allSettled([setup, close]);
        await f.agent.dispose();
      }
    },
  );

  it.each(["resume", "load"] as const)(
    "preserves a live session after invalid systemPrompt on %s and accepts the next request",
    async (operation) => {
      const f = fixture();
      const original = f.install("s1");
      const teardown = vi.spyOn(f.agent as any, "teardownSession");
      const params = { sessionId: "s1", cwd: "/new", mcpServers: [] };
      f.creation.release();
      try {
        const invalidParams = {
          ...params,
          systemPrompt: {
            mode: "_vendor" as const,
            content: [{ type: "text" as const, text: "Unsupported" }],
          },
        };
        const requests = await Promise.allSettled([
          operation === "resume"
            ? f.agent.resumeSession(invalidParams)
            : f.agent.loadSession(invalidParams),
          operation === "resume" ? f.agent.resumeSession(params) : f.agent.loadSession(params),
        ]);

        expect(requests[0]).toMatchObject({
          status: "rejected",
          reason: { code: RequestError.invalidParams().code },
        });
        expect(f.agent.sessions.s1).toBe(original);
        expect(teardown).not.toHaveBeenCalled();
        expect(f.create).not.toHaveBeenCalled();
        expect(original.settingsManager.dispose).not.toHaveBeenCalled();
        expect(f.queries[0].close).not.toHaveBeenCalled();
        expect(requests[1]).toMatchObject({ status: "fulfilled", value: { sessionId: "s1" } });
        expect((f.agent as any).sessionLifecycleLocks.size).toBe(0);
      } finally {
        await f.agent.dispose();
      }
    },
  );

  it.each(["resume", "load"] as const)(
    "preserves a live session after invalid cwd on %s and accepts the next request",
    async (operation) => {
      const f = fixture();
      const original = f.install("s1");
      const failure = RequestError.invalidParams(undefined, "Invalid cwd");
      vi.mocked((f.agent as any).validateCwd).mockRejectedValueOnce(failure);
      const request = (cwd: string) =>
        operation === "resume"
          ? f.agent.resumeSession({ sessionId: "s1", cwd, mcpServers: [] })
          : f.agent.loadSession({ sessionId: "s1", cwd, mcpServers: [] });
      try {
        const results = await Promise.allSettled([request("/invalid"), request("/new")]);
        expect(results[0]).toEqual({ status: "rejected", reason: failure });
        expect(results[1]).toMatchObject({ status: "fulfilled", value: { sessionId: "s1" } });
        expect(f.agent.sessions.s1).toBe(original);
        expect(f.create).not.toHaveBeenCalled();
        expect(f.queries[0].close).not.toHaveBeenCalled();
        expect((f.agent as any).sessionLifecycleLocks.size).toBe(0);
      } finally {
        f.creation.release();
        await f.agent.dispose();
      }
    },
  );

  it("keeps a later queued creator registered when the previous creator fails", async () => {
    const f = fixture();
    const firstStarted = gate();
    const firstCreation = gate();
    const failure = new Error("First creation failed");
    f.create.mockImplementationOnce(async () => {
      firstStarted.release();
      await firstCreation.promise;
      throw failure;
    });
    const params = { sessionId: "s1", cwd: "/new", mcpServers: [] };
    const first = f.agent.resumeSession(params).catch((error: unknown) => error);
    let second: ReturnType<ClaudeAcpAgent["resumeSession"]> | undefined;
    try {
      await firstStarted.promise;
      second = f.agent.resumeSession(params);
      firstCreation.release();
      expect(await first).toBe(failure);
      await f.started.promise;
      expect((f.agent as any).sessionLifecycleLocks.has("s1")).toBe(true);
      f.creation.release();
      await expect(second).resolves.toMatchObject({ sessionId: "s1" });
      expect((f.agent as any).sessionLifecycleLocks.size).toBe(0);
      expect(f.create).toHaveBeenCalledTimes(2);
    } finally {
      firstCreation.release();
      f.creation.release();
      await Promise.allSettled([first, second]);
      await f.agent.dispose();
    }
  });

  it("creates an initially absent session only once for concurrent loads", async () => {
    const f = fixture();
    const params = { sessionId: "s1", cwd: "/new", mcpServers: [] };
    try {
      const first = f.agent.loadSession(params);
      const second = f.agent.loadSession(params);
      await f.started.promise;
      f.creation.release();
      await Promise.all([first, second]);
      expect(f.create).toHaveBeenCalledTimes(1);
    } finally {
      f.creation.release();
      await f.agent.dispose();
    }
  });

  it("disposes the replacement created by an in-flight resume", async () => {
    const f = fixture();
    f.install("s1", "/old");
    try {
      const resume = f.agent.resumeSession({ sessionId: "s1", cwd: "/new", mcpServers: [] });
      await f.started.promise;
      const dispose = f.agent.dispose();
      f.creation.release();
      await Promise.all([resume, dispose]);
      expect(f.agent.sessions).toEqual({});
      expect(f.queries).toHaveLength(2);
      for (const query of f.queries) expect(query.close).toHaveBeenCalledTimes(1);
    } finally {
      f.creation.release();
      await f.agent.dispose();
    }
  });

  it("rejects new lifecycle work once disposal starts", async () => {
    const f = fixture();
    try {
      const resume = f.agent.resumeSession({ sessionId: "s1", cwd: "/new", mcpServers: [] });
      await f.started.promise;
      const dispose = f.agent.dispose();
      const late = f.agent.resumeSession({ sessionId: "s2", cwd: "/new", mcpServers: [] }).then(
        () => ({ accepted: true, error: undefined }),
        (error: unknown) => ({ accepted: false, error }),
      );
      f.creation.release();
      await Promise.all([resume, dispose]);
      const result = await late;
      expect(result.accepted).toBe(false);
      expect(result.error).toMatchObject({ message: expect.stringMatching(/shutting down/) });
      expect(f.create).toHaveBeenCalledTimes(1);
    } finally {
      f.creation.release();
      await f.agent.dispose();
    }
  });

  it("closes the replacement rather than racing a provider recreation", async () => {
    const f = fixture();
    f.install("s1");
    try {
      const update = (f.agent as any).enqueueProviderUpdate(undefined);
      await f.started.promise;
      const close = f.agent.closeSession({ sessionId: "s1" }).then(
        () => ({ closed: true, error: undefined }),
        (error: unknown) => ({ closed: false, error }),
      );
      await Promise.resolve();
      f.creation.release();
      await update;
      expect(await close).toEqual({ closed: true, error: undefined });
      expect(f.agent.sessions).toEqual({});
      expect(f.queries).toHaveLength(2);
      for (const query of f.queries) expect(query.close).toHaveBeenCalledTimes(1);
    } finally {
      f.creation.release();
      await f.agent.dispose();
    }
  });

  it("does not resurrect a session when close races a sign-out respawn", async () => {
    const f = fixture();
    const original = f.install("s1");
    original.needsSignOutRespawn = true;
    original.queryClosed = true;
    original.query.close();
    try {
      const respawn = (f.agent as any)
        .respawnSignedOutSession("s1", original)
        .catch((error: Error) => error);
      await f.started.promise;
      const close = f.agent.closeSession({ sessionId: "s1" });
      await Promise.resolve();
      f.creation.release();
      await Promise.all([respawn, close]);
      expect(f.agent.sessions).toEqual({});
      expect(f.queries).toHaveLength(2);
      expect(f.queries[1].close).toHaveBeenCalledTimes(1);
    } finally {
      f.creation.release();
      await f.agent.dispose();
    }
  });

  it("allows different session IDs to create concurrently", async () => {
    const f = fixture();
    try {
      const first = f.agent.resumeSession({ sessionId: "s1", cwd: "/new", mcpServers: [] });
      const second = f.agent.resumeSession({ sessionId: "s2", cwd: "/new", mcpServers: [] });
      await vi.waitFor(() => expect(f.create).toHaveBeenCalledTimes(2));
      f.creation.release();
      await Promise.all([first, second]);
      expect(Object.keys(f.agent.sessions).sort()).toEqual(["s1", "s2"]);
    } finally {
      f.creation.release();
      await f.agent.dispose();
    }
  });

  it("drains anonymous creation and shares the disposal promise", async () => {
    const f = fixture();
    try {
      const create = f.agent.newSession({ cwd: "/new", mcpServers: [] });
      await f.started.promise;
      const dispose = f.agent.dispose();
      expect(f.agent.dispose()).toBe(dispose);
      f.creation.release();
      await Promise.all([create, dispose]);
      expect(f.agent.sessions).toEqual({});
      expect(f.queries[0].close).toHaveBeenCalledTimes(1);
    } finally {
      f.creation.release();
      await f.agent.dispose();
    }
  });

  it.each([
    ["resume", "close"],
    ["load", "close"],
    ["legacy resume", "close"],
    ["load", "delete"],
  ] as const)("%s waiting on provider discovery ends before %s", async (operation, end) => {
    const f = fixture();
    const listing = gate();
    const started = gate();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      started.release();
      await listing.promise;
      return new Response(JSON.stringify({ data: [] }));
    });
    try {
      const update = f.agent.unstable_setProvider({
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gateway.example/v1",
      });
      await started.promise;
      const params = { sessionId: "s1", cwd: "/new", mcpServers: [] };
      const open =
        operation === "resume"
          ? f.agent.resumeSession(params)
          : operation === "load"
            ? f.agent.loadSession(params)
            : f.agent.newSession({
                cwd: params.cwd,
                mcpServers: params.mcpServers,
                _meta: { claudeCode: { options: { resume: params.sessionId } } },
              });
      const closed =
        end === "close"
          ? f.agent.closeSession({ sessionId: params.sessionId })
          : f.agent.deleteSession({ sessionId: params.sessionId });
      listing.release();
      f.creation.release();
      await Promise.all([update, open, closed]);
      expect(f.agent.sessions).toEqual({});
      expect(f.create).toHaveBeenCalledOnce();
      expect(f.queries[0].close).toHaveBeenCalledOnce();
    } finally {
      listing.release();
      f.creation.release();
      await f.agent.dispose();
      fetch.mockRestore();
    }
  });

  it("drains an open waiting for provider discovery on dispose", async () => {
    const f = fixture();
    const listing = gate();
    const started = gate();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      started.release();
      await listing.promise;
      return new Response(JSON.stringify({ data: [] }));
    });
    try {
      const update = f.agent.unstable_setProvider({
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gateway.example/v1",
      });
      await started.promise;
      const open = f.agent.resumeSession({ sessionId: "s1", cwd: "/new", mcpServers: [] });
      const refused = expect(open).rejects.toThrow("Agent is shutting down");
      const disposed = f.agent.dispose();
      listing.release();
      f.creation.release();
      await Promise.all([update, refused, disposed]);
      expect(f.agent.sessions).toEqual({});
      expect(f.create).not.toHaveBeenCalled();
    } finally {
      listing.release();
      f.creation.release();
      await f.agent.dispose();
      fetch.mockRestore();
    }
  });

  it("includes an accepted creation in a subsequent provider update", async () => {
    const f = fixture();
    try {
      const create = f.agent.resumeSession({ sessionId: "s1", cwd: "/new", mcpServers: [] });
      await f.started.promise;
      const update = (f.agent as any).enqueueProviderUpdate(undefined);
      f.creation.release();
      await Promise.all([create, update]);
      expect(f.create).toHaveBeenCalledTimes(2);
      expect(f.queries[0].close).toHaveBeenCalledTimes(1);
      expect(f.agent.sessions.s1.query).toBe(f.queries[1]);
    } finally {
      f.creation.release();
      await f.agent.dispose();
    }
  });

  it("disposes a provider replacement already being created", async () => {
    const f = fixture();
    f.install("s1");
    try {
      const update = (f.agent as any).enqueueProviderUpdate(undefined);
      await f.started.promise;
      const dispose = f.agent.dispose();
      f.creation.release();
      await Promise.all([update, dispose]);
      expect(f.agent.sessions).toEqual({});
      expect(f.queries).toHaveLength(2);
      for (const query of f.queries) expect(query.close).toHaveBeenCalledTimes(1);
    } finally {
      f.creation.release();
      await f.agent.dispose();
    }
  });

  it.each(["close", "dispose"] as const)(
    "does not recreate a session after %s during provider model discovery",
    async (operation) => {
      const f = fixture();
      f.install("s1");
      const listing = gate();
      const started = gate();
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        started.release();
        await listing.promise;
        return new Response(JSON.stringify({ data: [] }));
      });
      try {
        const update = f.agent.unstable_setProvider({
          providerId: "main",
          apiType: "anthropic",
          baseUrl: "https://gateway.example/v1",
        });
        await started.promise;
        const cleanup =
          operation === "close" ? f.agent.closeSession({ sessionId: "s1" }) : f.agent.dispose();
        if (operation === "close") await cleanup;
        listing.release();
        await Promise.all([update, cleanup]);
        expect(f.create).not.toHaveBeenCalled();
        expect(f.agent.sessions).toEqual({});
        expect(f.queries[0].close).toHaveBeenCalledTimes(1);
      } finally {
        listing.release();
        f.creation.release();
        await f.agent.dispose();
        fetch.mockRestore();
      }
    },
  );

  it("cancels a turn before waiting for its blocked provider update", async () => {
    const f = fixture();
    const session = f.install("s1");
    const turn = gate();
    const waiting = gate();
    session.turnQueue = [{ completion: turn.promise }] as any;
    vi.spyOn(turn.promise, "then").mockImplementation((...args) => {
      waiting.release();
      return Promise.prototype.then.apply(turn.promise, args);
    });
    vi.spyOn(f.agent as any, "cancelTurns").mockImplementation(async () => turn.release());
    try {
      const update = (f.agent as any).enqueueProviderUpdate(undefined);
      await waiting.promise;
      await Promise.all([update, f.agent.dispose()]);
      expect(f.create).not.toHaveBeenCalled();
      expect(f.agent.sessions).toEqual({});
      expect(f.queries[0].close).toHaveBeenCalledTimes(1);
    } finally {
      turn.release();
      f.creation.release();
      await f.agent.dispose();
    }
  });

  it("closes an existing session before a legacy new-session resume with changed cwd", async () => {
    const f = fixture();
    f.install("s1", "/old");
    try {
      const create = f.agent.newSession({
        cwd: "/new",
        mcpServers: [],
        _meta: { claudeCode: { options: { resume: "s1" } } },
      });
      await f.started.promise;
      expect(f.queries[0].close).toHaveBeenCalledTimes(1);
      f.creation.release();
      await create;
      expect(f.agent.sessions.s1.query).toBe(f.queries[1]);
    } finally {
      f.creation.release();
      await f.agent.dispose();
    }
  });

  it("keeps the existing session if legacy resume cwd validation fails", async () => {
    const f = fixture();
    const original = f.install("s1");
    vi.mocked((f.agent as any).validateCwd).mockRejectedValue(new Error("Invalid cwd"));
    try {
      await expect(
        f.agent.newSession({
          cwd: "/invalid",
          mcpServers: [],
          _meta: { claudeCode: { options: { resume: "s1" } } },
        }),
      ).rejects.toThrow("Invalid cwd");
      expect(f.agent.sessions.s1).toBe(original);
      expect(f.queries[0].close).not.toHaveBeenCalled();
      expect(f.create).not.toHaveBeenCalled();
    } finally {
      await f.agent.dispose();
    }
  });

  it.each(["relative additional directory", "invalid systemPrompt"] as const)(
    "preserves a live session and accepts the next request after legacy new-session resume with %s",
    async (invalid) => {
      const f = fixture();
      const cwd = process.cwd();
      const original = f.install("s1", cwd);
      f.validateCwd.mockRestore();
      const teardown = vi.spyOn(f.agent as any, "teardownSession");
      const params = { cwd, mcpServers: [] };
      f.creation.release();
      try {
        const invalidParams = {
          ...params,
          _meta: { claudeCode: { options: { resume: "s1" } } },
          ...(invalid === "relative additional directory"
            ? { additionalDirectories: ["relative/root"] }
            : {
                systemPrompt: {
                  mode: "_vendor" as const,
                  content: [{ type: "text" as const, text: "Unsupported" }],
                },
              }),
        };
        const results = await Promise.allSettled([
          f.agent.newSession(invalidParams),
          f.agent.resumeSession({ ...params, sessionId: "s1" }),
        ]);
        expect(results[0]).toMatchObject({
          status: "rejected",
          reason: { code: RequestError.invalidParams().code },
        });
        expect(results[1]).toMatchObject({ status: "fulfilled", value: { sessionId: "s1" } });
        expect(f.agent.sessions.s1).toBe(original);
        expect(teardown).not.toHaveBeenCalled();
        expect(f.create).not.toHaveBeenCalled();
        expect(original.settingsManager.dispose).not.toHaveBeenCalled();
        expect(f.queries[0].close).not.toHaveBeenCalled();
        expect((f.agent as any).sessionLifecycleLocks.size).toBe(0);
      } finally {
        await f.agent.dispose();
      }
    },
  );

  it("continues the lifecycle queue after a failed creation", async () => {
    const f = fixture();
    f.create.mockRejectedValueOnce(new Error("Creation failed"));
    try {
      const first = f.agent.resumeSession({ sessionId: "s1", cwd: "/new", mcpServers: [] });
      const second = f.agent.resumeSession({ sessionId: "s1", cwd: "/new", mcpServers: [] });
      await expect(first).rejects.toThrow("Creation failed");
      await f.started.promise;
      f.creation.release();
      await second;
      expect(f.create).toHaveBeenCalledTimes(2);
      expect(f.agent.sessions.s1).toBeDefined();
    } finally {
      f.creation.release();
      await f.agent.dispose();
    }
  });

  it("does not respawn a signed-out session queued behind a close", async () => {
    const f = fixture();
    const original = f.install("s1");
    original.needsSignOutRespawn = true;
    try {
      const close = f.agent.closeSession({ sessionId: "s1" });
      const respawn = (f.agent as any).respawnSignedOutSession("s1", original);
      await expect(respawn).rejects.toMatchObject({
        code: RequestError.sessionNotFound("s1").code,
      });
      await close;
      expect(f.create).not.toHaveBeenCalled();
      expect(f.agent.sessions).toEqual({});
    } finally {
      await f.agent.dispose();
    }
  });
});
