import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { getSessionMessages } from "@anthropic-ai/claude-agent-sdk";
import { stat, open } from "node:fs/promises";
import { compactionSummaryText, isCompactSummaryMessage } from "../context-compaction.js";
import { shownUserMessageContent } from "../session-cursors.js";
import { readHistoryAcrossCompactions, readTranscriptEntriesOf } from "../resumed-session.js";
import { fileVersion } from "../session-read.js";
import { messageIdForGrouping } from "../sdk-to-acp.js";
import { messageText } from "../session-failure-extension.js";
import { activeSessionMessages, readRewindPoint, rewindPointReadError } from "../session-rewind.js";
import { errorCode } from "./project-dirs.js";
import type { SessionLookupRow } from "./session-index.js";

export const TRANSCRIPT_TEXT_SNAPSHOT_KEY = "transcriptTextSnapshot";
export type TranscriptTextMode = "transcriptRevision" | "transcriptTextSnapshot";

type TranscriptMessage = { role: "user" | "assistant" | "compact_summary"; text: string };
type TranscriptText = {
  revision: string;
  messages?: TranscriptMessage[];
  truncated?: boolean;
};

// Bump when visibility, grouping or compaction-summary projection changes, including
// REPLAY_HIDDEN_META_ORIGIN_KINDS, stripLocalCommandMetadata (message-filters.ts),
// shownUserMessageContent (session-cursors.ts) and compactionSummaryText (context-compaction.ts).
const PROJECTION_VERSION = "1";

const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const MAX_PROJECTION_JSON_BYTES = 4 * 1024 * 1024;

export async function readTranscriptText(
  row: SessionLookupRow,
  mode: TranscriptTextMode,
  signal?: AbortSignal,
  logError?: (message: string, error: unknown) => void,
): Promise<TranscriptText | undefined> {
  try {
    signal?.throwIfAborted();
    const { initial, rewindPoint, revision } = await transcriptState(row);
    if (!initial.isFile()) return undefined;
    if (mode === "transcriptRevision") return { revision };
    if (initial.size > MAX_TRANSCRIPT_BYTES) return { revision, messages: [], truncated: true };

    const read = await readEntries(row.filePath, Number(initial.size), signal);
    const entries = read.entries;
    let truncated = read.truncated;
    const chain = await getSessionMessages(row.sessionId, {
      sessionStore: { append: async () => {}, load: async () => entries },
    });
    const history = await readHistoryAcrossCompactions(
      row.sessionId,
      activeSessionMessages(chain, rewindPoint),
      undefined,
      undefined,
      {
        records: entries,
        onIncomplete: (error) => {
          truncated = true;
          if (error !== undefined)
            logError?.(`Failed to recover compacted history of session ${row.sessionId}`, error);
        },
      },
    );
    signal?.throwIfAborted();
    const result = project(history);
    if (revision !== (await transcriptState(row)).revision) {
      throw RequestError.internalError(
        { reason: "transcriptChanged" },
        "The transcript changed during the read. Retry the request.",
      );
    }
    return { revision, messages: result.messages, truncated: truncated || result.truncated };
  } catch (error) {
    signal?.throwIfAborted();
    if (errorCode(error) === "ENOENT") return undefined;
    if (error instanceof RequestError) throw error;
    const rewindError = rewindPointReadError(row.sessionId, row.rewindTranscriptPath, error);
    if (rewindError) throw rewindError;
    logError?.(`Failed to read transcript text of session ${row.sessionId}`, error);
    throw RequestError.internalError(
      undefined,
      "Could not read the session transcript text. Retry the request.",
    );
  }
}

async function transcriptState(row: SessionLookupRow) {
  const initial = await bigintStat(row.filePath);
  const rewindPoint = await readRewindPoint(row.sessionId, undefined, {
    transcript: row.rewindTranscriptPath,
  });
  const revision = JSON.stringify([
    PROJECTION_VERSION,
    fileVersion(initial),
    rewindPoint?.resumeSessionAt,
    rewindPoint?.droppedPromptUuid,
  ]);
  return { initial, rewindPoint, revision };
}

function bigintStat(filePath: string) {
  return stat(filePath, { bigint: true });
}

async function readEntries(filePath: string, bytes: number, signal?: AbortSignal) {
  const file = await open(filePath);
  try {
    let truncated = false;
    const entries = await readTranscriptEntriesOf(filePath, file, bytes, {
      signal,
      onMalformedLine: () => {
        truncated = true;
      },
    });
    return { entries, truncated };
  } finally {
    await file.close();
  }
}

function project(history: Awaited<ReturnType<typeof getSessionMessages>>) {
  const groups = new Map<string, { role: TranscriptMessage["role"]; parts: string[] }>();
  let characters = 0;
  let truncated = false;
  for (const message of history) {
    if (message.parent_tool_use_id != null) continue;
    const payload = message.message as { model?: string; content?: unknown };
    const compact = isCompactSummaryMessage(message);
    if (!compact && payload.model === "<synthetic>") continue;
    const role = compact ? "compact_summary" : message.type;
    if (role !== "user" && role !== "assistant" && role !== "compact_summary") continue;
    const text = compact
      ? compactionSummaryText(messageText(payload) ?? "")
      : messageText({
          content: role === "user" ? shownUserMessageContent(message) : payload.content,
        });
    if (!text) continue;

    const id = `${role}:${messageIdForGrouping(message) ?? message.uuid}`;
    const existing = groups.get(id);
    // Bound intermediate text before making the serialized response.
    characters += text.length + (existing ? 0 : 48);
    if (characters > MAX_PROJECTION_JSON_BYTES) {
      groups.delete(id);
      truncated = true;
      break;
    }
    const group = existing ?? { role, parts: [] };
    group.parts.push(text);
    groups.set(id, group);
  }
  const messages: TranscriptMessage[] = [];
  let serializedBytes = 2;
  for (const { role, parts } of groups.values()) {
    const message = { role, text: parts.join("") };
    serializedBytes += Buffer.byteLength(JSON.stringify(message)) + 1;
    if (serializedBytes > MAX_PROJECTION_JSON_BYTES) {
      truncated = true;
      break;
    }
    messages.push(message);
  }
  return { messages, truncated };
}
