import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ModelUsage,
  SDKAssistantMessage,
  SDKPartialAssistantMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { cumulativeUsage, TokenUsageReports } from "../token-usage.js";
import { transcriptCall, transcriptCallUsage, writeSubagentTranscript } from "./helpers.js";

const event = (event: object) =>
  ({ type: "stream_event", event, parent_tool_use_id: null }) as SDKPartialAssistantMessage;
const assistant = (id: string, output: number, model = "claude-haiku-5-5") => {
  const { message } = transcriptCall(id, output);
  return { type: "assistant", message: { ...message, model } } as unknown as SDKAssistantMessage;
};

describe("TokenUsageReports", () => {
  const sessionId = "44444444-4444-4444-8444-444444444444";
  const logger = { log: vi.fn(), error: vi.fn() };
  let configDir: string;
  beforeEach(async () => {
    configDir = await mkdtemp(path.join(os.tmpdir(), "claude-acp-token-usage-"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(configDir, { recursive: true, force: true });
  });

  it("reports a streamed call once, at its end, with its final counts", () => {
    const reports = new TokenUsageReports(sessionId, logger);
    const { message } = assistant("msg_1", 8);
    const delta = (output_tokens: number, thinking_tokens: number) =>
      event({
        type: "message_delta",
        usage: {
          input_tokens: null,
          output_tokens,
          cache_read_input_tokens: null,
          cache_creation_input_tokens: null,
          output_tokens_details: { thinking_tokens },
        },
      });

    expect(reports.streamEvent(event({ type: "message_start", message }))).toBeUndefined();
    // Claude Code sends the consolidated message before the end of the stream.
    expect(reports.assistant(assistant("msg_1", 8))).toBeUndefined();
    expect(reports.streamEvent(delta(20, 0))).toBeUndefined();
    expect(reports.streamEvent(delta(95, 1))).toBeUndefined();
    expect(reports.streamEvent(event({ type: "message_stop" }))).toEqual(transcriptCallUsage(95));
  });

  it("reports a call that did not stream once, and no synthetic message", () => {
    const reports = new TokenUsageReports(sessionId, logger);

    expect(reports.assistant(assistant("msg_1", 95))).toEqual(transcriptCallUsage(95));
    expect(reports.assistant(assistant("msg_1", 95))).toBeUndefined();
    expect(reports.assistant(assistant("msg_2", 0, "<synthetic>"))).toBeUndefined();
  });

  it("reports each call of a subagent once, without the history", async () => {
    const history = transcriptCall("msg_0", 1, { timestamp: "2026-10-11T00:00:00.000Z" });
    const reports = new TokenUsageReports(sessionId, logger);
    const run = [transcriptCall("msg_1", 10), transcriptCall("msg_1", 10)];
    await writeSubagentTranscript(sessionId, "agent1", [history, ...run]);
    await expect(reports.subagentCalls("agent1")).resolves.toEqual([transcriptCallUsage(10)]);

    // A SendMessage call resumed it.
    await writeSubagentTranscript(sessionId, "agent1", [
      history,
      ...run,
      transcriptCall("msg_2", 20),
    ]);
    await expect(reports.subagentCalls("agent1")).resolves.toEqual([transcriptCallUsage(20)]);
    await expect(reports.subagentCalls("no-transcript")).resolves.toEqual([]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("leaves out the parent's call that a fork's transcript starts with", async () => {
    const reports = new TokenUsageReports(sessionId, logger);
    const directive = "<fork-boilerplate>\n</fork-boilerplate>\nYour directive: Go";
    await writeSubagentTranscript(sessionId, "fork", [
      transcriptCall("msg_parent", 5),
      {
        type: "user",
        uuid: "u1",
        message: { role: "user", content: [{ type: "text", text: directive }] },
      },
      transcriptCall("msg_1", 10),
    ]);

    await expect(reports.subagentCalls("fork")).resolves.toEqual([transcriptCallUsage(10)]);
  });
});

it("cumulativeUsage adds up the models of a result", () => {
  const spent = (inputTokens: number) =>
    ({
      inputTokens,
      outputTokens: 10,
      cacheReadInputTokens: 100,
      cacheCreationInputTokens: 1000,
    }) as ModelUsage;
  const parts = { outputTokens: 10, cachedReadTokens: 100, cachedWriteTokens: 1000 };

  expect(cumulativeUsage({ "claude-opus-5-6": spent(1), "claude-haiku-5-5": spent(2) })).toEqual({
    totalTokens: 2223,
    inputTokens: 2203,
    outputTokens: 20,
    cachedReadTokens: 200,
    cachedWriteTokens: 2000,
    models: [
      {
        model: "claude-opus-5-6",
        usage: { totalTokens: 1111, inputTokens: 1101, ...parts },
      },
      {
        model: "claude-haiku-5-5",
        usage: { totalTokens: 1112, inputTokens: 1102, ...parts },
      },
    ],
  });
});
