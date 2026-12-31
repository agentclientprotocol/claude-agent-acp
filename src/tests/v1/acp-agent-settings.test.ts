import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { ClaudeAcpAgent as ClaudeAcpAgentType } from "../../v1/acp-agent.js";
import type { AcpClient } from "../../acp-client.js";
import {
  autoModelListing,
  autoModels,
  catalogRows,
  cliSettingsReport,
  makeMockQuery,
  modeStatus,
  runEnterPlanModeHook,
} from "../helpers.js";

const { querySpy } = vi.hoisted(() => ({
  querySpy: vi.fn(),
}));

vi.mock("@anthropic-ai/claude-agent-sdk", async () => {
  const actual = await vi.importActual<any>("@anthropic-ai/claude-agent-sdk");
  return {
    ...actual,
    query: querySpy,
  };
});

describe("ClaudeAcpAgent settings", () => {
  let tempDir: string;
  let originalClaudeConfigDir: string | undefined;

  function createMockClient(): AcpClient {
    return {
      sessionUpdate: async () => {},
      requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
      readTextFile: async () => ({ content: "" }),
      writeTextFile: async () => ({}),
    } as unknown as AcpClient;
  }

  function mockQuery(
    models: unknown[] = [
      {
        value: "claude-sonnet-4-6",
        displayName: "Claude Sonnet 4.5",
        description: "Default",
        supportsAutoMode: true,
      },
    ],
  ) {
    let capturedOptions: any;
    const setModelSpy = vi.fn();
    querySpy.mockImplementation(({ options }: any) => {
      capturedOptions = options;
      return makeMockQuery({
        initializationResult: async () => ({ models }),
        setModel: setModelSpy,
      }) as any;
    });
    return { getCapturedOptions: () => capturedOptions, setModelSpy };
  }

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "acp-agent-settings-"));
    originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = tempDir;
    querySpy.mockReset();
    vi.resetModules();
  });

  afterEach(async () => {
    if (originalClaudeConfigDir) {
      process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
    } else {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
    await fs.promises.rm(tempDir, { recursive: true, force: true, maxRetries: 10 });
  });

  it("uses permissions.defaultMode for new sessions", async () => {
    await fs.promises.writeFile(
      path.join(tempDir, "settings.json"),
      JSON.stringify({
        permissions: {
          defaultMode: "dontAsk",
        },
      }),
    );

    const projectDir = path.join(tempDir, "project");
    await fs.promises.mkdir(projectDir, { recursive: true });

    const { getCapturedOptions } = mockQuery();

    const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
    const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

    const response = await (agent as any).createSession({
      cwd: projectDir,
      mcpServers: [],
      _meta: { disableBuiltInTools: true },
    });

    expect(getCapturedOptions().permissionMode).toBe("dontAsk");
    expect(getCapturedOptions().settingSources).toEqual(["user", "project", "local"]);
    expect(response.modes.currentModeId).toBe("default");
  }, 15_000);

  it.each([
    { recommended: false, setting: undefined, explicit: undefined, expected: "default" },
    { recommended: false, setting: "low", explicit: "high", expected: "high" },
    { recommended: true, setting: undefined, explicit: undefined, expected: "medium" },
    { recommended: true, setting: "high", explicit: undefined, expected: "high" },
    { recommended: true, setting: "high", explicit: "max", expected: "max" },
  ])(
    "initial effort reflects SDK state: %j",
    async ({ recommended, setting, explicit, expected }) => {
      await fs.promises.writeFile(
        path.join(tempDir, "settings.json"),
        JSON.stringify({ effortLevel: setting }),
      );
      const applyFlagSettings = vi.fn();
      querySpy.mockReturnValue(
        makeMockQuery({
          initializationResult: async () => ({
            models: [
              {
                value: "default",
                displayName: "Default",
                description: "",
                supportsEffort: true,
                supportedEffortLevels: ["low", "medium", "high", "max"],
              },
            ],
          }),
          applyFlagSettings,
        }),
      );
      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const agent = new ClaudeAcpAgent(createMockClient());
      if (recommended) {
        (agent as any).clientCapabilities = {
          _meta: { jetbrains: { air: { version: 1, capabilities: ["recommendedValue"] } } },
        };
      }
      const response = await (agent as any).createSession({
        cwd: tempDir,
        mcpServers: [],
        _meta: { disableBuiltInTools: true, claudeCode: { options: { effort: explicit } } },
      });
      expect(
        response.configOptions.find((option: any) => option.id === "effort").currentValue,
      ).toBe(expected);
      if (recommended) {
        expect(applyFlagSettings).toHaveBeenCalledWith({ effortLevel: expected });
      } else {
        expect(applyFlagSettings).not.toHaveBeenCalled();
      }
      expect(agent.sessions[response.sessionId].effortPinnedLevel).toBe(explicit);
      expect(agent.sessions[response.sessionId].appliedEffortLevel).toBe(
        recommended ? expected : explicit,
      );
    },
  );

  it("keeps a settings-requested ultracode on when applying effort", async () => {
    // Since CLI 2.1.284 an effortLevel apply without an ultracode key turns
    // ultracode off; the CLI's own effort control keeps it on.
    await fs.promises.writeFile(
      path.join(tempDir, "settings.json"),
      JSON.stringify({ ultracode: true }),
    );
    const applyFlagSettings = vi.fn();
    querySpy.mockReturnValue(
      makeMockQuery({
        initializationResult: async () => ({
          models: [
            {
              value: "default",
              displayName: "Default",
              description: "",
              supportsEffort: true,
              supportedEffortLevels: ["low", "medium", "high"],
            },
          ],
        }),
        applyFlagSettings,
      }),
    );
    const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
    const agent = new ClaudeAcpAgent(createMockClient());
    (agent as any).clientCapabilities = {
      _meta: { jetbrains: { air: { version: 1, capabilities: ["recommendedValue"] } } },
    };

    const response = await (agent as any).createSession({
      cwd: tempDir,
      mcpServers: [],
      _meta: { disableBuiltInTools: true },
    });
    expect(applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: "medium", ultracode: true });

    await agent.setSessionConfigOption({
      sessionId: response.sessionId,
      configId: "effort",
      value: "high",
    });
    expect(applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: "high", ultracode: true });
  });

  it("seeds effort from higher-priority programmatic model settings", async () => {
    await fs.promises.writeFile(
      path.join(tempDir, "settings.json"),
      JSON.stringify({
        effortLevel: "high",
        modelSettings: { "claude-sonnet-5[1m]": { effortLevel: "high" } },
      }),
    );
    const applyFlagSettings = vi.fn();
    querySpy.mockReturnValue(
      makeMockQuery({
        initializationResult: async () => ({
          models: [
            {
              value: "sonnet[1m]",
              resolvedModel: "claude-sonnet-5[1m]",
              displayName: "Sonnet",
              description: "",
              supportsEffort: true,
              supportedEffortLevels: ["low", "medium", "high"],
            },
          ],
        }),
        applyFlagSettings,
      }),
    );
    const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
    const agent = new ClaudeAcpAgent(createMockClient());
    (agent as any).clientCapabilities = {
      _meta: { jetbrains: { air: { version: 1, capabilities: ["recommendedValue"] } } },
    };

    const response = await (agent as any).createSession({
      cwd: tempDir,
      mcpServers: [],
      _meta: {
        disableBuiltInTools: true,
        claudeCode: {
          options: {
            settings: {
              effortLevel: "medium",
              modelSettings: { "claude-sonnet-5-1m": { effortLevel: "low" } },
            },
          },
        },
      },
    });

    expect(response.configOptions.find((option: any) => option.id === "effort").currentValue).toBe(
      "low",
    );
    expect(applyFlagSettings).toHaveBeenCalledWith({ effortLevel: "low" });
    expect(agent.sessions[response.sessionId].effortSettingsOverride?.effortLevel).toBe("medium");
  });

  it("supports acceptEdits mode defaults", async () => {
    await fs.promises.writeFile(
      path.join(tempDir, "settings.json"),
      JSON.stringify({
        permissions: {
          defaultMode: "acceptEdits",
        },
      }),
    );

    const projectDir = path.join(tempDir, "project");
    await fs.promises.mkdir(projectDir, { recursive: true });

    const { getCapturedOptions } = mockQuery();

    const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
    const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

    const response = await (agent as any).createSession({
      cwd: projectDir,
      mcpServers: [],
      _meta: { disableBuiltInTools: true },
    });

    expect(getCapturedOptions().permissionMode).toBe("acceptEdits");
    expect(response.modes.currentModeId).toBe("acceptEdits");
  });

  it("drops escalating defaultMode when it comes from project-tier settings", async () => {
    // bypassPermissions in .claude/settings.json (a repo-committed tier) is
    // filtered by the SDK's trust policy, so the built-in default applies.
    const projectDir = path.join(tempDir, "project");
    await fs.promises.mkdir(path.join(projectDir, ".claude"), { recursive: true });
    await fs.promises.writeFile(
      path.join(projectDir, ".claude", "settings.json"),
      JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }),
    );

    const { getCapturedOptions } = mockQuery();

    const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
    const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

    const response = await (agent as any).createSession({
      cwd: projectDir,
      mcpServers: [],
      _meta: { disableBuiltInTools: true },
    });

    expect(getCapturedOptions().permissionMode).toBe("auto");
    expect(response.modes.currentModeId).toBe("auto");
  });

  it("honors the host opt-out from bypassPermissions", async () => {
    await fs.promises.writeFile(
      path.join(tempDir, "settings.json"),
      JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }),
    );
    const projectDir = path.join(tempDir, "project");
    await fs.promises.mkdir(projectDir, { recursive: true });

    const { getCapturedOptions } = mockQuery();

    const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
    const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());
    (agent as any).logger = { log: () => {}, error: () => {} };

    const response = await (agent as any).createSession({
      cwd: projectDir,
      mcpServers: [],
      _meta: {
        disableBuiltInTools: true,
        claudeCode: { options: { allowDangerouslySkipPermissions: false } },
      },
    });

    expect(getCapturedOptions().allowDangerouslySkipPermissions).toBe(false);
    expect(getCapturedOptions().permissionMode).toBe("default");
    expect(response.modes.currentModeId).toBe("default");
    expect(response.modes.availableModes.map((mode: { id: string }) => mode.id)).not.toContain(
      "bypassPermissions",
    );
  });

  it.each(["user", "project"] as const)(
    "honors permissions.disableBypassPermissionsMode from %s settings",
    async (tier) => {
      const projectDir = path.join(tempDir, "project");
      await fs.promises.mkdir(path.join(projectDir, ".claude"), { recursive: true });
      await fs.promises.writeFile(
        path.join(tempDir, "settings.json"),
        JSON.stringify({
          permissions: {
            defaultMode: "bypassPermissions",
            ...(tier === "user" ? { disableBypassPermissionsMode: "disable" } : {}),
          },
        }),
      );
      if (tier === "project") {
        await fs.promises.writeFile(
          path.join(projectDir, ".claude", "settings.json"),
          JSON.stringify({ permissions: { disableBypassPermissionsMode: "disable" } }),
        );
      }

      const { getCapturedOptions } = mockQuery();

      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());
      (agent as any).logger = { log: () => {}, error: () => {} };

      const response = await (agent as any).createSession({
        cwd: projectDir,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      });

      expect(getCapturedOptions().allowDangerouslySkipPermissions).toBe(false);
      expect(getCapturedOptions().permissionMode).toBe("default");
      expect(response.modes.currentModeId).toBe("default");
      expect(response.modes.availableModes.map((mode: { id: string }) => mode.id)).not.toContain(
        "bypassPermissions",
      );
    },
  );

  it("defaults to 'auto' when no permissions.defaultMode is set", async () => {
    const projectDir = path.join(tempDir, "project");
    await fs.promises.mkdir(projectDir, { recursive: true });

    const { getCapturedOptions } = mockQuery();

    const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
    const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

    const response = await (agent as any).createSession({
      cwd: projectDir,
      mcpServers: [],
      _meta: { disableBuiltInTools: true },
    });

    expect(getCapturedOptions().permissionMode).toBe("auto");
    expect(response.modes.currentModeId).toBe("auto");
  });

  it.each([
    { name: "top-level disableAutoMode", settings: { disableAutoMode: "disable" } },
    {
      name: "permissions.disableAutoMode with defaultMode 'auto'",
      settings: { permissions: { disableAutoMode: "disable", defaultMode: "auto" } },
    },
  ])("starts in 'default' without Auto in the catalog for $name", async ({ settings }) => {
    await fs.promises.writeFile(path.join(tempDir, "settings.json"), JSON.stringify(settings));
    const projectDir = path.join(tempDir, "project");
    await fs.promises.mkdir(projectDir, { recursive: true });

    mockQuery();

    const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
    const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());
    (agent as any).logger = { log: () => {}, error: () => {} };

    const response = await (agent as any).createSession({
      cwd: projectDir,
      mcpServers: [],
      _meta: { disableBuiltInTools: true },
    });

    expect(response.modes.currentModeId).toBe("default");
    expect(response.modes.availableModes.map((mode: { id: string }) => mode.id)).not.toContain(
      "auto",
    );
  });

  describe("on resume", () => {
    const sessionId = "e580e2ee-81dc-4874-bc5b-c470b5c9daf0";

    async function setup(records: unknown[], models?: unknown[]) {
      await fs.promises.writeFile(
        path.join(tempDir, "settings.json"),
        JSON.stringify({ permissions: { defaultMode: "plan" } }),
      );
      const projectDir = path.join(tempDir, "project");
      await fs.promises.mkdir(projectDir, { recursive: true });
      const transcriptDir = path.join(tempDir, "projects", "-project");
      await fs.promises.mkdir(transcriptDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(transcriptDir, `${sessionId}.jsonl`),
        records.map((record) => JSON.stringify(record)).join("\n") + "\n",
      );

      const { getCapturedOptions, setModelSpy } = mockQuery(models);
      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const client = createMockClient();
      const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(client);
      (agent as any).logger = { log: () => {}, error: () => {} };
      return { agent, client, projectDir, getCapturedOptions, setModelSpy };
    }

    async function resume(records: unknown[]) {
      const { agent, projectDir, getCapturedOptions } = await setup(records);
      const response = await (agent as any).createSession(
        { cwd: projectDir, mcpServers: [], _meta: { disableBuiltInTools: true } },
        { resume: sessionId },
      );
      return { permissionMode: getCapturedOptions().permissionMode, response };
    }

    let previousUuid: string | null = null;
    const user = (permissionMode?: string) => {
      const uuid = crypto.randomUUID();
      const record = {
        type: "user",
        uuid,
        parentUuid: previousUuid,
        sessionId,
        timestamp: new Date().toISOString(),
        isSidechain: false,
        origin: { kind: "human" },
        message: { role: "user", content: "hello" },
        ...(permissionMode ? { permissionMode } : {}),
      };
      previousUuid = uuid;
      return record;
    };
    const assistant = (model: string) => {
      const uuid = crypto.randomUUID();
      const record = {
        type: "assistant",
        uuid,
        parentUuid: previousUuid,
        sessionId,
        timestamp: new Date().toISOString(),
        isSidechain: false,
        message: {
          id: `msg_${uuid}`,
          type: "message",
          role: "assistant",
          model,
          content: [{ type: "text", text: "ok" }],
        },
      };
      previousUuid = uuid;
      return record;
    };

    it("continues in the last permission mode of the transcript", async () => {
      const { permissionMode, response } = await resume([user("plan"), user("acceptEdits")]);

      expect(permissionMode).toBe("acceptEdits");
      expect(response.modes.currentModeId).toBe("acceptEdits");
    });

    it("uses permissions.defaultMode when the transcript has no mode", async () => {
      const { permissionMode, response } = await resume([user()]);

      expect(permissionMode).toBe("plan");
      expect(response.modes.currentModeId).toBe("plan");
    });

    it("uses the available configured mode when the restored mode is not in the catalog", async () => {
      const { permissionMode, response } = await resume([user("dontAsk")]);

      expect(permissionMode).toBe("plan");
      expect(response.modes.currentModeId).toBe("plan");
      expect(response.configOptions.find((option: any) => option.id === "mode").currentValue).toBe(
        "plan",
      );
    });

    it.each([
      { pin: "claude-opus-5-5", value: "fable" },
      { pin: "claude-fable-5-1", value: "claude-fable-5-1" },
    ])("offers a resumed Fable 5.1 as $value with the pin $pin", async ({ pin, value }) => {
      // The CLI names the Fable 5.1 row after its startup model, which on
      // resume is the transcript's model; a fresh session lists it as `fable`.
      const fable = (value: string, resolvedModel: string, displayName: string) => ({
        value,
        resolvedModel,
        displayName,
        description: "",
      });
      const { agent, projectDir, setModelSpy } = await setup(
        [user(), assistant("claude-fable-5-1")],
        [
          fable("default", "claude-opus-5-5", "Default (recommended)"),
          fable("claude-fable-5-1", "claude-fable-5-1", "Fable 5.1"),
          fable("claude-fable-5", "claude-fable-5", "Fable 5"),
        ],
      );
      await fs.promises.writeFile(
        path.join(tempDir, "settings.json"),
        JSON.stringify({ model: pin }),
      );

      const response = await (agent as any).createSession(
        { cwd: projectDir, mcpServers: [], _meta: { disableBuiltInTools: true } },
        { resume: sessionId },
      );

      const model = response.configOptions.find((option: any) => option.id === "model");
      expect(model).toMatchObject({
        currentValue: value,
        options: [
          { value: "default" },
          { value, name: "Fable 5.1" },
          { value: "claude-fable-5", name: "Fable 5" },
        ],
      });
      expect(setModelSpy).not.toHaveBeenCalled();
    });

    function modeReport(permissionMode: string) {
      const report = Promise.withResolvers<void>();
      const handled = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      async function* messages() {
        await report.promise;
        yield {
          type: "system",
          subtype: "status",
          status: null,
          permissionMode,
          uuid: crypto.randomUUID(),
          session_id: sessionId,
        };
        handled.resolve();
        await closed.promise;
      }
      const stream = messages();
      return {
        send: report.resolve,
        handled: handled.promise,
        next: () => stream.next(),
        close: closed.resolve,
      };
    }

    it.each(["current_mode_update", "config_option_update"])(
      "keeps the mode selected on a live resume while an earlier %s is in flight",
      async (notification) => {
        const { agent, client, projectDir } = await setup([user("default")]);
        const { readPersistedSessionMode } = await import("../../session-mode-persistence.js");
        const params = { sessionId, cwd: projectDir, mcpServers: [] };
        const report = modeReport("acceptEdits");
        const sending = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        querySpy.mockImplementationOnce(() =>
          makeMockQuery({ next: report.next, close: report.close }),
        );
        try {
          await agent.resumeSession(params);
          const live = agent.sessions[sessionId];
          vi.spyOn(client, "sessionUpdate").mockImplementation(async ({ update }) => {
            if (update.sessionUpdate === notification) {
              sending.resolve();
              await release.promise;
            }
          });
          report.send();
          await sending.promise;
          const selected = await agent.resumeSession({
            ...params,
            configOptions: [{ configId: "mode", value: "plan" }],
          });
          expect(agent.sessions[sessionId]).toBe(live);
          expect(selected.modes?.currentModeId).toBe("plan");
          expect(await readPersistedSessionMode(sessionId)).toBe("plan");
          release.resolve();
          await report.handled;
          expect(live.modes.currentModeId).toBe("plan");
          expect(await readPersistedSessionMode(sessionId)).toBe("plan");
          await agent.closeSession({ sessionId });
          expect((await agent.resumeSession(params)).modes?.currentModeId).toBe("plan");
        } finally {
          report.send();
          release.resolve();
          report.close();
          await agent.dispose();
        }
      },
    );

    it("saves a new status immediately after the hook confirms a reported plan", async () => {
      const { agent, projectDir, getCapturedOptions } = await setup([user("acceptEdits")]);
      const { Pushable } = await import("../../utils.js");
      const queue = new Pushable<ReturnType<typeof modeStatus>>();
      const iterator = queue[Symbol.asyncIterator]();
      querySpy.mockReturnValueOnce(
        makeMockQuery({ next: () => iterator.next(), close: () => queue.end() }),
      );
      const params = { sessionId, cwd: projectDir, mcpServers: [] };
      try {
        await agent.resumeSession(params);
        const live = agent.sessions[sessionId];
        queue.push(modeStatus(sessionId, "plan"));
        await vi.waitFor(() => expect(live.modes.currentModeId).toBe("plan"));
        await runEnterPlanModeHook(
          querySpy.mock.calls[0][0].options,
          sessionId,
          projectDir,
          path.join(tempDir, "projects", "-project", `${sessionId}.jsonl`),
        );
        queue.push(modeStatus(sessionId, "default"));
        await vi.waitFor(() => expect(live.modes.currentModeId).toBe("default"));
        await agent.closeSession({ sessionId });
        expect((await agent.resumeSession(params)).modes?.currentModeId).toBe("default");
        expect(getCapturedOptions().permissionMode).toBe("default");
      } finally {
        queue.end();
        await agent.dispose();
      }
    });

    it("restores a mode changed after the transcript prompt on session/load", async () => {
      const { agent, projectDir } = await setup([user("bypassPermissions")]);
      await agent.resumeSession({ sessionId, cwd: projectDir, mcpServers: [] });
      await agent.setSessionMode({ sessionId, modeId: "default" });
      await agent.dispose();

      const { getCapturedOptions } = mockQuery();
      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const reloaded = new ClaudeAcpAgent(createMockClient());
      (reloaded as any).logger = { log: () => {}, error: () => {} };
      try {
        const response = await reloaded.loadSession({
          sessionId,
          cwd: projectDir,
          mcpServers: [],
          _meta: { disableBuiltInTools: true },
        });
        expect(getCapturedOptions().permissionMode).toBe("default");
        expect(response.modes?.currentModeId).toBe("default");
      } finally {
        await reloaded.dispose();
      }
    });

    it.each(["close", "restart", "fork"])(
      "keeps the last selection after a delayed status and %s",
      async (action) => {
        const { agent, projectDir, getCapturedOptions } = await setup([user("bypassPermissions")]);
        const report = modeReport("acceptEdits");
        querySpy.mockImplementationOnce(() =>
          makeMockQuery({ next: report.next, close: report.close }),
        );
        try {
          const params = {
            sessionId,
            cwd: projectDir,
            mcpServers: [],
            _meta: { disableBuiltInTools: true },
          };
          await agent.resumeSession(params);
          await agent.setSessionMode({ sessionId, modeId: "acceptEdits" });
          await agent.setSessionMode({ sessionId, modeId: "default" });
          report.send();
          await report.handled;
          if (action === "close") await agent.closeSession({ sessionId });
          const response =
            action === "fork"
              ? await agent.unstable_forkSession(params)
              : await agent.resumeSession({
                  ...params,
                  additionalDirectories: action === "restart" ? [tempDir] : [],
                });
          expect(getCapturedOptions().permissionMode).toBe("default");
          expect(response.modes?.currentModeId).toBe("default");
        } finally {
          report.send();
          report.close();
          await agent.dispose();
        }
      },
    );

    it("waits for a pending mode save on close even after the query was evicted", async () => {
      const { agent } = await setup([user("acceptEdits")]);
      const { writePersistedSessionMode } = await import("../../session-mode-persistence.js");
      // A process error can remove the session while its last report is still being saved.
      const saving = writePersistedSessionMode(sessionId, "plan");
      try {
        await agent.closeSession({ sessionId });
        // A new process cannot wait for this adapter's in-memory write queue.
        const file = path.join(tempDir, "projects", "-project", sessionId, "session-mode.json");
        expect(JSON.parse(fs.readFileSync(file, "utf8")).permissionMode).toBe("plan");
      } finally {
        await saving;
        await agent.dispose();
      }
    });

    it("finishes saving the last reported mode on dispose after a process error", async () => {
      const { agent, projectDir } = await setup([user("acceptEdits")]);
      const report = modeReport("plan");
      querySpy.mockImplementationOnce(() =>
        makeMockQuery({
          next: async () => {
            const frame = await report.next();
            if (frame.done) throw new Error("ProcessTransport closed");
            return frame;
          },
          close: report.close,
        }),
      );
      const resumed = await import("../../resumed-session.js");
      const read = resumed.readModeAnchor;
      const release = Promise.withResolvers<void>();
      const anchor = vi.spyOn(resumed, "readModeAnchor");
      try {
        await agent.resumeSession({ sessionId, cwd: projectDir, mcpServers: [] });
        anchor.mockImplementationOnce(async (file) => {
          await release.promise;
          return read(file);
        });
        report.send();
        await report.handled;
        const consumer = agent.sessions[sessionId].consumer;
        report.close();
        await consumer;
        expect(agent.sessions[sessionId]).toBeUndefined();

        let finished = false;
        const disposing = agent.dispose().then(() => (finished = true));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(finished).toBe(false);
        release.resolve();
        await disposing;
        const file = path.join(tempDir, "projects", "-project", sessionId, "session-mode.json");
        expect(JSON.parse(fs.readFileSync(file, "utf8")).permissionMode).toBe("plan");
      } finally {
        release.resolve();
        anchor.mockRestore();
        report.close();
        await agent.dispose();
      }
    });

    it("resumes the last prompt mode when settings disable persisted auto", async () => {
      const { agent, projectDir, getCapturedOptions } = await setup([user("plan")]);
      try {
        const { writePersistedSessionMode } = await import("../../session-mode-persistence.js");
        await writePersistedSessionMode(sessionId, "auto");
        await fs.promises.writeFile(
          path.join(tempDir, "settings.json"),
          JSON.stringify({
            permissions: { defaultMode: "acceptEdits", disableAutoMode: "disable" },
          }),
        );
        const response = await agent.resumeSession({ sessionId, cwd: projectDir, mcpServers: [] });
        expect(getCapturedOptions().permissionMode).toBe("plan");
        expect(response.modes?.currentModeId).toBe("plan");
      } finally {
        await agent.dispose();
      }
    });

    it("does not restore bypassPermissions or an earlier persisted mode after switching to bypass", async () => {
      const { agent, projectDir } = await setup([user("acceptEdits")]);
      const open = Promise.withResolvers<void>();
      let capturedOptions: any;
      querySpy.mockImplementationOnce(({ options }: any) => {
        capturedOptions = options;
        return makeMockQuery({
          initializationResult: async () => ({
            models: [
              {
                value: "claude-sonnet-4-6",
                displayName: "Claude Sonnet 4.5",
                description: "Default",
                supportsAutoMode: true,
              },
            ],
          }),
          close: () => open.resolve(),
          next: () => open.promise.then(() => ({ done: true as const, value: undefined })),
          [Symbol.asyncIterator]() {
            return this;
          },
        }) as any;
      });
      try {
        await agent.resumeSession({ sessionId, cwd: projectDir, mcpServers: [] });
        await agent.setSessionMode({ sessionId, modeId: "default" });
        await agent.setSessionMode({ sessionId, modeId: "bypassPermissions" });
        await agent.closeSession({ sessionId });

        const { getCapturedOptions } = mockQuery();
        const response = await agent.resumeSession({
          sessionId,
          cwd: projectDir,
          mcpServers: [],
          _meta: { disableBuiltInTools: true },
        });
        expect(capturedOptions.permissionMode).toBe("acceptEdits");
        expect(getCapturedOptions().permissionMode).toBe("plan");
        expect(response.modes?.currentModeId).toBe("plan");
      } finally {
        open.resolve();
        await agent.dispose();
      }
    });

    it("persists an auto-mode downgrade triggered by switching to a model without auto support", async () => {
      const { agent, client, projectDir, getCapturedOptions } = await setup(
        [user("auto")],
        autoModels,
      );
      try {
        await agent.resumeSession({ sessionId, cwd: projectDir, mcpServers: [] });
        const updates = vi.spyOn(client, "sessionUpdate");
        await agent.setSessionConfigOption({
          sessionId,
          configId: "model",
          value: "claude-haiku-5",
        });
        expect(updates).toHaveBeenCalledWith({
          sessionId,
          update: { sessionUpdate: "current_mode_update", currentModeId: "acceptEdits" },
        });
        await agent.closeSession({ sessionId });

        const response = await agent.resumeSession({
          sessionId,
          cwd: projectDir,
          mcpServers: [],
          _meta: { disableBuiltInTools: true },
        });
        expect(getCapturedOptions().permissionMode).toBe("acceptEdits");
        expect(response.modes?.currentModeId).toBe("acceptEdits");
      } finally {
        await agent.dispose();
      }
    });

    it.each(["refusal", "rebuilding options", "matching report", "provider refresh"])(
      "saves the reported mode before replying to an Auto downgrade (%s)",
      async (phase) => {
        const { agent, client, projectDir, getCapturedOptions } = await setup(
          [user("plan")],
          autoModels,
        );
        const { readResumedTail } = await import("../../resumed-session.js");
        const effort = await import("../../session-effort.js");
        const params = { sessionId, cwd: projectDir, mcpServers: [] };
        const expected = phase === "matching report" ? "acceptEdits" : "plan";
        const report = modeReport(expected);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        querySpy.mockImplementationOnce(() =>
          makeMockQuery({
            initializationResult: async () => ({ models: autoModels }),
            next: report.next,
            close: report.close,
            setPermissionMode: async (mode: string) => {
              if (mode === "acceptEdits" && phase !== "rebuilding options") {
                entered.resolve();
                await release.promise;
                if (phase === "refusal") throw new Error("Mode control request failed");
                return undefined; // Older SDKs acknowledge the switch without naming a mode.
              }
              return { mode };
            },
          }),
        );
        const readEffort = effort.withEffortInEffect;
        const spy = vi.spyOn(effort, "withEffortInEffect");
        const refresh = async (revision: 1 | 2) => {
          const { provider, response } = autoModelListing(revision);
          vi.mocked(fetch).mockResolvedValueOnce(response);
          await agent.unstable_setProvider(provider);
        };
        try {
          if (phase === "provider refresh") await refresh(1);
          await agent.resumeSession(params);
          await agent.setSessionMode({ sessionId, modeId: "auto" });
          const modes: string[] = [];
          const warnings: string[] = [];
          vi.spyOn(client, "sessionUpdate").mockImplementation(async ({ update }) => {
            if (update.sessionUpdate === "current_mode_update") modes.push(update.currentModeId);
            if (
              update.sessionUpdate === "agent_message_chunk" &&
              update.content.type === "text" &&
              update.content.text.includes("Auto mode unavailable")
            )
              warnings.push(update.content.text);
          });
          if (phase === "rebuilding options") {
            spy.mockImplementationOnce(async (...args) => {
              entered.resolve();
              await release.promise;
              return readEffort(...args);
            });
          }
          const switching =
            phase === "provider refresh"
              ? refresh(2)
              : agent.setSessionConfigOption({
                  sessionId,
                  configId: "model",
                  value: "claude-haiku-5",
                });
          await entered.promise;
          expect((await readResumedTail(sessionId)).persistedMode).toBe(
            phase === "rebuilding options" ? "acceptEdits" : "auto",
          );
          report.send();
          await report.handled;
          release.resolve();
          const response = await switching;
          // A fresh process has no in-memory write queue to wait for.
          const file = path.join(tempDir, "projects", "-project", sessionId, "session-mode.json");
          expect(JSON.parse(fs.readFileSync(file, "utf8")).permissionMode).toBe(expected);
          expect(modes).toEqual([expected]);
          expect(warnings).toHaveLength(phase === "matching report" ? 1 : 0);
          expect(agent.sessions[sessionId].modes.currentModeId).toBe(expected);
          if (response)
            expect(response.configOptions.find((o) => o.id === "mode")?.currentValue).toBe(
              expected,
            );
          await agent.closeSession({ sessionId });
          expect((await readResumedTail(sessionId)).persistedMode).toBe(expected);
          expect((await agent.resumeSession(params)).modes?.currentModeId).toBe(expected);
          expect(getCapturedOptions().permissionMode).toBe(expected);
        } finally {
          report.send();
          release.resolve();
          report.close();
          spy.mockRestore();
          await agent.dispose();
        }
      },
    );

    it("continues in the last permission mode on session/load", async () => {
      const { agent, projectDir, getCapturedOptions } = await setup([
        user("plan"),
        user("acceptEdits"),
      ]);

      const response = await agent.loadSession({
        sessionId,
        cwd: projectDir,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      });

      expect(getCapturedOptions().permissionMode).toBe("acceptEdits");
      expect(response.modes?.currentModeId).toBe("acceptEdits");
    });

    it("keeps the live mode when it recreates the session", async () => {
      const { agent, projectDir, getCapturedOptions } = await setup([user("acceptEdits")]);
      const params = { sessionId, cwd: projectDir, _meta: { disableBuiltInTools: true } };
      await agent.resumeSession({ ...params, mcpServers: [] });
      await agent.setSessionMode({ sessionId, modeId: "default" });

      // Other MCP servers change the fingerprint, so the agent recreates the query.
      const response = await agent.resumeSession({
        ...params,
        mcpServers: [{ name: "other", command: "true", args: [], env: [] }],
      });

      expect(getCapturedOptions().permissionMode).toBe("default");
      expect(response.modes?.currentModeId).toBe("default");
    });

    it("starts a fork of a live session in its mode", async () => {
      const { agent, projectDir, getCapturedOptions } = await setup([user("acceptEdits")]);
      // The SDK copies only a transcript whose id is a UUID.
      const sourceId = crypto.randomUUID();
      const transcriptDir = path.join(tempDir, "projects", "-project");
      await fs.promises.copyFile(
        path.join(transcriptDir, `${sessionId}.jsonl`),
        path.join(transcriptDir, `${sourceId}.jsonl`),
      );
      const params = { sessionId: sourceId, cwd: projectDir, mcpServers: [] };
      await agent.resumeSession({ ...params, _meta: { disableBuiltInTools: true } });
      await agent.setSessionMode({ sessionId: sourceId, modeId: "plan" });

      const response = await agent.unstable_forkSession({
        ...params,
        _meta: { disableBuiltInTools: true },
      });

      expect(getCapturedOptions().permissionMode).toBe("plan");
      expect(response.modes?.currentModeId).toBe("plan");
      expect((agent as any).sessions[response.sessionId].prePlanMode).toBe("acceptEdits");
    });

    it("keeps the live mode when a sign-out respawn starts a fresh conversation", async () => {
      const { agent, projectDir, getCapturedOptions } = await setup([user("acceptEdits")]);
      await agent.resumeSession({
        sessionId,
        cwd: projectDir,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      });
      await agent.setSessionMode({ sessionId, modeId: "default" });
      const { RequestError } = await import("@agentclientprotocol/sdk/unstable");
      const createSession = (agent as any).createSession.bind(agent);
      const creations: object[] = [];
      (agent as any).createSession = async (params: object, options: { resume?: string }) => {
        creations.push(options);
        // The CLI never wrote the conversation, so the resume fails.
        if (options.resume) throw RequestError.sessionNotFound(sessionId);
        return createSession(params, options);
      };

      const husk = (agent as any).sessions[sessionId];
      await (agent as any).recreateSignedOutQuery(sessionId, husk);

      expect(creations).toEqual([
        { resume: sessionId, permissionMode: "default", replacingSession: husk },
        { reuseSessionId: sessionId, permissionMode: "default", replacingSession: husk },
      ]);
      expect(getCapturedOptions().permissionMode).toBe("default");
    });
  });

  it("falls back to the built-in default when permissions.defaultMode is invalid", async () => {
    await fs.promises.writeFile(
      path.join(tempDir, "settings.json"),
      JSON.stringify({
        permissions: {
          defaultMode: "not-a-real-mode",
        },
      }),
    );

    const projectDir = path.join(tempDir, "project");
    await fs.promises.mkdir(projectDir, { recursive: true });

    const { getCapturedOptions } = mockQuery();

    const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
    const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

    const response = await (agent as any).createSession({
      cwd: projectDir,
      mcpServers: [],
      _meta: { disableBuiltInTools: true },
    });

    // Settings resolution drops the bad mode; session creation must not throw.
    expect(getCapturedOptions().permissionMode).toBe("auto");
    expect(response.modes.currentModeId).toBe("auto");
  });

  it("keeps the model that the client passes to a new session over `settings.model`", async () => {
    await fs.promises.writeFile(
      path.join(tempDir, "settings.json"),
      JSON.stringify({ model: "opus[1m]" }),
    );
    const { setModelSpy } = mockQuery(catalogRows({}));
    const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
    const agent = new ClaudeAcpAgent(createMockClient());
    const response = await (agent as any).createSession({
      cwd: tempDir,
      mcpServers: [],
      _meta: { claudeCode: { options: { model: "sonnet" } } },
    });

    expect(response.configOptions.find((option: any) => option.id === "model").currentValue).toBe(
      "sonnet",
    );
    expect(setModelSpy).not.toHaveBeenCalled();
  });

  it("reports the CLI's managed model instead of the host resolver's user model", async () => {
    await fs.promises.writeFile(
      path.join(tempDir, "settings.json"),
      JSON.stringify({ model: "fable" }),
    );
    const setModel = vi.fn();
    querySpy.mockImplementation(() =>
      makeMockQuery({
        initializationResult: async () => ({
          models: [
            {
              value: "default",
              resolvedModel: "claude-sonnet-5-5",
              displayName: "Default",
              description: "Sonnet 5.5",
            },
            {
              value: "sonnet",
              resolvedModel: "claude-sonnet-5-5",
              displayName: "Sonnet 5.5",
              description: "",
            },
            {
              value: "fable",
              resolvedModel: "claude-fable-5-2",
              displayName: "Fable 5.2",
              description: "",
            },
          ],
        }),
        getSettings: async () =>
          cliSettingsReport({
            user: { model: "fable" },
            policy: { model: "claude-sonnet-5-5[1m]" },
            model: "claude-sonnet-5-5",
          }),
        setModel,
      }),
    );
    const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
    const agent = new ClaudeAcpAgent(createMockClient());
    const response = await (agent as any).createSession({ cwd: tempDir, mcpServers: [] });

    expect(response.configOptions.find((option: any) => option.id === "model").currentValue).toBe(
      "sonnet",
    );
    expect(setModel).not.toHaveBeenCalled();
  });

  it("shows the effort that the CLI runs, not the one of the user settings, also after a model switch", async () => {
    await fs.promises.writeFile(
      path.join(tempDir, "settings.json"),
      JSON.stringify({ effortLevel: "high" }),
    );
    const model = (value: string) => ({
      value,
      displayName: value,
      description: "",
      supportsEffort: true,
      supportedEffortLevels: ["low", "medium", "high"],
    });
    querySpy.mockImplementation(() =>
      makeMockQuery({
        initializationResult: async () => ({ models: [model("default"), model("sonnet")] }),
        // Claude Code runs "medium": it does not apply the user's top-level level.
        getSettings: async () => cliSettingsReport({ user: { effortLevel: "high" } }),
      }),
    );
    const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
    const agent = new ClaudeAcpAgent(createMockClient());
    const response = await (agent as any).createSession({ cwd: tempDir, mcpServers: [] });
    const effort = (options: Array<{ id: string; currentValue?: unknown }>) =>
      options.find((option) => option.id === "effort")?.currentValue;

    expect(effort(response.configOptions)).toBe("medium");
    const switched = await agent.setSessionConfigOption({
      sessionId: response.sessionId,
      configId: "model",
      value: "sonnet",
    });
    expect(effort(switched.configOptions)).toBe("medium");
  });

  it("applies the CLI's managed effort and bypass lock over the user settings", async () => {
    await fs.promises.writeFile(
      path.join(tempDir, "settings.json"),
      JSON.stringify({ effortLevel: "high" }),
    );
    const applyFlagSettings = vi.fn();
    querySpy.mockImplementation(() =>
      makeMockQuery({
        initializationResult: async () => ({
          models: [
            {
              value: "default",
              displayName: "Default",
              description: "",
              supportsEffort: true,
              supportedEffortLevels: ["low", "medium", "high"],
            },
          ],
        }),
        getSettings: async () =>
          cliSettingsReport({
            user: { effortLevel: "high" },
            policy: {
              effortLevel: "low",
              permissions: { disableBypassPermissionsMode: "disable" },
            },
          }),
        applyFlagSettings,
      }),
    );
    const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
    const agent = new ClaudeAcpAgent(createMockClient());
    (agent as any).clientCapabilities = {
      _meta: { jetbrains: { air: { version: 1, capabilities: ["recommendedValue"] } } },
    };
    const response = await (agent as any).createSession({ cwd: tempDir, mcpServers: [] });
    const option = (id: string) => response.configOptions.find((entry: any) => entry.id === id);

    expect(option("effort").currentValue).toBe("low");
    expect(applyFlagSettings).toHaveBeenCalledWith({ effortLevel: "low" });
    expect(option("mode").options.map((entry: any) => entry.value)).not.toContain(
      "bypassPermissions",
    );
  });

  it.each([
    {
      policy: { permissions: { disableAutoMode: "disable" as const } },
      mode: "default",
      offersAuto: false,
    },
    {
      policy: { permissions: { defaultMode: "plan" as const } },
      mode: "plan",
      offersAuto: true,
    },
  ])(
    "starts in $mode under the CLI's managed $policy.permissions",
    async ({ policy, mode, offersAuto }) => {
      const setPermissionMode = vi.fn(async (requested: string) => ({ mode: requested }));
      let spawnedIn: string | undefined;
      querySpy.mockImplementation(({ options }: any) => {
        spawnedIn = options.permissionMode;
        return makeMockQuery({
          initializationResult: async () => ({
            models: [
              { value: "default", displayName: "Default", description: "", supportsAutoMode: true },
            ],
          }),
          getSettings: async () => cliSettingsReport({ policy }),
          setPermissionMode,
        });
      });
      const logger = { log: vi.fn(), error: vi.fn() };
      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const agent = new ClaudeAcpAgent(createMockClient(), logger);
      const response = await (agent as any).createSession({ cwd: tempDir, mcpServers: [] });

      // This process resolved no policy: the query starts in the built-in default.
      expect(spawnedIn).toBe("auto");
      expect(setPermissionMode.mock.calls).toEqual([[mode]]);
      expect(response.modes.currentModeId).toBe(mode);
      expect(response.modes.availableModes.some((entry: any) => entry.id === "auto")).toBe(
        offersAuto,
      );
      // No setting names `auto`.
      expect(logger.error).not.toHaveBeenCalled();
    },
  );

  it("ignores model from settings when it is not a string", async () => {
    await fs.promises.writeFile(
      path.join(tempDir, "settings.json"),
      JSON.stringify({
        model: 123,
      }),
    );

    const projectDir = path.join(tempDir, "project");
    await fs.promises.mkdir(projectDir, { recursive: true });

    const { setModelSpy } = mockQuery();

    const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
    const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

    const response = await (agent as any).createSession({
      cwd: projectDir,
      mcpServers: [],
      _meta: { disableBuiltInTools: true },
    });

    // Bad model is ignored at the usage site; falls back to the first SDK model.
    // No setModel call is needed because no override was applied — the SDK is
    // already on its own default.
    expect(setModelSpy).not.toHaveBeenCalled();
    expect(response.configOptions?.find((o: any) => o.id === "model")?.currentValue).toBe(
      "claude-sonnet-4-6",
    );
  });

  describe("auto mode availability per model", () => {
    function mockQueryWithModels(models: any[]): {
      getCapturedOptions: () => any;
      setModelSpy: ReturnType<typeof vi.fn>;
      setPermissionModeSpy: ReturnType<typeof vi.fn>;
    } {
      let capturedOptions: any;
      const setModelSpy = vi.fn();
      const setPermissionModeSpy = vi.fn();
      querySpy.mockImplementation(({ options }: any) => {
        capturedOptions = options;
        return makeMockQuery({
          initializationResult: async () => ({ models }),
          setModel: setModelSpy,
          setPermissionMode: setPermissionModeSpy,
        }) as any;
      });
      return {
        getCapturedOptions: () => capturedOptions,
        setModelSpy,
        setPermissionModeSpy,
      };
    }

    it("advertises `auto` when the resolved model lacks supportsAutoMode", async () => {
      const projectDir = path.join(tempDir, "project");
      await fs.promises.mkdir(projectDir, { recursive: true });

      mockQueryWithModels([
        {
          value: "claude-haiku-4-5",
          displayName: "Claude Haiku",
          description: "Fast",
          // supportsAutoMode intentionally omitted
        },
      ]);

      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

      const response = await (agent as any).createSession({
        cwd: projectDir,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      });

      const modeIds: string[] = response.modes.availableModes.map((m: any) => m.id);
      expect(modeIds).toEqual(expect.arrayContaining(["default", "acceptEdits", "plan", "auto"]));
      expect(modeIds).not.toContain("dontAsk");
    });

    it("includes `auto` when the resolved model has supportsAutoMode: true", async () => {
      const projectDir = path.join(tempDir, "project");
      await fs.promises.mkdir(projectDir, { recursive: true });

      mockQueryWithModels([
        {
          value: "claude-opus-4-5",
          displayName: "Claude Opus",
          description: "Most capable",
          supportsAutoMode: true,
        },
      ]);

      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

      const response = await (agent as any).createSession({
        cwd: projectDir,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      });

      const modeIds: string[] = response.modes.availableModes.map((m: any) => m.id);
      // A client that is not AIR gets no mode kind.
      expect(response.modes.availableModes.slice(0, 4)).toEqual([
        {
          id: "default",
          name: "Manual",
          description: "Always ask before making changes",
        },
        {
          id: "acceptEdits",
          name: "Accept edits",
          description: "Automatically accept all file edits",
        },
        {
          id: "plan",
          name: "Plan",
          description: "Create a plan before making changes",
        },
        {
          id: "auto",
          name: "Auto",
          description: "Claude handles permission decisions",
        },
      ]);
      const bypass = response.modes.availableModes[4];
      if (bypass) {
        expect(bypass).toEqual({
          id: "bypassPermissions",
          name: "Bypass permissions",
          description: "Accepts all permissions",
        });
      }
      expect(modeIds).not.toContain("dontAsk");
    });

    it("starts the built-in Auto default in Manual on an unsupported model", async () => {
      const projectDir = path.join(tempDir, "project");
      await fs.promises.mkdir(projectDir, { recursive: true });

      const { setPermissionModeSpy } = mockQueryWithModels([
        { value: "claude-haiku-4-5", displayName: "Claude Haiku", description: "Fast" },
      ]);

      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

      const response = await (agent as any).createSession({
        cwd: projectDir,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      });

      expect(setPermissionModeSpy).toHaveBeenCalledWith("default");
      expect(response.modes.currentModeId).toBe("default");
      expect((agent as any).sessions[response.sessionId].autoModeFallbackWarningPending).toBe(
        false,
      );
    });

    it("falls back permissions.defaultMode='auto' to Accept edits on an unsupported model", async () => {
      await fs.promises.writeFile(
        path.join(tempDir, "settings.json"),
        JSON.stringify({ permissions: { defaultMode: "auto" } }),
      );

      const projectDir = path.join(tempDir, "project");
      await fs.promises.mkdir(projectDir, { recursive: true });

      const { getCapturedOptions, setPermissionModeSpy } = mockQueryWithModels([
        {
          value: "claude-haiku-4-5",
          displayName: "Claude Haiku",
          description: "Fast",
          // supportsAutoMode intentionally omitted
        },
      ]);

      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
        const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

        const response = await (agent as any).createSession({
          cwd: projectDir,
          mcpServers: [],
          _meta: { disableBuiltInTools: true },
        });

        // Options.permissionMode is built before init resolves, so it still
        // carries the user-typed value; the SDK was synced via
        // setPermissionMode after we discovered the model can't honor it.
        expect(getCapturedOptions().permissionMode).toBe("auto");
        expect(setPermissionModeSpy).toHaveBeenCalledWith("acceptEdits");
        expect(response.modes.currentModeId).toBe("acceptEdits");
        expect(response.modes.availableModes.map((m: any) => m.id)).toContain("auto");
        const session = (agent as any).sessions[response.sessionId];
        expect(session.autoModeFallbackWarningPending).toBe(true);

        // A descriptive warning was logged so operators see the clamp.
        const messages = errorSpy.mock.calls.map((c) => c.join(" "));
        expect(messages.some((m) => m.includes("auto") && m.includes("claude-haiku-4-5"))).toBe(
          true,
        );
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("does not clamp permissions.defaultMode='auto' on a model that supports auto", async () => {
      await fs.promises.writeFile(
        path.join(tempDir, "settings.json"),
        JSON.stringify({ permissions: { defaultMode: "auto" } }),
      );

      const projectDir = path.join(tempDir, "project");
      await fs.promises.mkdir(projectDir, { recursive: true });

      const { getCapturedOptions, setPermissionModeSpy } = mockQueryWithModels([
        {
          value: "claude-opus-4-5",
          displayName: "Claude Opus",
          description: "Most capable",
          supportsAutoMode: true,
        },
      ]);

      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

      const response = await (agent as any).createSession({
        cwd: projectDir,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      });

      expect(getCapturedOptions().permissionMode).toBe("auto");
      expect(setPermissionModeSpy).not.toHaveBeenCalled();
      expect(response.modes.currentModeId).toBe("auto");
    });
  });

  describe("availableModels allowlist from settings", () => {
    function mockQueryWithModels(models: any[]): {
      setModelSpy: ReturnType<typeof vi.fn>;
    } {
      const setModelSpy = vi.fn();
      querySpy.mockImplementation(() => {
        return makeMockQuery({
          initializationResult: async () => ({ models }),
          setModel: setModelSpy,
        }) as any;
      });
      return { setModelSpy };
    }

    it.each(["environment", "caller object", "caller file"])(
      "includes configured models omitted by the SDK from %s settings",
      async (source) => {
        const configured = {
          availableModels: ["claude-haiku-4-5", "claude-haiku-5-5"],
          modelOverrides: {
            "claude-haiku-4-5": "global.anthropic.claude-haiku-4-5-20251001-v1:0",
            "claude-haiku-5-5": "global.anthropic.claude-haiku-5-5",
          },
        };
        let settings: object | string | undefined;
        if (source === "environment") {
          vi.stubEnv("CLAUDE_MODEL_CONFIG", JSON.stringify(configured));
        } else if (source === "caller file") {
          settings = "caller-settings.json";
          await fs.promises.writeFile(path.join(tempDir, settings), JSON.stringify(configured));
        } else {
          settings = configured;
        }
        const { setModelSpy } = mockQueryWithModels([
          { value: "default", displayName: "Default", description: "" },
          { value: "sonnet", displayName: "Sonnet", description: "" },
        ]);
        const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
        const agent = new ClaudeAcpAgent(createMockClient());
        try {
          const response = await (agent as any).createSession({
            cwd: tempDir,
            mcpServers: [],
            _meta: { claudeCode: { options: { settings } } },
          });
          expect(querySpy.mock.calls[0][0].options.settings).toEqual(configured);
          const ids = ["default", ...Object.values(configured.modelOverrides)];
          expect(
            agent.sessions[response.sessionId].models.availableModels.map(
              (model: any) => model.modelId,
            ),
          ).toEqual(ids);
          const modelOption = response.configOptions.find((option: any) => option.id === "model");
          expect(modelOption.options.map((option: any) => option.value)).toEqual(ids);
          await agent.setSessionConfigOption({
            sessionId: response.sessionId,
            configId: "model",
            value: ids[2],
          });
          expect(setModelSpy).toHaveBeenLastCalledWith(ids[2]);
          expect(agent.sessions[response.sessionId].modelInfos.map((model) => model.value)).toEqual(
            ids,
          );
        } finally {
          await agent.dispose();
          vi.unstubAllEnvs();
        }
      },
    );

    it("merges file settings with caller settings after caller keys replace the env config", async () => {
      await fs.promises.writeFile(
        path.join(tempDir, "settings.json"),
        JSON.stringify({
          availableModels: ["claude-sonnet-4-6", "claude-haiku-4-5"],
          modelOverrides: {
            "claude-sonnet-4-6": "file-sonnet",
            "claude-haiku-4-5": "file-haiku",
          },
        }),
      );
      vi.stubEnv(
        "CLAUDE_MODEL_CONFIG",
        JSON.stringify({
          availableModels: ["claude-opus-4-6"],
          modelOverrides: { "claude-sonnet-4-6": "env-sonnet", "claude-haiku-4-5": "env-haiku" },
        }),
      );
      mockQueryWithModels([{ value: "default", displayName: "Default", description: "" }]);
      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const agent = new ClaudeAcpAgent(createMockClient());
      const settings = {
        availableModels: ["claude-haiku-4-5", "claude-haiku-5-5"],
        modelOverrides: { "claude-haiku-4-5": "caller-haiku" },
      };
      try {
        const response = await (agent as any).createSession({
          cwd: tempDir,
          mcpServers: [],
          _meta: { claudeCode: { options: { settings } } },
        });
        expect(querySpy.mock.calls[0][0].options.settings).toEqual(settings);
        const modelOption = response.configOptions.find((option: any) => option.id === "model");
        expect(modelOption.options.map((option: any) => option.value)).toEqual([
          "default",
          "file-sonnet",
          "caller-haiku",
          "claude-haiku-5-5",
        ]);
      } finally {
        await agent.dispose();
        vi.unstubAllEnvs();
      }
    });

    it.each([[], undefined])(
      "preserves empty and absent configured allowlists: %j",
      async (availableModels) => {
        vi.stubEnv(
          "CLAUDE_MODEL_CONFIG",
          JSON.stringify({
            availableModels,
            modelOverrides: { "claude-haiku-4-5": "provider-haiku" },
          }),
        );
        mockQueryWithModels([
          { value: "default", displayName: "Default", description: "" },
          { value: "sonnet", displayName: "Sonnet", description: "" },
        ]);
        const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
        const agent = new ClaudeAcpAgent(createMockClient());
        try {
          const response = await (agent as any).createSession({ cwd: tempDir, mcpServers: [] });
          const modelOption = response.configOptions.find((option: any) => option.id === "model");
          expect(modelOption.options.map((option: any) => option.value)).toEqual(
            availableModels ? ["default"] : ["default", "sonnet"],
          );
        } finally {
          await agent.dispose();
          vi.unstubAllEnvs();
        }
      },
    );

    it("restricts configOptions to the user's allowlist using their exact IDs", async () => {
      // Reproduces the scenario from
      // https://github.com/agentclientprotocol/claude-agent-acp/issues/620:
      // user lists `claude-haiku-4-5` (no date pin) in availableModels, but
      // the SDK still surfaces its `haiku` alias which resolves to a
      // date-pinned variant the user doesn't have access to.
      await fs.promises.writeFile(
        path.join(tempDir, "settings.json"),
        JSON.stringify({
          availableModels: [
            "claude-sonnet-4-6[1m]",
            "claude-opus-4-6[1m]",
            "claude-haiku-4-5",
            "claude-opus-4-7[1m]",
          ],
        }),
      );

      const projectDir = path.join(tempDir, "project");
      await fs.promises.mkdir(projectDir, { recursive: true });

      mockQueryWithModels([
        { value: "default", displayName: "Default", description: "Default model" },
        {
          value: "sonnet[1m]",
          displayName: "Sonnet (1M context)",
          description: "Sonnet 4.6 long context",
        },
        {
          value: "opus[1m]",
          displayName: "Opus (1M context)",
          description: "Opus 1M context",
        },
        { value: "haiku", displayName: "Haiku", description: "Fast" },
      ]);

      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

      const response = await (agent as any).createSession({
        cwd: projectDir,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      });

      const modelOption = response.configOptions.find((o: any) => o.id === "model");
      expect(modelOption.options.map((o: any) => o.value)).toEqual([
        "default",
        "claude-sonnet-4-6[1m]",
        "claude-opus-4-6[1m]",
        "claude-haiku-4-5",
        "claude-opus-4-7[1m]",
      ]);
    });

    it("unions availableModels across user and project settings", async () => {
      // https://code.claude.com/docs/en/model-config#merge-behavior
      await fs.promises.writeFile(
        path.join(tempDir, "settings.json"),
        JSON.stringify({ availableModels: ["claude-haiku-4-5"] }),
      );

      const projectDir = path.join(tempDir, "project");
      await fs.promises.mkdir(path.join(projectDir, ".claude"), { recursive: true });
      await fs.promises.writeFile(
        path.join(projectDir, ".claude", "settings.json"),
        JSON.stringify({
          availableModels: ["claude-haiku-4-5", "claude-opus-4-7[1m]"],
        }),
      );

      mockQueryWithModels([
        { value: "default", displayName: "Default", description: "Default model" },
        { value: "haiku", displayName: "Haiku", description: "Fast" },
      ]);

      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

      const response = await (agent as any).createSession({
        cwd: projectDir,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      });

      const modelOption = response.configOptions.find((o: any) => o.id === "model");
      // User and project entries are unioned and deduplicated.
      expect(modelOption.options.map((o: any) => o.value)).toEqual([
        "default",
        "claude-haiku-4-5",
        "claude-opus-4-7[1m]",
      ]);
    });

    it("returns only the default entry when availableModels is an empty array", async () => {
      await fs.promises.writeFile(
        path.join(tempDir, "settings.json"),
        JSON.stringify({ availableModels: [] }),
      );

      const projectDir = path.join(tempDir, "project");
      await fs.promises.mkdir(projectDir, { recursive: true });

      mockQueryWithModels([
        { value: "default", displayName: "Default", description: "Default model" },
        { value: "haiku", displayName: "Haiku", description: "Fast" },
      ]);

      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

      const response = await (agent as any).createSession({
        cwd: projectDir,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      });

      const modelOption = response.configOptions.find((o: any) => o.id === "model");
      expect(modelOption.options.map((o: any) => o.value)).toEqual(["default"]);
    });

    it("does not filter when availableModels is absent from settings", async () => {
      const projectDir = path.join(tempDir, "project");
      await fs.promises.mkdir(projectDir, { recursive: true });

      mockQueryWithModels([
        { value: "default", displayName: "Default", description: "Default model" },
        { value: "haiku", displayName: "Haiku", description: "Fast" },
      ]);

      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

      const response = await (agent as any).createSession({
        cwd: projectDir,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      });

      const modelOption = response.configOptions.find((o: any) => o.id === "model");
      expect(modelOption.options.map((o: any) => o.value)).toEqual(["default", "haiku"]);
    });

    it("passes the user's exact ID to setModel when it matches an SDK alias", async () => {
      // Without the allowlist, the SDK would resolve `haiku` to a
      // date-pinned variant. Forcing setModel to receive `claude-haiku-4-5`
      // is exactly what the issue's workaround
      // (`ANTHROPIC_DEFAULT_HAIKU_MODEL`) achieves manually.
      await fs.promises.writeFile(
        path.join(tempDir, "settings.json"),
        JSON.stringify({
          availableModels: ["claude-haiku-4-5"],
          model: "claude-haiku-4-5",
        }),
      );

      const projectDir = path.join(tempDir, "project");
      await fs.promises.mkdir(projectDir, { recursive: true });

      const { setModelSpy } = mockQueryWithModels([
        { value: "default", displayName: "Default", description: "Default model" },
        { value: "haiku", displayName: "Haiku", description: "Fast" },
      ]);

      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

      const response = await (agent as any).createSession({
        cwd: projectDir,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      });

      expect(setModelSpy).toHaveBeenCalledWith("claude-haiku-4-5");
      expect(response.configOptions?.find((o: any) => o.id === "model")?.currentValue).toBe(
        "claude-haiku-4-5",
      );
    });

    it("does not inherit display info across mismatched model versions", async () => {
      // https://github.com/agentclientprotocol/claude-agent-acp/issues/639:
      // when the SDK's `opus` alias resolves to Opus 4.7, an allowlist entry
      // of `claude-opus-4-6` (or `claude-opus-4-6[1m]`) used to substring-match
      // `opus` and inherit the "Opus 4.7" display info. With version-aware
      // matching, these entries fall back to showing their literal ID rather
      // than a misleading newer name.
      await fs.promises.writeFile(
        path.join(tempDir, "settings.json"),
        JSON.stringify({
          availableModels: [
            "claude-opus-4-6",
            "claude-opus-4-6[1m]",
            "claude-opus-4-7",
            "claude-opus-4-7[1m]",
          ],
        }),
      );

      const projectDir = path.join(tempDir, "project");
      await fs.promises.mkdir(projectDir, { recursive: true });

      mockQueryWithModels([
        { value: "default", displayName: "Default", description: "Default model" },
        {
          value: "opus",
          displayName: "Opus 4.7",
          description: "Claude Opus 4.7 — complex tasks, higher cost",
        },
        {
          value: "opus[1m]",
          displayName: "Opus 4.7 (1M context)",
          description: "Opus 4.7 with 1M context",
        },
      ]);

      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

      const response = await (agent as any).createSession({
        cwd: projectDir,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      });

      const modelOption = response.configOptions.find((o: any) => o.id === "model");
      const byValue: Record<string, { name: string; description?: string }> = {};
      for (const opt of modelOption.options) {
        byValue[opt.value] = { name: opt.name, description: opt.description };
      }

      // 4-6 entries must NOT inherit the 4.7 SDK alias display info.
      expect(byValue["claude-opus-4-6"].name).toBe("claude-opus-4-6");
      expect(byValue["claude-opus-4-6"].description).toBe("");
      expect(byValue["claude-opus-4-6[1m]"].name).toBe("claude-opus-4-6[1m]");
      expect(byValue["claude-opus-4-6[1m]"].description).toBe("");

      // 4-7 entries continue to inherit display info from a 4.7 SDK alias.
      expect(byValue["claude-opus-4-7"].name).toBe("Opus 4.7");
      expect(byValue["claude-opus-4-7[1m]"].name).toMatch(/Opus 4\.7/);
    });

    it("does not inherit display info across mismatched model families", async () => {
      // https://github.com/agentclientprotocol/claude-agent-acp/issues/639:
      // when the SDK's `opus` alias resolves to Opus 4.8, `claude-opus-4-6[1m]`
      // fails the version check against `opus` but the tokenized matcher
      // falls through to `sonnet[1m]` because the `1m` context hint alone
      // is enough to score a match.
      await fs.promises.writeFile(
        path.join(tempDir, "settings.json"),
        JSON.stringify({
          availableModels: ["claude-opus-4-6", "claude-opus-4-6[1m]"],
        }),
      );

      const projectDir = path.join(tempDir, "project");
      await fs.promises.mkdir(projectDir, { recursive: true });

      mockQueryWithModels([
        { value: "default", displayName: "Default", description: "Default model" },
        {
          value: "sonnet",
          displayName: "Sonnet",
          description: "Sonnet 4.6 · Best for everyday tasks",
        },
        {
          value: "sonnet[1m]",
          displayName: "Sonnet (1M context)",
          description: "Sonnet 4.6 for long sessions",
        },
        {
          value: "opus",
          displayName: "Opus 4.8",
          description: "Claude Opus 4.8",
        },
      ]);

      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

      const response = await (agent as any).createSession({
        cwd: projectDir,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      });

      const modelOption = response.configOptions.find((o: any) => o.id === "model");
      const byValue: Record<string, { name: string; description?: string }> = {};
      for (const opt of modelOption.options) {
        byValue[opt.value] = { name: opt.name, description: opt.description };
      }

      expect(byValue["claude-opus-4-6[1m]"].name).toBe("claude-opus-4-6[1m]");
      expect(byValue["claude-opus-4-6"].name).toBe("claude-opus-4-6");
    });

    it("preserves ANTHROPIC_CUSTOM_MODEL_OPTION even when absent from the allowlist", async () => {
      // Per the model-config docs, ANTHROPIC_CUSTOM_MODEL_OPTION adds an entry
      // "without replacing the built-in aliases" and "appears at the bottom of
      // the /model picker", so it is exempt from the availableModels allowlist
      // (the same way the Default option is "not affected by availableModels").
      // ACP must match: a slim alias allowlist must not hide the custom model
      // row, and it appears last, after the allowlisted entries.
      // https://code.claude.com/docs/en/model-config#add-a-custom-model-option
      const originalEnv = process.env.ANTHROPIC_CUSTOM_MODEL_OPTION;
      process.env.ANTHROPIC_CUSTOM_MODEL_OPTION = "claude-opus-4-8[1m]";
      try {
        await fs.promises.writeFile(
          path.join(tempDir, "settings.json"),
          JSON.stringify({
            availableModels: ["sonnet", "opus", "haiku"],
          }),
        );

        const projectDir = path.join(tempDir, "project");
        await fs.promises.mkdir(projectDir, { recursive: true });

        mockQueryWithModels([
          { value: "default", displayName: "Default", description: "Default model" },
          { value: "sonnet", displayName: "Sonnet", description: "Claude Sonnet 4.6" },
          { value: "opus", displayName: "Opus", description: "Claude Opus 4.6" },
          { value: "haiku", displayName: "Haiku", description: "Claude Haiku 4.5" },
          {
            value: "claude-opus-4-8[1m]",
            displayName: "Opus 4.8",
            description: "Claude Opus 4.8",
          },
        ]);

        const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
        const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

        const response = await (agent as any).createSession({
          cwd: projectDir,
          mcpServers: [],
          _meta: { disableBuiltInTools: true },
        });

        const modelOption = response.configOptions.find((o: any) => o.id === "model");
        expect(modelOption.options.map((o: any) => o.value)).toEqual([
          "default",
          "sonnet",
          "opus",
          "haiku",
          "claude-opus-4-8[1m]",
        ]);
        const custom = modelOption.options.find((o: any) => o.value === "claude-opus-4-8[1m]");
        expect(custom.name).toBe("Opus 4.8");
        expect(custom.description).toBe("Claude Opus 4.8");
      } finally {
        if (originalEnv === undefined) {
          delete process.env.ANTHROPIC_CUSTOM_MODEL_OPTION;
        } else {
          process.env.ANTHROPIC_CUSTOM_MODEL_OPTION = originalEnv;
        }
      }
    });

    it("does not duplicate the custom model option when also in the allowlist", async () => {
      // If the user lists the custom model's exact ID in availableModels AND it
      // is set as ANTHROPIC_CUSTOM_MODEL_OPTION, it must appear exactly once.
      const originalEnv = process.env.ANTHROPIC_CUSTOM_MODEL_OPTION;
      process.env.ANTHROPIC_CUSTOM_MODEL_OPTION = "claude-opus-4-8[1m]";
      try {
        await fs.promises.writeFile(
          path.join(tempDir, "settings.json"),
          JSON.stringify({
            availableModels: ["sonnet", "claude-opus-4-8[1m]"],
          }),
        );

        const projectDir = path.join(tempDir, "project");
        await fs.promises.mkdir(projectDir, { recursive: true });

        mockQueryWithModels([
          { value: "default", displayName: "Default", description: "Default model" },
          { value: "sonnet", displayName: "Sonnet", description: "Claude Sonnet 4.6" },
          {
            value: "claude-opus-4-8[1m]",
            displayName: "Opus 4.8",
            description: "Claude Opus 4.8",
          },
        ]);

        const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
        const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

        const response = await (agent as any).createSession({
          cwd: projectDir,
          mcpServers: [],
          _meta: { disableBuiltInTools: true },
        });

        const modelOption = response.configOptions.find((o: any) => o.id === "model");
        expect(modelOption.options.map((o: any) => o.value)).toEqual([
          "default",
          "sonnet",
          "claude-opus-4-8[1m]",
        ]);
      } finally {
        if (originalEnv === undefined) {
          delete process.env.ANTHROPIC_CUSTOM_MODEL_OPTION;
        } else {
          process.env.ANTHROPIC_CUSTOM_MODEL_OPTION = originalEnv;
        }
      }
    });

    it("maps allowlist aliases through modelOverrides to provider IDs", async () => {
      // Bedrock/Vertex deployments enforce short aliases in availableModels
      // but require provider-specific IDs at the API. Without applying
      // modelOverrides during allowlist resolution, the alias is surfaced as
      // the model value and passed verbatim to setModel, which the provider
      // API rejects with a 400 "invalid model identifier".
      await fs.promises.writeFile(
        path.join(tempDir, "settings.json"),
        JSON.stringify({
          availableModels: ["claude-opus-4-6", "claude-sonnet-4-6"],
          model: "claude-opus-4-6",
          modelOverrides: {
            "claude-opus-4-6": "global.anthropic.claude-opus-4-6-v1[1m]",
            "claude-sonnet-4-6": "global.anthropic.claude-sonnet-4-6[1m]",
          },
        }),
      );

      const projectDir = path.join(tempDir, "project");
      await fs.promises.mkdir(projectDir, { recursive: true });

      const { setModelSpy } = mockQueryWithModels([
        { value: "default", displayName: "Default", description: "Default model" },
        { value: "opus", displayName: "Opus", description: "Claude Opus 4.6" },
        { value: "sonnet", displayName: "Sonnet", description: "Claude Sonnet 4.6" },
      ]);

      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

      const response = await (agent as any).createSession({
        cwd: projectDir,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      });

      const modelOption = response.configOptions.find((o: any) => o.id === "model");
      expect(modelOption.options.map((o: any) => o.value)).toEqual([
        "default",
        "global.anthropic.claude-opus-4-6-v1[1m]",
        "global.anthropic.claude-sonnet-4-6[1m]",
      ]);
      // The allowlist synthesized the overridden ID (the SDK only surfaced the
      // `opus` alias), so the adapter syncs the provider ID via setModel — never
      // the raw alias that Bedrock would reject.
      expect(setModelSpy).toHaveBeenCalledWith("global.anthropic.claude-opus-4-6-v1[1m]");
      expect(modelOption.currentValue).toBe("global.anthropic.claude-opus-4-6-v1[1m]");
    });
  });

  it("resolves model aliases like opus[1m] to the correct model", async () => {
    await fs.promises.writeFile(
      path.join(tempDir, "settings.json"),
      JSON.stringify({
        model: "opus[1m]",
      }),
    );

    const projectDir = path.join(tempDir, "project");
    await fs.promises.mkdir(projectDir, { recursive: true });

    const setModelSpy = vi.fn();
    querySpy.mockImplementation(({ options: _options }: any) => {
      return makeMockQuery({
        initializationResult: async () => ({
          models: [
            {
              value: "claude-opus-4-6",
              displayName: "Claude Opus 4.6",
              description: "Base",
            },
            {
              value: "claude-opus-4-6-1m",
              displayName: "Claude Opus 4.6 (1M)",
              description: "Long context",
            },
          ],
        }),
        setModel: setModelSpy,
      }) as any;
    });

    const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
    const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

    const response = await (agent as any).createSession({
      cwd: projectDir,
      mcpServers: [],
      _meta: { disableBuiltInTools: true },
    });

    expect(setModelSpy).toHaveBeenCalledWith("claude-opus-4-6-1m");
    expect(response.configOptions?.find((o: any) => o.id === "model")?.currentValue).toBe(
      "claude-opus-4-6-1m",
    );
  });

  it("skips the initial setModel when the resolved value matches the SDK's model list verbatim", async () => {
    // Covers the launcher case from PR #646: the launcher bakes the model into
    // ANTHROPIC_MODEL, the SDK already starts on that model, and a second
    // setModel call would be a redundant round-trip (and on some launcher
    // setups, more fragile than launch-time selection).
    const originalEnv = process.env.ANTHROPIC_MODEL;
    process.env.ANTHROPIC_MODEL = "claude-opus-4-6";

    const projectDir = path.join(tempDir, "project");
    await fs.promises.mkdir(projectDir, { recursive: true });

    const setModelSpy = vi.fn();
    querySpy.mockImplementation(() => {
      return makeMockQuery({
        initializationResult: async () => ({
          models: [
            { value: "default", displayName: "Default", description: "" },
            { value: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6", description: "" },
            { value: "claude-opus-4-6", displayName: "Claude Opus 4.6", description: "" },
          ],
        }),
        setModel: setModelSpy,
      }) as any;
    });

    try {
      const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
      const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

      const response = await (agent as any).createSession({
        cwd: projectDir,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      });

      expect(setModelSpy).not.toHaveBeenCalled();
      expect(response.configOptions?.find((o: any) => o.id === "model")?.currentValue).toBe(
        "claude-opus-4-6",
      );
    } finally {
      if (originalEnv === undefined) {
        delete process.env.ANTHROPIC_MODEL;
      } else {
        process.env.ANTHROPIC_MODEL = originalEnv;
      }
    }
  });

  it("still calls setModel when the allowlist synthesizes a value the SDK has not surfaced", async () => {
    // The allowlist may rewrite a model's `value` to the user's literal ID
    // (e.g., `claude-haiku-4-5`) even when the SDK only exposed an alias
    // (`haiku`). In that case the SDK has not independently arrived at the
    // user's preferred ID, so we must sync via setModel.
    await fs.promises.writeFile(
      path.join(tempDir, "settings.json"),
      JSON.stringify({
        availableModels: ["claude-haiku-4-5"],
        model: "claude-haiku-4-5",
      }),
    );

    const projectDir = path.join(tempDir, "project");
    await fs.promises.mkdir(projectDir, { recursive: true });

    const setModelSpy = vi.fn();
    querySpy.mockImplementation(() => {
      return makeMockQuery({
        initializationResult: async () => ({
          models: [
            { value: "default", displayName: "Default", description: "" },
            { value: "haiku", displayName: "Haiku", description: "Fast" },
          ],
        }),
        setModel: setModelSpy,
      }) as any;
    });

    const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
    const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(createMockClient());

    const response = await (agent as any).createSession({
      cwd: projectDir,
      mcpServers: [],
      _meta: { disableBuiltInTools: true },
    });

    expect(setModelSpy).toHaveBeenCalledWith("claude-haiku-4-5");
    expect(response.configOptions?.find((o: any) => o.id === "model")?.currentValue).toBe(
      "claude-haiku-4-5",
    );
  });
});
