/**
 * ACP's `session/archive`, `session/unarchive` and the `archived` filter of
 * `session/list` (unstable), on v1 and v2, by Claude Code's own archive mark:
 * a session archived here is archived in Claude Code's other surfaces too.
 * Claude Code unarchives a session when it gets a prompt.
 *
 * An AIR client is not offered them. It archives by the session's title (see
 * `session-index/archive-title.ts`).
 */
import { RequestError, type SessionInfo } from "@agentclientprotocol/sdk/unstable";
import { archiveSession, unarchiveSession } from "@anthropic-ai/claude-agent-sdk";
import type { SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import { isSessionId } from "./paths.js";
import { isSdkNotFound } from "./session-index/service.js";
import { mapSdkSessionList } from "./session-list.js";

/** `{}` offers both methods, the list filter and `SessionInfo.archived`. */
export const SESSION_ARCHIVE_CAPABILITY = {};

/**
 * Archives or unarchives a stored session. One that was never prompted has no
 * transcript to mark, and fails as an unknown session does.
 */
export async function setArchived(sessionId: string, archived: boolean): Promise<void> {
  if (!isSessionId(sessionId)) throw RequestError.sessionNotFound(sessionId);
  try {
    await (archived ? archiveSession : unarchiveSession)(sessionId);
  } catch (error) {
    throw isSdkNotFound(error) ? RequestError.sessionNotFound(sessionId) : error;
  }
}

/** Refuses a filter this adapter does not know, as ACP asks. */
export function assertArchivedFilter(filter: string | null | undefined): void {
  if (filter == null || ["exclude", "include", "only"].includes(filter)) return;
  throw RequestError.invalidParams({ archived: filter }, `Unknown \`archived\` filter: ${filter}`);
}

/**
 * One page of stored sessions, by archive state. The SDK cannot filter, so a
 * page may hold fewer sessions than its size, and still name a next one.
 */
export async function mapByArchive(
  page: readonly SDKSessionInfo[],
  cwd: string | null | undefined,
  filter: string | null | undefined,
): Promise<SessionInfo[]> {
  const archived = new Map(page.map((session) => [session.sessionId, session.archived === true]));
  const sessions = await mapSdkSessionList(page, cwd);
  return sessions
    .map((session) => ({ ...session, archived: archived.get(session.sessionId) === true }))
    .filter((session) => filter === "include" || session.archived === (filter === "only"));
}
