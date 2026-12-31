import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelUsage, SDKAssistantMessage, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { cumulativeUsage, TokenUsageReports } from "../token-usage.js";
import { sleep } from "../utils.js";
import {
  appendSubagentTranscript,
  transcriptCall,
  transcriptCallUsage,
  transcriptUser,
} from "./helpers.js";

const event = (event: object) =>
  ({ type: "stream_event", event, parent_tool_use_id: null }) as SDKMessage;
const assistant = (id: string, output: number, model = "claude-haiku-5-5") => {
  const { message } = transcriptCall(id, output);
  return {
    type: "assistant",
    message: { ...message, model },
    parent_tool_use_id: null,
  } as unknown as SDKAssistantMessage;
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

    expect(reports.modelCall(event({ type: "message_start", message }))).toBeUndefined();
    // Claude Code sends the consolidated message before the end of the stream.
    expect(reports.modelCall(assistant("msg_1", 8))).toBeUndefined();
    expect(reports.modelCall(delta(20, 0))).toBeUndefined();
    expect(reports.modelCall(delta(95, 1))).toBeUndefined();
    expect(reports.modelCall(event({ type: "message_stop" }))).toEqual(transcriptCallUsage(95));
  });

  it("reports a call that did not stream once, and no synthetic message", () => {
    const reports = new TokenUsageReports(sessionId, logger);

    expect(reports.modelCall(assistant("msg_1", 95))).toEqual(transcriptCallUsage(95));
    expect(reports.modelCall(assistant("msg_1", 95))).toBeUndefined();
    expect(reports.modelCall(assistant("msg_2", 0, "<synthetic>"))).toBeUndefined();
  });

  it("reports each call of a subagent once, without the history", async () => {
    const history = transcriptCall("msg_0", 1, { timestamp: "2026-10-11T00:00:00.000Z" });
    const reports = new TokenUsageReports(sessionId, logger);
    const run = [transcriptCall("msg_1", 10), transcriptCall("msg_1", 10)];
    await appendSubagentTranscript(sessionId, "agent1", [history, ...run]);
    await expect(reports.subagentCalls("agent1", "completed")).resolves.toEqual([
      transcriptCallUsage(10),
    ]);

    // A SendMessage call resumed it.
    await appendSubagentTranscript(sessionId, "agent1", [transcriptCall("msg_2", 20)]);
    await expect(reports.subagentCalls("agent1", "completed")).resolves.toEqual([
      transcriptCallUsage(20),
    ]);
  });

  it("does not wait in a session that stores no transcript", async () => {
    const calls = new TokenUsageReports(sessionId, logger).subagentCalls("agent1", "completed");

    await expect(Promise.race([calls, sleep(500)])).resolves.toEqual([]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each([
    ["waits for the transcript of a run that", "completed", [transcriptCallUsage(10)]],
    ["does not wait for the transcript of a run that was", "stopped", []],
  ])("%s %s", async (_name, status, usage) => {
    const reports = new TokenUsageReports(sessionId, logger);
    await appendSubagentTranscript(sessionId, "agent1", []);

    const calls = reports.subagentCalls("agent1", status);
    await sleep(100);
    await appendSubagentTranscript(sessionId, "agent1", [transcriptCall("msg_1", 10)]);

    await expect(calls).resolves.toEqual(usage);
  });

  it("reports the other calls when the transcript never gets the last one", async () => {
    const reports = new TokenUsageReports(sessionId, logger);
    const run = [transcriptCall("msg_1", 10), transcriptUser("u2", "Go on")];
    await appendSubagentTranscript(sessionId, "agent1", run);

    await expect(reports.subagentCalls("agent1", "completed")).resolves.toEqual([
      transcriptCallUsage(10),
    ]);
  });

  it("leaves out the parent's call that a fork's transcript starts with", async () => {
    const reports = new TokenUsageReports(sessionId, logger);
    const directive = "<fork-boilerplate>\n</fork-boilerplate>\nYour directive: Go";
    await appendSubagentTranscript(sessionId, "fork", [
      transcriptCall("msg_parent", 5),
      {
        type: "user",
        uuid: "u1",
        message: { role: "user", content: [{ type: "text", text: directive }] },
      },
      transcriptCall("msg_1", 10),
    ]);

    await expect(reports.subagentCalls("fork", "completed")).resolves.toEqual([
      transcriptCallUsage(10),
    ]);
  });

  it("aggregates cumulative per-model subagent usage once per run and updates on resume", async () => {
    const reports = new TokenUsageReports(sessionId, logger);
    await appendSubagentTranscript(sessionId, "agent-sum", [
      {
        type: "assistant",
        uuid: "u-a1",
        timestamp: new Date().toISOString(),
        message: {
          id: "msg_1",
          role: "assistant",
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text: "Step 1" }],
          usage: {
            input_tokens: 11,
            output_tokens: 301,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 3001,
            cache_creation: { ephemeral_5m_input_tokens: 3001, ephemeral_1h_input_tokens: 0 },
            output_tokens_details: { thinking_tokens: 10 },
          },
        },
      },
      {
        type: "assistant",
        uuid: "u-a2",
        timestamp: new Date().toISOString(),
        message: {
          id: "msg_2",
          role: "assistant",
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text: "Step 2" }],
          usage: {
            input_tokens: 12,
            output_tokens: 302,
            cache_read_input_tokens: 3001,
            cache_creation_input_tokens: 41,
            cache_creation: { ephemeral_5m_input_tokens: 41, ephemeral_1h_input_tokens: 0 },
            output_tokens_details: { thinking_tokens: 0 },
            iterations: [
              // Part of the counts above, unlike the advisor's.
              ...["message", "fallback_message"].map((type) => ({
                type,
                model: "claude-sonnet-5-5",
                input_tokens: 6,
                output_tokens: 151,
                cache_read_input_tokens: 1500,
                cache_creation_input_tokens: 20,
              })),
              {
                type: "advisor_message",
                model: "claude-opus-5-5",
                input_tokens: 5,
                output_tokens: 20,
                cache_read_input_tokens: 10,
                cache_creation_input_tokens: 0,
              },
            ],
          },
        },
      },
    ]);

    await reports.subagentCalls("agent-sum", "completed");
    expect(reports.takeSubagentUsage("agent-sum", "toolu_agent")).toEqual({
      toolUseId: "toolu_agent",
      agentId: "agent-sum",
      models: [
        {
          model: "claude-sonnet-5-5",
          inputTokens: 6066,
          outputTokens: 603,
          thoughtTokens: 10,
          cachedReadTokens: 3001,
          cachedWriteTokens: 3042,
          cachedWrite5mTokens: 3042,
          cachedWrite1hTokens: 0,
          totalTokens: 6669,
        },
        {
          model: "claude-opus-5-5",
          inputTokens: 15,
          outputTokens: 20,
          cachedReadTokens: 10,
          cachedWriteTokens: 0,
          totalTokens: 35,
        },
      ],
    });
    // Duplicate end (task_updated + task_notification) emits nothing more.
    await reports.subagentCalls("agent-sum", "completed");
    expect(reports.takeSubagentUsage("agent-sum", "toolu_agent")).toBeUndefined();

    // Resumed subagent adds a new call and emits the updated cumulative total.
    await appendSubagentTranscript(sessionId, "agent-sum", [transcriptCall("msg_3", 50)]);
    await reports.subagentCalls("agent-sum", "completed");
    expect(reports.takeSubagentUsage("agent-sum", "toolu_resume")).toMatchObject({
      toolUseId: "toolu_resume",
      agentId: "agent-sum",
      models: expect.arrayContaining([
        expect.objectContaining({ model: "claude-haiku-5-5", outputTokens: 50 }),
      ]),
    });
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
