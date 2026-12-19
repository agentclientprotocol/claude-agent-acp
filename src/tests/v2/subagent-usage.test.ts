import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type {
  SDKAssistantMessage,
  SDKPartialAssistantMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { SubagentUsageTracker } from "../../v2/subagent-usage.js";

function streamEvent(
  event: Record<string, unknown>,
  parentToolUseId = "toolu_agent",
): SDKPartialAssistantMessage {
  return {
    type: "stream_event",
    event,
    parent_tool_use_id: parentToolUseId,
    uuid: randomUUID(),
    session_id: "sess_1",
  } as unknown as SDKPartialAssistantMessage;
}

function assistantMessage(
  id: string,
  usage: {
    input_tokens?: number | null;
    output_tokens?: number | null;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
  },
  options: { model?: string; stopReason?: string | null; parentToolUseId?: string } = {},
): SDKAssistantMessage {
  return {
    type: "assistant",
    message: {
      id,
      type: "message",
      role: "assistant",
      model: options.model ?? "claude-sonnet-4-6",
      content: [{ type: "text", text: "ok" }],
      stop_reason: options.stopReason ?? null,
      stop_sequence: null,
      usage,
    },
    parent_tool_use_id: options.parentToolUseId ?? "toolu_agent",
    uuid: randomUUID(),
    session_id: "sess_1",
  } as unknown as SDKAssistantMessage;
}

describe("SubagentUsageTracker", () => {
  it("emits one token_usage per streamed model call and ignores duplicate assistant and task summaries", () => {
    const tracker = new SubagentUsageTracker();

    expect(
      tracker.streamEvent(
        streamEvent({
          type: "message_start",
          message: {
            id: "msg_1",
            model: "claude-sonnet-4-6",
            usage: {
              input_tokens: 400,
              output_tokens: 1,
              cache_read_input_tokens: 3000,
              cache_creation_input_tokens: 200,
            },
          },
        }),
      ),
    ).toEqual([]);

    // Per-block assistant frames during streaming share message.id and carry non-final usage.
    expect(
      tracker.assistant(
        assistantMessage("msg_1", {
          input_tokens: 400,
          output_tokens: 1,
          cache_read_input_tokens: 3000,
          cache_creation_input_tokens: 200,
        }),
      ),
    ).toEqual([]);

    expect(
      tracker.streamEvent(
        streamEvent({
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
          usage: { output_tokens: 180 },
        }),
      ),
    ).toEqual([
      {
        sessionUpdate: "token_usage",
        model: "claude-sonnet-4-6",
        usage: {
          totalTokens: 3780,
          inputTokens: 3600,
          outputTokens: 180,
          cachedReadTokens: 3000,
          cachedWriteTokens: 200,
        },
      },
    ]);

    expect(tracker.streamEvent(streamEvent({ type: "message_stop" }))).toEqual([]);

    // Consolidated assistant frame arriving after message_stop with stale counts does not double-count.
    expect(
      tracker.assistant(
        assistantMessage("msg_1", {
          input_tokens: 400,
          output_tokens: 1,
          cache_read_input_tokens: 3000,
          cache_creation_input_tokens: 200,
        }),
      ),
    ).toEqual([]);

    // task_progress and task_notification summaries do not double-count streamed usage.
    expect(tracker.taskProgress(3780, true)).toEqual([]);
    tracker.noteTaskNotification(3780);
    expect(tracker.endRun()).toEqual([]);
  });

  it("coalesces multi-block non-streaming assistant frames sharing a message id", () => {
    const tracker = new SubagentUsageTracker();

    expect(
      tracker.assistant(
        assistantMessage(
          "msg_a",
          { input_tokens: 500, output_tokens: 12, cache_read_input_tokens: 1000 },
          { stopReason: null },
        ),
      ),
    ).toEqual([]);

    expect(
      tracker.assistant(
        assistantMessage(
          "msg_a",
          { input_tokens: 500, output_tokens: 95, cache_read_input_tokens: 1000 },
          { stopReason: "tool_use" },
        ),
      ),
    ).toEqual([
      {
        sessionUpdate: "token_usage",
        model: "claude-sonnet-4-6",
        usage: {
          totalTokens: 1595,
          inputTokens: 1500,
          outputTokens: 95,
          cachedReadTokens: 1000,
        },
      },
    ]);

    // A later user tool_result does not re-emit the finalized call.
    expect(tracker.userMessage()).toEqual([]);
  });

  it("flushes an unfinalized assistant frame on user tool_result and only emits positive deltas later", () => {
    const tracker = new SubagentUsageTracker();

    expect(
      tracker.assistant(
        assistantMessage("msg_b", { input_tokens: 200, output_tokens: 10 }, { stopReason: null }),
      ),
    ).toEqual([]);

    expect(tracker.userMessage()).toEqual([
      {
        sessionUpdate: "token_usage",
        model: "claude-sonnet-4-6",
        usage: { totalTokens: 210, inputTokens: 200, outputTokens: 10 },
      },
    ]);

    // If a late frame for the same id carries higher output_tokens, only the increment emits.
    expect(
      tracker.assistant(
        assistantMessage("msg_b", { input_tokens: 200, output_tokens: 45 }, { stopReason: null }),
      ),
    ).toEqual([
      {
        sessionUpdate: "token_usage",
        model: "claude-sonnet-4-6",
        usage: { totalTokens: 35, inputTokens: 0, outputTokens: 35 },
      },
    ]);
  });

  it("flushes in-flight streamed usage if a run ends before message_delta", () => {
    const tracker = new SubagentUsageTracker();

    expect(
      tracker.streamEvent(
        streamEvent({
          type: "message_start",
          message: {
            id: "msg_cut",
            model: "claude-opus-4-6",
            usage: { input_tokens: 800, output_tokens: 5 },
          },
        }),
      ),
    ).toEqual([]);

    expect(tracker.endRun()).toEqual([
      {
        sessionUpdate: "token_usage",
        model: "claude-opus-4-6",
        usage: { totalTokens: 805, inputTokens: 800, outputTokens: 5 },
      },
    ]);
  });

  it("emits incremental totalTokens fallbacks from task_progress and task_notification when no detailed usage arrived", () => {
    const tracker = new SubagentUsageTracker();

    // Unannounced child buffers task_progress without emitting yet.
    expect(tracker.taskProgress(1200, false)).toEqual([]);
    expect(tracker.flushFallback()).toEqual([
      { sessionUpdate: "token_usage", usage: { totalTokens: 1200 } },
    ]);

    // Unchanged progress emits nothing.
    expect(tracker.taskProgress(1200, true)).toEqual([]);

    // Increased progress emits only the delta.
    expect(tracker.taskProgress(2500, true)).toEqual([
      { sessionUpdate: "token_usage", usage: { totalTokens: 1300 } },
    ]);

    // Terminal notification reconciles the remaining delta once.
    tracker.noteTaskNotification(3100);
    expect(tracker.endRun()).toEqual([
      { sessionUpdate: "token_usage", usage: { totalTokens: 600 } },
    ]);
    expect(tracker.flushFallback()).toEqual([]);
  });

  it("ignores synthetic messages and zero/malformed counters, and resets per-run fallback state on resume", () => {
    const tracker = new SubagentUsageTracker();

    expect(
      tracker.assistant(
        assistantMessage(
          "msg_syn",
          { input_tokens: 999, output_tokens: 999 },
          { model: "<synthetic>", stopReason: "end_turn" },
        ),
      ),
    ).toEqual([]);
    expect(
      tracker.assistant(
        assistantMessage(
          "msg_bad",
          { input_tokens: Number.NaN, output_tokens: -5 },
          { stopReason: "end_turn" },
        ),
      ),
    ).toEqual([]);

    // Run 1 used detailed streaming.
    tracker.assistant(
      assistantMessage(
        "msg_r1",
        { input_tokens: 100, output_tokens: 50 },
        { stopReason: "end_turn" },
      ),
    );
    expect(tracker.endRun()).toEqual([]);

    // Run 2 (resumed) has only task_notification fallback.
    tracker.startRun();
    tracker.noteTaskNotification(700);
    expect(tracker.endRun()).toEqual([
      { sessionUpdate: "token_usage", usage: { totalTokens: 700 } },
    ]);
  });
});
