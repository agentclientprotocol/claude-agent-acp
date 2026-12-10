import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type { Options, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import {
  LiveSessionRegistry,
  bySession,
  processStartOf,
  type LiveRecord,
} from "../session-index/live-registry.js";

/**
 * Another live process holds the session: a Claude Code process in a terminal,
 * in another IDE, or one that outlived the IDE that started it. The fields
 * come from its record in the live registry.
 */
export type HeldSession = {
  /**
   * How the process started: its `CLAUDE_CODE_ENTRYPOINT`, such as `cli`
   * for a terminal, `sdk-ts` or `sdk-py` for a process that an SDK starts,
   * or `sdk-cli` for a run without a terminal, such as `claude -p` or an SDK
   * process that got `cli` from its environment. The value is passed on as
   * it is.
   */
  entrypoint?: string;
  /** What the process does, such as `busy` or `idle`. */
  status?: string;
};

/**
 * The `data.reason` of the error that refuses a second writer. The Codex
 * adapter gives the same reason, so the AIR client reads both alike.
 */
export const SESSION_HELD_REASON = "thread_active_writer";

/**
 * The spawn hooks of the query options. The SDK reads them, but its typings
 * do not have them.
 */
type SpawnHooks = {
  onProcessSpawned?: (pid: number, info: { spawnSyncMs: number }) => void;
  onProcessExit?: (code: number | null) => void;
};

/** A query whose processes {@link SessionWriters.trackProcesses} tracks. */
export type TrackedQuery = {
  /**
   * Records `pid`, the pid of the `initialize` response, as a process of
   * this agent until the spawned process exits.
   */
  initialized(pid: unknown): void;
};

/**
 * The writers of a stored session, by the live registry of Claude Code (see
 * {@link LiveSessionRegistry}). Each Claude Code process writes a record
 * there with the id of its session. The registry has no parent pid, so the
 * agent records the pid of each Claude Code process that it spawns (see
 * {@link trackProcesses}).
 */
export class SessionWriters {
  /**
   * The live Claude Code processes that this agent spawned, by pid, with
   * the start time of each. A record of one is never another writer: the
   * query of a session, a `session/options` probe, and a process that ends
   * after the agent closed its query.
   */
  private readonly started = new Map<number, Promise<string | undefined>>();

  constructor(
    private readonly registry: Pick<LiveSessionRegistry, "recordsOf">,
    private readonly processStart: (pid: number) => Promise<string | undefined> = processStartOf,
  ) {}

  /**
   * Sets the spawn hooks of the query `options`. Then each Claude Code
   * process that the query spawns is a process of this agent until it
   * exits. A hook of the options and a `spawnClaudeCodeProcess` still run.
   * A process of a `spawnClaudeCodeProcess` counts only when it has a `pid`.
   * Give the pid of the `initialize` response to the result too: a wrapper
   * executable or a launcher spawns Claude Code under another pid.
   */
  trackProcesses(options: Options): TrackedQuery {
    const hooks = options as Options & SpawnHooks;
    const { onProcessSpawned, onProcessExit, spawnClaudeCodeProcess } = hooks;
    const pids = new Set<number>();
    // An `initialize` pid that comes after the exit is of no live process of this agent.
    let ended = false;
    const add = (pid: number) => {
      pids.add(pid);
      this.spawned(pid);
    };
    const exited = () => {
      ended = true;
      for (const pid of pids) this.exited(pid);
      pids.clear();
    };
    hooks.onProcessSpawned = (spawned, info) => {
      add(spawned);
      onProcessSpawned?.(spawned, info);
    };
    hooks.onProcessExit = (code) => {
      exited();
      onProcessExit?.(code);
    };
    if (spawnClaudeCodeProcess) {
      hooks.spawnClaudeCodeProcess = (spawnOptions) => {
        const child: SpawnedProcess = spawnClaudeCodeProcess(spawnOptions);
        const spawned = (child as { pid?: unknown }).pid;
        if (typeof spawned === "number") add(spawned);
        child.on("exit", exited);
        return child;
      };
    }
    return {
      initialized: (pid) => {
        if (!ended && typeof pid === "number" && !pids.has(pid)) add(pid);
      },
    };
  }

  /** Records `pid`, a Claude Code process that this agent spawned now, and reads its start time. */
  private spawned(pid: number): void {
    this.started.set(
      pid,
      this.processStart(pid).catch(() => undefined),
    );
  }

  /** Forgets `pid`: the process exited, so a new process with the pid is another writer. */
  private exited(pid: number): void {
    this.started.delete(pid);
  }

  /** The live records of `sessionId`. A registry that cannot be read has none. */
  private records(sessionId: string): Promise<LiveRecord[]> {
    return this.registry.recordsOf(sessionId).catch(() => []);
  }

  /**
   * Whether `record` is of a process that this agent spawned: one that is
   * known now or was known in `before`, when the read started. A recorded
   * start time that differs from the start time at the spawn is of a new
   * process with a reused pid.
   */
  private async isOwn(
    record: LiveRecord,
    before: ReadonlyMap<number, Promise<string | undefined>>,
  ): Promise<boolean> {
    const start = this.started.get(record.pid) ?? before.get(record.pid);
    if (!start) return false;
    const spawnedAt = await start;
    return (
      record.procStart === undefined || spawnedAt === undefined || record.procStart === spawnedAt
    );
  }

  /**
   * Refuses a second writer of `sessionId`: a live record of the session of
   * a process that this agent did not spawn. A Claude Code version that
   * writes no record is never refused.
   *
   * `claudeSessionId` is the Claude Code session that the processes record:
   * after a clear-context restart it is not `sessionId`. The refusal names
   * `sessionId`, the session of the client, and the newest other record.
   */
  async held(
    sessionId: string,
    claudeSessionId: string = sessionId,
  ): Promise<HeldSession | undefined> {
    // A process of this agent can exit during the read and keep its record.
    const before = new Map(this.started);
    const records = await this.records(claudeSessionId);
    const own = await Promise.all(records.map((record) => this.isOwn(record, before)));
    const others = records.filter((record, index) => !own[index]);
    return heldBy(others);
  }

  async assertWritable(sessionId: string, claudeSessionId: string = sessionId): Promise<void> {
    const held = await this.held(sessionId, claudeSessionId);
    if (held) throw sessionHeldError(sessionId, held);
  }
}

/** The newest of `records`, as a {@link HeldSession}, or undefined when there is none. */
function heldBy(records: LiveRecord[]): HeldSession | undefined {
  const record = [...bySession(records).values()][0];
  if (!record) return undefined;
  return {
    ...(record.entrypoint !== undefined ? { entrypoint: record.entrypoint } : {}),
    ...(record.status !== undefined ? { status: record.status } : {}),
  };
}

/**
 * The refusal of a second writer. It has the form of the Codex adapter:
 * code -32600, `data.reason` {@link SESSION_HELD_REASON}, and the text
 * "already has an active writer" in `data.details`.
 */
export function sessionHeldError(sessionId: string, held: HeldSession): RequestError {
  return new RequestError(
    -32600,
    "This Claude session is in use by another Claude Code process. Close it there, or continue the session there.",
    {
      reason: SESSION_HELD_REASON,
      sessionId,
      held,
      details: `session ${sessionId} already has an active writer`,
    },
  );
}

/** The writers of the default registry, `<config>/sessions`. */
export function defaultSessionWriters(): SessionWriters {
  return new SessionWriters(new LiveSessionRegistry());
}
