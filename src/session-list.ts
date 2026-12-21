import type { SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import { SessionIndex } from "./session-index/session-index.js";
import { sanitizeTitle } from "./session-titles.js";

export async function mapSdkSessionList(
  sessions: readonly SDKSessionInfo[],
  requestedCwd: string | null | undefined,
) {
  // The SDK reads a session's cwd from the first 64 KB of its transcript
  // only. A first prompt with a larger image leaves no cwd there, so the SDK
  // lists the session without one. The session index also reads the end.
  const withoutCwd = sessions.filter((session) => !session.cwd).map(({ sessionId }) => sessionId);
  const indexed = await new SessionIndex().getSessions(withoutCwd);
  const cwds = new Map(indexed.map((row) => [row.sessionId, row.cwd]));
  return sessions.flatMap((session) => {
    const cwd = session.cwd || cwds.get(session.sessionId);
    if (!cwd) return [];
    return [
      {
        sessionId: session.sessionId,
        // A synced transcript can record a cwd from another machine.
        cwd: requestedCwd ?? cwd,
        title: sanitizeTitle(session.summary),
        updatedAt: new Date(session.lastModified).toISOString(),
      },
    ];
  });
}
