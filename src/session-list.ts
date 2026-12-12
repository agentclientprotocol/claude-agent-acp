import type { SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import { sanitizeTitle } from "./session-titles.js";

export function mapSdkSessionList(
  sessions: readonly SDKSessionInfo[],
  requestedCwd: string | null | undefined,
) {
  return sessions.flatMap((session) => {
    if (!session.cwd) return [];
    return [
      {
        sessionId: session.sessionId,
        // A synced transcript can record a cwd from another machine.
        cwd: requestedCwd ?? session.cwd,
        title: sanitizeTitle(session.summary),
        updatedAt: new Date(session.lastModified).toISOString(),
      },
    ];
  });
}
