/**
 * The output of a command that went to the background, read from the file
 * that Claude Code writes it to. Claude Code streams no output of such a
 * command, so its display terminal would show only the placeholder of the
 * Bash result ("Command running in background with ID …") until the command
 * exits. ACP v2 asks an Agent to keep a listed terminal's output current
 * whenever it can read it (the v2 prompt lifecycle, "Background work").
 *
 * The file is polled: watching a file is not reliable on every platform, and
 * a missing file only means that nothing was written yet.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";

/** How often a running command's output file is read. */
export const BACKGROUND_OUTPUT_POLL_MS = 500;

/** The most bytes one read takes, so a burst of output does not block the loop. */
export const BACKGROUND_OUTPUT_READ_BYTES = 256 * 1024;

/**
 * The most unread bytes that are still sent. A command that writes faster
 * than the polls read falls behind. Past this, the reads skip to the file's
 * last bytes, as a snapshot: a terminal shows the latest output, and a
 * client keeps a bounded amount of it anyway.
 */
export const BACKGROUND_OUTPUT_MAX_BACKLOG_BYTES = 1024 * 1024;

/**
 * Text that the file adds. A snapshot replaces the terminal's output so far:
 * the first one replaces the placeholder of the Bash result, and a later one
 * follows a skip or a file that shrank. Other text appends to it.
 */
export type BackgroundOutput = { text: string; replaces: boolean };

/**
 * What the output file `path` of a command holds: at most its last
 * {@link BACKGROUND_OUTPUT_READ_BYTES}. Undefined when it cannot be read: the
 * file outlives Claude Code's process, but in a temporary folder. Synchronous,
 * because the v2 replay is one synchronous step (see `ReplayHolds.replay`).
 */
export function readBackgroundOutput(path: string): string | undefined {
  try {
    const file = openSync(path, "r");
    try {
      const { size } = fstatSync(file);
      const buffer = Buffer.alloc(Math.min(size, BACKGROUND_OUTPUT_READ_BYTES));
      const bytesRead = readSync(file, buffer, 0, buffer.length, size - buffer.length);
      return buffer.toString("utf8", 0, bytesRead);
    } finally {
      closeSync(file);
    }
  } catch {
    return undefined;
  }
}

/** The line that Claude Code ends a command's output file with. */
const CLOSING_LINE = /(?:^|\n)\[(?:exited with code .*|killed)\]\n$/;
/** The longest wait for the {@link CLOSING_LINE} of an ended command. */
const CLOSING_LINE_WAIT_MS = 500;

/**
 * {@link readBackgroundOutput} for a command whose task just ended. Claude
 * Code adds the closing line, such as "[exited with code 3]", after it reports
 * the end: 1 to 14 ms after it with CLI 2.1.355, and later on a busy machine.
 * The file of a Monitor whose command printed nothing appears only with that
 * line. Only that line gives the exit code, so this waits for it, but not
 * forever: a Claude Code process that was killed never writes it.
 */
export async function readEndedBackgroundOutput(path: string): Promise<string | undefined> {
  const giveUpAt = performance.now() + CLOSING_LINE_WAIT_MS;
  for (;;) {
    const output = readBackgroundOutput(path);
    if (CLOSING_LINE.test(output ?? "") || performance.now() >= giveUpAt) {
      return output;
    }
    await delay(5);
  }
}

/**
 * Follows the output file `path` of one background command and hands each
 * piece of new text to `publish`, in order. Reads never overlap. A read that
 * fails, for example because the file does not exist yet, is tried again at
 * the next poll. `publish` must not reject: the next read waits for it.
 */
