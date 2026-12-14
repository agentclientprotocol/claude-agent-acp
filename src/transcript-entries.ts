import type { SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { open, type FileHandle } from "node:fs/promises";
import path from "node:path";

/** How many transcript files {@link TranscriptEntries} keeps at one time. */
const KEPT_FILES = 4;

/** How many bytes of transcript files {@link TranscriptEntries} keeps parsed, all files together. */
const KEPT_BYTES = 128 * 1024 * 1024;

/** The length of each of the two windows that tell whether the read part of a file is still the same. */
const WINDOW_BYTES = 4096;

/** The size of one read of the new bytes of a file. */
const READ_CHUNK_BYTES = 8 * 1024 * 1024;

/** The parsed lines of one transcript file, up to the end of its last full line. */
type KeptFile = {
  dev: number;
  ino: number;
  /** The byte after the last line feed that the parse read. */
  offset: number;
  /** The first bytes of the file, up to {@link WINDOW_BYTES}. */
  head: Buffer;
  /** The bytes before `offset`, up to {@link WINDOW_BYTES}. */
  tail: Buffer;
  /** Each parsed line of the file before `offset`, in file order. */
  entries: SessionStoreEntry[];
  /** The number of the whole parse that these entries continue. */
  generation: number;
};

/**
 * The records of transcript files, parsed one time and kept: a next read of
 * a grown file parses only the bytes after the last full line that it read.
 *
 * A read gives each line of the file that parses as JSON, in file order, as
 * `importSessionToStore` gives them: an empty line and a line that does not
 * parse are left out. A last line with no line feed (a writer is in the
 * middle of it) is in the result only when it parses, and the next read reads
 * it again.
 *
 * The read parses the whole file again when the file has another identity
 * (device and inode), is shorter than the read part, or has other bytes in
 * the first or the last {@link WINDOW_BYTES} of the read part. A change of
 * other bytes inside the read part that keeps the length, the start and the
 * end of the read part is not seen: Claude Code appends to a transcript or
 * writes it again whole.
 *
 * It keeps {@link KEPT_FILES} files and {@link KEPT_BYTES} at most, and
 * drops the file read least recently first. A file bigger than that is read
 * whole on each read.
 */
export class TranscriptEntries {
  private readonly kept = new Map<string, KeptFile>();
  /** The read in progress of each file, so two reads of one file parse it one time. */
  private readonly reads = new Map<string, { done: Promise<unknown> }>();
  /** The generation of the last read of each file (see {@link generationOf}). */
  private readonly generations = new Map<string, number>();
  private parses = 0;

  /**
   * The generation of the last read of `file`: a number that changes each
   * time a read parses the whole file again, such as after Claude Code wrote
   * it again. A read that parses only the appended lines keeps it. So equal
   * records of two reads with one generation have equal content.
   */
  generationOf(file: string): number | undefined {
    return this.generations.get(file);
  }

  /** The records of `file`. Throws when the file cannot be read. */
  async read(file: string): Promise<SessionStoreEntry[]> {
    const before = this.reads.get(file);
    const read = (async () => {
      await before?.done.catch(() => {});
      return this.refresh(file);
    })();
    // The entry, not the promise, tells whether a later read replaced this one.
    const entry = { done: read };
    this.reads.set(file, entry);
    try {
      return await read;
    } finally {
      if (this.reads.get(file) === entry) this.reads.delete(file);
    }
  }

  /** Drops the kept records of the transcript of `sessionId`, in each project folder. */
  forgetSession(sessionId: string): void {
    for (const file of [...this.kept.keys()]) {
      if (path.basename(file) === `${sessionId}.jsonl`) this.kept.delete(file);
    }
    for (const file of [...this.generations.keys()]) {
      if (path.basename(file) === `${sessionId}.jsonl`) this.generations.delete(file);
    }
  }

  /** Drops every kept file. */
  clear(): void {
    this.kept.clear();
    this.generations.clear();
  }

  private async refresh(file: string): Promise<SessionStoreEntry[]> {
    const handle = await open(file, "r");
    try {
      const { dev, ino, size } = await handle.stat();
      let kept = this.kept.get(file);
      this.kept.delete(file);
      if (kept && !(await continues(handle, kept, dev, ino, size))) kept = undefined;
      const generation = kept?.generation ?? ++this.parses;
      this.generations.set(file, generation);
      const entries = kept?.entries ?? [];
      const parsed = await parseFrom(handle, kept?.offset ?? 0, size, entries);
      const next: KeptFile = {
        dev,
        ino,
        offset: parsed.offset,
        head: await bytesAt(handle, 0, Math.min(parsed.offset, WINDOW_BYTES)),
        tail: await bytesAt(
          handle,
          Math.max(0, parsed.offset - WINDOW_BYTES),
          Math.min(parsed.offset, WINDOW_BYTES),
        ),
        entries,
        generation,
      };
      this.keep(file, next);
      // A copy: the next read of the file appends to the kept list.
      return parsed.last === undefined ? entries.slice() : [...entries, parsed.last];
    } finally {
      await handle.close();
    }
  }

  private keep(file: string, next: KeptFile): void {
    if (next.offset > KEPT_BYTES) return;
    this.kept.set(file, next);
    let bytes = 0;
    for (const value of this.kept.values()) bytes += value.offset;
    for (const [oldFile, old] of this.kept) {
      if (this.kept.size <= KEPT_FILES && bytes <= KEPT_BYTES) break;
      this.kept.delete(oldFile);
      bytes -= old.offset;
    }
  }
}

/** A session store that gives `entries` for each key, for a read of the SDK from parsed records. */
export function entriesStore(entries: SessionStoreEntry[]): SessionStore {
  return { append: async () => {}, load: async () => entries };
}

/** Whether the file of `handle` is the file of `kept` with bytes appended or none. */
async function continues(
  handle: FileHandle,
  kept: KeptFile,
  dev: number,
  ino: number,
  size: number,
): Promise<boolean> {
  if (dev !== kept.dev || ino !== kept.ino || size < kept.offset) return false;
  const head = await bytesAt(handle, 0, kept.head.length);
  if (!head.equals(kept.head)) return false;
  const tail = await bytesAt(handle, kept.offset - kept.tail.length, kept.tail.length);
  return tail.equals(kept.tail);
}

async function bytesAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await handle.read(buffer, read, length - read, position + read);
    if (bytesRead === 0) break;
    read += bytesRead;
  }
  return read === length ? buffer : buffer.subarray(0, read);
}

