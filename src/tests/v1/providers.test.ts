import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, Mock, vi, afterEach, beforeEach } from "vitest";
import { ClaudeAcpAgent } from "../../v1/acp-agent.js";
import { AcpClient } from "../../acp-client.js";
import type { ModelInfo, Options, Settings } from "@anthropic-ai/claude-agent-sdk";
import { forgetKnownModels } from "../../known-models.js";
import { loggableBaseUrl } from "../../providers.js";
import { catalogRows } from "../helpers.js";

const mockQuery = vi.hoisted(() =>
  vi.fn(() => {
    // Like Claude Code's, the stream stays open until the query is closed.
    const closed = Promise.withResolvers<void>();
    return {
      initializationResult: vi.fn().mockResolvedValue({
        models: [
          { value: "id", displayName: "name", description: "description", supportsAutoMode: true },
        ],
      }),
      setModel: vi.fn(),
      setPermissionMode: vi.fn(),
      applyFlagSettings: vi.fn().mockResolvedValue(undefined),
      supportedCommands: vi.fn().mockResolvedValue([]),
      close: vi.fn(() => closed.resolve()),
      [Symbol.asyncDispose]: vi.fn(async () => {}),
      interrupt: vi.fn().mockResolvedValue(undefined),
      getContextUsage: vi.fn().mockResolvedValue({ totalTokens: 0, rawMaxTokens: 200000 }),
      next: async () => {
        await closed.promise;
        return { done: true as const, value: undefined };
      },
      [Symbol.asyncIterator]: async function* () {},
    };
  }),
);

vi.mock("@anthropic-ai/claude-agent-sdk", async () => ({
  ...(await vi.importActual<typeof import("@anthropic-ai/claude-agent-sdk")>(
    "@anthropic-ai/claude-agent-sdk",
  )),
  query: mockQuery,
}));

// `logout` shells out to `claude auth logout`; make execFile succeed so the
// real logout body runs (and clears provider config) without a live CLI.
vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    execFile: vi.fn((_file: string, _args: string[], cb: (...a: unknown[]) => void) =>
      cb(null, { stdout: "", stderr: "" }),
    ),
  };
});

