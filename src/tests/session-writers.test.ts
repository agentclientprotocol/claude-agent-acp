import { describe, expect, it, vi } from "vitest";
import { SessionWriters } from "../session-writers.js";
import type { LiveWriterRecord } from "../session-index/live-registry.js";

const sessionId = "session";
const local = { pid: 1, sessionId, entrypoint: "sdk-ts", status: "idle", parentPid: process.pid };
const external = { pid: 2, sessionId, entrypoint: "cli", status: "busy" };
const held = { code: -32600, data: { sessionId, reason: "thread_active_writer" } };

function guard() {
  const recordsOf = vi.fn<() => Promise<LiveWriterRecord[]>>();
  const writers = new SessionWriters({ recordsOf });
  writers.enabled = true;
  return { writers, recordsOf };
}

describe("session writer guard", () => {
  it.each([
    [true, [local], true],
    [false, [local], false],
    [true, [external], false],
    [true, [{ ...local, parentPid: process.pid + 1 }], false],
    [true, [{ ...local, entrypoint: "cli" }], true],
    [true, [local, { ...local, pid: 3 }], false],
    [false, [], true],
  ] as const)(
    "checks ownership with an open query of %s and records %j",
    async (open, records, writable) => {
      const { writers, recordsOf } = guard();
      recordsOf.mockResolvedValue([...records]);
      const check = writers.assertWritable(sessionId, () => open);
      if (writable) await expect(check).resolves.toEqual(records[0]);
      else await expect(check).rejects.toMatchObject(held);
    },
  );

  it("waits for the closed query's process to end and refuses an external process at once", async () => {
    vi.useFakeTimers();
    try {
      const { writers, recordsOf } = guard();
      recordsOf.mockResolvedValue([local]);
      writers.rememberClosing(sessionId);
      const settled = vi.fn();
      const waiting = writers.assertWritable(sessionId, () => false).then(settled);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).not.toHaveBeenCalled();
      recordsOf.mockResolvedValue([local, external]);
      await expect(writers.assertWritable(sessionId, () => false)).rejects.toMatchObject(held);
      recordsOf.mockResolvedValue([]);
      await vi.advanceTimersByTimeAsync(100);
      await waiting;
      expect(settled).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a closing process that stays alive past the wait", async () => {
    vi.useFakeTimers();
    try {
      const { writers, recordsOf } = guard();
      recordsOf.mockResolvedValue([local]);
      writers.rememberClosing(sessionId);
      const refusal = expect(writers.assertWritable(sessionId, () => false)).rejects.toMatchObject(
        held,
      );
      await vi.advanceTimersByTimeAsync(10_000);
      await refusal;
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits until a query replacement has settled before checking the registry", async () => {
    const { writers, recordsOf } = guard();
    const { promise, resolve } = Promise.withResolvers<void>();
    recordsOf.mockResolvedValue([local]);
    const replacing = writers.replacing(sessionId, () => promise);
    const checking = writers.assertWritable(sessionId, () => true);
    expect(recordsOf).not.toHaveBeenCalled();
    resolve();
    await replacing;
    await expect(checking).resolves.toEqual(local);
  });
});
