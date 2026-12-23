import { setTimeout as delay } from "node:timers/promises";

/**
 * Queues live updates and requests from a session and its children during replay.
 * The agent sends them in order after `replay_complete`. If replay fails first,
 * an active session sends them after the error response. A failed first resume
 * discards them.
 */
export class ReplayHolds {
  private readonly sessions = new Map<
    string,
    { sends: Array<(deliver: boolean) => void>; senders: Set<string> }
  >();
  private replaying = false;

  /** Only the replay itself bypasses the queue. */
  holds(sessionId: string): boolean {
    return !this.replaying && this.sessions.has(sessionId);
  }

  begin(sessionId: string): void {
    this.sessions.set(sessionId, { sends: [], senders: new Set() });
  }

  /** Discarding the queue also rejects requests waiting to be sent. */
  finish(sessionId: string, action: "send" | "discard"): void {
    const hold = this.sessions.get(sessionId);
    if (!hold) return;
    this.sessions.delete(sessionId);
    for (const send of hold.sends) send(action === "send");
  }

  /** Send held updates after the error and before a close or the next resume can proceed. */
  async releaseAfterError(sessionId: string): Promise<void> {
    if (!this.sessions.has(sessionId)) return;
    // The SDK queues the error response after the handler rejects, before the next timer.
    await delay(0);
    this.finish(sessionId, "send");
  }

  /** Queue an update or request from `sender` under its root session. */
  defer(rootId: string, send: (deliver: boolean) => void, sender: string): void {
    const hold = this.sessions.get(rootId)!;
    hold.sends.push(send);
    hold.senders.add(sender);
  }

  /** Sessions to announce before releasing their queued updates and requests. */
  senders(rootId: string): ReadonlySet<string> {
    return this.sessions.get(rootId)!.senders;
  }

  /** Send history and its markers synchronously so live updates cannot interleave. */
  replay(replay: () => void): void {
    this.replaying = true;
    try {
      replay();
    } finally {
      this.replaying = false;
    }
  }
}
