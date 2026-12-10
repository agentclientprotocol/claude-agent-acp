import type { ToolCallContent } from "@agentclientprotocol/sdk/unstable";

/**
 * Max lines of text a tool card shows, from `CLAUDE_ACP_TOOL_PREVIEW_LINES`.
 * Unset or not a non-negative integer → `undefined` (show everything). `0`
 * shows only a line count. Read on every call so a changed env var takes
 * effect without a restart.
 */
export function toolPreviewLines(
  raw = process.env.CLAUDE_ACP_TOOL_PREVIEW_LINES,
): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return undefined;
  return Number.parseInt(raw, 10);
}

/** A text wrapped in one markdown code fence, as `markdownEscape` writes it. */
const FENCED = /^(`{3,}[^\n]*)\n([\s\S]*)\n(`{3,})$/;

/**
 * Cuts `text` to its first `limit` lines and notes how many were hidden, e.g.
 * "[40 more lines hidden]". A fenced text keeps its fence around the kept
 * lines and the note. With `limit` 0 the result is only "[N lines hidden]",
 * without a fence. Returns `text` unchanged when `limit` is undefined or the
 * text fits.
 */
export function previewText(text: string, limit: number | undefined): string {
  if (limit === undefined) return text;
  const fenced = FENCED.exec(text);
  // A trailing newline ends the last line; it is not an extra line.
  const body = (fenced ? fenced[2] : text).replace(/\r?\n$/, "");
  const lines = body.split("\n");
  if (lines.length <= limit) return text;
  const hidden = lines.length - limit;
  const plural = hidden === 1 ? "" : "s";
  if (limit === 0) return `[${hidden} line${plural} hidden]`;
  const kept = lines.slice(0, limit).join("\n") + `\n[${hidden} more line${plural} hidden]`;
  return fenced ? `${fenced[1]}\n${kept}\n${fenced[3]}` : kept;
}

/**
 * Applies `CLAUDE_ACP_TOOL_PREVIEW_LINES` to the text blocks of tool card
 * content. Diffs, terminals, images and other blocks pass through: the client
 * draws a diff from its full old and new text, so a cut diff would show wrong
 * changes.
 */
export function previewContent(
  items: ToolCallContent[],
  limit = toolPreviewLines(),
): ToolCallContent[] {
  if (limit === undefined) return items;
  return items.map((item) =>
    item.type === "content" && item.content.type === "text"
      ? { ...item, content: { ...item.content, text: previewText(item.content.text, limit) } }
      : item,
  );
}
