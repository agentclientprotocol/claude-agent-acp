import { describe, expect, it, vi } from "vitest";
import { SessionReads, type SessionReadFrame } from "../session-read.js";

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
});
