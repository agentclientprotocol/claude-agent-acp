/**
 * The text and thinking of an assistant message that streamed live as
 * deltas, and what its consolidated message adds to them. Shared by the v1
 * core and the v2 core.
 */
import type {
  SDKAssistantMessage,
  SDKPartialAssistantMessage,
} from "@anthropic-ai/claude-agent-sdk";

/** Text or thinking that streamed live as deltas, accumulated per block. */
export type StreamedBlock = { index: number; type: "text" | "thinking"; text: string };

type AssistantContent = SDKAssistantMessage["message"]["content"];

/**
 * Records the text or thinking that `event` streamed in `streamedBlocks`.
 * Contiguous deltas of the same block (same index and type) extend the
 * current entry; anything else opens a new one. Other events change nothing.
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
    streamedBlocks.push({ index: event.index, type: chunk.type, text: chunk.text });
  }
}

/**
 * Reconcile a consolidated assistant message with the streamed blocks in order.
 * Match on text so gateways can use different message IDs.
 *
 * If a text or thinking block starts with its streamed text, send only the
 * remainder. It can be empty or include text that a hook appended.
 *
 * Otherwise, omit a top-level text block that ends with its streamed text.
 * Only top-level text can carry a `MessageDisplay` hook's `displayContent`.
 * When the model streams "Done.", a timestamp hook can produce
 * "[11:05:31 +13s] Done.".
 *
 * Send the whole block for other mismatches. This includes a hook that wraps
 * or rewrites the text, or prepends text to a stream that stops early.
 * Tool-use and other block types pass through.
 */
export function unstreamedRemainder(
  message: SDKAssistantMessage,
  streamedBlocks: StreamedBlock[],
): AssistantContent {
  const kept: AssistantContent = [];
  let streamPos = 0;
  for (const block of message.message.content) {
    if (block.type !== "text" && block.type !== "thinking") {
      kept.push(block);
      continue;
    }
    const full = (block.type === "text" ? block.text : block.thinking) ?? "";
    if (full.length === 0) continue;

    const streamed = streamedBlocks[streamPos];
    const mayHaveHookPrefix = block.type === "text" && message.parent_tool_use_id === null;
    const delivered =
      streamed && streamed.type === block.type && streamed.text.length > 0
        ? deliveredLength(full, streamed.text, mayHaveHookPrefix)
        : undefined;
    if (delivered === undefined) {
      kept.push(block);
      continue;
    }
    streamPos++;
    const remainder = full.slice(delivered);
    if (remainder.length === 0) continue;
    kept.push(
      block.type === "text" ? { ...block, text: remainder } : { ...block, thinking: remainder },
    );
  }
  return kept;
}

function deliveredLength(
  full: string,
  streamed: string,
  mayHaveHookPrefix: boolean,
): number | undefined {
  if (full.startsWith(streamed)) return streamed.length;
  if (mayHaveHookPrefix && full.endsWith(streamed)) return full.length;
  return undefined;
}
