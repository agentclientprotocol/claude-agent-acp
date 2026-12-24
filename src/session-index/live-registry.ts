/**
 * The live Claude Code processes on this machine, from the CLI's registry.
 *
 * Each running CLI writes `<config>/sessions/<pid>.json` with its session id,
 * kind, entrypoint and status. The format is not documented; the reader keeps
 * to the fields it needs and applies the liveness rules of Claude Desktop:
 *
 * - only `<pid>.json` files are read; `.key` files and other names are never
 *   opened, and no file is ever written or deleted;
 * - a record whose JSON does not parse is read once more, then skipped;
 * - a record of another pid domain (another machine or pid namespace) is
 *   skipped;
 * - the process must be alive: `kill(pid, 0)` succeeds or fails with `EPERM`;
 * - a recorded `procStart` must match the start time of the live process,
 *   so a reused pid does not count (see {@link sameProcessStart});
 * - a record older than 24 hours counts only when its `procStart` matches.
 *
 * A snapshot is cached for {@link SNAPSHOT_TTL_MS}. The records tell the
 * `state` of a session list row, and {@link LiveSessionRegistry.recordsOf}
 * tells the writers of one session to the writer guard (see
 * `src/v1/session-writers.ts`).
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { claudeConfigDir } from "../paths.js";
import { errorCode } from "./project-dirs.js";

const SNAPSHOT_TTL_MS = 5_000;
const STALE_RECORD_MS = 24 * 60 * 60 * 1000;
const PS_TIMEOUT_MS = 1_000;
/** A cold `powershell.exe` takes about a second to start. */
const POWERSHELL_TIMEOUT_MS = 5_000;
/** The `procStart` of the CLI's PowerShell fallback, .NET ticks of local time,
 *  is above this; a Windows FILETIME is below it. */
const DOTNET_TICKS_MIN = 300_000_000_000_000_000n;
const RECORD_FILE_PATTERN = /^(\d+)\.json$/;
/** How long a process start time read with `ps` serves a reader that asks
 *  for recent ones (see {@link LiveSessionRegistry.readFiles}). */
const RECENT_START_MS = 10_000;

export type LiveRecord = {
  pid: number;
  sessionId: string;
  cwd?: string;
  kind?: string;
  entrypoint?: string;
  status?: string;
  statusUpdatedAt?: number;
  /** The recorded start time of the process, in the format of {@link processStartOf}. */
  procStart?: string;
};

export type LiveSnapshot = ReadonlyMap<string, LiveRecord>;

export type LiveRegistryDeps = {
  /** The registry directory. Defaults to `<config>/sessions`. */
  dir?: () => string;
  now?: () => number;
  /** Whether the process is alive. Defaults to `kill(pid, 0)`. */
  isAlive?: (pid: number) => boolean;
  /** The start time of each live pid, in the format the CLI records (see {@link sameProcessStart}). */
  processStarts?: (pids: number[]) => Promise<Map<number, string>>;
  /** This machine's pid domain, as the CLI computes it. */
  pidDomain?: () => Promise<string>;
};

/** `<config>/sessions`, where each CLI process registers itself. */
export function liveRegistryDir(): string {
  return path.join(claudeConfigDir(), "sessions");
}

/** Whether `pid` is a live process: `kill(pid, 0)` succeeds or fails with `EPERM`. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

/** The start times of `pids`, in the format the CLI records: field 22 of
 *  `/proc/<pid>/stat` on Linux, the creation FILETIME from one PowerShell
 *  call on Windows, and one `LC_ALL=C TZ=UTC ps -o lstart=` call elsewhere. */
function defaultProcessStarts(pids: number[]): Promise<Map<number, string>> {
  if (process.platform === "linux") return linuxProcessStarts(pids);
  if (process.platform === "win32") return windowsProcessStarts(pids);
  const result = new Map<number, string>();
  if (pids.length === 0) return Promise.resolve(result);
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-o", "pid=,lstart=", "-p", pids.join(",")],
      { timeout: PS_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } },
      (_error, stdout) => {
        // `ps` exits 1 when one of the pids is gone; its output still holds
        // the live ones.
        for (const line of String(stdout ?? "").split("\n")) {
          const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
          if (match) result.set(Number(match[1]), normalizeStart(match[2]!));
        }
        resolve(result);
      },
    );
  });
}

/**
 * The start time of each live pid of `pids` as the CLI records it on Linux:
 * field 22 of `/proc/<pid>/stat`, the start in clock ticks after the boot.
 * `readStat` reads that file. A pid whose file cannot be read is not in the
 * result.
 */
export async function linuxProcessStarts(
  pids: number[],
  readStat: (pid: number) => Promise<string> = (pid) => fs.readFile(`/proc/${pid}/stat`, "utf8"),
): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  await Promise.all(
    pids.map(async (pid) => {
      try {
        // The command name in parentheses can hold spaces and parentheses.
        const stat = await readStat(pid);
        const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
        if (start) result.set(pid, start);
      } catch {
        // The process ended.
      }
    }),
  );
  return result;
}

