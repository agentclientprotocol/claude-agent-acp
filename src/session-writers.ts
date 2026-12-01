import { RequestError } from "@agentclientprotocol/sdk/unstable";
import {
  LiveSessionRegistry,
  bySession,
  type LiveWriterRecord,
} from "./session-index/live-registry.js";

const CLOSING_GRACE_MS = 10_000;
const CLOSING_POLL_MS = 100;

/** The active-writer error reason also used by the Codex adapter. */
const SESSION_HELD_REASON = "thread_active_writer";

export function isSessionHeldError(error: unknown): error is RequestError {
  return (
    error instanceof RequestError &&
    (error.data as { reason?: unknown })?.reason === SESSION_HELD_REASON
  );
}

function sessionHeldError(sessionId: string, records: LiveWriterRecord[]): RequestError {
  const record = bySession(records).values().next().value;
  return new RequestError(
    -32600,
    "This Claude session is in use by another Claude Code process. Close it there and try again, or continue the session there.",
    {
      reason: SESSION_HELD_REASON,
      sessionId,
      retryable: true,
      held: {
        ...(record?.entrypoint !== undefined ? { entrypoint: record.entrypoint } : {}),
        ...(record?.status !== undefined ? { status: record.status } : {}),
      },
      details: `session ${sessionId} already has an active writer`,
    },
  );
}

/**
 * The registry has no owner PID. Count a record as local only when the
 * operating system identifies it as a child of this adapter process.
 */
function ownRecord(records: LiveWriterRecord[]): LiveWriterRecord | undefined {
  const candidates = records.filter((record) => record.parentPid === process.pid);
  return candidates.length === 1 ? candidates[0] : undefined;
}

/** The negotiated guard for one ACP connection, shared by both protocol cores. */
export class SessionWriters {
  enabled = false;
  private readonly setups = new Map<string, Promise<unknown>>();
  private readonly admissions = new Map<string, Promise<void>>();
  private readonly replacements = new Map<string, Set<Promise<unknown>>>();
  private readonly closing = new Map<
    string,
    { until: number; record: Promise<LiveWriterRecord | undefined> }
  >();

  constructor(
    private readonly registry: Pick<LiveSessionRegistry, "recordsOf"> = new LiveSessionRegistry(),
  ) {}

  private records(sessionId: string): Promise<LiveWriterRecord[]> {
    return this.registry.recordsOf(sessionId).catch(() => []);
  }

  /** A guard's async registry check must not let two setups start the same query. */
  setup<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    if (!this.enabled) return run();
    const previous = this.setups.get(sessionId);
    const setup = previous ? previous.then(run, run) : run();
    this.setups.set(sessionId, setup);
    const settled = () => {
      if (this.setups.get(sessionId) === setup) this.setups.delete(sessionId);
    };
    setup.then(settled, settled);
    return setup;
  }

  /** Keeps v1 prompts in request order until each is queued or refused. */
  admit(sessionId: string, run: (ready: () => void) => Promise<void>): Promise<void> {
    const previous = this.admissions.get(sessionId);
    const gate = Promise.withResolvers<void>();
    this.admissions.set(sessionId, gate.promise);
    const ready = () => {
      if (this.admissions.get(sessionId) === gate.promise) this.admissions.delete(sessionId);
      gate.resolve();
    };
    const admitted = previous ? previous.then(() => run(ready)) : run(ready);
    admitted.then(ready, ready);
    return admitted;
  }

  /** Tracks the v1 query lifecycle while the old query is closing or the new one starts. */
  replacing<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    if (!this.enabled) return run();
    let pending = this.replacements.get(sessionId);
    if (!pending) this.replacements.set(sessionId, (pending = new Set()));
    const replacement = Promise.resolve().then(run);
    pending.add(replacement);
    const settled = () => {
      pending.delete(replacement);
      if (pending.size === 0) this.replacements.delete(sessionId);
    };
    replacement.then(settled, settled);
    return replacement;
  }

  /** A closing local query may leave a live registry record until its process exits. */
  rememberClosing(sessionId: string, record = this.records(sessionId).then(ownRecord)): void {
    const now = Date.now();
    for (const [id, handover] of this.closing) {
      if (handover.until <= now) this.closing.delete(id);
    }
    this.closing.set(sessionId, { record, until: now + CLOSING_GRACE_MS });
  }

  async assertWritable(
    sessionId: string,
    runsHere: (storedId: string) => boolean,
    storedSessionId: () => string = () => sessionId,
  ): Promise<LiveWriterRecord | undefined> {
    if (!this.enabled) return undefined;
    for (;;) {
      const replacements = this.replacements.get(sessionId);
      if (replacements) {
        await Promise.allSettled([...replacements]);
        continue;
      }
      const storedId = storedSessionId();
      const handover = this.closing.get(storedId);
      const closingRecord = await handover?.record;
      const records = await this.records(storedId);
      if (
        this.replacements.has(sessionId) ||
        storedSessionId() !== storedId ||
        this.closing.get(storedId) !== handover
      )
        continue;
      const others = records.filter(
        (record) => record.pid !== closingRecord?.pid || record.parentPid !== process.pid,
      );
      const local = runsHere(storedId) ? ownRecord(others) : undefined;
      const external = others.filter((record) => record !== local);
      if (external.length > 0) throw sessionHeldError(sessionId, external);
      if (records.length === others.length) return local;
      if (!handover || handover.until <= Date.now()) {
        throw sessionHeldError(sessionId, records);
      }
      await new Promise((resolve) => setTimeout(resolve, CLOSING_POLL_MS));
    }
  }
}
