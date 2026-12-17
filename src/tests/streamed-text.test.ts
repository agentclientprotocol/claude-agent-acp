import { describe, expect, it } from "vitest";
import type { SDKPartialAssistantMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  recordStreamedDelta,
  releaseHeldThinking,
  unstreamedRemainder,
  type StreamedBlock,
} from "../streamed-text.js";

type Event = SDKPartialAssistantMessage["event"];

const thinkingDelta = (index: number, thinking: string) =>
  ({
    type: "content_block_delta",
    index,
    delta: { type: "thinking_delta", thinking },
  }) as Event;

const blockStart = (index: number) =>
  ({
    type: "content_block_start",
    index,
    content_block: { type: "text", text: "", citations: null },
  }) as Event;

describe("narration", () => {
  it("sends a narration thinking block as text, and other thinking as thinking", () => {
    const streamed: StreamedBlock[] = [];
    recordStreamedDelta(streamed, thinkingDelta(0, "Reasoning."));
    recordStreamedDelta(streamed, thinkingDelta(1, "The call is unchanged."));
    const blocks = [
      { type: "thinking", thinking: "Reasoning.", signature: "s" },
      { type: "thinking", thinking: "The call is unchanged.", signature: "s" },
    ];
    expect(unstreamedRemainder(blocks, streamed, [1])).toEqual([
      blocks[0],
      { type: "text", text: "The call is unchanged." },
    ]);
  });

  it("does not list an empty narration block", () => {
    expect(
      unstreamedRemainder([{ type: "thinking", thinking: "", signature: "s" }], [], [0]),
    ).toEqual([]);
  });

  it("releases held thinking when another block starts, once", () => {
    const streamed: StreamedBlock[] = [];
    recordStreamedDelta(streamed, thinkingDelta(0, "Let me "));
    recordStreamedDelta(streamed, thinkingDelta(0, "think."));
    expect(releaseHeldThinking(streamed, blockStart(0))).toEqual([]);
    expect(releaseHeldThinking(streamed, blockStart(1))).toEqual(["Let me think."]);
    expect(releaseHeldThinking(streamed, blockStart(2))).toEqual([]);
    // Released, it counts as streamed: the consolidated message adds nothing.
    expect(
      unstreamedRemainder(
        [{ type: "thinking", thinking: "Let me think.", signature: "s" }],
        streamed,
      ),
    ).toEqual([]);
  });

  it("sends the rest of narration released as a thought as a thought", () => {
    const streamed: StreamedBlock[] = [];
    recordStreamedDelta(streamed, thinkingDelta(0, "Sum"));
    releaseHeldThinking(streamed, blockStart(1));
    expect(
      unstreamedRemainder(
        [{ type: "thinking", thinking: "Summary.", signature: "s" }],
        streamed,
        [0],
      ),
    ).toEqual([{ type: "thinking", thinking: "mary.", signature: "s" }]);
  });
});
