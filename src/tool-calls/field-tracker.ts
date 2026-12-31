import type { SessionNotification, ToolCallContent } from "@agentclientprotocol/sdk/unstable";

type SessionUpdate = SessionNotification["update"];

/**
 * The tool-call fields that a client overwrites when a `tool_call_update`
 * carries them. ACP replaces a present `content` or `locations` list as a
 * whole, and `rawInput` and `rawOutput` are whole values.
 */
const REPLACED_FIELDS = [
  "status",
  "title",
  "kind",
  "content",
  "locations",
  "rawInput",
  "rawOutput",
] as const;

type ReplacedField = (typeof REPLACED_FIELDS)[number];

/** Hooks also report workflow tools that never appear in the SDK stream. */
function stage<T>(pending: Map<string, T>, id: string, value: T): void {
  pending.set(id, value);
  if (pending.size > 64) pending.delete(pending.keys().next().value!);
}

interface EarlyHook {
  toolName: string;
  update?: SessionUpdate;
}

interface SentToolCall {
  /** The JSON of each replaced field that the client holds now. */
  fields: Map<ReplacedField, string>;
  /** The `_meta.claudeCode` and `_meta.jetbrains.air` keys that the client
   *  holds now, merged by key. */
  mergedMeta: Map<string, string>;
  /** True while an exact approval patch must not be replaced by a snippet. */
  contentPinned: boolean;
  /** True after the tool_result. The entry then waits only for the hook. */
  resultSeen: boolean;
}

/**
 * Remembers what the client holds for each open tool call, so that a
 * `tool_call_update` carries only the fields that changed.
 *
 * A client overwrites a field that an update carries and merges `_meta` by
 * key. An update that repeats a field value therefore only costs bandwidth,
 * and for a Write it repeats the whole file. The tracker drops such fields.
 * It never drops `_meta`, because a client appends `terminal_output_delta`
 * data.
 *
 * An entry starts at the `tool_call` and ends after both the tool_result and
 * the PostToolUse hook callback, or when the session is torn down.
 */
export class ToolCallFieldTracker {
  private readonly calls = new Map<string, SentToolCall>();
  private readonly earlyResults = new Map<string, EarlyHook>();
  private readonly previews = new Map<string, ToolCallContent[]>();

  /**
   * Records a `tool_call`, or removes the unchanged fields of a
   * `tool_call_update` and records the rest. A new call without content takes
   * its staged preview, pinned until a final result replaces it.
   *
   * Returns false when the update carries nothing new: no replaced field
   * remains, `_meta` has no key besides `claudeCode` and `jetbrains`, and
   * every `claudeCode` and `jetbrains.air` key repeats its value. The caller
   * then skips the update. An update for a tool call that the tracker does
   * not know passes through unchanged.
   *
   * `replacePinnedContent` lets the final result of the tool replace an exact
   * approval patch (see {@link pinContent}).
   */
  apply(update: SessionUpdate, options?: { replacePinnedContent?: boolean }): boolean {
    if (update.sessionUpdate === "tool_call") {
      const preview = update.content?.length ? undefined : this.previews.get(update.toolCallId);
      this.previews.delete(update.toolCallId);
      if (preview) update.content = preview;
      const entry: SentToolCall = {
        fields: new Map(),
        mergedMeta: new Map(),
        contentPinned: preview !== undefined,
        resultSeen: false,
      };
      this.calls.set(update.toolCallId, entry);
      for (const field of REPLACED_FIELDS) {
        const value = (update as Record<string, unknown>)[field];
        if (value !== undefined) entry.fields.set(field, JSON.stringify(value));
      }
      recordMergedMeta(entry, update._meta);
      return true;
    }
    if (update.sessionUpdate !== "tool_call_update") return true;
    const entry = this.calls.get(update.toolCallId);
    if (!entry) return true;

    const fields = update as Record<string, unknown>;
    let changed = false;
    for (const field of REPLACED_FIELDS) {
      const value = fields[field];
      if (value === undefined) continue;
      if (field === "content" && entry.contentPinned) {
        if (!options?.replacePinnedContent) {
          delete fields[field];
          continue;
        }
        entry.contentPinned = false;
      }
      const json = JSON.stringify(value);
      if (entry.fields.get(field) === json) {
        delete fields[field];
        continue;
      }
      entry.fields.set(field, json);
      changed = true;
    }
    const meta = update._meta;
    if (meta && Object.keys(meta).some((key) => !MERGED_META_NAMESPACES.has(key))) changed = true;
    if (recordMergedMeta(entry, meta)) changed = true;
    return changed;
  }

