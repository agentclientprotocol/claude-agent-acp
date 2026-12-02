import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { writeCustomTitleSidecar } from "../session-index/service.js";
import * as transcriptScan from "../session-index/transcript-scan.js";
import { readSessionTranscript, SessionReads, type SessionReadFrame } from "../session-read.js";
import { writeRewindPoint } from "../session-rewind.js";
import { readSubagentMessagesOrFail, subagentHistory } from "../subagent-history.js";
import { TranscriptCache } from "../transcript-cache.js";
import { transcriptAssistant, transcriptUser, writeTranscript } from "./helpers.js";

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

  it("keeps the previous cursor usable when the confirmation replay changes or a file cannot be read", async () => {
    const options = reader([message("1")]);
    const reads = new SessionReads();
    const { cursorId } = await reads.read(start, options);
    options.send.mockClear();
    options.replay.mockResolvedValueOnce({ cwd: "/project", frames: [message("1"), message("2")] });
    await expect(reads.read(poll(cursorId), options)).rejects.toMatchObject({ code: -32603 });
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
});

describe("transcript cache of session reads", () => {
  it.each(["open", "close"] as const)(
    "drops the parsed transcripts of a session on %s, and all of them on dispose",
    async (kind) => {
      const forget = vi.spyOn(TranscriptCache.prototype, "forgetSession");
      const clear = vi.spyOn(TranscriptCache.prototype, "clear");
      try {
        const reads = new SessionReads();
        expect(await reads.transition("session-1", kind, async () => "done")).toBe("done");
        expect(forget).toHaveBeenCalledWith("session-1");
        reads.dispose();
        expect(clear).toHaveBeenCalledTimes(1);
      } finally {
        forget.mockRestore();
        clear.mockRestore();
      }
    },
  );

  it("reads what a read without the cache reads after each change of the files", async () => {
    const sessionId = randomUUID();
    const dir = await mkdtemp(path.join(tmpdir(), "claude-acp-read-cache-"));
    const project = path.join(dir, "projects", "-project");
    const children = path.join(project, sessionId, "subagents");
    const child = path.join(children, "agent-child.jsonl");
    vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
    try {
      const root: Record<string, unknown>[] = [
        { cwd: dir, ...transcriptUser("u1", "Explore it") },
        {
          cwd: dir,
          type: "assistant",
          uuid: "launch",
          message: {
            id: "msg_launch",
            role: "assistant",
            model: "claude-opus-5",
            content: [
              {
                type: "tool_use",
                id: "toolu_agent",
                name: "Agent",
                input: { prompt: "Look around", description: "Explore" },
              },
            ],
          },
        },
      ];
      const childLine = (uuid: string, parentUuid: string | null, text: string) =>
        JSON.stringify({
          ...(parentUuid === null ? transcriptUser(uuid, text) : transcriptAssistant(uuid, text)),
          parentUuid,
          sessionId,
          cwd: dir,
          isSidechain: true,
          agentId: "child",
          timestamp: "2026-10-11T00:00:00.000Z",
        }) + "\n";
      await mkdir(children, { recursive: true });
      await writeFile(
        path.join(children, "agent-child.meta.json"),
        JSON.stringify({ agentType: "Explore", toolUseId: "toolu_agent" }),
      );
      await writeTranscript(project, sessionId, root);
      await writeFile(child, childLine("c1", null, "Look around"));
      const transcript = path.join(project, `${sessionId}.jsonl`);

      const cache = new TranscriptCache({ files: 8, bytes: 1024 * 1024 });
      const compare = async () => {
        expect(await readSessionTranscript(sessionId, undefined, true, cache)).toEqual(
          await readSessionTranscript(sessionId, undefined, true),
        );
        const history = await subagentHistory(sessionId, { strict: true, transcript });
        const cached = await readSubagentMessagesOrFail(
          sessionId,
          "child",
          history,
          "toolu_agent",
          cache,
        );
        expect(cached).toEqual(
          await readSubagentMessagesOrFail(sessionId, "child", history, "toolu_agent"),
        );
        expect(cached.length).toBeGreaterThan(0);
      };
      const changes: (() => Promise<unknown>)[] = [
        async () => {},
        // Appends to the root and to the subagent.
        () => writeTranscript(project, sessionId, [...root, transcriptUser("u2", "Go on")]),
        () => appendFile(child, childLine("c2", "c1", "Found one")),
        // A line that the writer has not ended yet, then its end.
        () => appendFile(child, childLine("c3", "c2", "Found two").slice(0, 40)),
        () => appendFile(child, childLine("c3", "c2", "Found two").slice(40)),
        // A new file with other records, as after a rewrite of the transcript.
        () => writeTranscript(project, sessionId, [...root, transcriptUser("u3", "Other")]),
        async () => {
          await writeFile(
            `${child}.new`,
            childLine("c1", null, "Look around") + childLine("d2", "c1", "Again"),
          );
          await rename(`${child}.new`, child);
        },
        // A shorter file.
        () => writeTranscript(project, sessionId, root),
        () => writeRewindPoint(sessionId, { resumeSessionAt: "u1", droppedPromptUuid: "u2" }),
      ];
      for (const change of changes) {
        await change();
        await compare();
        // A second read of the same files.
        await compare();
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