export class BackgroundOutputTail {
  private offset = 0;
  private decoder = new StringDecoder("utf8");
  /** Whether the next text replaces the terminal's output. */
  private replaces = true;
  private stopped = false;
  private reading: Promise<void> = Promise.resolve();
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly path: string,
    private readonly publish: (output: BackgroundOutput) => Promise<void>,
  ) {
    this.timer = setInterval(() => void this.read(false), BACKGROUND_OUTPUT_POLL_MS);
    // A command that runs on must not keep the agent process alive.
    this.timer.unref();
  }

  /**
   * Reads the rest of the file and stops. The command ended, so what the file
   * holds with its closing line (see {@link readEndedBackgroundOutput}) is its
   * whole output, and it goes out before the terminal's exit.
   */
  async finish(): Promise<void> {
    clearInterval(this.timer);
    await readEndedBackgroundOutput(this.path);
    await this.read(true);
    this.stopped = true;
  }

  /** Stops without reading more: the session ended. */
  stop(): void {
    clearInterval(this.timer);
    this.stopped = true;
  }

  /**
   * Sends the output from its start at the next read, as a snapshot: a replay
   * showed the placeholder of the Bash result again.
   */
  restart(): void {
    // Past the end of the file, so the next read starts over as for a file that shrank.
    this.reading = this.reading.then(() => void (this.offset = Infinity));
  }

  /**
   * Reads what the file adds, one read of at most
   * {@link BACKGROUND_OUTPUT_READ_BYTES} at a time, and publishes each read's
   * text before the next. `toEnd` reads until the end of the file, and ends a
   * character that the command cut off with a replacement character.
   */
  private read(toEnd: boolean): Promise<void> {
    this.reading = this.reading.then(async () => {
      if (this.stopped) return;
      let file;
      try {
        file = await open(this.path, "r");
      } catch {
        // Nothing written yet, or the file is gone: try again at the next
        // poll. At the end, the terminal keeps the output it has.
        return;
      }
      try {
        const { size } = await file.stat();
        // A file that shrank is a new one: its output starts over. Past the
        // backlog, the reads skip to the file's last bytes.
        const start = size < this.offset ? 0 : this.offset;
        const skipTo = Math.max(start, size - BACKGROUND_OUTPUT_MAX_BACKLOG_BYTES);
        if (skipTo !== this.offset) {
          this.offset = skipTo;
          this.decoder = new StringDecoder("utf8");
          this.replaces = true;
        }
        const buffer = Buffer.alloc(BACKGROUND_OUTPUT_READ_BYTES);
        let bytesRead: number;
        do {
          ({ bytesRead } = await file.read(buffer, 0, buffer.length, this.offset));
          this.offset += bytesRead;
          const text = this.decoder.write(buffer.subarray(0, bytesRead));
          if (text !== "") await this.send(text);
        } while (toEnd && bytesRead > 0);
        if (toEnd) {
          const rest = this.decoder.end();
          // A command that wrote nothing still replaces the placeholder.
          if (rest !== "" || this.replaces) await this.send(rest);
        }
      } catch {
        // The read failed: try again at the next poll.
      } finally {
        await file.close();
      }
    });
    return this.reading;
  }

  private async send(text: string): Promise<void> {
    const replaces = this.replaces;
    this.replaces = false;
    await this.publish({ text, replaces });
  }
}

/** What Claude Code's `get_task_output` returns: the end of a shell task's output. */
export interface TaskOutput {
  /** At most the last 8 KiB of the output, decoded as UTF-8. */
  output: string;
  /** The size of the whole output in bytes. */
  total_bytes: number;
  /** Whether `output` holds only the end of the output. */
  truncated: boolean;
}

/**
 * The most bytes at the start of a truncated `output` that may not match the
 * command's bytes: a character that the 8 KiB cut split decodes as U+FFFD.
 */
const CUT_CHARACTER_BYTES = 4;

/**
 * Follows the output of a command that runs in the foreground or for a
 * Monitor, read with `read` (Claude Code's `get_task_output`), and hands each
 * piece of new text to `publish`, in order. Claude Code streams no output of
 * these commands either: that of a foreground command arrives in the tool
 * result, and that of a Monitor goes to Claude. Claude Code writes the output
 * to the command's task before then, and `get_task_output` reads it, though
 * the task's `task_started` names no output file.
 *
 * The new text is the output past the bytes already sent. When `output` does
 * not hold all of it, or its bytes may not match the command's (not UTF-8),
 * the whole `output` replaces the terminal's output, as a snapshot. A read
 * that ends in U+FFFD may have cut a character that the command is still
 * writing, so it is sent only at the next read.
 *
 * Once the command ends, Claude Code drops its output: the task then reads as
 * empty (`total_bytes: 0`, CLI 2.1.325), up to the tool result that carries
 * the whole output. A read that holds less than was sent is that end, so it
 * stops the poll and publishes nothing: an empty snapshot would clear the
 * terminal.
 *
 * One read runs at a time: a poll that comes during a read is skipped, so a
 * read that Claude Code never answers queues nothing behind it. A read that
 * fails is tried again at the next poll. `publish` must not reject.
 */
