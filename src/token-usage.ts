/**
 * Token usage as the token usage RFD of ACP reports it
 * (https://agentclientprotocol.com/rfds/token-usage): a `token_usage` update
 * per model call, and a session's running total (`cumulativeUsage`). Shared by
 * the v1 core and the v2 core.
 */
import type { CumulativeUsage, SessionUpdate, Usage } from "@agentclientprotocol/sdk/unstable";
import type { ModelUsage, SDKAssistantMessage, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Logger } from "./logger.js";
import {
  addTallies,
  normalizeModelUsage,
  snapshotAfterDelta,
  snapshotFromUsage,
  tallyTotal,
  usageTally,
  type AccumulatedUsage,
} from "./session-usage.js";
import { readSubagentRecords } from "./subagent-history.js";
import { tailOf } from "./subagent-status.js";
import { sleep } from "./utils.js";

/**
 * How long to wait for the last call of a subagent's run in its transcript.
 * Claude Code (2.1.327 to 2.1.357) writes it 5 to 90 ms after it reports the end.
 */
const TRANSCRIPT_WAIT_MS = 1000;

type TokenUsageUpdate = Extract<SessionUpdate, { sessionUpdate: "token_usage" }>;
type ApiMessage = Pick<SDKAssistantMessage["message"], "id" | "model" | "usage">;

/** Per-model cumulative usage of one subagent run across its API calls. */
export type SubagentModelUsage = Usage & {
  model: string;
  cachedWrite5mTokens?: number;
  cachedWrite1hTokens?: number;
};

/** Cumulative token usage of one subagent, attributed to its launching tool call. */
export type SubagentUsageReport = {
  toolUseId?: string;
  agentId: string;
  models: SubagentModelUsage[];
};

type SubagentModelAccumulator = {
  tally: AccumulatedUsage;
  thoughtTokens: number;
  hasThought: boolean;
  cachedWrite5mTokens: number;
  cachedWrite1hTokens: number;
  hasCacheCreation: boolean;
};

type UsageWithDetails = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  output_tokens_details?: { thinking_tokens?: number | null } | null;
  cache_creation?: {
    ephemeral_5m_input_tokens?: number | null;
    ephemeral_1h_input_tokens?: number | null;
  } | null;
  iterations?: unknown;
};

function emptyModelAccumulator(): SubagentModelAccumulator {
  return {
    tally: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 },
    thoughtTokens: 0,
    hasThought: false,
    cachedWrite5mTokens: 0,
    cachedWrite1hTokens: 0,
    hasCacheCreation: false,
  };
}

function addUsageToAccumulator(acc: SubagentModelAccumulator, usage: UsageWithDetails): void {
  acc.tally = addTallies(acc.tally, usageTally(usage));
  const thinking = usage.output_tokens_details?.thinking_tokens;
  if (typeof thinking === "number" && Number.isFinite(thinking)) {
    acc.thoughtTokens += thinking;
    acc.hasThought = true;
  }
  const creation = usage.cache_creation;
  if (creation && typeof creation === "object") {
    const fiveMin = creation.ephemeral_5m_input_tokens;
    const oneHour = creation.ephemeral_1h_input_tokens;
    if (typeof fiveMin === "number" && Number.isFinite(fiveMin)) {
      acc.cachedWrite5mTokens += fiveMin;
      acc.hasCacheCreation = true;
    }
    if (typeof oneHour === "number" && Number.isFinite(oneHour)) {
      acc.cachedWrite1hTokens += oneHour;
      acc.hasCacheCreation = true;
    }
  }
}

/** ACP counts the cached tokens as part of `inputTokens`. Claude Code counts them apart. */
function acpUsage(tally: AccumulatedUsage): Usage {
  const { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens } = tally;
  return {
    totalTokens: tallyTotal(tally),
    inputTokens: inputTokens + cachedReadTokens + cachedWriteTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
  };
}

function tokenUsageUpdate({ model, usage }: ApiMessage): TokenUsageUpdate {
  return {
    sessionUpdate: "token_usage",
    model,
    usage: {
      ...acpUsage(usageTally(usage)),
      thoughtTokens: usage.output_tokens_details?.thinking_tokens,
    },
  };
}

/**
 * The running total of a session from a result's `modelUsage`, which also
 * counts its subagents, compactions and other internal calls, and goes on from
 * the transcript's total after a resume. Without `thoughtTokens`: Claude Code's
 * count leaves out the turns that ran on a version that did not record it.
 */
export function cumulativeUsage(modelUsage: Record<string, ModelUsage>): CumulativeUsage {
  const models = Object.entries(normalizeModelUsage(modelUsage));
  return {
    ...acpUsage(models.map(([, tally]) => tally).reduce(addTallies, usageTally({}))),
    models: models.map(([model, tally]) => ({ model, usage: acpUsage(tally) })),
  };
}

/** The `token_usage` updates of one session, each model call once. */
export class TokenUsageReports {
  /** A subagent's calls before it are history, such as those of a resumed session. */
  private readonly createdAt = Date.now();
  /** The main conversation's latest call. */
  private call: ApiMessage | undefined;
  /** The ids of the reported subagent calls. */
  private readonly reported = new Set<string>();
  /** Cumulative per-model totals of each subagent's calls in this session. */
  private readonly subagentModels = new Map<string, Map<string, SubagentModelAccumulator>>();
  /** Number of subagent calls already published in {@link takeSubagentUsage}, by agent id. */
  private readonly reportedSubagentCalls = new Map<string, number>();
  /** Total distinct subagent calls recorded, by agent id. */
  private readonly subagentCallCounts = new Map<string, number>();

