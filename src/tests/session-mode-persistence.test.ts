import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as resumedSession from "../resumed-session.js";
import {
  readPersistedSessionMode,
  SessionModeWriter,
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
    await writeFile(transcript, '{"type":"user","uuid":"u1","permissionMode":"default"}\n');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    await rm(configDir, { recursive: true, force: true });
  });

  it("writes and reads the effective mode with restrictive permissions", async () => {
    await writePersistedSessionMode(sessionId, "plan");

    expect(await readPersistedSessionMode(sessionId)).toBe("plan");
    expect(await readFile(sidecar, "utf8")).toBe(
      '{"permissionMode":"plan","afterPromptUuid":"u1"}',
    );
    if (process.platform !== "win32") {
      expect((await stat(path.dirname(sidecar))).mode & 0o777).toBe(0o700);
      expect((await stat(sidecar)).mode & 0o777).toBe(0o600);
    }
  });

  it.each([
    ["missing sidecar", undefined],
    ["malformed JSON", "{"],
    ["unknown mode", '{"permissionMode":"warp","afterPromptUuid":"u1"}'],
    ["wrong record shape", '{"mode":"plan","afterPromptUuid":"u1"}'],
    ["unanchored legacy record", '{"permissionMode":"plan"}'],
    ["invalid anchor type", '{"permissionMode":"plan","afterPromptUuid":123}'],
  ])("treats %s as absent", async (_name, contents) => {
    if (contents !== undefined) {
      await mkdir(path.dirname(sidecar), { recursive: true });
      await writeFile(sidecar, contents);
    }
    const logger = { error: vi.fn() };

    await expect(readPersistedSessionMode(sessionId, logger)).resolves.toBeUndefined();
    if (contents === "{") expect(logger.error).toHaveBeenCalled();
  });

  it("ignores a persisted mode anchored to an earlier prompt", async () => {
    await writePersistedSessionMode(sessionId, "plan");

    expect(
      await readPersistedSessionMode(sessionId, undefined, {
        transcript,
        anchor: { afterPromptUuid: "u1" },
      }),
    ).toBe("plan");
    expect(
      await readPersistedSessionMode(sessionId, undefined, {
        transcript,
        anchor: { afterPromptUuid: "u2" },
      }),
    ).toBeUndefined();
  });

  it("replaces an earlier mode atomically", async () => {
    await writePersistedSessionMode(sessionId, "plan");
    await writePersistedSessionMode(sessionId, "acceptEdits");

    expect(await readPersistedSessionMode(sessionId)).toBe("acceptEdits");
    expect(await readdir(path.dirname(sidecar))).toEqual(["session-mode.json"]);
  });

  it("serializes concurrent writes so the later mode wins", async () => {
    const firstEntered = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const originalAnchor = resumedSession.readModeAnchor;
    const anchorSpy = vi
      .spyOn(resumedSession, "readModeAnchor")
      .mockImplementationOnce(async (filePath) => {
        firstEntered.resolve();
        await releaseFirst.promise;
        return originalAnchor(filePath);
      });

    const first = writePersistedSessionMode(sessionId, "default");
    await firstEntered.promise;
    // The new report arrives after a caller has already started waiting.
    const waiting = readPersistedSessionMode(sessionId, undefined, {
      transcript,
      anchor: { afterPromptUuid: "u1" },
    });
    const second = writePersistedSessionMode(sessionId, "plan");
    const read = readPersistedSessionMode(sessionId);
    await Promise.resolve();
    expect(anchorSpy).toHaveBeenCalledTimes(1);

    releaseFirst.resolve();
    await Promise.all([first, second]);

    expect(anchorSpy).toHaveBeenCalledTimes(2);
    expect(await waiting).toBe("plan");
    expect(await read).toBe("plan");
    expect(await readPersistedSessionMode(sessionId)).toBe("plan");
  });

  it("waits only for this connection's writes and leaves errors with the caller", async () => {
    const writer = new SessionModeWriter();
    const other = new SessionModeWriter();
    const release = Promise.withResolvers<void>();
    vi.spyOn(resumedSession, "readModeAnchor").mockImplementationOnce(async () => {
      await release.promise;
      throw new Error("save failed");
    });

    const saving = writer.write(sessionId, "plan");
    let finished = false;
    const flushing = writer.flush().then(() => (finished = true));
    try {
      await other.flush();
      expect(finished).toBe(false);
    } finally {
      release.resolve();
    }
    await expect(saving).rejects.toThrow("save failed");
    await flushing;
  });

  it("discards a superseded mode when saving its replacement fails", async () => {
    await writePersistedSessionMode(sessionId, "acceptEdits");
    vi.spyOn(resumedSession, "readModeAnchor").mockRejectedValueOnce(new Error("boom"));
    await expect(writePersistedSessionMode(sessionId, "plan")).rejects.toThrow("boom");
    expect((await resumedSession.readResumedTail(sessionId)).permissionMode).toBe("default");
    expect((await resumedSession.readResumedTail(sessionId)).persistedMode).toBeUndefined();
    expect(await readPersistedSessionMode(sessionId)).toBeUndefined();
  });

  it("does not invalidate a concurrent replacement when a write fails", async () => {
    await writePersistedSessionMode(sessionId, "plan");
    vi.spyOn(resumedSession, "readModeAnchor").mockImplementationOnce(async () => {
      const replacement = sidecar + ".replacement";
      await writeFile(
        replacement,
        JSON.stringify({ permissionMode: "default", afterPromptUuid: "u1" }),
      );
      await rename(replacement, sidecar);
      throw new Error("boom");
    });
    await expect(writePersistedSessionMode(sessionId, "acceptEdits")).rejects.toThrow("boom");
    expect(await readPersistedSessionMode(sessionId)).toBe("default");
  });

  it("continues writing after an earlier write fails", async () => {
    vi.spyOn(resumedSession, "readModeAnchor").mockRejectedValueOnce(new Error("boom"));

    await expect(writePersistedSessionMode(sessionId, "default")).rejects.toThrow("boom");
    await expect(writePersistedSessionMode(sessionId, "plan")).resolves.toBeUndefined();
    expect(await readPersistedSessionMode(sessionId)).toBe("plan");
  });

  it("skips invalid ids and sessions without a transcript", async () => {
    await expect(writePersistedSessionMode("../outside", "plan")).resolves.toBeUndefined();
    await expect(
      writePersistedSessionMode("e580e2ee-81dc-4874-bc5b-c470b5c9daf1", "plan"),
    ).resolves.toBeUndefined();
    await expect(readPersistedSessionMode("../outside")).resolves.toBeUndefined();
    expect(await readdir(path.dirname(transcript))).toEqual([`${sessionId}.jsonl`]);
  });
});
