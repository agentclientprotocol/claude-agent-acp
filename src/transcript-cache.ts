import type { SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { open, type FileHandle } from "node:fs/promises";
import path from "node:path";

/** The length of each of the two windows that tell whether the read part of a file is still the same. */
const WINDOW_BYTES = 4096;

/** How long after its last read a kept file is safe from a drop for a new file. */
const RECENT_MS = 60_000;

/** How long after its last read a kept file stays kept. */
const IDLE_MS = 5 * 60_000;

/** The size of one read of the new bytes of a file. */
const READ_CHUNK_BYTES = 8 * 1024 * 1024;

/** The records of a transcript up to a captured size, and a version of these records. */
export type TranscriptSnapshot = {
  entries: SessionStoreEntry[];
  /**
   * Equal for two reads of one file only when both read the same bytes: the
   * same number of bytes, and no whole parse of the file between them.
   */
  version: string;
};

/** The parsed lines of one transcript file, up to the end of its last full line. */
type KeptFile = {
  dev: bigint;
  ino: bigint;
  /** The byte after the last line feed that the parse read. */
  offset: number;
  /** The first bytes of the file, up to {@link WINDOW_BYTES}. */
  head: Buffer;
  /** The bytes before `offset`, up to {@link WINDOW_BYTES}. */
  tail: Buffer;
  /** Each record of the file before `offset`, in file order. */
  entries: SessionStoreEntry[];
  /** The number of the whole parse that these entries continue. */
  generation: number;
  /** The values that {@link TranscriptCache.memo} computed from one version of the records. */
  derived: Map<string, { version: string; value: unknown }>;
  /** The time of the last read, in epoch ms. */
  readAt: number;
};

/**
 * The records of transcript files, parsed one time and kept: a next read of
 * a grown file parses only the bytes after the last full line that it read.
 *
 * A read gives the records that `readTranscriptEntriesOf` gives for the same
 * bytes: each line that parses as JSON and has a string `type`, in file
 * order, with the line ends of `readline`. A last line with no line feed (a
 * writer is in the middle of it) is in the result only when it parses, and
 * the next read reads it again.
 *
 * A read parses the whole file again when the file has another device or
 * inode, is shorter than the read part, or has other bytes in the first or
 * the last {@link WINDOW_BYTES} of the read part. A change of other bytes
 * inside the read part that keeps the length, the start and the end of the
 * read part is not seen: Claude Code appends to a transcript or writes it
 * again whole.
 *
 * It keeps `files` files and `bytes` bytes of lines at most. To keep a new
 * file, it drops the files read least recently first, but only the files
 * that no read used in the last {@link RECENT_MS}. When the new file still
 * does not fit, it is not kept, and the next read parses it whole. So a
 * client that polls a session bigger than the limit keeps the same part of
 * it from poll to poll. A file that no read used in the last
 * {@link IDLE_MS} is dropped.
 */
export class TranscriptCache {
  private readonly kept = new Map<string, KeptFile>();
  /** The read in progress of each file, so that two reads of one file do not parse into one list. */
  private readonly reads = new Map<string, { done: Promise<unknown> }>();
  /**
   * For each file with a read in progress, how many times {@link forgetSession}
   * dropped it. A read keeps its result only when the count did not change.
   */
  private readonly forgets = new Map<string, number>();
  private parses = 0;
  private sweep: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly limits: { files: number; bytes: number }) {}

  /**
   * The records of `file`, up to the size of `opened` when it is given, else
   * up to the size of the file at the read. Throws when the file cannot be
   * read; the error has the `path` of the file.
   */
  async read(
    file: string,
    opened?: { handle: FileHandle; size: number },
  ): Promise<TranscriptSnapshot> {
    const before = this.reads.get(file);
    const forgets = this.forgets.get(file) ?? 0;
    const read = (async () => {
      await before?.done.catch(() => {});
      return opened
        ? this.refresh(file, opened.handle, opened.size, forgets)
        : this.openAndRefresh(file, forgets);
    })();
    // The entry, not the promise, tells whether a later read replaced this one.
    const entry = { done: read };
    this.reads.set(file, entry);
    try {
      return await read;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      throw Object.assign(new Error(`Could not read ${file}`, { cause: error }), {
        path: file,
        ...(code !== undefined && { code }),
      });
    } finally {
      if (this.reads.get(file) === entry) {
        this.reads.delete(file);
        this.forgets.delete(file);
      }
      this.scheduleSweep();
    }
  }

  /**
   * The value of `compute` for the records of `file` at `version`. It keeps
   * one value per `key` while the file is kept, and computes it again when
   * the version changed. A failed `compute` keeps nothing.
   */
  async memo<T>(file: string, version: string, key: string, compute: () => Promise<T>): Promise<T> {
    const saved = this.kept.get(file)?.derived.get(key);
    if (saved?.version === version) return saved.value as T;
    const value = await compute();
    this.kept.get(file)?.derived.set(key, { version, value });
    return value;
  }

  /** Drops the kept records of the session `sessionId`: its transcript and its subagent transcripts. */
  forgetSession(sessionId: string): void {
    const children = `${path.sep}${sessionId}${path.sep}subagents${path.sep}`;
    const ofSession = (file: string) =>
      path.basename(file) === `${sessionId}.jsonl` || file.includes(children);
    for (const file of [...this.kept.keys()]) {
      if (ofSession(file)) this.kept.delete(file);
    }
    for (const file of this.reads.keys()) {
      if (ofSession(file)) this.forgets.set(file, (this.forgets.get(file) ?? 0) + 1);
    }
  }

  /** Drops every kept file. */
  clear(): void {
    this.kept.clear();
    clearTimeout(this.sweep);
    this.sweep = undefined;
  }

  /** Drops the files that no read used in the last {@link IDLE_MS}. */
  private dropIdle(): void {
    const now = Date.now();
    // The map is in read order.
    for (const [file, kept] of this.kept) {
      if (now - kept.readAt < IDLE_MS) break;
      this.kept.delete(file);
    }
  }

  /** Drops the idle files after {@link IDLE_MS}, also when no read comes. */
  private scheduleSweep(): void {
    clearTimeout(this.sweep);
    if (this.kept.size === 0) return;
    // The timer holds the cache weakly, so a closed connection frees its files.
    const cache = new WeakRef(this);
    this.sweep = setTimeout(() => cache.deref()?.sweepNow(), IDLE_MS);
    this.sweep.unref();
  }

  private sweepNow(): void {
    this.sweep = undefined;
    this.dropIdle();
    this.scheduleSweep();
  }

  private async openAndRefresh(file: string, forgets: number): Promise<TranscriptSnapshot> {
    const handle = await open(file, "r");
    try {
      return await this.refresh(file, handle, (await handle.stat()).size, forgets);
    } finally {
      await handle.close();
    }
  }

  private async refresh(
    file: string,
    handle: FileHandle,
    size: number,
    forgets: number,
  ): Promise<TranscriptSnapshot> {
    this.dropIdle();
    const { dev, ino } = await handle.stat({ bigint: true });
    let kept = this.kept.get(file);
    this.kept.delete(file);
    if (kept && !(await continues(handle, kept, dev, ino, size))) kept = undefined;
    const generation = kept?.generation ?? ++this.parses;
    const entries = kept?.entries ?? [];
    const parsed = await parseFrom(handle, kept?.offset ?? 0, size, entries);
    const result = {
      // A copy: the next read of the file appends to the kept list.
      entries: parsed.last === undefined ? entries.slice() : [...entries, ...parsed.last],
      version: `${generation}:${parsed.end}`,
    };
    // A forgetSession during this read dropped the file: keep nothing.
    if ((this.forgets.get(file) ?? 0) !== forgets) return result;
    this.keep(file, {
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
      derived: kept?.derived ?? new Map(),
      readAt: Date.now(),
    });
    return result;
  }

  private keep(file: string, next: KeptFile): void {
    if (next.offset > this.limits.bytes) return;
    let bytes = next.offset;
    for (const value of this.kept.values()) bytes += value.offset;
    const fits = () => this.kept.size < this.limits.files && bytes <= this.limits.bytes;
    // The map is in read order. A read of a session reads all its files, so
    // dropping the files of a recent read would drop the files that the next
    // poll reads first, and no file would stay kept.
    for (const [oldFile, old] of this.kept) {
      if (fits() || next.readAt - old.readAt < RECENT_MS) break;
      this.kept.delete(oldFile);
      bytes -= old.offset;
    }
    if (fits()) this.kept.set(file, next);
  }
}

