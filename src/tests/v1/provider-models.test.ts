import { afterEach, describe, expect, it, vi } from "vitest";
import { client as acpClient } from "@agentclientprotocol/sdk/unstable";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeAcpAgent, v1AgentApp } from "../../v1/acp-agent.js";
import { catalogRows, makeMockQuery } from "../helpers.js";

const sdk = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", async () => ({
  ...(await vi.importActual<typeof import("@anthropic-ai/claude-agent-sdk")>(
    "@anthropic-ai/claude-agent-sdk",
  )),
  ...sdk,
}));

/** A Claude Code that answers the rows of `catalogRows`. */
function catalogQuery({ options }: { options: Options }) {
  return makeMockQuery({ initializationResult: async () => ({ models: catalogRows(options) }) });
}

describe("_providers/models over ACP v1", () => {
  let created: ClaudeAcpAgent | undefined;

  afterEach(async () => {
    await created?.dispose();
    created = undefined;
    sdk.query.mockReset();
  });

  async function withConnection<T>(
    run: (request: (params: unknown) => Promise<unknown>) => Promise<T>,
  ): Promise<T> {
    const connection = acpClient({ name: "provider-models-test" }).connect(
      v1AgentApp({ log() {}, error() {} }, (made) => (created = made)),
    );
    try {
      await connection.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { _meta: { jetbrains: { air: { version: 1, capabilities: [] } } } },
      });
      return await run((params) => connection.agent.request("_providers/models", params));
    } finally {
      connection.close();
    }
  }

  it("answers the known models and the known candidates without a session", async () => {
    sdk.query.mockImplementation(catalogQuery);

    const answer = await withConnection((request) =>
      request({
        candidateModels: ["anthropic/claude-opus-5.5", "anthropic/claude-opus-4.8", "gpt-6"],
        baseUrl: "ignored",
      }),
    );

    expect(answer).toEqual({
      knownModels: [
        { id: "claude-opus-5-5", name: "Opus 5.5" },
        { id: "claude-fable-5-2", name: "Fable 5.2" },
        { id: "claude-sonnet-5-5", name: "Sonnet 5.5" },
        { id: "claude-haiku-5-5", name: "Haiku 5.5" },
        // No built-in model has the name of Opus 4.8, so the candidate is a known model itself.
        { id: "anthropic/claude-opus-4.8", name: "Opus 4.8" },
      ],
      knownCandidates: [
        { id: "anthropic/claude-opus-5.5", knownId: "claude-opus-5-5" },
        { id: "anthropic/claude-opus-4.8", knownId: "anthropic/claude-opus-4.8" },
      ],
    });
    expect(Object.keys((created as any).sessions)).toEqual([]);
  });

  it("fails with -32602 for params that parseProviderModelsRequest refuses", async () => {
    sdk.query.mockImplementation(catalogQuery);

    await expect(
      withConnection((request) => request({ candidateModels: "gpt-6" })),
    ).rejects.toMatchObject({
      code: -32602,
    });
  });
});
