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
import { isMissing, readSubagentRecords } from "./subagent-history.js";
import { sleep } from "./utils.js";

/**
 * How long to wait for the transcript to hold a subagent's last calls. Claude
 * Code 2.1.355 writes them up to 100 ms after it reports the end of the run.
 */
const TRANSCRIPT_WAIT_MS = 1000;
const TRANSCRIPT_POLL_MS = 25;

type TokenUsageUpdate = Extract<SessionUpdate, { sessionUpdate: "token_usage" }>;
type ApiMessage = Pick<SDKAssistantMessage["message"], "id" | "model" | "usage">;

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
  /** By subagent, the ids of the calls that came since its last report. */
  private readonly unreported = new Map<string, Set<string>>();

  constructor(
    private readonly sessionId: string,
    private readonly logger: Logger,
  ) {}

  /**
   * The update for a call of the main conversation, when `message` ends it. The
   * counts of each `message_delta` replace the ones before. For an interrupted
   * call, Claude Code repeats the counts from the start of the call. A call that
   * did not stream (Claude Code's fallback when streaming fails) only has
   * `assistant` messages, each with the final counts. A subagent's call gives no
   * update, but {@link subagentCalls} then waits for it.
   */
  modelCall(message: SDKMessage): TokenUsageUpdate | undefined {
    if (message.type === "assistant") {
      const call = message.message;
      if (call.model === "<synthetic>") return undefined;
      if (message.agent_id !== undefined) {
        const calls = this.unreported.get(message.agent_id) ?? new Set();
        this.unreported.set(message.agent_id, calls.add(call.id));
        return undefined;
      }
      if (message.parent_tool_use_id !== null || call.id === this.call?.id) return undefined;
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
   * has the final counts, except for a call that a stop interrupted, but can get
   * the last calls only after the end. So this reads it again until it has each
   * call that {@link modelCall} saw, for at most {@link TRANSCRIPT_WAIT_MS}.
   * Empty for a subagent without a transcript.
   */
  async subagentCalls(agentId: string): Promise<TokenUsageUpdate[]> {
    const updates: TokenUsageUpdate[] = [];
    const awaited = this.unreported.get(agentId) ?? new Set();
    this.unreported.delete(agentId);
    const deadline = Date.now() + TRANSCRIPT_WAIT_MS;
    try {
      for (;;) {
        const records = await readSubagentRecords(this.sessionId, agentId);
        for (const record of records) {
          if (record.type !== "assistant") continue;
          // One record per content block, each with the counts of the whole call.
          const message = record.message as ApiMessage;
          awaited.delete(message.id);
          if (Date.parse(record.timestamp!) < this.createdAt) continue;
          if (message.model === "<synthetic>" || this.reported.has(message.id)) continue;
          this.reported.add(message.id);
          updates.push(tokenUsageUpdate(message));
        }
        // No records: the session stores no transcript.
        if (records.length === 0 || awaited.size === 0 || Date.now() >= deadline) break;
        await sleep(TRANSCRIPT_POLL_MS);
      }
    } catch (error) {
      if (!isMissing(error)) {
        this.logger.error(`Failed to read the token usage of subagent ${agentId}:`, error);
      }
    }
    return updates;
  }
}