describe("providers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.runAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    // Each test probes its own fake Claude Code.
    forgetKnownModels();
  });

  async function createAgentMock(): Promise<[ClaudeAcpAgent, Mock]> {
    const connectionMock = {
      sessionUpdate: async (_: any) => {},
    } as AcpClient;
    const agent = new ClaudeAcpAgent(connectionMock);
    return [agent, mockQuery];
  }

  it("advertises the providers capability in initialize", async () => {
    const [agent] = await createAgentMock();
    const response = await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    expect(response.agentCapabilities?.providers).toEqual({});
  });

  it("lists one mutually exclusive provider slot with native routing", async () => {
    const [agent] = await createAgentMock();
    const response = await agent.unstable_listProviders({});
    expect(response.providers).toEqual([
      {
        providerId: "main",
        supported: ["anthropic", "bedrock", "vertex"],
        required: false,
        current: { apiType: "anthropic", baseUrl: "https://api.anthropic.com" },
      },
    ]);
  });

  it("reflects apiType/baseUrl after set, and never echoes headers", async () => {
    const [agent] = await createAgentMock();
    await agent.unstable_setProvider({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://gateway.example/v1",
      headers: { authorization: "Bearer secret" },
    });

    const response = await agent.unstable_listProviders({});
    expect(response.providers[0].current).toEqual({
      apiType: "anthropic",
      baseUrl: "https://gateway.example/v1",
    });
    // headers must not leak through list
    expect(JSON.stringify(response.providers)).not.toContain("secret");
  });

  it("rejects set for an unknown providerId", async () => {
    const [agent] = await createAgentMock();
    await expect(
      agent.unstable_setProvider({
        providerId: "openai",
        apiType: "anthropic",
        baseUrl: "https://gateway.example",
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it("rejects set for an unsupported apiType", async () => {
    const [agent] = await createAgentMock();
    await expect(
      agent.unstable_setProvider({
        providerId: "main",
        apiType: "openai",
        baseUrl: "https://gateway.example",
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it("rejects set for an empty or non-http baseUrl", async () => {
    const [agent] = await createAgentMock();
    await expect(
      agent.unstable_setProvider({ providerId: "main", apiType: "anthropic", baseUrl: "" }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      agent.unstable_setProvider({
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "ftp://nope.example",
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it("restores native routing after the last override is disabled", async () => {
    const [agent] = await createAgentMock();
    await agent.unstable_setProvider({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://gateway.example/v1",
    });
    expect((await agent.unstable_listProviders({})).providers[0].current).not.toBeNull();

    await expect(agent.unstable_disableProvider({ providerId: "main" })).resolves.toEqual({});

    expect((await agent.unstable_listProviders({})).providers[0].current).toEqual({
      apiType: "anthropic",
      baseUrl: "https://api.anthropic.com",
    });
  });

  it("replaces the active api type when the single slot is set again", async () => {
    const [agent] = await createAgentMock();
    await agent.unstable_setProvider({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://anthropic.example",
    });
    await agent.unstable_setProvider({
      providerId: "main",
      apiType: "bedrock",
      baseUrl: "https://bedrock.example",
    });

    const overridden = await agent.unstable_listProviders({});
    expect(overridden.providers[0].current).toEqual({
      apiType: "bedrock",
      baseUrl: "https://bedrock.example",
    });

    await agent.unstable_disableProvider({ providerId: "main" });
    expect((await agent.unstable_listProviders({})).providers[0].current).toEqual({
      apiType: "anthropic",
      baseUrl: "https://api.anthropic.com",
    });
  });

  it("treats disabling an unknown provider as an idempotent no-op", async () => {
    const [agent] = await createAgentMock();
    await expect(agent.unstable_disableProvider({ providerId: "openai" })).resolves.toEqual({});
  });

  it("routes anthropic provider config into session env", async () => {
    const [agent, mockQuery] = await createAgentMock();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    await agent.unstable_setProvider({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://gateway.example",
      headers: { "x-api-key": "test" },
    });

    await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

    expect(mockQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          env: expect.objectContaining({
            ANTHROPIC_AUTH_TOKEN: "acp-proxy",
            ANTHROPIC_BASE_URL: "https://gateway.example",
            ANTHROPIC_CUSTOM_HEADERS: "x-api-key: test",
          }),
        }),
      }),
    );
  });

  it("keeps native session creation unchanged when the providers API is unused", async () => {
    const [agent, mockQuery] = await createAgentMock();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });

    await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

    expect(mockQuery).toHaveBeenCalledOnce();
    expect(mockQuery.mock.calls[0][0].options.resume).toBeUndefined();
    expect(mockQuery.mock.results[0].value.applyFlagSettings).not.toHaveBeenCalled();
    expect(mockQuery.mock.results[0].value.close).not.toHaveBeenCalled();
  });

  it("applies the route to the running session before its first context read", async () => {
    const [agent, mockQuery] = await createAgentMock();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    await agent.unstable_setProvider({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://gateway.example",
      headers: { "x-api-key": "test" },
    });

    await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

    const query = mockQuery.mock.results[0].value;
    // The route of the `settings` option, without the client's settings.
    expect(query.applyFlagSettings.mock.calls[0]).toEqual([
      {
        apiKeyHelper: "",
        env: expect.objectContaining({
          ANTHROPIC_AUTH_TOKEN: "acp-proxy",
          ANTHROPIC_BASE_URL: "https://gateway.example",
          ANTHROPIC_CUSTOM_HEADERS: "x-api-key: test",
        }),
      },
    ]);
    expect(query.applyFlagSettings.mock.invocationCallOrder[0]).toBeLessThan(
      query.getContextUsage.mock.invocationCallOrder[0],
    );
  });

  it("starts no session when Claude Code refuses the route", async () => {
    const [agent, mockQuery] = await createAgentMock();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    await agent.unstable_setProvider({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://gateway.example",
    });
    // The text of Claude Code 2.1.328 for a refused `applyFlagSettings`.
    const refusal =
      "apply_flag_settings: nothing in this request was applied and earlier settings stay in force. Fix or remove these invalid settings and send it again: env";
    const query = mockQuery.getMockImplementation()!();
    query.applyFlagSettings.mockRejectedValue(new Error(refusal));
    mockQuery.mockReturnValueOnce(query);

    await expect(agent.newSession({ cwd: process.cwd(), mcpServers: [] })).rejects.toMatchObject({
      code: -32603,
      message: expect.stringContaining("Claude Code did not take its provider or gateway route"),
      data: { details: refusal },
    });

    expect(query.getContextUsage).not.toHaveBeenCalled();
    expect(query.close).toHaveBeenCalledOnce();
    expect(Object.keys(agent.sessions)).toEqual([]);
  });

  it("recreates loaded sessions with the new provider after the old query exits", async () => {
    const [agent, mockQuery] = await createAgentMock();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const first = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
    const originalQuery = mockQuery.mock.results[0].value;

    const disposing = Promise.withResolvers<void>();
    const exited = Promise.withResolvers<void>();
    originalQuery[Symbol.asyncDispose].mockImplementationOnce(() => {
      disposing.resolve();
      return exited.promise;
    });
    const changing = agent.unstable_setProvider({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://gateway.example",
    });
    try {
      await Promise.race([disposing.promise, changing]);
      expect(originalQuery.close).toHaveBeenCalledOnce();
      expect(mockQuery).toHaveBeenCalledOnce();
    } finally {
      exited.resolve();
      await changing;
    }

    expect(originalQuery[Symbol.asyncDispose]).toHaveBeenCalledOnce();
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(mockQuery.mock.calls[1][0]).toEqual(
      expect.objectContaining({
        options: expect.objectContaining({
          resume: first.sessionId,
          env: expect.objectContaining({ ANTHROPIC_BASE_URL: "https://gateway.example" }),
          settings: expect.objectContaining({
            apiKeyHelper: "",
            env: expect.objectContaining({
              ANTHROPIC_BASE_URL: "https://gateway.example",
              ANTHROPIC_AUTH_TOKEN: "acp-proxy",
              CLAUDE_CODE_OAUTH_TOKEN: "",
            }),
          }),
        }),
      }),
    );

    await agent.unstable_disableProvider({ providerId: "main" });

    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(mockQuery.mock.calls[2][0]).toEqual(
      expect.objectContaining({
        options: expect.objectContaining({ resume: first.sessionId }),
      }),
    );
    expect(mockQuery.mock.calls[2][0].options.env.ANTHROPIC_BASE_URL).toBe(
      process.env.ANTHROPIC_BASE_URL,
    );
  });

  it("does not start a replacement for a session closed while the old query exits", async () => {
    const [agent, mockQuery] = await createAgentMock();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const { sessionId } = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
    const disposing = Promise.withResolvers<void>();
    const exited = Promise.withResolvers<void>();
    mockQuery.mock.results[0].value[Symbol.asyncDispose].mockImplementationOnce(() => {
      disposing.resolve();
      return exited.promise;
    });

    const changing = agent.unstable_setProvider({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://gateway.example",
    });
    try {
      await Promise.race([disposing.promise, changing]);
      await agent.closeSession({ sessionId });
    } finally {
      exited.resolve();
      await changing;
    }
    expect(mockQuery).toHaveBeenCalledOnce();
  });

  it("switches every loaded session through proxy replacements and back to native routing", async () => {
    const [agent, mockQuery] = await createAgentMock();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const first = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
    const second = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

    await agent.unstable_setProvider({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://first-gateway.example",
    });
    await agent.unstable_setProvider({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://second-gateway.example",
    });
    await agent.unstable_disableProvider({ providerId: "main" });

    expect(mockQuery).toHaveBeenCalledTimes(8);
    const resumedCalls = mockQuery.mock.calls.slice(2);
    for (let update = 0; update < 3; update += 1) {
      expect(
        resumedCalls.slice(update * 2, update * 2 + 2).map(([request]) => request.options.resume),
      ).toEqual([first.sessionId, second.sessionId]);
    }
    expect(
      resumedCalls.slice(0, 2).map(([request]) => request.options.env.ANTHROPIC_BASE_URL),
    ).toEqual(["https://first-gateway.example", "https://first-gateway.example"]);
    expect(
      resumedCalls.slice(2, 4).map(([request]) => request.options.env.ANTHROPIC_BASE_URL),
    ).toEqual(["https://second-gateway.example", "https://second-gateway.example"]);
    expect(
      resumedCalls.slice(4).map(([request]) => request.options.env.ANTHROPIC_BASE_URL),
    ).toEqual([process.env.ANTHROPIC_BASE_URL, process.env.ANTHROPIC_BASE_URL]);
    for (const result of mockQuery.mock.results.slice(0, 6)) {
      expect(result.value.close).toHaveBeenCalledOnce();
    }
    for (const result of mockQuery.mock.results.slice(6)) {
      expect(result.value.close).not.toHaveBeenCalled();
    }
  });

  it("overrides user routing settings while preserving unrelated settings", async () => {
    const [agent, mockQuery] = await createAgentMock();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    await agent.unstable_setProvider({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://gateway.example",
    });

    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            settings: {
              apiKeyHelper: "unsafe-helper",
              env: {
                ANTHROPIC_BASE_URL: "https://user-gateway.example",
                ANTHROPIC_API_KEY: "user-secret",
                UNRELATED_SETTING: "preserved",
              },
              model: "claude-sonnet-4-6",
            },
          },
        },
      },
    });

    expect(mockQuery.mock.calls[0][0].options.settings).toEqual(
      expect.objectContaining({
        apiKeyHelper: "",
        model: "claude-sonnet-4-6",
        env: expect.objectContaining({
          ANTHROPIC_BASE_URL: "https://gateway.example",
          ANTHROPIC_API_KEY: "",
          ANTHROPIC_AUTH_TOKEN: "acp-proxy",
          UNRELATED_SETTING: "preserved",
        }),
      }),
    );
  });

  it("waits for an active turn before recreating its session", async () => {
    const [agent, mockQuery] = await createAgentMock();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const created = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
    const originalQuery = mockQuery.mock.results[0].value;
    let finishTurn!: () => void;
    const completion = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });
    (agent.sessions[created.sessionId] as any).turnQueue = [{ completion }];

    const update = agent.unstable_setProvider({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://gateway.example",
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(originalQuery.close).not.toHaveBeenCalled();
    finishTurn();
    await update;
    expect(originalQuery.close).toHaveBeenCalledOnce();
  });

  it("routes bedrock provider config into session env", async () => {
    const [agent, mockQuery] = await createAgentMock();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    await agent.unstable_setProvider({
      providerId: "main",
      apiType: "bedrock",
      baseUrl: "https://gateway.example",
      headers: { "custom-header": "test" },
    });

    await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

    expect(mockQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          env: expect.objectContaining({
            CLAUDE_CODE_USE_BEDROCK: "1",
            AWS_BEARER_TOKEN_BEDROCK: "acp-proxy",
            ANTHROPIC_BEDROCK_BASE_URL: "https://gateway.example",
            ANTHROPIC_CUSTOM_HEADERS: "custom-header: test",
          }),
        }),
      }),
    );
  });

  it("accepts vertex config via _meta and routes it into session env", async () => {
    const [agent, mockQuery] = await createAgentMock();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    await agent.unstable_setProvider({
      providerId: "main",
      apiType: "vertex",
      baseUrl: "https://vertex.example",
      headers: { "custom-header": "test" },
      _meta: { claudeCode: { vertex: { projectId: "my-project", region: "us-east5" } } },
    });

    // list surfaces apiType/baseUrl but not the _meta extras
    const listed = await agent.unstable_listProviders({});
    expect(listed.providers[0].current).toEqual({
      apiType: "vertex",
      baseUrl: "https://vertex.example",
    });

    await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

    expect(mockQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          env: expect.objectContaining({
            CLAUDE_CODE_USE_VERTEX: "1",
            ANTHROPIC_VERTEX_BASE_URL: "https://vertex.example",
            ANTHROPIC_VERTEX_PROJECT_ID: "my-project",
            CLOUD_ML_REGION: "us-east5",
            ANTHROPIC_CUSTOM_HEADERS: "custom-header: test",
          }),
        }),
      }),
    );
  });

  it("leaves the native Vertex base URL unset for the default endpoint", async () => {
    const [agent, mockQuery] = await createAgentMock();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    await agent.unstable_setProvider({
      providerId: "main",
      apiType: "vertex",
      baseUrl: "https://aiplatform.googleapis.com",
      _meta: { claudeCode: { vertex: { projectId: "my-project", region: "global" } } },
    });

    await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

    expect(mockQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          env: expect.objectContaining({
            CLAUDE_CODE_USE_VERTEX: "1",
            ANTHROPIC_VERTEX_BASE_URL: "",
            ANTHROPIC_VERTEX_PROJECT_ID: "my-project",
            CLOUD_ML_REGION: "global",
          }),
        }),
      }),
    );
  });

  it("rejects vertex set without _meta project/region", async () => {
    const [agent] = await createAgentMock();
    await expect(
      agent.unstable_setProvider({
        providerId: "main",
        apiType: "vertex",
        baseUrl: "https://vertex.example",
      }),
    ).rejects.toMatchObject({ code: -32602 });

    // partial _meta (missing region) is also rejected
    await expect(
      agent.unstable_setProvider({
        providerId: "main",
        apiType: "vertex",
        baseUrl: "https://vertex.example",
        _meta: { claudeCode: { vertex: { projectId: "my-project" } } } as any,
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it("providers/set takes precedence over gateway auth", async () => {
    const [agent, mockQuery] = await createAgentMock();
    await agent.initialize({
      protocolVersion: 1,
      clientCapabilities: { auth: { terminal: true, _meta: { gateway: true } } } as any,
    });

    // Gateway auth first...
    await agent.authenticate({
      methodId: "gateway",
      _meta: { gateway: { baseUrl: "https://gateway.example", headers: {} } },
    });
    // ...then providers/set wins.
    await agent.unstable_setProvider({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://provider.example",
    });

    await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

    expect(mockQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          env: expect.objectContaining({
            ANTHROPIC_BASE_URL: "https://provider.example",
          }),
        }),
      }),
    );
  });

  it("clears provider config on logout", async () => {
    const [agent] = await createAgentMock();
    // Avoids resolving the native CLI binary in claudeCliPath().
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "/bin/true");

    await agent.unstable_setProvider({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://provider.example",
    });
    expect((await agent.unstable_listProviders({})).providers[0].current).not.toBeNull();

    await agent.logout({});

    expect((await agent.unstable_listProviders({})).providers[0].current).toEqual({
      apiType: "anthropic",
      baseUrl: "https://api.anthropic.com",
    });
  });

  it("clears a providers/set that is still listing when logout arrives", async () => {
    const [agent] = await createAgentMock();
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "/bin/true");
    let releaseListing!: () => void;
    const held = new Promise<void>((resolve) => (releaseListing = resolve));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await held;
        return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-5" }] }));
      }),
    );

    const set = agent.unstable_setProvider({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://slow.example",
    });
    const logout = agent.logout({});
    releaseListing();
    await Promise.all([set, logout]);

    expect((await agent.unstable_listProviders({})).providers[0].current).toEqual({
      apiType: "anthropic",
      baseUrl: "https://api.anthropic.com",
    });
  });

  it("recreates live sessions without the cleared provider on logout", async () => {
    const [agent, mockQuery] = await createAgentMock();
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "/bin/true");
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    await agent.unstable_setProvider({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://provider.example",
    });
    const created = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
    const originalQuery = mockQuery.mock.results[0].value;

    await agent.logout({});

    expect(originalQuery.close).toHaveBeenCalledOnce();
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(mockQuery.mock.calls[1][0].options.resume).toBe(created.sessionId);
    expect(mockQuery.mock.calls[1][0].options.env.ANTHROPIC_BASE_URL).toBe(
      process.env.ANTHROPIC_BASE_URL,
    );
  });

  it("leaves live sessions alone on logout without a routing override", async () => {
    const [agent, mockQuery] = await createAgentMock();
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "/bin/true");
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
    const originalQuery = mockQuery.mock.results[0].value;

    await agent.logout({});

    expect(originalQuery.close).not.toHaveBeenCalled();
    expect(mockQuery).toHaveBeenCalledOnce();
  });

  describe("gateway model discovery", () => {
    const GATEWAY_MODELS = [
      { value: "default", resolvedModel: "claude-opus-5", displayName: "Default", description: "" },
      { value: "opus", resolvedModel: "claude-opus-5", displayName: "Opus", description: "" },
      { value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet", description: "" },
      { value: "haiku", resolvedModel: "claude-haiku-4-5", displayName: "Haiku", description: "" },
    ];

    /**
     * A Claude Code in the shape of the real CLI. A query started with
     * `options` lists the rows of `models`, and a row for each picker row of
     * its settings (`catalogRows`), at its start. It drops the rows outside
     * its allowlist: the `availableModels` of its settings, of its flag
     * settings, and `userAllowlist`, which stands for the user's
     * `settings.json` of a query that reads it. Its `setModel` refuses a
     * model outside that allowlist. Its stream stays open until it closes.
     * The result records the models of every `setModel`.
     */
    function mockQueryWithModels(
      mockQuery: Mock,
      models: unknown[] = GATEWAY_MODELS,
      userAllowlist?: string[],
    ): Mock {
      const setModel = vi.fn();
      mockQuery.mockImplementation(({ options }: { options: Options }) => {
        const closed = Promise.withResolvers<void>();
        let flagAllowlist: string[] | undefined;
        const readsUser = options.settingSources?.includes("user") ?? true;
        const allowlist = () => {
          const lists = [
            readsUser ? userAllowlist : undefined,
            (options.settings as Settings | undefined)?.availableModels,
            flagAllowlist,
          ].filter((list) => list !== undefined);
          return lists.length > 0 ? new Set(lists.flat()) : undefined;
        };
        const allowed = (row: ModelInfo, ids = allowlist()) =>
          !ids || row.value === "default" || ids.has(row.value) || ids.has(row.resolvedModel ?? "");
        const rows = catalogRows(options, models as ModelInfo[]).filter((row) => allowed(row));
        return {
          initializationResult: vi.fn().mockResolvedValue({ models: rows }),
          setModel: vi.fn(async (model: string) => {
            setModel(model);
            const ids = allowlist();
            if (
              ids &&
              !ids.has(model) &&
              !rows.some((row) => row.value === model && allowed(row, ids))
            ) {
              throw new Error(`Model ${model} is not in availableModels`);
            }
          }),
          setPermissionMode: vi.fn(),
          applyFlagSettings: vi.fn(async (settings: Settings) => {
            if (settings.availableModels) flagAllowlist = settings.availableModels;
          }),
          supportedCommands: vi.fn().mockResolvedValue([]),
          close: vi.fn(() => closed.resolve()),
          interrupt: vi.fn().mockResolvedValue(undefined),
          getContextUsage: vi.fn().mockResolvedValue({ totalTokens: 0, rawMaxTokens: 200000 }),
          next: async () => {
            await closed.promise;
            return { done: true as const, value: undefined };
          },
          [Symbol.asyncIterator]: async function* () {},
        };
      });
      return setModel;
    }

    function stubListing(ids: string[]): Mock {
      const fetchMock = vi.fn(
        async () => new Response(JSON.stringify({ data: ids.map((id) => ({ id })) })),
      );
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    function modelOptionValues(response: { configOptions?: any[] | null }): string[] {
      const option = response.configOptions?.find((o: any) => o.id === "model");
      return option.options.map((o: any) => o.value);
    }

    it("offers only the models the gateway lists and switches off a dropped default", async () => {
      const [agent, mockQuery] = await createAgentMock();
      const setModel = mockQueryWithModels(mockQuery);
      const fetchMock = stubListing(["claude-sonnet-5-20260101", "claude-haiku-4-5"]);
      await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
      await agent.unstable_setProvider({
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gateway.example",
        headers: { authorization: "Bearer real" },
      });

      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(fetchMock).toHaveBeenCalledOnce();
      expect(modelOptionValues(response)).toEqual(["sonnet", "haiku"]);
      expect(response.configOptions?.find((o: any) => o.id === "model")?.currentValue).toBe(
        "sonnet",
      );
      expect(setModel).toHaveBeenCalledWith("sonnet");
    });

    it("fails providers/set and keeps the current provider when the listing fails", async () => {
      const [agent, mockQuery] = await createAgentMock();
      mockQueryWithModels(mockQuery);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("unavailable", { status: 503 })),
      );
      await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });

      await expect(
        agent.unstable_setProvider({
          providerId: "main",
          apiType: "anthropic",
          baseUrl: "https://gateway.example",
        }),
      ).rejects.toMatchObject({
        code: -32603,
        message: expect.stringContaining("Model listing GET /v1/models returned 503: unavailable"),
      });

      expect((await agent.unstable_listProviders({})).providers[0].current).toEqual({
        apiType: "anthropic",
        baseUrl: "https://api.anthropic.com",
      });
      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(modelOptionValues(response)).toEqual(["default", "opus", "sonnet", "haiku"]);
      expect(mockQuery.mock.calls.at(-1)![0].options.env).not.toHaveProperty(
        "ANTHROPIC_BASE_URL",
        "https://gateway.example",
      );
    });

    it("lists nothing without providers/set or for a vertex provider", async () => {
      const [agent, mockQuery] = await createAgentMock();
      mockQueryWithModels(mockQuery);
      const fetchMock = stubListing(["claude-sonnet-5"]);
      await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });

      const native = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      await agent.unstable_setProvider({
        providerId: "main",
        apiType: "vertex",
        baseUrl: "https://vertex.example",
        _meta: { claudeCode: { vertex: { projectId: "p", region: "europe-west1" } } },
      });
      const vertex = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(modelOptionValues(native)).toEqual(["default", "opus", "sonnet", "haiku"]);
      expect(modelOptionValues(vertex)).toEqual(["default", "opus", "sonnet", "haiku"]);
    });

    it("narrows a bedrock gateway to the region prefix of its first listed model", async () => {
      const [agent, mockQuery] = await createAgentMock();
      mockQueryWithModels(mockQuery, [
        {
          value: "default",
          resolvedModel: "eu.anthropic.claude-opus-5",
          displayName: "Default",
          description: "",
        },
        {
          value: "sonnet",
          resolvedModel: "eu.anthropic.claude-sonnet-5",
          displayName: "Sonnet",
          description: "",
        },
        {
          value: "haiku",
          resolvedModel: "eu.anthropic.claude-haiku-4-5-20251001-v1:0",
          displayName: "Haiku",
          description: "",
        },
        {
          value: "us.anthropic.claude-sonnet-5",
          displayName: "Sonnet (US)",
          description: "",
        },
      ]);
      const fetchMock = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              modelSummaries: [
                { modelId: "eu.anthropic.claude-sonnet-5" },
                { modelId: "us.anthropic.claude-opus-5" },
                { modelId: "us.anthropic.claude-sonnet-5" },
                { modelId: "eu.anthropic.claude-haiku-4-5-20251001-v1:0" },
                { modelId: "eu.meta.llama3-3-70b-instruct-v1:0" },
              ],
            }),
          ),
      );
      vi.stubGlobal("fetch", fetchMock);
      await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
      await agent.unstable_setProvider({
        providerId: "main",
        apiType: "bedrock",
        baseUrl: "https://bedrock.example/llm/bedrock",
        headers: { authorization: "Bearer real" },
      });

      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, { headers: Headers }];
      expect(url.toString()).toBe("https://bedrock.example/llm/bedrock/foundation-models");
      expect(init.headers.get("authorization")).toBe("Bearer real");
      // us.* ids are dropped: opus is listed only under us, and the us
      // sonnet row would call another region.
      expect(modelOptionValues(response)).toEqual(["sonnet", "haiku"]);
      expect(mockQuery).toHaveBeenLastCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({
            env: expect.objectContaining({
              CLAUDE_CODE_USE_BEDROCK: "1",
              ANTHROPIC_BEDROCK_REGION_PREFIX: "eu",
            }),
          }),
        }),
      );
    });

    it("fails providers/set for a bedrock gateway whose listing fails", async () => {
      const [agent] = await createAgentMock();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new TypeError("fetch failed");
        }),
      );
      await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });

      await expect(
        agent.unstable_setProvider({
          providerId: "main",
          apiType: "bedrock",
          baseUrl: "https://bedrock.example",
        }),
      ).rejects.toMatchObject({
        message: expect.stringContaining(
          "Model listing GET /foundation-models failed: fetch failed",
        ),
      });
      expect((await agent.unstable_listProviders({})).providers[0].current?.apiType).toBe(
        "anthropic",
      );
    });

    it("rejects incompatible provider models", async () => {
      const [agent, mockQuery] = await createAgentMock();
      const setModel = mockQueryWithModels(mockQuery);
      stubListing(["gpt-5"]);
      await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
      await agent.unstable_setProvider({
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gateway.example",
      });

      await expect(agent.newSession({ cwd: process.cwd(), mcpServers: [] })).rejects.toMatchObject({
        code: -32012,
        message: expect.stringContaining(
          "The selected provider offers no compatible Claude models.",
        ),
        data: { providerId: "main" },
      });

      expect(Object.keys(agent.sessions)).toEqual([]);
      const rejectedQuery = mockQuery.mock.results.at(-1)!.value;
      expect(rejectedQuery.close).toHaveBeenCalledOnce();
      expect(setModel).not.toHaveBeenCalled();
    });

    it("sets a gateway that has no listing and narrows nothing", async () => {
      const [agent, mockQuery] = await createAgentMock();
      mockQueryWithModels(mockQuery);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("not found", { status: 404 })),
      );
      await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });

      await expect(
        agent.unstable_setProvider({
          providerId: "main",
          apiType: "bedrock",
          baseUrl: "https://bedrock.example",
        }),
      ).resolves.toEqual({});

      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(modelOptionValues(response)).toEqual(["default", "opus", "sonnet", "haiku"]);
      expect(mockQuery.mock.calls.at(-1)![0].options.env).not.toHaveProperty(
        "ANTHROPIC_BEDROCK_REGION_PREFIX",
      );
    });

    it("applies providers/set and providers/disable in the order they arrive while a listing runs", async () => {
      const [agent] = await createAgentMock();
      let releaseListing!: () => void;
      const held = new Promise<void>((resolve) => (releaseListing = resolve));
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          await held;
          return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-5" }] }));
        }),
      );
      await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });

      const set = agent.unstable_setProvider({
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://slow.example",
      });
      const disable = agent.unstable_disableProvider({ providerId: "main" });
      releaseListing();
      await Promise.all([set, disable]);

      expect((await agent.unstable_listProviders({})).providers[0].current).toEqual({
        apiType: "anthropic",
        baseUrl: "https://api.anthropic.com",
      });
    });

    it("keeps the later providers/set when an earlier one lists slower", async () => {
      const [agent] = await createAgentMock();
      let releaseSlow!: () => void;
      const slow = new Promise<void>((resolve) => (releaseSlow = resolve));
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: URL) => {
          if (url.hostname === "slow.example") await slow;
          return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-5" }] }));
        }),
      );
      await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });

      const first = agent.unstable_setProvider({
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://slow.example",
      });
      const second = agent.unstable_setProvider({
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://fast.example",
      });
      releaseSlow();
      await Promise.all([first, second]);

      expect((await agent.unstable_listProviders({})).providers[0].current?.baseUrl).toBe(
        "https://fast.example",
      );
    });

    it("offers the models of the model list in the listed order, and lists them again for a new model list revision", async () => {
      // A user settings file with an allowlist would add the listed ids to it, so the test reads an empty config dir.
      vi.stubEnv("CLAUDE_CONFIG_DIR", fs.mkdtempSync(path.join(os.tmpdir(), "claude-config-")));
      const [agent, mockQuery] = await createAgentMock();
      // The built-in rows of Claude Code: the picker of the model list keeps them.
      const setModel = mockQueryWithModels(mockQuery, [
        {
          value: "default",
          resolvedModel: "claude-opus-5",
          displayName: "Default",
          description: "",
        },
        { value: "claude-sonnet-5", displayName: "Sonnet", description: "" },
        { value: "claude-opus-5", displayName: "Opus", description: "" },
      ]);
      const fetchMock = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              data: [
                { id: "claude-sonnet-5", x_air: { v: 1, key: "sonnet" } },
                {
                  id: "my-opus",
                  display_name: "My Opus",
                  x_air: { v: 1, key: "opus", behavesAs: "claude-opus-5" },
                },
                { id: "gpt-6", x_air: { v: 1, key: "gpt" } },
              ],
              has_more: false,
              x_air: { v: 1 },
            }),
          ),
      );
      vi.stubGlobal("fetch", fetchMock);
      const setModelList = (revision: number) =>
        agent.unstable_setProvider({
          providerId: "main",
          apiType: "anthropic",
          baseUrl: "https://gateway.example",
          _meta: { jetbrains: { air: { modelList: { revision } } } },
        });
      await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
      await setModelList(1);

      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(modelOptionValues(response)).toEqual(["claude-sonnet-5", "my-opus", "gpt-6"]);
      expect(setModel).toHaveBeenCalledWith("claude-sonnet-5");
      // The built-in rows stay: no allowlist, and no replaceBuiltInOptions.
      const settings = mockQuery.mock.calls.at(-1)![0].options.settings;
      expect(settings).not.toHaveProperty("availableModels");
      expect(settings.modelPicker).toEqual({
        options: [
          { model: "claude-sonnet-5" },
          { model: "my-opus", label: "My Opus", behavesAs: "claude-opus-5" },
          { model: "gpt-6" },
        ],
      });
      await setModelList(1);
      expect(fetchMock).toHaveBeenCalledOnce();
      await setModelList(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("offers no model for a model list without a valid entry, also with onlyCompatible", async () => {
      vi.stubEnv("CLAUDE_CONFIG_DIR", fs.mkdtempSync(path.join(os.tmpdir(), "claude-config-")));
      const [agent, mockQuery] = await createAgentMock();
      const setModel = mockQueryWithModels(mockQuery, [
        {
          value: "default",
          resolvedModel: "claude-opus-5",
          displayName: "Default",
          description: "",
        },
        { value: "claude-sonnet-5", displayName: "Sonnet", description: "" },
      ]);
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                // The gateway lists a model that Claude Code knows, but not in the model list.
                data: [{ id: "claude-sonnet-5" }, { id: "gpt-6", x_air: { v: 2, key: "gpt" } }],
                has_more: false,
                x_air: { v: 1, onlyCompatible: true },
              }),
            ),
        ),
      );
      await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
      await agent.unstable_setProvider({
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gateway.example",
        _meta: { jetbrains: { air: { modelList: { revision: 1 } } } },
      });

      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(response.configOptions?.find((o: any) => o.id === "model")).toBeUndefined();
      expect(setModel).not.toHaveBeenCalled();
      expect(mockQuery.mock.calls.at(-1)![0].options.settings).not.toHaveProperty("modelPicker");
    });

    describe("a new model list of the same route", () => {
      const BUILT_IN_MODELS = [
        {
          value: "default",
          resolvedModel: "claude-opus-5",
          displayName: "Default",
          description: "",
        },
        { value: "claude-sonnet-5", displayName: "Sonnet", description: "" },
        { value: "claude-opus-5", displayName: "Opus", description: "" },
      ];

      /** The listing gives the `n`th list at its `n`th call, then the last one. */
      function stubModelLists(...lists: string[][]): Mock {
        const fetchMock = vi.fn(async () => {
          const ids = lists.length > 1 ? lists.shift()! : lists[0];
          return new Response(
            JSON.stringify({
              data: ids.map((id) => ({ id, x_air: { v: 1, key: id } })),
              has_more: false,
              x_air: { v: 1 },
            }),
          );
        });
        vi.stubGlobal("fetch", fetchMock);
        return fetchMock;
      }

      async function createAgentWithUpdates(): Promise<[ClaudeAcpAgent, Mock]> {
        const sessionUpdate = vi.fn(async (_: any) => {});
        return [new ClaudeAcpAgent({ sessionUpdate } as unknown as AcpClient), sessionUpdate];
      }

      const setModelList = (
        agent: ClaudeAcpAgent,
        revision: number,
        baseUrl = "https://gateway.example",
      ) =>
        agent.unstable_setProvider({
          providerId: "main",
          apiType: "anthropic",
          baseUrl,
          _meta: { jetbrains: { air: { modelList: { revision } } } },
        });

      function lastModelOption(sessionUpdate: Mock, sessionId: string): any {
        const update = sessionUpdate.mock.calls
          .map(([notification]) => notification)
          .filter(
            (notification) =>
              notification.sessionId === sessionId &&
              notification.update.sessionUpdate === "config_option_update",
          )
          .at(-1);
        return update?.update.configOptions.find((option: any) => option.id === "model");
      }

      beforeEach(() => {
        // An allowlist in the user settings of the machine would change the settings.
        vi.stubEnv("CLAUDE_CONFIG_DIR", fs.mkdtempSync(path.join(os.tmpdir(), "claude-config-")));
      });

      /** The queries of the sessions, without those of the probes of the known models. */
      function sessionQueries(): { options: any; query: any }[] {
        return (mockQuery as Mock).mock.calls.flatMap(([params], index) =>
          params.options.settingSources?.length === 0
            ? []
            : [{ options: params.options, query: (mockQuery as Mock).mock.results[index].value }],
        );
      }

      describe("with an allowlist in the user settings", () => {
        // The built-in rows. Claude Code gives a listed id a row of its own
        // when a picker row names it: the legacy model has no built-in row.
        const ROWS = [
          {
            value: "default",
            resolvedModel: "claude-opus-5",
            displayName: "Default",
            description: "",
          },
          { value: "opus", resolvedModel: "claude-opus-5", displayName: "Opus", description: "" },
          {
            value: "sonnet",
            resolvedModel: "claude-sonnet-5",
            displayName: "Sonnet",
            description: "",
          },
        ];
        /** The allowlist of the user's `settings.json` below. */
        const USER_ALLOWLIST = ["claude-opus-5"];

        beforeEach(() => {
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-config-"));
          fs.writeFileSync(
            path.join(dir, "settings.json"),
            JSON.stringify({ availableModels: USER_ALLOWLIST }),
          );
          vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
        });

        /** Like `stubModelLists`, with `onlyCompatible` in the body. */
        function stubCompatibleLists(...lists: string[][]): void {
          vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
              const ids = lists.length > 1 ? lists.shift()! : lists[0];
              return new Response(
                JSON.stringify({
                  data: ids.map((id) => ({ id, x_air: { v: 1, key: id } })),
                  has_more: false,
                  x_air: { v: 1, onlyCompatible: true },
                }),
              );
            }),
          );
        }

        it("a new session offers a listed model outside the allowlist, after the allowed models", async () => {
          const [agent] = await createAgentWithUpdates();
          mockQueryWithModels(mockQuery, ROWS, USER_ALLOWLIST);
          // Sonnet is a built-in model outside the allowlist: only the allowlist
          // of the settings that the query got keeps its row.
          stubCompatibleLists(["claude-opus-4-6[1m]", "claude-sonnet-5", "claude-opus-5"]);
          await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
          await setModelList(agent, 1);

          const session = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

          // In the picker order of Claude Code, as without an allowlist.
          expect(modelOptionValues(session)).toEqual([
            "claude-opus-5",
            "claude-sonnet-5",
            "claude-opus-4-6[1m]",
          ]);
        });

        it("a running session offers a listed model outside the allowlist after a new model list", async () => {
          const [agent, sessionUpdate] = await createAgentWithUpdates();
          mockQueryWithModels(mockQuery, ROWS, USER_ALLOWLIST);
          stubCompatibleLists(
            ["claude-sonnet-5", "claude-opus-5"],
            ["claude-opus-4-6[1m]", "claude-sonnet-5", "claude-opus-5"],
          );
          await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
          await setModelList(agent, 1);
          const session = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
          expect(modelOptionValues(session)).toEqual(["claude-opus-5", "claude-sonnet-5"]);

          await setModelList(agent, 2);

          // As a new session offers them.
          const option = lastModelOption(sessionUpdate, session.sessionId);
          expect(option.options.map((entry: any) => entry.value)).toEqual([
            "claude-opus-5",
            "claude-sonnet-5",
            "claude-opus-4-6[1m]",
          ]);
        });
      });

      it("restarts no session, applies the new picker, and switches a session whose model left the list", async () => {
        const [agent, sessionUpdate] = await createAgentWithUpdates();
        const setModel = mockQueryWithModels(mockQuery, BUILT_IN_MODELS);
        stubModelLists(["claude-sonnet-5", "claude-opus-5"], ["claude-opus-5", "gpt-6"]);
        await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
        await setModelList(agent, 1);
        const session = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
        expect(modelOptionValues(session)).toEqual(["claude-sonnet-5", "claude-opus-5"]);
        const [{ query }] = sessionQueries();

        await setModelList(agent, 2);

        expect(sessionQueries()).toHaveLength(1);
        expect(query.close).not.toHaveBeenCalled();
        expect(query.applyFlagSettings).toHaveBeenCalledWith({
          modelPicker: { options: [{ model: "claude-opus-5" }, { model: "gpt-6" }] },
        });
        expect(setModel).toHaveBeenLastCalledWith("claude-opus-5");
        const option = lastModelOption(sessionUpdate, session.sessionId);
        expect(option.currentValue).toBe("claude-opus-5");
        expect(option.options.map((entry: any) => entry.value)).toEqual(["claude-opus-5", "gpt-6"]);
      });

      it("clears the picker of the previous model list for a listing without x_air", async () => {
        const [agent, sessionUpdate] = await createAgentWithUpdates();
        mockQueryWithModels(mockQuery, BUILT_IN_MODELS);
        const bodies = [
          {
            data: [{ id: "claude-sonnet-5", x_air: { v: 1, key: "sonnet" } }],
            x_air: { v: 1 },
          },
          { data: [{ id: "claude-opus-5" }] },
        ];
        vi.stubGlobal(
          "fetch",
          vi.fn(
            async () =>
              new Response(JSON.stringify(bodies.length > 1 ? bodies.shift() : bodies[0])),
          ),
        );
        await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
        await setModelList(agent, 1);
        const session = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
        const [{ query }] = sessionQueries();

        await setModelList(agent, 2);

        expect(sessionQueries()).toHaveLength(1);
        expect(query.applyFlagSettings).toHaveBeenLastCalledWith({ modelPicker: null });
        const option = lastModelOption(sessionUpdate, session.sessionId);
        // The listing narrows the models, and the Default row resolves to a listed model.
        expect(option.currentValue).toBe("default");
        expect(option.options.map((entry: any) => entry.value)).toEqual([
          "default",
          "claude-opus-5",
        ]);
      });

      it.each([
        { pin: undefined, value: "fable" },
        { pin: "claude-fable-5-2", value: "claude-fable-5-2" },
      ])("keeps the $value row of a resumed session with the pin $pin", async ({ pin, value }) => {
        const [agent, sessionUpdate] = await createAgentWithUpdates();
        // On resume, the CLI lists the transcript's Fable row under its id, with no `fable` row.
        const setModel = mockQueryWithModels(mockQuery, [
          BUILT_IN_MODELS[0],
          {
            value: "claude-fable-5-2",
            resolvedModel: "claude-fable-5-2",
            displayName: "Fable 5.2",
            description: "",
          },
        ]);
        vi.stubGlobal(
          "fetch",
          vi.fn(
            async () =>
              new Response(
                JSON.stringify({ data: [{ id: "claude-fable-5-2" }, { id: "claude-opus-5" }] }),
              ),
          ),
        );
        await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
        await setModelList(agent, 1);
        const session = await (agent as any).createSession(
          {
            cwd: process.cwd(),
            mcpServers: [],
            _meta: { claudeCode: { options: { model: pin } } },
          },
          { resume: "0d9c0a5e-6d0b-4d53-9a55-6f4f7a3c1e11", resumedModelHint: "claude-fable-5-2" },
        );
        expect(agent.sessions[session.sessionId]!.models.currentModelId).toBe(value);
        setModel.mockClear();

        await setModelList(agent, 2);

        expect(setModel).not.toHaveBeenCalled();
        const option = lastModelOption(sessionUpdate, session.sessionId);
        expect(option.currentValue).toBe(value);
        expect(option.options.map((entry: any) => entry.value)).toEqual(["default", value]);
      });

      it("seeds the context window of the model that the session switched to", async () => {
        const [agent] = await createAgentWithUpdates();
        mockQueryWithModels(mockQuery, BUILT_IN_MODELS);
        stubModelLists(["claude-sonnet-5", "claude-opus-5"], ["claude-opus-5"]);
        await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
        await setModelList(agent, 1);
        const session = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
        // A window that no model has: the switch replaces it.
        agent.sessions[session.sessionId].contextWindowSize = 1;

        await setModelList(agent, 2);

        expect(agent.sessions[session.sessionId].models.currentModelId).toBe("claude-opus-5");
        expect(agent.sessions[session.sessionId].contextWindowSize).not.toBe(1);
      });

      it("refreshes a session in a cycle that Claude Code started on its own after the cycle, and holds only its prompts", async () => {
        const [agent, sessionUpdate] = await createAgentWithUpdates();
        mockQueryWithModels(mockQuery, BUILT_IN_MODELS);
        stubModelLists(["claude-sonnet-5"], ["claude-sonnet-5", "claude-opus-5"]);
        await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
        await setModelList(agent, 1);
        const session = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
        const idle = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
        const [{ query }] = sessionQueries();
        // A background task ended, and Claude Code streams its follow-up.
        (agent as any).startForeground(session.sessionId, "autonomous-cycle");
        const pickerUpdates = () =>
          query.applyFlagSettings.mock.calls.filter(
            ([settings]: [object]) => "modelPicker" in settings,
          );
        const listed = (sessionId: string) =>
          lastModelOption(sessionUpdate, sessionId)?.options.map((entry: any) => entry.value);
        const turns = () => agent.sessions[session.sessionId]!.turnQueue ?? [];

        // providers/set answers during the cycle, and the other sessions go on.
        await setModelList(agent, 2);
        expect(listed(idle.sessionId)).toEqual(["claude-sonnet-5", "claude-opus-5"]);
        await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
        expect(pickerUpdates()).toHaveLength(0);
        expect(listed(session.sessionId)).toBeUndefined();

        // The turn never ends: the query of the double answers nothing.
        void agent
          .prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hi" }] })
          .catch(() => {});
        // Time for the prompt to start its turn; nothing signals that it waits.
        await vi.advanceTimersByTimeAsync(50);
        expect(turns()).toHaveLength(0);

        (agent as any).endAutonomousCycle(session.sessionId);
        await vi.waitFor(() => expect(turns()).toHaveLength(1));

        expect(pickerUpdates()).toHaveLength(1);
        expect(listed(session.sessionId)).toEqual(["claude-sonnet-5", "claude-opus-5"]);
      });

      it("restarts only the session whose query refuses the new model list", async () => {
        const [agent] = await createAgentWithUpdates();
        mockQueryWithModels(mockQuery, BUILT_IN_MODELS);
        stubModelLists(["claude-sonnet-5"], ["claude-sonnet-5", "claude-opus-5"]);
        await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
        await setModelList(agent, 1);
        const first = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
        const second = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
        const [firstQuery, secondQuery] = sessionQueries().map(({ query }) => query);
        secondQuery.applyFlagSettings.mockImplementation(async (settings: object) => {
          if ("modelPicker" in settings) throw new Error("refused");
        });

        await setModelList(agent, 2);

        // providers/set answers once the restart ran.
        expect(sessionQueries()).toHaveLength(3);
        expect(secondQuery.close).toHaveBeenCalled();
        const [, , restarted] = sessionQueries();
        expect(restarted.options.resume).toBe(second.sessionId);
        expect(restarted.options.settings.modelPicker).toEqual({
          options: [{ model: "claude-sonnet-5" }, { model: "claude-opus-5" }],
        });
        expect(firstQuery.applyFlagSettings).toHaveBeenCalledWith({
          modelPicker: { options: [{ model: "claude-sonnet-5" }, { model: "claude-opus-5" }] },
        });
        expect(agent.sessions[first.sessionId]?.query).toBe(firstQuery);
      });

      it("restarts a session whose options cannot follow the model switch", async () => {
        const [agent] = await createAgentWithUpdates();
        mockQueryWithModels(mockQuery, BUILT_IN_MODELS);
        stubModelLists(["claude-sonnet-5"], ["claude-opus-5"]);
        await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
        await setModelList(agent, 1);
        const session = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
        vi.spyOn((agent as any).sessionModes, "reconcileForModel").mockRejectedValueOnce(
          new Error("setPermissionMode failed"),
        );

        await setModelList(agent, 2);

        const [{ query }, restarted] = sessionQueries();
        expect(query.close).toHaveBeenCalled();
        expect(restarted.options.resume).toBe(session.sessionId);
      });

      it("sends no options for a session that was closed during the model switch", async () => {
        const [agent, sessionUpdate] = await createAgentWithUpdates();
        mockQueryWithModels(mockQuery, BUILT_IN_MODELS);
        stubModelLists(["claude-sonnet-5"], ["claude-opus-5"]);
        await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
        await setModelList(agent, 1);
        const session = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
        const reconcile = vi.spyOn((agent as any).sessionModes, "reconcileForModel");
        reconcile.mockImplementationOnce(async () => {
          await agent.closeSession({ sessionId: session.sessionId });
          return false;
        });

        await setModelList(agent, 2);

        expect(reconcile).toHaveBeenCalled();
        expect(lastModelOption(sessionUpdate, session.sessionId)).toBeUndefined();
        expect(sessionQueries()).toHaveLength(1);
      });

      it("takes the new model list only after the active turn of a session ends", async () => {
        const [agent, sessionUpdate] = await createAgentWithUpdates();
        mockQueryWithModels(mockQuery, BUILT_IN_MODELS);
        // The stream of a session stays open: its end would drop the turn.
        const queryOf = (mockQuery as Mock).getMockImplementation()!;
        (mockQuery as Mock).mockImplementation((params: any) =>
          params.options.settingSources?.length === 0
            ? queryOf(params)
            : { ...queryOf(params), next: () => new Promise(() => {}) },
        );
        const fetchMock = stubModelLists(["claude-sonnet-5"], ["claude-sonnet-5", "claude-opus-5"]);
        await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
        await setModelList(agent, 1);
        const session = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
        const [{ query }] = sessionQueries();
        let endTurn!: () => void;
        const completion = new Promise<void>((resolve) => (endTurn = resolve));
        agent.sessions[session.sessionId]!.turnQueue = [{ completion, settled: false } as any];
        const pickerSettings = expect.objectContaining({ modelPicker: expect.anything() });

        const set = setModelList(agent, 2);
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
        await vi.advanceTimersByTimeAsync(20);

        expect(query.applyFlagSettings).not.toHaveBeenCalledWith(pickerSettings);
        expect(lastModelOption(sessionUpdate, session.sessionId)).toBeUndefined();
        endTurn();
        agent.sessions[session.sessionId]!.turnQueue = [];
        await set;
        expect(query.applyFlagSettings).toHaveBeenCalledWith(pickerSettings);
        expect(
          lastModelOption(sessionUpdate, session.sessionId).options.map(
            (entry: any) => entry.value,
          ),
        ).toEqual(["claude-sonnet-5", "claude-opus-5"]);
      });

      it("restarts the sessions for a new base URL", async () => {
        const [agent] = await createAgentWithUpdates();
        mockQueryWithModels(mockQuery, BUILT_IN_MODELS);
        stubModelLists(["claude-sonnet-5"]);
        await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
        await setModelList(agent, 1);
        const session = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
        const [{ query }] = sessionQueries();

        await setModelList(agent, 1, "https://other-gateway.example");

        expect(query.close).toHaveBeenCalledOnce();
        expect(sessionQueries()).toHaveLength(2);
        expect(sessionQueries()[1].options).toMatchObject({
          resume: session.sessionId,
          env: expect.objectContaining({ ANTHROPIC_BASE_URL: "https://other-gateway.example" }),
        });
        expect(query.applyFlagSettings).not.toHaveBeenCalledWith(
          expect.objectContaining({ modelPicker: expect.anything() }),
        );
      });
    });

    it("drops the listing on providers/disable and reuses it when the same gateway is set again", async () => {
      const [agent, mockQuery] = await createAgentMock();
      mockQueryWithModels(mockQuery);
      const fetchMock = stubListing(["claude-sonnet-5"]);
      await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
      const provider = {
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gateway.example",
        headers: { authorization: "Bearer real" },
      } as const;

      await agent.unstable_setProvider(provider);
      await agent.unstable_setProvider({ ...provider, headers: { ...provider.headers } });
      expect(fetchMock).toHaveBeenCalledOnce();

      await agent.unstable_disableProvider({ providerId: "main" });
      const native = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(modelOptionValues(native)).toEqual(["default", "opus", "sonnet", "haiku"]);

      await agent.unstable_setProvider(provider);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });
});

describe("loggableBaseUrl", () => {
  it.each([
    ["https://user:secret@gateway.example.com/v1?key=abc", "https://gateway.example.com"],
    ["https://gateway.example.com:8443/proxy/sk-123", "https://gateway.example.com:8443"],
    ["not a url", "invalid"],
    [undefined, "native"],
  ])("logs %s as %s", (baseUrl, logged) => {
    expect(loggableBaseUrl(baseUrl)).toBe(logged);
  });
});