  /**
   * Keeps a pre-execution patch until the tool call is first published.
   *
   * A hook can beat the streamed tool use. Workflow tools can also run hooks
   * without ever streaming their use or result, so staging a preview must not
   * create a client-visible call. At most 64 previews wait; the oldest is
   * discarded when the limit is exceeded.
   */
  stagePreview(toolCallId: string, content: ToolCallContent[]): void {
    stage(this.previews, toolCallId, content);
  }

  /** Reserve the entry before rendering finishes so that deleting the call or
   * clearing the session while a patch is read also discards its report. */
  async stageHook(
    toolCallId: string,
    toolName: string,
    rendering: Promise<SessionUpdate | undefined>,
  ): Promise<void> {
    const entry: EarlyHook = { toolName };
    stage(this.earlyResults, toolCallId, entry);
    try {
      entry.update = await rendering;
    } finally {
      if (!entry.update && this.earlyResults.get(toolCallId) === entry) {
        this.earlyResults.delete(toolCallId);
      }
    }
  }

  takeHook(toolCallId: string, toolName: string): SessionUpdate | undefined {
    const result = this.earlyResults.get(toolCallId);
    this.earlyResults.delete(toolCallId);
    return result?.toolName === toolName ? result.update : undefined;
  }

  /**
   * Records the exact approval patch that the client shows for a tool call.
   *
   * The streamed tool input later refines the call with a standard diff of
   * the Edit snippet. That diff must not replace the exact patch, so the
   * content stays until an update passes `replacePinnedContent`.
   */
  pinContent(toolCallId: string, content: ToolCallContent[]): void {
    const entry = this.calls.get(toolCallId);
    if (!entry) return;
    entry.fields.set("content", JSON.stringify(content));
    entry.contentPinned = true;
  }

  /**
   * Marks the tool_result of a tool call. The entry ends now, or after the
   * PostToolUse hook callback when `hookPending` is true.
   */
  finishResult(toolCallId: string, hookPending: boolean): void {
    const entry = this.calls.get(toolCallId);
    if (!entry) return;
    if (hookPending) entry.resultSeen = true;
    else this.calls.delete(toolCallId);
  }

  /**
   * Marks the end of the PostToolUse hook callback of a tool call. The entry
   * ends when the tool_result was seen. Otherwise the tool_result ends it.
   */
  finishHook(toolCallId: string): void {
    if (this.calls.get(toolCallId)?.resultSeen) this.calls.delete(toolCallId);
  }

  /** Forgets one tool call. */
  delete(toolCallId: string): void {
    this.calls.delete(toolCallId);
    this.previews.delete(toolCallId);
    this.earlyResults.delete(toolCallId);
  }

  /** Forgets every tool call, when the session is torn down. */
  clear(): void {
    this.calls.clear();
    this.previews.clear();
    this.earlyResults.clear();
  }
}

/** The `_meta` namespaces that a client merges by key. */
const MERGED_META_NAMESPACES = new Set(["claudeCode", "jetbrains"]);

/** Merges the `claudeCode` and `jetbrains.air` keys of `meta`. Returns true
 *  when a key changed. */
function recordMergedMeta(
  entry: SentToolCall,
  meta: Record<string, unknown> | null | undefined,
): boolean {
  let changed = false;
  const record = (key: string, value: unknown) => {
    const json = JSON.stringify(value);
    if (entry.mergedMeta.get(key) === json) return;
    entry.mergedMeta.set(key, json);
    changed = true;
  };
  const merge = (prefix: string, values: unknown) => {
    if (!values || typeof values !== "object" || Array.isArray(values)) return;
    for (const [key, value] of Object.entries(values)) record(prefix + key, value);
  };
  merge("claudeCode.", meta?.claudeCode);
  const jetbrains = meta?.jetbrains;
  if (jetbrains && typeof jetbrains === "object" && !Array.isArray(jetbrains)) {
    for (const [key, value] of Object.entries(jetbrains)) {
      if (key === "air") merge("jetbrains.air.", value);
      else record(`jetbrains.${key}`, value);
    }
  }
  return changed;
}
