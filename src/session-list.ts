import { readdir } from "node:fs/promises";
import * as path from "node:path";
import type { SessionInfo } from "@agentclientprotocol/sdk/unstable";
import type { SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import { isSessionId, projectsRoot } from "./paths.js";
import {
  canonicalPath,
  encodeProjectPath,
  longProjectPrefix,
} from "./session-index/project-dirs.js";
import { SessionIndex } from "./session-index/session-index.js";
import { isBackgroundTranscript } from "./session-index/transcript-scan.js";
import { sanitizeTitle } from "./session-titles.js";

const READ_BATCH_SIZE = 16;
type StoredSession = SDKSessionInfo & { cwd: string };

async function readInBatches<T>(items: T[], read: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += READ_BATCH_SIZE) {
    await Promise.all(items.slice(i, i + READ_BATCH_SIZE).map(read));
  }
}

/** The SDK does not say which copy it listed. A filename must be unique
 *  across all directories sharing the prefix, including the SDK's own. */
async function findUniqueTranscripts(root: string, dirs: string[], rows: StoredSession[]) {
  const wanted = new Set(rows.map((row) => `${row.sessionId}.jsonl`));
  const matches = new Map<string, string | undefined>();
  let complete = true;
  await readInBatches(dirs, async (dir) => {
    const names = await readdir(path.join(root, dir)).catch(() => undefined);
    if (!names) {
      complete = false;
      return;
    }
    for (const name of names) {
      if (wanted.has(name)) matches.set(name, matches.has(name) ? undefined : dir);
    }
  });
  return complete ? matches : undefined;
}

/** The visible rows of one SDK page, in SDK order. */
export async function mapSdkSessionList(
  sessions: readonly SDKSessionInfo[],
  requestedCwd: string | null | undefined,
): Promise<SessionInfo[]> {
  // The SDK reads a session's cwd from the first 64 KB of its transcript
  // only. A first prompt with a larger image leaves no cwd there, so the SDK
  // lists the session without one. The session index also reads the end.
  const withoutCwd = sessions.filter((session) => !session.cwd).map(({ sessionId }) => sessionId);
  const indexed = await new SessionIndex().getSessions(withoutCwd);
  const cwds = new Map(indexed.map((row) => [row.sessionId, row.cwd]));
  const rows: StoredSession[] = [];
  for (const session of sessions) {
    const cwd = session.cwd || cwds.get(session.sessionId);
    if (cwd) rows.push({ ...session, cwd });
  }
  if (rows.length === 0) return [];
  const background = await findBackgroundSessions(rows, requestedCwd);
  return rows.map((session) => ({
    sessionId: session.sessionId,
    // A synced transcript can record a cwd from another machine.
    cwd: requestedCwd ?? session.cwd,
    title: sanitizeTitle(session.summary),
    updatedAt: new Date(session.lastModified).toISOString(),
    ...(background.has(session) && { _meta: { claudeCode: { background: true } } }),
  }));
}

async function findBackgroundSessions(rows: StoredSession[], requestedCwd?: string | null) {
  // The SDK looks up a filtered list by its real path. A synced transcript
  // can still report the cwd of the machine it came from.
  const project = requestedCwd ? encodeProjectPath(await canonicalPath(requestedCwd)) : undefined;
  const root = projectsRoot();
  const files: { row: StoredSession; dir: string }[] = [];
  const longPaths = new Map<string, StoredSession[]>();
  for (const row of rows) {
    if (!isSessionId(row.sessionId)) continue;
    const dir = project ?? encodeProjectPath(row.cwd);
    const prefix = longProjectPrefix(dir);
    if (!prefix) {
      files.push({ row, dir });
      continue;
    }
    const group = longPaths.get(prefix) ?? [];
    group.push(row);
    longPaths.set(prefix, group);
  }

  // The CLI and SDK hash long paths differently. Group both the page and
  // the root listing by their common prefix before resolving any copies.
  if (longPaths.size) {
    const entries = await readdir(root).catch(() => []);
    const byPrefix = Map.groupBy(entries, longProjectPrefix);
    for (const [prefix, group] of longPaths) {
      const dirs = byPrefix.get(prefix);
      if (!dirs) continue;
      const unique = dirs.length > 1 ? await findUniqueTranscripts(root, dirs, group) : undefined;
      for (const row of group) {
        const dir = dirs.length === 1 ? dirs[0] : unique?.get(`${row.sessionId}.jsonl`);
        if (dir) files.push({ row, dir });
      }
    }
  }

  const background = new Set<StoredSession>();
  await readInBatches(files, async ({ row, dir }) => {
    try {
      if (await isBackgroundTranscript(path.join(root, dir, `${row.sessionId}.jsonl`), row)) {
        background.add(row);
      }
    } catch {
      // A missing or unreadable transcript still has a row in the SDK page.
    }
  });
  return background;
}
