/**
 * The text and thinking of an assistant message that streamed live as
 * deltas, and what its consolidated message adds to them. Shared by the v1
 * core and the v2 core.
 */
import type { SDKPartialAssistantMessage } from "@anthropic-ai/claude-agent-sdk";
import type { BetaRawContentBlockDelta } from "@anthropic-ai/sdk/resources/beta.mjs";
import { isNarration, NARRATION_BLOCK_MS } from "./narration.js";

/** Text or thinking that streamed live as deltas, accumulated per block. */
export type StreamedBlock = {
  index: number;
  type: "text" | "thinking";
  text: string;
  /**
   * When a thinking block started (`performance.now()`), until `releasedDelta`
   * lets it out: nothing of it has gone out.
   */
  heldSince?: number;
};

/**
 * Records the text or thinking that `event` streamed in `streamedBlocks`.
 * Contiguous deltas of the same block (same index and type) extend the
 * current entry; anything else opens a new one. The start of a thinking block
 * opens a held one. Other events change nothing.
 */
export function recordStreamedDelta(
  streamedBlocks: StreamedBlock[],
  event: SDKPartialAssistantMessage["event"],
): void {
  if (event.type === "content_block_start" && event.content_block.type === "thinking") {
    const heldSince = performance.now();
    streamedBlocks.push({ index: event.index, type: "thinking", text: "", heldSince });
  }
  if (event.type !== "content_block_delta") return;
  const delta = event.delta;
  const chunk =
    delta.type === "text_delta"
      ? { type: "text" as const, text: delta.text }
      : delta.type === "thinking_delta"
        ? { type: "thinking" as const, text: delta.thinking }
        : undefined;
  // Skip empty deltas (some gateways emit empty thinking chunks — #793): an
  // entry for one would stall the diff cursor of `unstreamedRemainder`, which
  // then re-emits the next block as a duplicate.
  if (!chunk?.text) return;
  const last = streamedBlocks[streamedBlocks.length - 1];
  if (last && last.index === event.index && last.type === chunk.type) {
    last.text += chunk.text;
  } else {
    streamedBlocks.push({ index: event.index, ...chunk });
  }
}

/**
 * What goes out for `delta`, which `streamedBlocks` has recorded. Only the
 * signature at the end of a thinking block tells narration, which goes out as
 * the reply, from the model's reasoning (see `isNarration`), so a block is held
 * while it can be narration, and goes out whole at its signature. Text that
 * arrives after `NARRATION_BLOCK_MS` is reasoning: the held text goes out with
 * it, and the rest of the block streams delta by delta.
 *
 * Narration that arrived so slowly that it went out as a thought goes out again
 * at its signature, so that the reply has it.
 */
export function releasedDelta(streamedBlocks: StreamedBlock[], delta: BetaRawContentBlockDelta) {
  const block = streamedBlocks[streamedBlocks.length - 1];
  const signature = delta.type === "signature_delta" ? delta.signature : "";
  if (!block?.text) return delta;
  const whole = { type: "thinking" as const, thinking: block.text, signature };
  if (block.heldSince === undefined) {
    if (!isNarration(whole)) return delta;
  } else if (!signature && performance.now() - block.heldSince < NARRATION_BLOCK_MS) {
    return undefined;
  }
  block.heldSince = undefined;
  return whole;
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
 *
 * Claude Code can rewrite a block after it streamed: it applies a
 * `MessageDisplay` hook and removes `<cc-memory>` tags. Nothing is left of such
 * a block if its message has the id that streamed (`streamedMessageId`).
 * Without that id, it can be another answer, which Claude Code requested after
 * the stream broke, and is forwarded whole.
 *
 * Held thinking has not gone out, so its block is forwarded whole. Tool-use
 * and other blocks pass through untouched.
 *
 * The streamed blocks this message matched are removed from `streamedBlocks`,
 * so a reply that arrives as several consolidated messages, one content block
 * each, keeps the entries for the blocks later messages still carry.
 */
export function unstreamedRemainder<Block extends { type: string }>(
  message: { id: string; content: Block[] },
  streamedBlocks: StreamedBlock[],
  streamedMessageId: string | undefined,
): Block[] {
  const delivered = streamedBlocks.filter((block) => block.heldSince === undefined);
  const kept: Block[] = [];
  let streamPos = 0;
  for (const item of message.content) {
    if (item.type !== "text" && item.type !== "thinking") {
      kept.push(item);
      continue;
    }
    const block = item as Block & { text?: string; thinking?: string };
    const full = (item.type === "text" ? block.text : block.thinking) ?? "";
    // Empty assembled blocks carry nothing: drop them.
    if (full.length === 0) continue;
    // A streamed block of the same type whose text is a prefix of this one,
    // or that this one rewrites, was already delivered, at least partly.
    const streamed = delivered[streamPos];
    const extendsStreamed = streamed && full.startsWith(streamed.text);
    const sameMessage = message.id && message.id === streamedMessageId;
    if (streamed?.type === item.type && (extendsStreamed || sameMessage)) {
      streamPos++;
      const remainder = extendsStreamed ? full.slice(streamed.text.length) : "";
      if (remainder.length === 0) continue;
      kept.push({ ...item, [item.type === "text" ? "text" : "thinking"]: remainder });
      continue;
    }
    kept.push(item);
  }

  // Keep the entries this message did not match: a reply can arrive as one
  // consolidated message per content block (same message id), and the later
  // messages still need their entries to be recognized as streamed.
  if (streamPos > 0) {
    const consumed = new Set(delivered.slice(0, streamPos));
    for (let i = streamedBlocks.length - 1; i >= 0; i--) {
      if (consumed.has(streamedBlocks[i])) streamedBlocks.splice(i, 1);
    }
  }
  return kept;
}
