/** How many sessions whose Claude Code process died are kept for a revival. */
export const DIED_SESSIONS_LIMIT = 64;

/**
 * The sessions that `ClaudeAcpAgent` evicted because their Claude Code process
 * died (an external `pkill`, an out-of-memory kill), not because the client
 * closed them. The client still shows such a session as open and sends
 * `session/prompt` for it without `session/load`, so the agent resumes the
 * transcript under the same id instead of answering `sessionNotFound`.
 *
 * Holds at most {@link DIED_SESSIONS_LIMIT} records and drops the oldest
 * first. A close, a new session with the id, or a finished revival drops the
 * record, so an id the client closed never comes back.
 */
export class DiedSessions<S> {
  private readonly records = new Map<string, S>();
  private readonly revivals = new Map<string, Promise<S>>();

  remember(sessionId: string, session: S): void {
    this.records.delete(sessionId);
    this.records.set(sessionId, session);
    while (this.records.size > DIED_SESSIONS_LIMIT) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
  }

  /** Drops the record of `sessionId` and returns it, also while its revival runs. */
  forget(sessionId: string): S | undefined {
    const record = this.records.get(sessionId);
    this.records.delete(sessionId);
    return record;
  }

  /** Drops every record, for example when the agent is disposed. */
  clear(): void {
    this.records.clear();
  }

  /**
   * Runs `revive` with the dead session record of `sessionId`, or returns
   * `undefined` when there is none. Requests that arrive during a revival
   * share its promise, so one dead session starts one Claude Code process.
   * A failed revival keeps the record, so the next request tries again.
   */
  revive(sessionId: string, revive: (session: S) => Promise<S>): Promise<S> | undefined {
    const running = this.revivals.get(sessionId);
    if (running) return running;
    const record = this.records.get(sessionId);
    if (record === undefined) return undefined;
    const revival = revive(record)
      .then((session) => {
        if (this.records.get(sessionId) === record) this.records.delete(sessionId);
        return session;
      })
      .finally(() => {
        this.revivals.delete(sessionId);
      });
    this.revivals.set(sessionId, revival);
    return revival;
  }
}