  constructor(
    private readonly sessionId: string,
    private readonly logger: Logger,
  ) {}

  /**
   * The update for a call of the main conversation, when `message` ends it. The
   * counts of each `message_delta` replace the ones before. For an interrupted
   * call, Claude Code repeats the counts from the start of the call. A call that
   * did not stream (Claude Code's fallback when streaming fails) only has
   * `assistant` messages, each with the final counts.
   */
  modelCall(message: SDKMessage): TokenUsageUpdate | undefined {
    if (message.type === "assistant" && message.parent_tool_use_id === null) {
      const call = message.message;
      if (call.model === "<synthetic>" || call.id === this.call?.id) return undefined;
      this.call = call;
      return tokenUsageUpdate(call);
    }
    if (message.type !== "stream_event" || message.parent_tool_use_id !== null) return undefined;
    const { event } = message;
    if (event.type === "message_start") {
      this.call = event.message;
    } else if (event.type === "message_delta" && this.call) {
      const { output_tokens_details } = event.usage;
      const usage = snapshotAfterDelta(snapshotFromUsage(this.call.usage), event.usage);
      this.call = { ...this.call, usage: { ...this.call.usage, ...usage, output_tokens_details } };
    } else if (event.type === "message_stop" && this.call) {
      return tokenUsageUpdate(this.call);
    }
    return undefined;
  }

  /**
   * The updates for the calls of the subagent `agentId` that no earlier update
   * reported, from its transcript, once Claude Code reports the end of its run.
   * Claude Code streams no events for a subagent, and the output count of its
   * `assistant` messages is the one from the start of the call. The transcript
   * has the final counts, except for a call that a stop interrupted. The last
   * call of a completed run can come after the end, so this then reads the
   * transcript again until it ends the turn, for at most {@link TRANSCRIPT_WAIT_MS}.
   * Empty for a subagent without a transcript.
   */
  async subagentCalls(agentId: string, status: string): Promise<TokenUsageUpdate[]> {
    const updates: TokenUsageUpdate[] = [];
    const deadline = Date.now() + TRANSCRIPT_WAIT_MS;
    try {
      let records = await readSubagentRecords(this.sessionId, agentId);
      while (
        status === "completed" &&
        records &&
        !tailOf(records).turnEnded &&
        Date.now() < deadline
      ) {
        await sleep(25);
        records = await readSubagentRecords(this.sessionId, agentId);
      }
      for (const record of records ?? []) {
        if (record.type !== "assistant" || Date.parse(record.timestamp!) < this.createdAt) continue;
        // One record per content block, each with the counts of the whole call.
        const message = record.message as ApiMessage;
        if (message.model === "<synthetic>" || this.reported.has(message.id)) continue;
        this.reported.add(message.id);
        this.recordSubagentUsage(agentId, message);
        updates.push(tokenUsageUpdate(message));
      }
    } catch (error) {
      this.logger.error(`Failed to read the token usage of subagent ${agentId}:`, error);
    }
    return updates;
  }

  /**
   * Returns `agentId`'s cumulative per-model usage if new calls arrived since
   * the previous report, so a duplicate end (`task_updated` +
   * `task_notification`) emits once while a resumed run emits the updated total.
   */
  takeSubagentUsage(agentId: string, toolUseId?: string): SubagentUsageReport | undefined {
    const byModel = this.subagentModels.get(agentId);
    const totalCalls = this.subagentCallCounts.get(agentId) ?? 0;
    if (!byModel || byModel.size === 0 || totalCalls === 0) return undefined;
    if (this.reportedSubagentCalls.get(agentId) === totalCalls) return undefined;
    this.reportedSubagentCalls.set(agentId, totalCalls);
    return {
      ...(toolUseId ? { toolUseId } : {}),
      agentId,
      models: [...byModel.entries()].map(([model, acc]) => ({
        model,
        ...acpUsage(acc.tally),
        ...(acc.hasThought ? { thoughtTokens: acc.thoughtTokens } : {}),
        ...(acc.hasCacheCreation
          ? {
              cachedWrite5mTokens: acc.cachedWrite5mTokens,
              cachedWrite1hTokens: acc.cachedWrite1hTokens,
            }
          : {}),
      })),
    };
  }

  private recordSubagentUsage(agentId: string, message: ApiMessage): void {
    let byModel = this.subagentModels.get(agentId);
    if (!byModel) {
      byModel = new Map();
      this.subagentModels.set(agentId, byModel);
    }
    this.subagentCallCounts.set(agentId, (this.subagentCallCounts.get(agentId) ?? 0) + 1);
    const usage = message.usage as unknown as UsageWithDetails;
    const add = (model: string, entry: UsageWithDetails) => {
      let acc = byModel!.get(model);
      if (!acc) {
        acc = emptyModelAccumulator();
        byModel!.set(model, acc);
      }
      addUsageToAccumulator(acc, entry);
    };
    add(message.model, usage);
    // Only the advisor's calls are missing from the counts of `usage` itself. A
    // `message` or `fallback_message` entry repeats a part of them.
    if (Array.isArray(usage.iterations)) {
      for (const iteration of usage.iterations) {
        if (!iteration || typeof iteration !== "object") continue;
        const entry = iteration as UsageWithDetails & { type?: unknown; model?: unknown };
        if (entry.type === "advisor_message" && typeof entry.model === "string") {
          add(entry.model, entry);
        }
      }
    }
  }
}
