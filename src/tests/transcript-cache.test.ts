import { appendFile, mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readTranscriptEntries } from "../resumed-session.js";
import { TranscriptCache } from "../transcript-cache.js";

describe("TranscriptCache", () => {
  let directory: string;
  let file: string;
  const line = (uuid: string) => JSON.stringify({ type: "user", uuid }) + "\n";

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "claude-acp-transcript-cache-"));
    file = path.join(directory, "session.jsonl");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  const entries = () => new TranscriptCache({ files: 4, bytes: 1024 * 1024 });

  it("gives the records of readTranscriptEntries, and reads a last line again until it ends", async () => {
    await writeFile(
      file,
      line("a") +
        "\n" +
        "not json\n" +
        JSON.stringify({ uuid: "no type" }) +
        "\n" +
        "null\n" +
        // `readline` also ends a line at a carriage return and at U+2028 and U+2029.
        '{"type":"user","uuid":"split","text":"one\u2028two"}\n' +
        '{"type":"user","uuid":"r1"}\r{"type":"user","uuid":"r2"}\r\n',
    );
    await appendFile(file, '{"type":"user","uuid":"b"');
    const cache = entries();
    expect((await cache.read(file)).entries).toEqual(await readTranscriptEntries(file));
    expect((await cache.read(file)).entries.map((entry) => entry.uuid)).toEqual(["a", "r1", "r2"]);
    await appendFile(file, "}\n");
    expect((await cache.read(file)).entries).toEqual(await readTranscriptEntries(file));

    const handle = await open(file, "a+");
    try {
      const { size } = await handle.stat();
      await handle.appendFile(line("c"));
      // The read ends at the size of the open handle, as `readTranscriptEntriesOf` does.
      expect((await cache.read(file, { handle, size })).entries.map((e) => e.uuid)).toEqual([
        "a",
        "r1",
        "r2",
        "b",
      ]);
    } finally {
      await handle.close();
    }
  });

  it("parses only the appended lines of a grown file and keeps its version line", async () => {
    await writeFile(file, line("a") + line("b"));
    const cache = entries();
    const first = await cache.read(file);
    await appendFile(file, line("c"));
    const parse = vi.spyOn(JSON, "parse");
    const grown = await cache.read(file);
    expect(parse).toHaveBeenCalledTimes(1);
    parse.mockRestore();
    expect(grown.entries).toEqual(await readTranscriptEntries(file));
    expect(first.entries.map((e) => e.uuid)).toEqual(["a", "b"]);
    expect(grown.version).not.toBe(first.version);
    expect((await cache.read(file)).version).toBe(grown.version);
  });

  it.each([
    ["is shorter", () => writeFile(file, line("a"))],
    ["has other first bytes", () => writeFile(file, line("x") + line("b") + line("c"))],
    ["has other bytes at the end of the read part", () => writeFile(file, line("a") + line("x"))],
    [
      "is another file",
      async () => {
        await writeFile(path.join(directory, "new.jsonl"), line("a") + line("b") + line("c"));
        await rename(path.join(directory, "new.jsonl"), file);
      },
    ],
  ])("parses the whole file again when it %s", async (_name, change) => {
    await writeFile(file, line("a") + line("b"));
    const cache = entries();
    const first = await cache.read(file);
    await change();
    const parse = vi.spyOn(JSON, "parse");
    const next = await cache.read(file);
    expect(parse.mock.calls.length).toBe(next.entries.length);
    expect(next.entries).toEqual(await readTranscriptEntries(file));
    expect(next.version.split(":")[0]).not.toBe(first.version.split(":")[0]);
  });

  it("keeps a computed value for one version of the records", async () => {
    await writeFile(file, line("a"));
    const cache = entries();
    const compute = vi.fn(async () => "value");
    const { version } = await cache.read(file);
    await expect(
      cache.memo(file, version, "key", () => Promise.reject(new Error("no"))),
    ).rejects.toThrow("no");
    expect(await cache.memo(file, version, "key", compute)).toBe("value");
    expect(await cache.memo(file, version, "key", compute)).toBe("value");
    expect(compute).toHaveBeenCalledTimes(1);
    await appendFile(file, line("b"));
    const grown = await cache.read(file);
    expect(await cache.memo(file, grown.version, "key", compute)).toBe("value");
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("keeps the files of a recent read when a new file does not fit", async () => {
    const files = ["a", "b", "c"].map((name) => path.join(directory, `${name}.jsonl`));
    for (const each of files) await writeFile(each, line("x"));
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const cache = new TranscriptCache({ files: 2, bytes: 1024 * 1024 });
    for (const each of files) await cache.read(each);
    const parse = vi.spyOn(JSON, "parse");
    for (const each of files) await cache.read(each);
    // `a` and `b` stay kept; `c` does not fit and is parsed again.
    expect(parse).toHaveBeenCalledTimes(1);
    now.mockReturnValue(120_000);
    parse.mockClear();
    await cache.read(files[2]!);
    await cache.read(files[2]!);
    // After a minute, `c` takes the place of `a`, read least recently.
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it("forgets the transcript and the subagent transcripts of a session", async () => {
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const root = path.join(directory, `${sessionId}.jsonl`);
    const children = path.join(directory, sessionId, "subagents");
    const child = path.join(children, "agent-a1.jsonl");
    await mkdir(children, { recursive: true });
    await writeFile(root, line("a"));
    await writeFile(child, line("b"));
    await writeFile(file, line("c"));
    const cache = entries();
    for (const each of [root, child, file]) await cache.read(each);
    cache.forgetSession(sessionId);
    const parse = vi.spyOn(JSON, "parse");
    for (const each of [root, child, file]) await cache.read(each);
    // The two files of the session are parsed again; the other file is not.
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it("keeps nothing of a read that was in progress when the session was forgotten", async () => {
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const root = path.join(directory, `${sessionId}.jsonl`);
    await writeFile(root, line("a"));
    const cache = entries();
    const read = cache.read(root);
    cache.forgetSession(sessionId);
    expect((await read).entries).toEqual([{ type: "user", uuid: "a" }]);
    const parse = vi.spyOn(JSON, "parse");
    await cache.read(root);
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it("drops a file that no read used for five minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      await writeFile(file, line("a") + line("b"));
      const cache = entries();
      const kept = () => (Reflect.get(cache, "kept") as Map<string, unknown>).size;
      await cache.read(file);
      vi.advanceTimersByTime(4 * 60_000);
      const parse = vi.spyOn(JSON, "parse");
      await cache.read(file);
      expect(parse).not.toHaveBeenCalled();
      expect(kept()).toBe(1);
      vi.advanceTimersByTime(5 * 60_000);
      expect(kept()).toBe(0);
      await cache.read(file);
      expect(parse).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives the version of the bytes that it read", async () => {
    await writeFile(file, line("a"));
    const cache = entries();
    const handle = await open(file, "r");
    try {
      // The size of a stat before the file was cut.
      const read = await cache.read(file, { handle, size: 1024 });
      expect(read.entries).toEqual([{ type: "user", uuid: "a" }]);
      expect((await cache.read(file)).version).toBe(read.version);
    } finally {
      await handle.close();
    }
  });
});
