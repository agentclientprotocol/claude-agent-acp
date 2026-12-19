/**
 * Per-subagent ACP v2 `token_usage` tracking (Token Usage RFD).
 *
 * Each child subagent owns one {@link SubagentUsageTracker} that turns its SDK
 * messages (`stream_event`, `assistant`, `task_progress`, `task_notification`)
 * into deduplicated `token_usage` updates for that child's `sessionId`.
 *
 * Claude Code can report one model call several times: `message_start` and
 * `message_delta` during streaming, one `assistant` frame per completed content
 * block sharing `message.id`, and cumulative `total_tokens` summaries on
 * `task_progress` and `task_notification`. Tracking per-call high-water marks
 * against what was already emitted ensures each token is reported at most once.
 */
import type {
  SDKAssistantMessage,
  SDKPartialAssistantMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { totalTokens, ZERO_USAGE, type UsageSnapshot } from "../session-usage.js";

/**
 * Token counts of an ACP v2 `token_usage` update (Token Usage RFD).
 *
 * `inputTokens` includes cached read and cache write tokens, and when both
 * `inputTokens` and `outputTokens` are present, `totalTokens` equals their sum.
 */
export type AcpTokenUsage = {
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
};

/**
 * ACP v2 `token_usage` session update payload.
 *
 * `@agentclientprotocol/sdk` 2.15.0 does not yet include the unstable
 * `token_usage` variant in its generated TypeScript union, though its draft v2
 * JSON schema and Zod parser both accept and preserve it via the open
 * `SessionUpdate` variant.
 */
export type TokenUsageUpdate = {
  sessionUpdate: "token_usage";
  usage: AcpTokenUsage;
  model?: string;
};

type CallState = {
  model: string | undefined;
  usage: UsageSnapshot;
  emitted: UsageSnapshot;
  finalized: boolean;
};

/** Cap remembered call ids per child so long-lived resumed subagents stay bounded. */
const MAX_TRACKED_CALLS = 64;

export class SubagentUsageTracker {
  private readonly calls = new Map<string, CallState>();
  private activeStreamId: string | undefined;
  private pendingAssistantId: string | undefined;
  private anonymousCounter = 0;
  private runDetailedSeen = false;
  private runFallbackEmitted = 0;
  private pendingTaskTokens = 0;

  /** Starts a fresh run of a resumed subagent while keeping prior call ids deduplicated. */
  startRun(): void {
    this.activeStreamId = undefined;
    this.pendingAssistantId = undefined;
    this.runDetailedSeen = false;
    this.runFallbackEmitted = 0;
    this.pendingTaskTokens = 0;
  }

  /** Tracks streaming API usage on a child's `stream_event`. */
  streamEvent(message: SDKPartialAssistantMessage): TokenUsageUpdate[] {
    const { event } = message;
    switch (event.type) {
      case "message_start": {
        if (event.message.model === "<synthetic>") {
          return [];
        }
        const updates = this.flushOpenCalls();
        const id = event.message.id || `anonymous:${++this.anonymousCounter}`;
        const incoming = normalizeSnapshot(event.message.usage);
        if (totalTokens(incoming) > 0) {
          this.runDetailedSeen = true;
        }
        const call = this.getOrCreateCall(id, event.message.model);
        mergeMax(call.usage, incoming);
        this.activeStreamId = id;
        return updates;
      }
      case "message_delta": {
        if (this.activeStreamId === undefined) {
          return [];
        }
        const call = this.calls.get(this.activeStreamId);
        if (!call) {
          return [];
        }
        const incoming: UsageSnapshot = {
          input_tokens:
            event.usage.input_tokens != null
              ? finiteNonNegative(event.usage.input_tokens)
              : call.usage.input_tokens,
          output_tokens: finiteNonNegative(event.usage.output_tokens),
          cache_read_input_tokens:
            event.usage.cache_read_input_tokens != null
              ? finiteNonNegative(event.usage.cache_read_input_tokens)
              : call.usage.cache_read_input_tokens,
          cache_creation_input_tokens:
            event.usage.cache_creation_input_tokens != null
              ? finiteNonNegative(event.usage.cache_creation_input_tokens)
              : call.usage.cache_creation_input_tokens,
        };
        mergeMax(call.usage, incoming);
        if (totalTokens(call.usage) > 0) {
          this.runDetailedSeen = true;
        }
        call.finalized = true;
        const emitted = this.emitCallDelta(call);
        return emitted ? [emitted] : [];
      }
      case "message_stop": {
        if (this.activeStreamId === undefined) {
          return [];
        }
        const call = this.calls.get(this.activeStreamId);
        this.activeStreamId = undefined;
        if (!call) {
          return [];
        }
        call.finalized = true;
        const emitted = this.emitCallDelta(call);
        return emitted ? [emitted] : [];
      }
      default:
        return [];
    }
  }

  /** Tracks API usage on a child's consolidated or per-block `assistant` message. */
  assistant(message: SDKAssistantMessage): TokenUsageUpdate[] {
    if (message.message.model === "<synthetic>") {
      return [];
    }
    const incoming = normalizeSnapshot(message.message.usage);
    if (totalTokens(incoming) === 0) {
      return [];
    }
    this.runDetailedSeen = true;
    const model = usableModel(message.message.model);
    const id = message.message.id || undefined;
    if (id === undefined) {
      const updates = this.flushOpenCalls();
      const emitted = toDetailedTokenUsage(incoming, model);
      if (emitted) {
        updates.push(emitted);
      }
      return updates;
    }
    if (this.activeStreamId === id) {
      const call = this.calls.get(id);
      if (call) {
        if (!call.model && model) {
          call.model = model;
        }
        mergeMax(call.usage, incoming);
      }
      return [];
    }
    const existing = this.calls.get(id);
    if (existing) {
      if (!existing.model && model) {
        existing.model = model;
      }
      mergeMax(existing.usage, incoming);
      if (existing.finalized || message.message.stop_reason != null) {
        existing.finalized = true;
        if (this.pendingAssistantId === id) {
          this.pendingAssistantId = undefined;
        }
        const emitted = this.emitCallDelta(existing);
        return emitted ? [emitted] : [];
      }
      return [];
    }
    const updates = this.flushOpenCalls();
    const call = this.getOrCreateCall(id, model);
    mergeMax(call.usage, incoming);
    if (message.message.stop_reason != null) {
      call.finalized = true;
      const emitted = this.emitCallDelta(call);
      if (emitted) {
        updates.push(emitted);
      }
    } else {
      this.pendingAssistantId = id;
    }
    return updates;
  }

  /** A child `user` message (tool results) proves any prior assistant call finished. */
  userMessage(): TokenUsageUpdate[] {
    return this.flushOpenCalls();
  }

  /**
   * Records `task_progress.usage.total_tokens`. Emits a `totalTokens`-only
   * fallback delta only when the child is announced and no detailed per-call
   * usage has arrived in this run.
   */
  taskProgress(totalTokensReported: number | undefined, announced: boolean): TokenUsageUpdate[] {
    this.noteTaskTotal(totalTokensReported);
    if (!announced || this.runDetailedSeen) {
      return [];
    }
    return this.flushFallback();
  }

  /** Records `task_notification.usage.total_tokens` for fallback reconciliation at run end. */
  noteTaskNotification(totalTokensReported: number | undefined): void {
    this.noteTaskTotal(totalTokensReported);
  }

  /** Emits any fallback `totalTokens` delta when no detailed per-call usage was seen. */
  flushFallback(): TokenUsageUpdate[] {
    if (this.runDetailedSeen) {
      return [];
    }
    const delta = this.pendingTaskTokens - this.runFallbackEmitted;
    if (delta <= 0) {
      return [];
    }
    this.runFallbackEmitted = this.pendingTaskTokens;
    return [{ sessionUpdate: "token_usage", usage: { totalTokens: delta } }];
  }

  /** Flushes any in-flight call usage and, if no detailed usage arrived, any task-total fallback. */
  endRun(): TokenUsageUpdate[] {
    const updates = this.flushOpenCalls();
    if (!this.runDetailedSeen) {
      updates.push(...this.flushFallback());
    }
    return updates;
  }

  private noteTaskTotal(totalTokensReported: number | undefined): void {
    const total = finiteNonNegative(totalTokensReported);
    if (total > this.pendingTaskTokens) {
      this.pendingTaskTokens = total;
    }
  }

  private getOrCreateCall(id: string, model: string | undefined): CallState {
    const existing = this.calls.get(id);
    if (existing) {
      const normalized = usableModel(model);
      if (!existing.model && normalized) {
        existing.model = normalized;
      }
      return existing;
    }
    if (this.calls.size >= MAX_TRACKED_CALLS) {
      const oldest = this.calls.keys().next().value;
      if (oldest !== undefined) {
        this.calls.delete(oldest);
      }
    }
    const created: CallState = {
      model: usableModel(model),
      usage: { ...ZERO_USAGE },
      emitted: { ...ZERO_USAGE },
      finalized: false,
    };
    this.calls.set(id, created);
    return created;
  }

  private flushOpenCalls(): TokenUsageUpdate[] {
    const updates: TokenUsageUpdate[] = [];
    for (const id of [this.activeStreamId, this.pendingAssistantId]) {
      if (id === undefined) {
        continue;
      }
      const call = this.calls.get(id);
      if (!call) {
        continue;
      }
      call.finalized = true;
      const emitted = this.emitCallDelta(call);
      if (emitted) {
        updates.push(emitted);
      }
    }
    this.activeStreamId = undefined;
    this.pendingAssistantId = undefined;
    return updates;
  }

  private emitCallDelta(call: CallState): TokenUsageUpdate | undefined {
    const delta: UsageSnapshot = {
      input_tokens: Math.max(0, call.usage.input_tokens - call.emitted.input_tokens),
      output_tokens: Math.max(0, call.usage.output_tokens - call.emitted.output_tokens),
      cache_read_input_tokens: Math.max(
        0,
        call.usage.cache_read_input_tokens - call.emitted.cache_read_input_tokens,
      ),
      cache_creation_input_tokens: Math.max(
        0,
        call.usage.cache_creation_input_tokens - call.emitted.cache_creation_input_tokens,
      ),
    };
    call.emitted = { ...call.usage };
    return toDetailedTokenUsage(delta, call.model);
  }
}

function toDetailedTokenUsage(
  delta: UsageSnapshot,
  model: string | undefined,
): TokenUsageUpdate | undefined {
  const inputTokens =
    delta.input_tokens + delta.cache_read_input_tokens + delta.cache_creation_input_tokens;
  const outputTokens = delta.output_tokens;
  const total = inputTokens + outputTokens;
  if (total <= 0) {
    return undefined;
  }
  const usage: AcpTokenUsage = {
    totalTokens: total,
    inputTokens,
    outputTokens,
    ...(delta.cache_read_input_tokens > 0
      ? { cachedReadTokens: delta.cache_read_input_tokens }
      : {}),
    ...(delta.cache_creation_input_tokens > 0
      ? { cachedWriteTokens: delta.cache_creation_input_tokens }
      : {}),
  };
  return {
    sessionUpdate: "token_usage",
    usage,
    ...(model ? { model } : {}),
  };
}

function normalizeSnapshot(
  usage:
    | {
        input_tokens?: number | null;
        output_tokens?: number | null;
        cache_read_input_tokens?: number | null;
        cache_creation_input_tokens?: number | null;
      }
    | undefined,
): UsageSnapshot {
  if (!usage) {
    return { ...ZERO_USAGE };
  }
  return {
    input_tokens: finiteNonNegative(usage.input_tokens),
    output_tokens: finiteNonNegative(usage.output_tokens),
    cache_read_input_tokens: finiteNonNegative(usage.cache_read_input_tokens),
    cache_creation_input_tokens: finiteNonNegative(usage.cache_creation_input_tokens),
  };
}

function mergeMax(target: UsageSnapshot, incoming: UsageSnapshot): void {
  if (incoming.input_tokens > target.input_tokens) {
    target.input_tokens = incoming.input_tokens;
  }
  if (incoming.output_tokens > target.output_tokens) {
    target.output_tokens = incoming.output_tokens;
  }
  if (incoming.cache_read_input_tokens > target.cache_read_input_tokens) {
    target.cache_read_input_tokens = incoming.cache_read_input_tokens;
  }
  if (incoming.cache_creation_input_tokens > target.cache_creation_input_tokens) {
    target.cache_creation_input_tokens = incoming.cache_creation_input_tokens;
  }
}

function finiteNonNegative(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.trunc(value);
}

function usableModel(model: string | undefined): string | undefined {
  return model && model !== "<synthetic>" ? model : undefined;
}