export class TaskOutputPoll {
  private sentBytes = 0;
  private sent = false;
  private stopped = false;
  /** A read is in progress, or the publish of its text. */
  private busy = false;
  /** The publish in progress, or the last one. */
  private publishing: Promise<void> = Promise.resolve();
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly read: () => Promise<TaskOutput>,
    private readonly publish: (output: BackgroundOutput) => Promise<void>,
    /** Whether the next text replaces what the terminal shows: the text of a background command's result. */
    private replaces = false,
  ) {
    this.timer = setInterval(() => void this.poll(), BACKGROUND_OUTPUT_POLL_MS);
    // A command that runs on must not keep the agent process alive.
    this.timer.unref();
  }

  /**
   * Stops, once a publish in progress is out. Returns whether any text was
   * published: the tool result then replaces it with the whole output.
   *
   * A read in progress is not waited for. It publishes nothing after this,
   * and Claude Code may never answer it.
   */
  async finish(): Promise<boolean> {
    this.stop();
    await this.publishing;
    return this.sent;
  }

  /**
   * Stops now and returns whether any text was published, for a caller whose
   * `publish` sends in the same synchronous step (v2), so none is in progress.
   */
  end(): boolean {
    this.stop();
    return this.sent;
  }

  /** Sends the output from its start at the next read, as {@link BackgroundOutputTail.restart}. */
  restart(): void {
    this.sentBytes = 0;
    this.replaces = true;
  }

  /** Stops without waiting: the command's task, the query or the session ended. */
  stop(): void {
    clearInterval(this.timer);
    this.stopped = true;
  }

  private async poll(): Promise<void> {
    if (this.stopped || this.busy) return;
    this.busy = true;
    try {
      const read = await this.read();
      if (this.stopped) return;
      if (read.total_bytes < this.sentBytes) {
        this.stop();
        return;
      }
      const output = this.newText(read);
      if (output === undefined) return;
      this.sentBytes = read.total_bytes;
      this.replaces = false;
      this.sent = true;
      this.publishing = this.publish(output);
      await this.publishing;
    } catch {
      // The read failed: try again at the next poll.
    } finally {
      this.busy = false;
    }
  }

  /**
   * The text that `read` adds to what was sent, or undefined when it adds none
   * yet. `read` holds at least the bytes that were sent.
   */
  private newText({ output, total_bytes, truncated }: TaskOutput): BackgroundOutput | undefined {
    if (total_bytes === this.sentBytes || output.endsWith("\uFFFD")) return undefined;
    const bytes = Buffer.from(output, "utf8");
    const added = total_bytes - this.sentBytes;
    const exact = truncated
      ? added <= bytes.length - CUT_CHARACTER_BYTES
      : bytes.length === total_bytes;
    // `sentBytes` ends a read that ended in a whole character, so the cut is
    // at a character boundary.
    if (exact) {
      const text = bytes.subarray(bytes.length - added).toString("utf8");
      return { text, replaces: this.replaces };
    }
    return { text: output, replaces: true };
  }
}

/**
 * The id of the tool call whose command the task `started` runs in the
 * foreground, or undefined for any other task. Claude Code starts the task of
 * a foreground command once the command has run for a few seconds (3.1 s with
 * CLI 2.1.325). A faster command gets no task, and its output comes with its
 * tool result, as before.
 */
export function foregroundCommandToolCall(started: {
  task_type?: string;
  is_backgrounded?: boolean;
  tool_use_id?: string;
}): string | undefined {
  return started.task_type === "local_bash" && started.is_backgrounded === false
    ? started.tool_use_id
    : undefined;
}

/** Whether a call of the tool `name` runs a command that a terminal shows. */
export function isCommandTool(name: string | undefined): boolean {
  return name === "Bash" || name === "PowerShell";
}

/**
 * Claude Code's `get_task_output` on the SDK's query. Like `mcpAuthenticate`,
 * it is on the query object but not in the public `Query` declaration yet,
 * though the SDK types its control request (`SDKControlGetTaskOutputRequest`).
 */
export type TaskOutputQuery = { getTaskOutput(taskId: string): Promise<TaskOutput> };

export function supportsTaskOutput<T extends object>(query: T): query is T & TaskOutputQuery {
  return typeof (query as Partial<TaskOutputQuery>).getTaskOutput === "function";
}