/** Whether the file of `handle` is the file of `kept` with bytes appended or none. */
async function continues(
  handle: FileHandle,
  kept: KeptFile,
  dev: bigint,
  ino: bigint,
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
 * the byte after the last line feed, the byte after the last byte read, and
 * the parsed last line when it has no line feed.
 */
async function parseFrom(
  handle: FileHandle,
  start: number,
  size: number,
  entries: SessionStoreEntry[],
): Promise<{ offset: number; end: number; last?: SessionStoreEntry[] }> {
  let offset = start;
  let carry: Buffer | undefined;
  let position = start;
  while (position < size) {
    const chunk = await bytesAt(handle, position, Math.min(READ_CHUNK_BYTES, size - position));
    if (chunk.length === 0) break;
    position += chunk.length;
    const bytes = carry ? Buffer.concat([carry, chunk]) : chunk;
    let lineStart = 0;
    for (let end = bytes.indexOf(0x0a); end >= 0; end = bytes.indexOf(0x0a, lineStart)) {
      parseLines(bytes, lineStart, end, entries);
      lineStart = end + 1;
    }
    offset += lineStart;
    carry = lineStart < bytes.length ? bytes.subarray(lineStart) : undefined;
  }
  const last: SessionStoreEntry[] = [];
  if (carry) parseLines(carry, 0, carry.length, last);
  return { offset, end: position, ...(last.length > 0 ? { last } : {}) };
}

/**
 * The line ends of `readline`, other than a line feed. `readTranscriptEntriesOf`
 * reads with `readline`, so a record with one of these characters in a string
 * is split there and does not parse.
 */
const OTHER_LINE_ENDS = /\r|\u2028|\u2029/;

/**
 * Adds to `entries` each record of the bytes from `start` to `end`, which
 * have no line feed: each part between the other line ends that parses as
 * JSON and has a string `type`.
 */
function parseLines(bytes: Buffer, start: number, end: number, entries: SessionStoreEntry[]): void {
  const text = bytes.toString("utf8", start, end);
  for (const line of OTHER_LINE_ENDS.test(text) ? text.split(OTHER_LINE_ENDS) : [text]) {
    try {
      const record = JSON.parse(line);
      if (record && typeof record.type === "string") entries.push(record);
    } catch {
      // Claude's transcript reader skips lines that do not parse.
    }
  }
}
