/**
 * Where each message and thought of the main conversation ends, and whether
 * Claude Code kept it. Shared by the v1 core and the v2 core.
 *
 * When the connection to the model breaks or stalls, Claude Code stops reading
 * the response and asks again. The blocks of the response that came whole are
 * part of the conversation. The text of the one that was streaming is not:
 * Claude writes it again in a response with another id. The client has the
 * half already.
 *
 * Claude Code says what it drops in `abandoned_blocks` of the `message_stop`
 * that it sends for such a response: the blocks from `from_block_index` up will
 * never get an assistant message. It does not say whether it asks again. So a
 * block is dropped only once Claude Code did: it reports a retry, or another
 * response starts. What a turn ends without completing stays with the client,
 * such as a message that a cancel cut short, or the last try of a request that
 * failed.
 */
import type {
  SDKAssistantMessage,
  SDKPartialAssistantMessage,
} from "@anthropic-ai/claude-agent-sdk";

/** The end of a message (`agent_message_chunk`) or a thought (`agent_thought_chunk`). */
export type MessageEnd = {
  sessionUpdate: "agent_message_chunk" | "agent_thought_chunk";
  messageId: string;
  end: "completed" | "dropped";
  /** The text of the blocks that the same message or thought keeps. */
  keptText: string;
};

/** A block of the streaming response that the client has text of. */
type Block = { index: number; sessionUpdate: MessageEnd["sessionUpdate"]; text: string };

/** `abandoned_blocks` of a `message_stop`, which the SDK's types leave out. */
type AbandonedBlocks = { api_message_id: string; from_block_index: number };

export class MessageEnds {
  private messageId: string | undefined;
  private blocks: Block[] = [];
  /** The latest block, until it ends. */
  private open: Block | undefined;
  /** Claude Code stopped reading {@link open}. */
  private abandoned = false;
  /** Claude Code stopped reading the latest response, and reported no retry since. */
  responseCut = false;

  /** A stream event, before its own updates. Returns the end of what it shows Claude Code dropped. */
  streamEvent(message: SDKPartialAssistantMessage): MessageEnd | undefined {
    if (message.parent_tool_use_id !== null) return undefined;
    const { event } = message;
    switch (event.type) {
      case "message_start": {
        const dropped = this.askedAgain();
        this.turnEnded();
        this.messageId = event.message.id;
        return dropped;
      }
      case "content_block_delta":
        if (event.delta.type === "text_delta") {
          this.streamed(event.index, "agent_message_chunk", event.delta.text);
        } else if (event.delta.type === "thinking_delta") {
          this.streamed(event.index, "agent_thought_chunk", event.delta.thinking);
        }
        return undefined;
      case "message_stop": {
        const { abandoned_blocks: abandoned } = message as { abandoned_blocks?: AbandonedBlocks };
        if (!abandoned || abandoned.api_message_id !== this.messageId) return undefined;
        this.responseCut = true;
        this.abandoned = this.open !== undefined && abandoned.from_block_index <= this.open.index;
        return undefined;
      }
      default:
        return undefined;
    }
  }

  /**
   * An assistant message, before its own updates. One of another response
   * shows that Claude Code asked again without streaming. Its own messages,
   * such as for a failed request, are `<synthetic>`.
   */
  assistant({ message, parent_tool_use_id }: SDKAssistantMessage): MessageEnd | undefined {
    if (parent_tool_use_id !== null || message.model === "<synthetic>") return undefined;
    return message.id === this.messageId ? undefined : this.askedAgain();
  }

  /** Claude Code reports that it asks again (`api_retry`). */
  retried(): MessageEnd | undefined {
    this.responseCut = false;
    return this.askedAgain();
  }

  /** An assistant message, after its own updates. Returns the end of the block that it completes. */
  completed({ message, parent_tool_use_id }: SDKAssistantMessage): MessageEnd | undefined {
    if (parent_tool_use_id !== null || message.id !== this.messageId) return undefined;
    const type = this.open?.sessionUpdate === "agent_thought_chunk" ? "thinking" : "text";
    return message.content.some((block) => block.type === type) ? this.end("completed") : undefined;
  }

  turnEnded(): void {
    this.messageId = undefined;
    this.blocks = [];
    this.open = undefined;
    this.abandoned = false;
    this.responseCut = false;
  }

  private streamed(index: number, sessionUpdate: Block["sessionUpdate"], text: string): void {
    if (!text) return;
    if (this.open?.index !== index) {
      this.open = { index, sessionUpdate, text: "" };
      this.blocks.push(this.open);
    }
    this.open.text += text;
  }

  private askedAgain(): MessageEnd | undefined {
    return this.abandoned ? this.end("dropped") : undefined;
  }

  private end(end: MessageEnd["end"]): MessageEnd | undefined {
    const { messageId, open } = this;
    this.open = undefined;
    this.abandoned = false;
    if (!messageId || !open) return undefined;
    if (end === "dropped") this.blocks = this.blocks.filter((block) => block !== open);
    const kept = this.blocks.filter((block) => block.sessionUpdate === open.sessionUpdate);
    return {
      sessionUpdate: open.sessionUpdate,
      messageId,
      end,
      keptText: kept.map((block) => block.text).join(""),
    };
  }
}