/**
 * Parses the lines of the file from `start` to `size` into `entries`. Gives
 * the byte after the last line feed, and the parsed last line when it has no
 * line feed.
 */
async function parseFrom(
  handle: FileHandle,
  start: number,
  size: number,
  entries: SessionStoreEntry[],
): Promise<{ offset: number; last?: SessionStoreEntry }> {
  let offset = start;
  let carry: Buffer | undefined;
  for (let position = start; position < size;) {
    const chunk = await bytesAt(handle, position, Math.min(READ_CHUNK_BYTES, size - position));
    if (chunk.length === 0) break;
    position += chunk.length;
    const bytes = carry ? Buffer.concat([carry, chunk]) : chunk;
    let lineStart = 0;
    for (let end = bytes.indexOf(0x0a); end >= 0; end = bytes.indexOf(0x0a, lineStart)) {
      const entry = parseLine(bytes, lineStart, end);
      if (entry !== UNPARSED) entries.push(entry);
      lineStart = end + 1;
    }
    offset += lineStart;
    carry = lineStart < bytes.length ? bytes.subarray(lineStart) : undefined;
  }
  const last = carry ? parseLine(carry, 0, carry.length) : UNPARSED;
  return { offset, ...(last !== UNPARSED ? { last } : {}) };
}

/** The result of {@link parseLine} for an empty line or a line that does not parse. */
const UNPARSED = Symbol("unparsed");

/** The value of one line, as `importSessionToStore` keeps it: also a value that is not an object. */
function parseLine(bytes: Buffer, start: number, end: number): SessionStoreEntry | typeof UNPARSED {
  while (start < end && bytes[start]! <= 0x20) start++;
  if (start >= end) return UNPARSED;
  try {
    return JSON.parse(bytes.toString("utf8", start, end)) as SessionStoreEntry;
  } catch {
    return UNPARSED;
  }
}
