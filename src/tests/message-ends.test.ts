import type {
  SDKAssistantMessage,
  SDKPartialAssistantMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { MessageEnds, type MessageEnd } from "../message-ends.js";

type Step = (ends: MessageEnds) => MessageEnd | undefined;

const event =
  (event: unknown, fields: object = {}): Step =>
  (ends) =>
    ends.streamEvent({
      type: "stream_event",
      event,
      parent_tool_use_id: null,
      ...fields,
    } as SDKPartialAssistantMessage);
const start = (id: string, fields?: object) =>
  event({ type: "message_start", message: { id } }, fields);
const text = (index: number, text: string, fields?: object) =>
  event({ type: "content_block_delta", index, delta: { type: "text_delta", text } }, fields);
const thinking = (index: number, thinking: string) =>
  event({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking } });
/** The `message_stop` of a response that Claude Code stopped reading. */
const cut = (id: string, fromBlockIndex: number) =>
  event(
    { type: "message_stop" },
    { abandoned_blocks: { api_message_id: id, from_block_index: fromBlockIndex } },
  );
const stop = event({ type: "message_stop" });

const message = (id: string, block: object, model = "claude-opus-5-5") =>
  ({
    type: "assistant",
    message: { id, model, content: [block] },
    parent_tool_use_id: null,
  }) as unknown as SDKAssistantMessage;
const TEXT = { type: "text", text: "…" };
const THINKING = { type: "thinking", thinking: "…", signature: "…" };
const completes =
  (id: string, block: object): Step =>
  (ends) =>
    ends.assistant(message(id, block)) ?? ends.completed(message(id, block));
const assistant =
  (id: string, model?: string): Step =>
  (ends) =>
    ends.assistant(message(id, TEXT, model));
const retry: Step = (ends) => ends.retried();
const result: Step = (ends) => {
  ends.turnEnded();
  return undefined;
};

const ended = (
  end: MessageEnd["end"],
  messageId: string,
  sessionUpdate: MessageEnd["sessionUpdate"] = "agent_message_chunk",
  keptText = "",
): MessageEnd => ({ sessionUpdate, messageId, end, keptText });

describe("MessageEnds", () => {
  // Each sequence is one that Claude Code 2.1.341 sends.
  it.each<[string, Step[], [step: number, end: MessageEnd][]]>([
    [
      "a message that is retried is dropped at the retry",
      [start("A"), text(0, "Half"), cut("A", 0), retry, start("B"), text(0, "Whole")],
      [[3, ended("dropped", "A")]],
    ],
    [
      "a message that is written again after a block that came whole is dropped at the next response",
      [start("A"), completes("A", THINKING), text(1, "Half"), cut("A", 1), start("B")],
      [[4, ended("dropped", "A")]],
    ],
    [
      "a message that is asked for again without streaming is dropped at that response",
      [start("A"), text(0, "Half"), cut("A", 0), assistant("B")],
      [[3, ended("dropped", "A")]],
    ],
    [
      "a thought is dropped as a thought",
      [start("A"), thinking(0, "Hal"), thinking(0, "f"), cut("A", 0), retry],
      [[4, ended("dropped", "A", "agent_thought_chunk")]],
    ],
    [
      "an earlier block of the same message is kept",
      [start("A"), text(0, "Kept. "), completes("A", TEXT), text(1, "Half"), cut("A", 1), retry],
      [
        [2, ended("completed", "A", "agent_message_chunk", "Kept. ")],
        [5, ended("dropped", "A", "agent_message_chunk", "Kept. ")],
      ],
    ],
    [
      "a message before a tool call that was cut short is kept",
      [start("A"), text(0, "Kept"), completes("A", TEXT), cut("A", 1), start("B")],
      [[2, ended("completed", "A", "agent_message_chunk", "Kept")]],
    ],
    [
      "a message that a cancel cut short, and that Claude Code keeps, is completed",
      [start("A"), text(0, "Half"), completes("A", TEXT), cut("A", 1), result, start("B")],
      [[2, ended("completed", "A", "agent_message_chunk", "Half")]],
    ],
    [
      "a message whose request is not made again has no end",
      [start("A"), text(0, "Half"), cut("A", 0), assistant("C", "<synthetic>"), result, start("B")],
      [],
    ],
    ["a message without text has no end", [start("A"), cut("A", 0), retry, start("B")], []],
    [
      "a subagent's message has no end",
      [text(0, "A", { parent_tool_use_id: "toolu_1" }), stop],
      [],
    ],
    [
      "a subagent's response does not end the main conversation's",
      [start("A"), text(0, "Half"), cut("A", 0), start("S", { parent_tool_use_id: "toolu_1" })],
      [],
    ],
  ])("%s", (_, steps, expected) => {
    const ends = new MessageEnds();
    const actual = steps.flatMap((step, index) => {
      const end = step(ends);
      return end ? [[index, end]] : [];
    });
    expect(actual).toEqual(expected);
  });
});
