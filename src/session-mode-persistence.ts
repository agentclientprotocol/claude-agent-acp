import { randomBytes } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { PermissionMode } from "@anthropic-ai/claude-agent-sdk";
import { findTranscript, readModeAnchor, type ModeAnchor } from "./resumed-session.js";
import { isSessionId } from "./paths.js";

const SESSION_MODE_FILE = "session-mode.json";

const PERMISSION_MODES = new Set<PermissionMode>([
  "default",
  "acceptEdits",
  "plan",
  "bypassPermissions",
  "dontAsk",
  "auto",
]);

const writeQueues = new Map<string, Promise<void>>();

/** A connection can lose a query before its last report reaches disk.
 * Track the connection's writes independently of its live sessions. */
export class SessionModeWriter {
  private readonly pending = new Set<Promise<void>>();

  async write(sessionId: string, mode: PermissionMode): Promise<void> {
    const saving = writePersistedSessionMode(sessionId, mode);
    this.pending.add(saving);
    try {
      await saving;
    } finally {
      this.pending.delete(saving);
    }
  }

  async flush(): Promise<void> {
    // The mode manager logs individual failures. Still wait for the rest.
    while (this.pending.size > 0) await Promise.allSettled(this.pending);
  }
}

/** A report can supersede the mode while its write is in progress. Follow
 * the queue to its end before returning the live mode or reopening the session.
 * Each tail settles even when a write failed and was logged. */
export async function waitForSessionModeWrites(sessionId: string): Promise<void> {
  let pending = writeQueues.get(sessionId);
  while (pending) {
    await pending;
    pending = writeQueues.get(sessionId);
  }
}

export type SessionModePersistenceLogger = {
  error(...args: unknown[]): void;
};

/** The sidecar path for a transcript file and validated session id. */
function sidecarPathFor(transcript: string, sessionId: string): string {
  return path.join(path.dirname(transcript), sessionId, SESSION_MODE_FILE);
}

/** Reads a persisted mode. Optional metadata failures and stale anchors are treated as absent. */
export async function readPersistedSessionMode(
  sessionId: string,
  logger?: SessionModePersistenceLogger,
  options?: { transcript: string; anchor: ModeAnchor },
): Promise<PermissionMode | undefined> {
  try {
    if (!isSessionId(sessionId)) return undefined;
    await waitForSessionModeWrites(sessionId);
    const transcript = options?.transcript ?? (await findTranscript(sessionId));
    if (!transcript) return undefined;
    const file = sidecarPathFor(transcript, sessionId);
    let value: unknown;
    try {
      const contents = await readFile(file, "utf8");
      if (!contents) return undefined;
      value = JSON.parse(contents);
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") return undefined;
      logger?.error(`Failed to read persisted mode of session ${sessionId}:`, error);
      return undefined;
    }
    if (!value || typeof value !== "object") return undefined;
    const record = value as Partial<ModeAnchor> & { permissionMode?: unknown };
    if (!isPermissionMode(record.permissionMode)) return undefined;
    const anchor = options?.anchor ?? (await readModeAnchor(transcript));
    if (record.afterPromptUuid !== anchor.afterPromptUuid) return undefined;
    if (record.permissionMode === "plan" && record.afterPlanExit !== anchor.afterPlanExit) {
      return undefined;
    }
    return record.permissionMode;
  } catch (error) {
    logger?.error(`Failed to locate persisted mode of session ${sessionId}:`, error);
    return undefined;
  }
}

/** Writes the effective mode for a stored session, anchored to the transcript's
 *  last main-thread mode/prompt UUID. Writes per session are serialized so an
 *  earlier change cannot rename over a newer one. Sessions without transcripts
 *  are skipped. */
export function writePersistedSessionMode(sessionId: string, mode: PermissionMode): Promise<void> {
  if (!isSessionId(sessionId) || !isPermissionMode(mode)) return Promise.resolve();
  const previous = writeQueues.get(sessionId) ?? Promise.resolve();
  const run = previous.then(() => writeSessionModeNow(sessionId, mode));
  const cleanup = () => {
    if (writeQueues.get(sessionId) === tail) writeQueues.delete(sessionId);
  };
  const tail: Promise<void> = run.then(cleanup, cleanup);
  writeQueues.set(sessionId, tail);
  return run;
}

async function writeSessionModeNow(sessionId: string, mode: PermissionMode): Promise<void> {
  const transcript = await findTranscript(sessionId);
  if (!transcript) return;
  const target = sidecarPathFor(transcript, sessionId);
  const previous = await lstat(target, { bigint: true }).catch(() => undefined);
  let temporary: string | undefined;
  try {
    const anchor = await readModeAnchor(transcript);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const file = target + ".tmp." + randomBytes(8).toString("hex");
    const handle = await open(file, "wx", 0o600);
    temporary = file;
    try {
      await handle.writeFile(JSON.stringify({ permissionMode: mode, ...anchor }));
    } finally {
      await handle.close();
    }
    await rename(file, target);
  } catch (error) {
    if (previous?.isFile() && previous.nlink === 1n) {
      await invalidatePreviousMode(target, previous).catch(() => {});
    }
    if (temporary) await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

// The live mode already changed. On a failed save, invalidate the old choice
// even if the prompt is unchanged. Use the open file so a concurrent rename
// cannot make us clear another writer's replacement. Read-only storage may
// also refuse this cleanup. The caller logs the original write failure.
async function invalidatePreviousMode(target: string, previous: BigIntStats): Promise<void> {
  const handle = await open(target, "r+");
  try {
    const current = await handle.stat({ bigint: true });
    if (
      current.dev === previous.dev &&
      current.ino === previous.ino &&
      current.ctimeNs === previous.ctimeNs &&
      current.nlink === 1n
    ) {
      await handle.truncate(0);
    }
  } finally {
    await handle.close();
  }
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && PERMISSION_MODES.has(value as PermissionMode);
}