/**
 * The creation time of each live pid of `pids` on Windows, as a FILETIME
 * (100 ns ticks since 1601, UTC): the `CreationDate` of `Win32_Process`,
 * which WMI gives for the processes of every user, in whole microseconds.
 * The CLI records the exact FILETIME, so {@link sameProcessStart} compares
 * the microseconds. `run` runs the PowerShell script and gives its output;
 * a pid that is gone, or a run that fails, is not in the result.
 */
export async function windowsProcessStarts(
  pids: number[],
  run: (script: string) => Promise<string> = runPowerShell,
): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  const valid = pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0);
  if (valid.length === 0) return result;
  const filter = valid.map((pid) => `ProcessId=${pid}`).join(" OR ");
  const script =
    `Get-CimInstance Win32_Process -Filter '${filter}' | ` +
    "ForEach-Object { [string]$_.ProcessId + ' ' + $_.CreationDate.ToFileTimeUtc() }";
  let output: string;
  try {
    output = await run(script);
  } catch {
    return result;
  }
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match && valid.includes(Number(match[1]))) result.set(Number(match[1]), match[2]!);
  }
  return result;
}

function runPowerShell(script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: POWERSHELL_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout ?? ""))),
    );
  });
}

/**
 * Whether the recorded start time `recorded` and the start time `actual` of
 * the live process are one start. On Linux and macOS both have one format,
 * so they must be equal. On Windows the CLI records the exact creation
 * FILETIME, and {@link windowsProcessStarts} reads it in whole microseconds,
 * so the two match when their microseconds do. A CLI without its native
 * process call records .NET ticks of local time from PowerShell instead;
 * like the CLI, the reader cannot compare those with a FILETIME and takes
 * them as a match.
 */
export function sameProcessStart(
  recorded: string,
  actual: string,
  platform: string = process.platform,
): boolean {
  const a = normalizeStart(recorded);
  const b = normalizeStart(actual);
  if (a === b) return true;
  if (platform !== "win32" || !/^\d+$/.test(a) || !/^\d+$/.test(b)) return false;
  const recordedTicks = BigInt(a);
  const actualTicks = BigInt(b);
  if (recordedTicks >= DOTNET_TICKS_MIN !== actualTicks >= DOTNET_TICKS_MIN) return true;
  return recordedTicks / 10n === actualTicks / 10n;
}

/** The start time of the live process `pid` in the format the CLI records, or undefined when it cannot be read. */
export async function processStartOf(pid: number): Promise<string | undefined> {
  return (await defaultProcessStarts([pid])).get(pid);
}

