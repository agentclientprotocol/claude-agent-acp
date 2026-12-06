import { RequestError } from "@agentclientprotocol/sdk/unstable";
import {
  LiveSessionRegistry,
  bySession,
  processAlive,
  type LiveRecord,
} from "../session-index/live-registry.js";

/**
 * Another live process holds the session: a Claude Code process in a terminal,
 * in another IDE, or one that outlived the IDE that started it. The fields
 * come from its record in the live registry.
 */
export type HeldSession = {
  /** How the process started, such as `cli` or `sdk-ts`. */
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
 * The writers of a stored session, by the live registry of Claude Code (see
 * {@link LiveSessionRegistry}). Each Claude Code process writes a record
 * there with the id of its session. The registry has no parent pid, so
 * "this agent runs the session" comes from the agent, not from the record.
 */
export class SessionWriters {
  /**
   * The pid of the Claude Code process of this agent for each session that
   * it runs: the only live record that a writer check saw while the session
   * ran here. It names the other writer in a refusal.
   */
  private readonly own = new Map<string, number>();
  /**
   * The pids of the live Claude Code processes that this agent started: the
   * query of a session, and also a `session/options` probe, which records
   * the session that it resumes. A record of one is never another writer.
   */
  private readonly started = new Set<number>();

  constructor(private readonly registry: Pick<LiveSessionRegistry, "recordsOf">) {}

  /**
   * Records `pid`, the pid that a Claude Code process of this agent gave in
   * its `initialize` response.
   */
  startedProcess(pid: number): void {
    this.forgetEndedProcesses();
    this.started.add(pid);
  }

  /** Removes the pids of the processes that ended, so a new process with the pid is not skipped. */
  private forgetEndedProcesses(): void {
    for (const pid of this.started) {
      if (!processAlive(pid)) this.started.delete(pid);
    }
  }

  /** The live records of `sessionId`. A registry that cannot be read has none. */
  private records(sessionId: string): Promise<LiveRecord[]> {
    return this.registry.recordsOf(sessionId).catch(() => []);
  }

  /**
   * Whether another live process holds `sessionId`. A session that this
   * agent runs (`runsHere`) is never held here: the record of its own Claude
   * Code process is in the registry too.
   */
  async held(sessionId: string, runsHere: boolean): Promise<HeldSession | undefined> {
    if (runsHere) return undefined;
    return heldBy(await this.records(sessionId));
  }

  /**
   * Refuses a second writer of `sessionId`. A session that this agent does
   * not run is refused when one live record has it. A session that this
   * agent runs is refused when more than one live record has it: its own
   * Claude Code process has one. A Claude Code version that writes no record
   * is never refused. A record of a process that this agent started (see
   * {@link startedProcess}) does not count. When the check finds one, it
   * counts every other record: the process of this agent then needs no
   * place among them.
   *
   * `claudeSessionId` is the Claude Code session that the processes record:
   * after a clear-context restart it is not `sessionId`. The refusal names
   * `sessionId`, the session of the client.
   */
  async assertWritable(
    sessionId: string,
    runsHere: boolean,
    closing?: ClosingProcesses,
    claudeSessionId: string = sessionId,
  ): Promise<void> {
    for (;;) {
      this.forgetEndedProcesses();
      const all = await this.records(claudeSessionId);
      const records = all.filter((record) => !this.started.has(record.pid));
      const allowed = runsHere && records.length === all.length ? 1 : 0;
      // A process of this agent that ends now can keep its record for a moment.
      const pids = closing && Date.now() < closing.until ? await closing.pids : undefined;
      if (allowed === 1 && records.length === 1 && !pids?.has(records[0]!.pid)) {
        this.own.set(claudeSessionId, records[0]!.pid);
      }
      if (records.length <= allowed) return;
      const others = pids ? records.filter((record) => !pids.has(record.pid)) : records;
      if (!pids || others.length > allowed) {
        throw sessionHeldError(sessionId, this.otherWriter(claudeSessionId, records, pids));
      }
      await new Promise((resolve) => setTimeout(resolve, CLOSING_POLL_MS));
    }
  }

  /**
   * The newest of `records` that is not a process of this agent: not its
   * known process of the session and not one of `closing`. When none is
   * left, the newest of all `records`.
   */
  private otherWriter(
    sessionId: string,
    records: LiveRecord[],
    closing: Set<number> | undefined,
  ): HeldSession {
    const own = this.own.get(sessionId);
    const others = records.filter((record) => record.pid !== own && !closing?.has(record.pid));
    return heldBy(others.length > 0 ? others : records)!;
  }

  /**
   * The pids of the Claude Code process of this agent that ends now, as the
   * agent closes the query of the Claude Code session `claudeSessionId`.
   * They are the known process of the session, or else the live records of
   * the session now. The agent then has no known process of the session
   * until a writer check sees it.
   */
  async closingPids(claudeSessionId: string): Promise<Set<number>> {
    const own = this.own.get(claudeSessionId);
    this.own.delete(claudeSessionId);
    if (own !== undefined) return new Set([own]);
    return new Set((await this.records(claudeSessionId)).map((record) => record.pid));
  }
}

/**
 * The Claude Code processes of this agent that end now: the live records of
 * the session when the agent closed its query. A writer check waits until
 * `until` for them to end, and does not count them as other writers.
 */
export type ClosingProcesses = {
  pids: Promise<Set<number>>;
  /** The end of the wait, from `Date.now()`. */
  until: number;
};

/** How often a writer check reads the registry again while a closing process ends. */
const CLOSING_POLL_MS = 100;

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
