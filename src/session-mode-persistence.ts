import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { PermissionMode } from "@anthropic-ai/claude-agent-sdk";
import { findTranscript, readLastModePromptUuid } from "./resumed-session.js";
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

export type SessionModePersistenceLogger = {
  error(...args: unknown[]): void;
};

export type ReadPersistedSessionModeOptions = {
  /** Transcript path already located by the caller, to avoid rescanning `projects/`. */
  transcript?: string;
  /** Current last main-thread mode/prompt UUID. When provided, a sidecar anchored
   *  to a different prompt is ignored so newer prompts supersede it. */
  afterPromptUuid?: string | null;
};

/** The sidecar path for a transcript file and validated session id. */
function sidecarPathFor(transcript: string, sessionId: string): string {
  return path.join(path.dirname(transcript), sessionId, SESSION_MODE_FILE);
}

/** Reads a persisted mode. Optional metadata failures and stale anchors are treated as absent. */
export async function readPersistedSessionMode(
  sessionId: string,
  logger?: SessionModePersistenceLogger,
  options?: ReadPersistedSessionModeOptions,
): Promise<PermissionMode | undefined> {
  try {
    if (!isSessionId(sessionId)) return undefined;
    const transcript = options?.transcript ?? (await findTranscript(sessionId));
    if (!transcript) return undefined;
    const file = sidecarPathFor(transcript, sessionId);
    let value: unknown;
    try {
      value = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") return undefined;
      logger?.error(`Failed to read persisted mode of session ${sessionId}:`, error);
      return undefined;
    }
    if (!value || typeof value !== "object") return undefined;
    const record = value as { permissionMode?: unknown; afterPromptUuid?: unknown };
    if (!isPermissionMode(record.permissionMode)) return undefined;
    if (
      !("afterPromptUuid" in record) ||
      (record.afterPromptUuid !== null && typeof record.afterPromptUuid !== "string")
    ) {
      return undefined;
    }
    if (
      options?.afterPromptUuid !== undefined &&
      record.afterPromptUuid !== options.afterPromptUuid
    ) {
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
  const run = previous.then(
    () => writeSessionModeNow(sessionId, mode),
    () => writeSessionModeNow(sessionId, mode),
  );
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
  const afterPromptUuid = await readLastModePromptUuid(transcript);
  const target = sidecarPathFor(transcript, sessionId);
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.tmp.${randomBytes(8).toString("hex")}`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify({ permissionMode: mode, afterPromptUuid }));
    } finally {
      await handle.close();
    }
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && PERMISSION_MODES.has(value as PermissionMode);
}
