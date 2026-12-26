import { createHash, randomBytes, type UUID } from "node:crypto";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { getSessionMessages } from "@anthropic-ai/claude-agent-sdk";
import type { Logger } from "../logger.js";
import { readHistoryAcrossCompactions } from "../resumed-session.js";
import { cutAtRewindPoint } from "../session-rewind.js";

/** A fresh message ID and the optional prefix used to find an earlier insertion. */
export interface PromptAttempt {
  uuid: UUID;
  keyPrefix?: string;
}

/**
 * Keeps pending and successful responses until the session closes or the connection ends.
 * This includes local commands that Claude Code never saves in the transcript.
 */
export class PromptKeys {
  private readonly responses = new Map<string, Promise<v2.PromptResponse>>();

  constructor(private readonly sessionId: string) {}

  /** Share the response with retries. A failure leaves the key free for another attempt. */
  submitOnce(
    key: string,
    submit: (attempt: PromptAttempt) => Promise<v2.PromptResponse>,
  ): Promise<v2.PromptResponse> {
    const keyPrefix = promptKeyPrefix(this.sessionId, key);
    const existing = this.responses.get(keyPrefix);
    if (existing) return existing;

    // Claude Code can ignore a UUID it has seen, even if the prompt was cancelled.
    // A random final group gives each new attempt its own ID across restarts.
    const response = submit({
      keyPrefix,
      uuid: `${keyPrefix}-${randomBytes(6).toString("hex")}` as UUID,
    });
    this.responses.set(keyPrefix, response);
    void response.catch(() => this.responses.delete(keyPrefix));
    return response;
  }

  /** Index user messages by key prefix, including those saved before compaction. */
  async readStoredIds(cwd: string, logger: Logger): Promise<Map<string, string>> {
    const history = await getSessionMessages(this.sessionId, { dir: cwd });
    const messages = await readHistoryAcrossCompactions(
      this.sessionId,
      await cutAtRewindPoint(this.sessionId, history, logger),
      logger,
      cwd,
      { strict: true },
    );
    const ids = new Map<string, string>();
    for (const { type, uuid } of messages) {
      if (type === "user") ids.set(uuid.slice(0, uuid.lastIndexOf("-")), uuid);
    }
    return ids;
  }
}

/**
 * Hash the session ID with the key so a fork can use the same key independently.
 * The first four UUID groups also match older IDs that ended in an attempt counter.
 */
function promptKeyPrefix(sessionId: string, key: string): string {
  const hex = createHash("sha256").update(`${sessionId}\n${key}`).digest("hex");
  // Set the UUID variant bits to 10 as specified in RFC 9562.
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `8${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
  ].join("-");
}