function normalizeStart(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

let cachedPidDomain: Promise<string> | undefined;

/** The pid domain the CLI records: the platform on macOS, the machine id and
 *  pid namespace on Linux, the host name on Windows. */
function defaultPidDomain(): Promise<string> {
  cachedPidDomain ??= (async () => {
    if (process.platform === "win32") return `win32:${os.hostname().toLowerCase()}`;
    if (process.platform !== "linux") return process.platform;
    const [machineId, pidNamespace] = await Promise.all([
      fs.readFile("/etc/machine-id", "utf8").then(
        (value) => value.trim(),
        () => "",
      ),
      fs.readlink("/proc/self/ns/pid").catch(() => ""),
    ]);
    return `linux:${machineId}:${pidNamespace}`;
  })();
  return cachedPidDomain;
}

type RawRecord = Record<string, unknown>;

type ReadFilesOptions = {
  recentStarts?: boolean;
  sessionId?: string;
  /** Pids whose recorded start the caller compares itself; no start is read for them. */
  knownPids?: ReadonlySet<number>;
};

async function readRecord(file: string): Promise<RawRecord | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let text: string;
    try {
      text = await fs.readFile(file, "utf8");
    } catch {
      return undefined;
    }
    try {
      const value: unknown = JSON.parse(text);
      return value && typeof value === "object" && !Array.isArray(value)
        ? (value as RawRecord)
        : undefined;
    } catch {
      // The CLI may be rewriting the file; read it once more.
    }
  }
  return undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export class LiveSessionRegistry {
  private cached?: { at: number; snapshot: Promise<LiveSnapshot> };
  private readonly dir: () => string;
  private readonly now: () => number;
  private readonly isAlive: (pid: number) => boolean;
  private readonly processStarts: (pids: number[]) => Promise<Map<number, string>>;
  private readonly pidDomain: () => Promise<string>;
  /** The start times `ps` gave, by pid, and when. */
  private readonly starts = new Map<number, { start: string; at: number }>();

  constructor(deps: LiveRegistryDeps = {}) {
    this.dir = deps.dir ?? liveRegistryDir;
    this.now = deps.now ?? Date.now;
    this.isAlive = deps.isAlive ?? processAlive;
    this.processStarts = deps.processStarts ?? defaultProcessStarts;
    this.pidDomain = deps.pidDomain ?? defaultPidDomain;
  }

  /** The live records by session id. Cached for 5 s. */
  snapshot(): Promise<LiveSnapshot> {
    const now = this.now();
    if (this.cached && now - this.cached.at < SNAPSHOT_TTL_MS) {
      return this.cached.snapshot;
    }
    const snapshot = this.read()
      .then(bySession)
      .catch(() => new Map<string, LiveRecord>());
    this.cached = { at: now, snapshot };
    return snapshot;
  }

  /**
   * The live records of `sessionId` now, one for each process that holds it.
   * It reads the registry again and does not use the snapshot cache.
   */
  recordsOf(sessionId: string, knownPids?: ReadonlySet<number>): Promise<LiveRecord[]> {
    return this.read({ sessionId, recentStarts: true, knownPids });
  }

  /** Every live record, several per session when several processes hold it. */
  private async read(options: ReadFilesOptions = {}): Promise<LiveRecord[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.dir());
    } catch {
      return [];
    }
    return [...(await this.readFiles(names, options)).values()].filter(
      (record): record is LiveRecord => record !== undefined,
    );
  }

  /**
   * The live record of each of the registry files `names`, by name:
   * undefined for a file that is gone or holds no live record. A name that
   * is not `<pid>.json` (a `.key` file, a temporary file) is never opened and
   * not in the result. The rules of {@link read} apply. `recentStarts` takes
   * a start time that `ps` gave in the last 10 s when it matches the record,
   * so a record that changes often does not run `ps` each time. `sessionId`
   * keeps only the records of that session, and runs no `ps` for the others.
   * `knownPids` runs no `ps` for those pids either: the caller compares
   * their recorded start itself.
   */
  async readFiles(
    names: readonly string[],
    options: ReadFilesOptions = {},
  ): Promise<Map<string, LiveRecord | undefined>> {
    const dir = this.dir();
    const result = new Map<string, LiveRecord | undefined>();
    const domain = await this.pidDomain();
    const candidates: { name: string; pid: number; raw: RawRecord }[] = [];
    await Promise.all(
      names.map(async (name) => {
        const match = RECORD_FILE_PATTERN.exec(name);
        if (!match) return;
        result.set(name, undefined);
        const pid = Number(match[1]);
        const raw = await readRecord(path.join(dir, name));
        if (!raw || raw.pid !== pid || typeof raw.sessionId !== "string") return;
        if (options.sessionId !== undefined && raw.sessionId !== options.sessionId) return;
        if (typeof raw.pidDomain === "string" && raw.pidDomain !== domain) return;
        if (!this.isAlive(pid)) return;
        candidates.push({ name, pid, raw });
      }),
    );
    const now = this.now();
    const starts = new Map<number, string>();
    const needStarts: number[] = [];
    for (const { pid, raw } of candidates) {
      if (typeof raw.procStart !== "string" || options.knownPids?.has(pid)) continue;
      const recent = this.starts.get(pid);
      // A start that differs may be a new process under the same pid.
      if (
        options.recentStarts &&
        recent &&
        now - recent.at < RECENT_START_MS &&
        sameProcessStart(raw.procStart, recent.start)
      ) {
        starts.set(pid, recent.start);
      } else {
        needStarts.push(pid);
      }
    }
    if (needStarts.length > 0) {
      for (const [pid, start] of await this.processStarts(needStarts)) {
        starts.set(pid, start);
        this.starts.set(pid, { start, at: now });
      }
    }
    for (const [pid, { at }] of this.starts) {
      if (now - at >= RECENT_START_MS) this.starts.delete(pid);
    }
    for (const { name, pid, raw } of candidates) {
      const recorded =
        typeof raw.procStart === "string" ? normalizeStart(raw.procStart) : undefined;
      const actual = starts.get(pid);
      const procStartMatches =
        recorded !== undefined && actual !== undefined && sameProcessStart(recorded, actual);
      if (recorded !== undefined && actual !== undefined && !procStartMatches) continue;
      const lastSeen = Math.max(
        finiteNumber(raw.updatedAt) ?? 0,
        finiteNumber(raw.statusUpdatedAt) ?? 0,
        finiteNumber(raw.startedAt) ?? 0,
      );
      if (now - lastSeen > STALE_RECORD_MS && !procStartMatches) continue;
      result.set(name, {
        pid,
        sessionId: raw.sessionId as string,
        cwd: optionalString(raw.cwd),
        kind: optionalString(raw.kind),
        entrypoint: optionalString(raw.entrypoint),
        status: optionalString(raw.status),
        statusUpdatedAt: finiteNumber(raw.statusUpdatedAt),
        procStart: recorded,
      });
    }
    return result;
  }
}

/** One record per session: the one with the newest status. */
export function bySession(records: Iterable<LiveRecord>): LiveSnapshot {
  const result = new Map<string, LiveRecord>();
  for (const record of records) {
    const previous = result.get(record.sessionId);
    if (!previous || (record.statusUpdatedAt ?? 0) > (previous.statusUpdatedAt ?? 0)) {
      result.set(record.sessionId, record);
    }
  }
  return result;
}
