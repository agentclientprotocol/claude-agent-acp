import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { PermissionMode } from "@anthropic-ai/claude-agent-sdk";
import { findTranscript } from "./resumed-session.js";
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

export type SessionModePersistenceLogger = {
  error(...args: unknown[]): void;
};

/** The sidecar path for a stored session, or undefined when it has no transcript. */
async function sessionModePath(sessionId: string): Promise<string | undefined> {
  if (!isSessionId(sessionId)) return undefined;
  const transcript = await findTranscript(sessionId);
  return transcript && path.join(path.dirname(transcript), sessionId, SESSION_MODE_FILE);
}

/** Reads a persisted mode. Optional metadata failures are treated as absent. */
export async function readPersistedSessionMode(
  sessionId: string,
  logger?: SessionModePersistenceLogger,
): Promise<PermissionMode | undefined> {
  try {
    const file = await sessionModePath(sessionId);
    if (!file) return undefined;
    let value: unknown;
    try {
      value = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") return undefined;
      logger?.error(`Failed to read persisted mode of session ${sessionId}:`, error);
      return undefined;
    }
    const mode = value && typeof value === "object" ? (value as { permissionMode?: unknown }) : {};
    return isPermissionMode(mode.permissionMode) ? mode.permissionMode : undefined;
  } catch (error) {
    logger?.error(`Failed to locate persisted mode of session ${sessionId}:`, error);
    return undefined;
  }
}

/** Writes the effective mode for a stored session. Sessions without transcripts are skipped. */
export async function writePersistedSessionMode(
  sessionId: string,
  mode: PermissionMode,
): Promise<void> {
  if (!isSessionId(sessionId) || !isPermissionMode(mode)) return;
  const target = await sessionModePath(sessionId);
  if (!target) return;
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.tmp.${randomBytes(8).toString("hex")}`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify({ permissionMode: mode }));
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
