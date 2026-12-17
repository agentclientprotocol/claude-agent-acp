/**
 * The text and thinking of an assistant message that streamed live as
 * deltas, and what its consolidated message adds to them. Shared by the v1
 * core and the v2 core.
 */
import type {
  SDKAssistantMessage,
  SDKPartialAssistantMessage,
} from "@anthropic-ai/claude-agent-sdk";

/**
 * Text or thinking that streamed live as deltas, accumulated per block. A
 * thinking block is `held`, not sent yet, until its consolidated message says
 * whether it is narration or the next block starts (see `releaseHeldThinking`).
 */
export type StreamedBlock = {
  index: number;
  type: "text" | "thinking";
  text: string;
  held?: boolean;
};

/**
 * Records the text or thinking that `event` streamed in `streamedBlocks`.
 * Contiguous deltas of the same block (same index and type) extend the
 * current entry; anything else opens a new one. Other events change nothing.
 * Thinking is recorded held.
 */
export function recordStreamedDelta(
  streamedBlocks: StreamedBlock[],
  event: SDKPartialAssistantMessage["event"],
): void {
  if (event.type !== "content_block_delta") return;
  const delta = event.delta;
  const chunk =
    delta.type === "text_delta"
      ? { type: "text" as const, text: delta.text }
      : delta.type === "thinking_delta"
        ? { type: "thinking" as const, text: delta.thinking }
        : undefined;
  // Skip empty deltas (some gateways emit empty thinking chunks — #793):
  // appending "" is a no-op, but pushing a "" entry would create a block the
  // `text.length > 0` guard of `unstreamedRemainder` can never consume,
  // stalling the diff cursor and re-emitting the next block as a duplicate.
  if (!chunk?.text) return;
  const last = streamedBlocks[streamedBlocks.length - 1];
  if (last && last.index === event.index && last.type === chunk.type) {
    last.text += chunk.text;
  } else {
    streamedBlocks.push({
      index: event.index,
      type: chunk.type,
      text: chunk.text,
      ...(chunk.type === "thinking" && { held: true }),
    });
  }
}

/**
 * The text of the held thinking blocks that `event`, the start of another
 * block, releases: a message whose consolidated form comes only at its end
 * (a gateway) must not show its thinking after the reply. They count as
 * streamed from then on.
 */
export function releaseHeldThinking(
  streamedBlocks: StreamedBlock[],
  event: SDKPartialAssistantMessage["event"],
): string[] {
  if (event.type !== "content_block_start") return [];
  return streamedBlocks
    .filter((block) => block.held && block.index !== event.index)
    .map((block) => {
      block.held = false;
      return block.text;
    });
}

/**
 * The blocks of a consolidated assistant message without the text that
 * already streamed as deltas.
 *
 * Each assembled text/thinking block is diffed against the streamed blocks in
 * document order: nothing is left if it streamed in full (the common case),
 * the whole block if it never streamed (a non-streaming gateway), and just the
 * tail if the stream was cut short mid-block. Matching on content rather than
 * the message id keeps the dedupe robust for gateways without a stable id.
 * Tool-use and other blocks pass through untouched.
 *
 * The thinking blocks at `narration` (the message's `narration_block_indexes`)
 * are not the model's reasoning but the server's summary of the prose it wrote
 * between tool calls; Claude Code shows them as its reply, so they become text.
 */
export function unstreamedRemainder<Block extends { type: string }>(
  blocks: Block[],
  streamedBlocks: StreamedBlock[],
  narration?: readonly number[],
): Block[] {
  // Held thinking never reached the client: its block goes out whole.
  const delivered = streamedBlocks.filter((block) => !block.held);
  const kept: Block[] = [];
  let streamPos = 0;
  for (const [index, original] of blocks.entries()) {
    const thinking = (original as { thinking?: string }).thinking;
    const item =
      original.type === "thinking" && thinking && narration?.includes(index)
        ? ({ type: "text", text: thinking } as unknown as Block)
        : original;
    if (item.type !== "text" && item.type !== "thinking") {
      kept.push(item);
      continue;
    }
    const block = item as Block & { text?: string; thinking?: string };
    const full = (item.type === "text" ? block.text : block.thinking) ?? "";
    // Empty assembled blocks carry nothing: drop them.
    if (full.length === 0) continue;
    // A streamed block of the same type whose text is a prefix of this one
    // was already delivered, at least partly. A non-empty streamed text is
    // required so an empty or aborted streamed block does not swallow it.
    // Narration released as a thought (see releaseHeldThinking) matches as
    // the thinking it streamed as.
    const streamed = delivered[streamPos];
    if (
      streamed &&
      streamed.type === original.type &&
      streamed.text.length > 0 &&
      full.startsWith(streamed.text)
    ) {
      streamPos++;
      const remainder = full.slice(streamed.text.length);
      if (remainder.length === 0) continue;
      // The rest of a block goes out as what its start went out as.
      kept.push({ ...original, [original.type === "text" ? "text" : "thinking"]: remainder });
      continue;
    }
    kept.push(item);
  }
  return kept;
}

/**
 * The indexes of the narration thinking blocks of a consolidated message: on
 * the wire since Claude Code added it, but not in SDKAssistantMessage's type.
 */
export function narrationBlockIndexes(message: SDKAssistantMessage): number[] | undefined {
  const indexes = (message as { narration_block_indexes?: unknown }).narration_block_indexes;
  return Array.isArray(indexes) ? indexes.filter((i) => typeof i === "number") : undefined;
}
