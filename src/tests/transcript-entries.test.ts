import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFile, mkdir, mkdtemp, rename, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadFullSessionHistory } from "../resumed-session.js";
import { TranscriptEntries } from "../transcript-entries.js";

const sessionId = "55555555-5555-4555-8555-555555555555";
const record = (uuid: string, text = "x") => ({ type: "user", uuid, sessionId, text });
const line = (value: object) => JSON.stringify(value) + "\n";
/** A record longer than the windows that a read compares. */
const long = (uuid: string, end = "y") => record(uuid, "y".repeat(10_000) + end);

describe("TranscriptEntries", () => {
  let configDir: string;
  let originalConfigDir: string | undefined;
  let file: string;
  let entries: TranscriptEntries;
  let parse: ReturnType<typeof vi.spyOn>;

  /** The uuids of a read of `target`, and the count of lines that the read parsed. */
  const read = async (target = file) => {
    parse.mockClear();
    const list = await entries.read(target);
    return { uuids: list.map((entry) => entry.uuid), parsed: parse.mock.calls.length };
  };

  beforeEach(async () => {
    configDir = await mkdtemp(path.join(os.tmpdir(), "claude-acp-transcript-entries-"));
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const projectDir = path.join(configDir, "projects", "-tmp-proj");
    await mkdir(projectDir, { recursive: true });
    file = path.join(projectDir, `${sessionId}.jsonl`);
    await writeFile(file, line(record("a")) + line(long("b")));
    entries = new TranscriptEntries();
    parse = vi.spyOn(JSON, "parse");
  });

  afterEach(async () => {
    parse.mockRestore();
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    await rm(configDir, { recursive: true, force: true });
  });

  it("gives the values that importSessionToStore gives, without empty and broken lines", async () => {
    await appendFile(file, "\n  \n{broken\n" + line(record("c")) + "[1]\n" + line(record("d")));
    expect(await entries.read(file)).toEqual(await loadFullSessionHistory(sessionId));
    expect((await read()).uuids).toEqual(["a", "b", "c", undefined, "d"]);
  });

  it("parses only the lines after the last full line of the read before", async () => {
    expect(await read()).toEqual({ uuids: ["a", "b"], parsed: 2 });
    await appendFile(file, line(record("c")));
    expect(await read()).toEqual({ uuids: ["a", "b", "c"], parsed: 1 });
    expect(await read()).toEqual({ uuids: ["a", "b", "c"], parsed: 0 });
  });

  it("gives a last line with no line feed only when it parses, and reads it again with its end", async () => {
    await read();
    const last = line(record("c", "y".repeat(100)));
    await appendFile(file, last.slice(0, 40));
    expect(await read()).toEqual({ uuids: ["a", "b"], parsed: 1 });
    await appendFile(file, last.slice(40, -1));
    expect(await read()).toEqual({ uuids: ["a", "b", "c"], parsed: 1 });
    await appendFile(file, "\n" + line(record("d")));
    expect(await read()).toEqual({ uuids: ["a", "b", "c", "d"], parsed: 2 });
  });

  it.each([
    ["is shorter", () => truncate(file, line(record("a")).length)],
    [
      "has other bytes at the end of the read part",
      () => writeFile(file, line(record("a")) + line(long("b", "z"))),
    ],
    [
      "has other bytes at the start of the read part",
      () => writeFile(file, line(record("e")) + line(long("b")) + line(record("c"))),
    ],
    [
      "is another file",
      async () => {
        const other = `${file}.new`;
        await writeFile(other, line(record("a")) + line(long("b")) + line(record("c")));
        await rename(other, file);
      },
    ],
  ])("parses the whole file again when the file %s", async (_name, change) => {
    await read();
    await change();
    const again = await read();
    const whole = await new TranscriptEntries().read(file);
    expect(again.uuids).toEqual(whole.map((entry) => entry.uuid));
    expect(again.parsed).toBe(whole.length);
  });

  it("keeps the generation for appended lines and gives a new one for a file written again", async () => {
    expect(entries.generationOf(file)).toBeUndefined();
    await read();
    const first = entries.generationOf(file);
    expect(first).toBeDefined();
    await appendFile(file, line(record("c")));
    await read();
    expect(entries.generationOf(file)).toBe(first);
    // The same record ids with other content.
    await writeFile(file, line(record("a", "other")) + line(long("b", "z")) + line(record("c")));
    await read();
    expect(entries.generationOf(file)).not.toBe(first);
    entries.forgetSession(sessionId);
    expect(entries.generationOf(file)).toBeUndefined();
  });

  it("gives a list that the next read does not change", async () => {
    const first = await entries.read(file);
    await appendFile(file, line(record("c")));
    await entries.read(file);
    expect(first.map((entry) => entry.uuid)).toEqual(["a", "b"]);
  });

  it("drops the file read least recently when it keeps four files, and a session on request", async () => {
    const files = [file];
    for (let index = 1; index <= 4; index++) {
      const other = path.join(path.dirname(file), `${index}.jsonl`);
      await writeFile(other, line(record(`f${index}`)));
      files.push(other);
    }
    for (const target of files) await read(target);
    expect((await read(files[1])).parsed).toBe(0);
    expect((await read(file)).parsed).toBe(2);

    entries.forgetSession(sessionId);
    expect((await read(file)).parsed).toBe(2);
    entries.clear();
    expect((await read(files[1])).parsed).toBe(1);
  });

  it("parses a file one time for two reads at one time", async () => {
    parse.mockClear();
    const [first, second] = await Promise.all([entries.read(file), entries.read(file)]);
    expect(first).toEqual(second);
    expect(parse.mock.calls.length).toBe(2);
  });
});
