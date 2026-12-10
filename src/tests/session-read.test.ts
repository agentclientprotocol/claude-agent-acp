import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { writeCustomTitleSidecar } from "../session-index/service.js";
import * as transcriptScan from "../session-index/transcript-scan.js";
import { readSessionTranscript, SessionReads, type SessionReadFrame } from "../session-read.js";
import { writeRewindPoint } from "../session-rewind.js";
import {
  parallelToolCallRecords,
  transcriptAssistant,
  transcriptCompactBoundary,
  transcriptCompactSummary,
  transcriptUser,
  writeTranscript,
} from "./helpers.js";

describe("session read cursors", () => {
  const message = (messageId: string): SessionReadFrame => ({
    sessionId: "root",
    update: {
      sessionUpdate: "agent_message_chunk",
      messageId,
      content: { type: "text", text: messageId },
    },
  });
  const start = { sessionId: "root", replayFrom: { type: "start" } };
  const poll = (cursorId: string | undefined) => ({
    sessionId: "root",
    replayFrom: { type: "cursor", cursorId },
  });
  const invalid = { code: -32602, data: { reason: "invalid_cursor" } };
  function reader(frames: SessionReadFrame[]) {
    return {
      protocol: 1 as const,
      cursors: true,
      capabilities: {},
      isOpen: () => false,
      replay: vi.fn(async (_id: string, cwd = "/project") => ({ frames, cwd })),
      send: vi.fn(),
    };
  }

  it("resumes after a reader restart and rejects changes of scope or already delivered content", async () => {
    const options = reader([message("1")]);
    const { cursorId } = await new SessionReads().read(start, options);
    expect(cursorId).toBeTruthy();
    options.send.mockClear();
    const restarted = new SessionReads();
    expect(await restarted.read({ ...poll(cursorId), cwd: "/project" }, options)).toEqual({
      cursorId,
    });
    for (const changed of [{ sessionId: "other" }, { cwd: "/another" }]) {
      await expect(
        restarted.read({ ...poll(cursorId), ...changed }, options),
      ).rejects.toMatchObject(invalid);
    }
    await expect(restarted.read(poll("before:1"), options)).rejects.toMatchObject(invalid);
    options.replay.mockResolvedValue({
      cwd: "/project",
      frames: [
        { ...message("1"), update: { ...message("1").update, content: { text: "edited" } } },
      ],
    });
    await expect(restarted.read(poll(cursorId), options)).rejects.toMatchObject(invalid);
    expect(options.send).not.toHaveBeenCalled();
  });

  it.each([
    ["a status read in a full read", { filters: { subagents: "status" } }, {}],
    ["a full read in a status read", {}, { filters: { subagents: "status" } }],
    ["a full read in a child read", {}, { subagentSessionId: "child" }],
    ["a child read in a full read", { subagentSessionId: "child" }, {}],
    ["another session", {}, { sessionId: "other" }],
  ] as const)("refuses a cursor from %s before it renders", async (_name, first, other) => {
    const options = {
      ...reader([message("1")]),
      subagents: true,
      replay: vi.fn(async (_id: string, cwd = "/project", _observe: boolean, scope: object) => ({
        frames: [message("1")],
        cwd,
        ...("subagentSessionId" in scope ? { stream: "root" } : {}),
      })),
    };
    const reads = new SessionReads();
    const { cursorId } = await reads.read({ ...start, ...first }, options);
    expect(cursorId).toBeTruthy();
    options.replay.mockClear();
    options.send.mockClear();
    await expect(reads.read({ ...poll(cursorId), ...other }, options)).rejects.toMatchObject(
      invalid,
    );
    expect(options.replay).not.toHaveBeenCalled();
    expect(options.send).not.toHaveBeenCalled();
  });

  it("keeps the previous cursor usable when the confirmation replay changes or a file cannot be read", async () => {
    const options = reader([message("1")]);
    const reads = new SessionReads();
    const { cursorId } = await reads.read(start, options);
    options.send.mockClear();
    // Each render differs from the one before, so each check of a render fails.
    const renders = (count: number) =>
      Array.from({ length: count }, (_, i) => message(String(i + 1)));
    for (const count of [2, 3, 4, 5]) {
      options.replay.mockResolvedValueOnce({ cwd: "/project", frames: renders(count) });
    }
    options.replay.mockClear();
    await expect(reads.read(poll(cursorId), options)).rejects.toMatchObject({ code: -32603 });
    expect(options.replay).toHaveBeenCalledTimes(4);
    // A check that differs is retried with the later render.
    options.replay.mockResolvedValueOnce({ cwd: "/project", frames: renders(2) });
    expect(await reads.read(poll(cursorId), options)).toEqual({ cursorId });
    expect(options.send).not.toHaveBeenCalled();
    options.replay.mockRejectedValueOnce(
      Object.assign(new Error("unreadable child"), { path: "/child" }),
    );
    await expect(reads.read(poll(cursorId), options)).rejects.toMatchObject({
      code: -32603,
      data: { reason: "history_read_failed", retryable: true, paths: ["/child"] },
    });
    expect(options.send).not.toHaveBeenCalled();
    options.replay.mockResolvedValue({ cwd: "/project", frames: [message("1"), message("2")] });
    expect((await reads.read(poll(cursorId), options)).cursorId).not.toEqual(cursorId);
    expect(options.send.mock.calls.map(([frame]) => frame.update.sessionUpdate)).toEqual([
      "agent_message_chunk",
      "cursor_update",
    ]);
  });

  it.each(["malformed", "unreadable"])(
    "reports repair advice for a %s rewind point on either protocol",
    async (kind) => {
      const sessionId = randomUUID();
      const dir = await mkdtemp(path.join(tmpdir(), "claude-acp-read-rewind-"));
      const project = path.join(dir, "projects", "-project");
      const file = path.join(project, sessionId, "rewind.json");
      vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
      try {
        await writeTranscript(project, sessionId, [transcriptUser("u1", "Prompt", { cwd: dir })]);
        await mkdir(path.dirname(file), { recursive: true });
        if (kind === "malformed") await writeFile(file, "{ invalid JSON");
        else await mkdir(file);
        for (const protocol of [1, 2] as const) {
          const options = {
            ...reader([]),
            protocol,
            replay: async (id: string) => {
              await readSessionTranscript(id);
              return { cwd: dir, frames: [] };
            },
          };
          await expect(new SessionReads().read({ sessionId }, options)).rejects.toMatchObject({
            code: -32603,
            message: expect.stringContaining("Repair rewind.json or its permissions, then retry"),
          });
          expect(options.send).not.toHaveBeenCalled();
        }
      } finally {
        vi.unstubAllEnvs();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.each(["title", "rewind"] as const)(
    "validates the %s observed while a sidecar briefly exists during each render",
    async (kind) => {
      const sessionId = randomUUID();
      const dir = await mkdtemp(path.join(tmpdir(), "claude-acp-read-race-"));
      const project = path.join(dir, "projects", "-project");
      const transcript = path.join(project, `${sessionId}.jsonl`);
      const sidecar =
        kind === "title"
          ? transcriptScan.customTitleSidecarPath(transcript)
          : path.join(project, sessionId, "rewind.json");
      vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
      const readHeadTail = transcriptScan.readHeadTailOf;
      const race = vi
        .spyOn(transcriptScan, "readHeadTailOf")
        .mockImplementation(async (...args) => {
          if (kind === "title") await writeCustomTitleSidecar(transcript, "Temporary title");
          else
            await writeRewindPoint(sessionId, { resumeSessionAt: "u1", droppedPromptUuid: "a1" });
          return readHeadTail(...args);
        });
      try {
        await writeTranscript(project, sessionId, [
          transcriptUser("u1", "Prompt", { cwd: dir }),
          transcriptAssistant("a1", "Answer"),
        ]);
        const reads = new SessionReads();
        const options = {
          ...reader([]),
          protocol: 2 as const,
          replay: async (id: string, cwd: string | undefined, observeStorage: boolean) => {
            const view = await readSessionTranscript(id, cwd, observeStorage);
            await rm(sidecar, { force: true });
            return {
              ...view,
              frames: view.messages.map(({ uuid }) => ({ ...message(uuid), sessionId })),
            };
          },
        };
        const { cursorId } = await reads.read({ ...start, sessionId }, options);
        expect(cursorId).toBeTruthy();
        expect(race).toHaveBeenCalledTimes(2);
        race.mockRestore();
        options.send.mockClear();

        const next = await reads.read({ ...poll(cursorId), sessionId }, options);
        if (kind === "title") expect(next.cursorId).toBe(cursorId);
        else expect(next.cursorId).not.toBe(cursorId);
        expect(options.send.mock.calls.at(-1)?.[0]).toEqual({
          sessionId,
          update: { sessionUpdate: "session_info_update", title: null },
        });
      } finally {
        race.mockRestore();
        vi.unstubAllEnvs();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])(
    "leaves out a prompt that the user left for another prompt (rewind point: %s)",
    async (rewind) => {
      const sessionId = randomUUID();
      const dir = await mkdtemp(path.join(tmpdir(), "claude-acp-read-left-prompt-"));
      const project = path.join(dir, "projects", "-project");
      vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
      try {
        await writeTranscript(project, sessionId, [
          { cwd: dir, ...transcriptUser("u1", "One") },
          { cwd: dir, ...transcriptAssistant("a1", "Answer one") },
          { cwd: dir, ...transcriptUser("uA", "A prompt with a typo") },
          { cwd: dir, ...transcriptUser("uB", "The same prompt"), parentUuid: "a1" },
          { cwd: dir, ...transcriptAssistant("a2", "Answer two") },
        ]);
        if (rewind) {
          await writeRewindPoint(sessionId, { resumeSessionAt: "a1", droppedPromptUuid: "uA" });
        }
        const { messages } = await readSessionTranscript(sessionId);
        expect(messages.map((message) => message.uuid)).toEqual(["u1", "a1", "uB", "a2"]);
      } finally {
        vi.unstubAllEnvs();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("reads the messages before a compaction whose parent is not in the transcript", async () => {
    const sessionId = randomUUID();
    const dir = await mkdtemp(path.join(tmpdir(), "claude-acp-read-missing-parent-"));
    const project = path.join(dir, "projects", "-project");
    vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
    try {
      // Claude Code lists "missing" in `allUuids`, but does not write it.
      await writeTranscript(project, sessionId, [
        { cwd: dir, ...transcriptUser("u1", "hi") },
        { cwd: dir, ...transcriptAssistant("a1", "Hello") },
        {
          cwd: dir,
          ...transcriptCompactBoundary("b1", "missing", {
            preservedSegment: { headUuid: "a1", anchorUuid: "s1", tailUuid: "a1" },
            preservedMessages: { anchorUuid: "s1", uuids: ["a1"], allUuids: ["a1", "missing"] },
          }),
        },
        { cwd: dir, ...transcriptCompactSummary("s1") },
        { cwd: dir, ...transcriptUser("u2", "identify yourself") },
      ]);
      const { messages } = await readSessionTranscript(sessionId);
      expect(messages.map((message) => message.uuid)).toEqual(["u1", "a1", "s1", "u2"]);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["results", "third call", "streamed call", "skill text"] as const)(
    "reads each record of parallel tool calls of the root in file order: %s",
    async (variant) => {
      const sessionId = randomUUID();
      const dir = await mkdtemp(path.join(tmpdir(), "claude-acp-read-parallel-"));
      const project = path.join(dir, "projects", "-project");
      vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
      try {
        const records = parallelToolCallRecords(variant).map((record): Record<string, unknown> => ({
          cwd: dir,
          ...record,
        }));
        let previous: string[] = [];
        for (let count = 1; count <= records.length; count++) {
          await writeTranscript(project, sessionId, records.slice(0, count));
          const { messages } = await readSessionTranscript(sessionId);
          const uuids = messages.map((message) => message.uuid);
          expect(uuids.slice(0, previous.length)).toEqual(previous);
          previous = uuids;
        }
        // The SDK leaves out a meta record of the main thread, such as a Skill text.
        expect(previous).toEqual(
          records.filter((record) => record.isMeta !== true).map((record) => record.uuid),
        );
      } finally {
        vi.unstubAllEnvs();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
