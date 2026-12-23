import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  readPersistedSessionMode,
  writePersistedSessionMode,
} from "../session-mode-persistence.js";

describe("session mode persistence", () => {
  let configDir: string;
  let originalConfigDir: string | undefined;
  const sessionId = "e580e2ee-81dc-4874-bc5b-c470b5c9daf0";
  let transcript: string;
  let sidecar: string;

  beforeEach(async () => {
    configDir = await mkdtemp(path.join(os.tmpdir(), "claude-acp-mode-"));
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const project = path.join(configDir, "projects", "-workspace");
    await mkdir(project, { recursive: true });
    transcript = path.join(project, `${sessionId}.jsonl`);
    sidecar = path.join(project, sessionId, "session-mode.json");
    await writeFile(transcript, '{"type":"user"}\n');
  });

  afterEach(async () => {
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    await rm(configDir, { recursive: true, force: true });
  });

  it("writes and reads the effective mode with restrictive permissions", async () => {
    await writePersistedSessionMode(sessionId, "plan");

    expect(await readPersistedSessionMode(sessionId)).toBe("plan");
    expect(await readFile(sidecar, "utf8")).toBe('{"permissionMode":"plan"}');
    if (process.platform !== "win32") {
      expect((await stat(path.dirname(sidecar))).mode & 0o777).toBe(0o700);
      expect((await stat(sidecar)).mode & 0o777).toBe(0o600);
    }
  });

  it.each([
    ["missing sidecar", undefined],
    ["malformed JSON", "{"],
    ["unknown mode", '{"permissionMode":"warp"}'],
    ["wrong record shape", '{"mode":"plan"}'],
  ])("treats %s as absent", async (_name, contents) => {
    if (contents !== undefined) {
      await mkdir(path.dirname(sidecar), { recursive: true });
      await writeFile(sidecar, contents);
    }
    const logger = { error: vi.fn() };

    await expect(readPersistedSessionMode(sessionId, logger)).resolves.toBeUndefined();
    if (contents === "{") expect(logger.error).toHaveBeenCalled();
  });

  it("replaces an earlier mode atomically", async () => {
    await writePersistedSessionMode(sessionId, "plan");
    await writePersistedSessionMode(sessionId, "acceptEdits");

    expect(await readPersistedSessionMode(sessionId)).toBe("acceptEdits");
    expect(await readdir(path.dirname(sidecar))).toEqual(["session-mode.json"]);
  });

  it("skips invalid ids and sessions without a transcript", async () => {
    await expect(writePersistedSessionMode("../outside", "plan")).resolves.toBeUndefined();
    await expect(
      writePersistedSessionMode("e580e2ee-81dc-4874-bc5b-c470b5c9daf1", "plan"),
    ).resolves.toBeUndefined();
    await expect(readPersistedSessionMode("../outside")).resolves.toBeUndefined();
    expect(await stat(transcript)).toBeDefined();
  });
});
