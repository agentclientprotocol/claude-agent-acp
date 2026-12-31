/**
 * The steers that `steer()` put into a cycle that Claude Code started on its
 * own, such as the follow-up to a finished background task. No turn owns that
 * work, so no `session/prompt` response tells how such a steer ended, and its
 * result must not settle a prompt that waits behind it.
 */
export class AutonomousSteers {
  /** Kept after the cycle ends: Claude Code can take a steer in only then. */
  private readonly sent = new Set<string>();
  private readonly waiting = new Set<string>();

  add(uuid: string): void {
    this.sent.add(uuid);
    this.waiting.add(uuid);
  }

  /** Claude Code took `uuid` in, or dropped it. True for a steer that waited until now. */
  taken(uuid: string): boolean {
    return this.waiting.delete(uuid);
  }

  /** Whether a steer still waits. The result of the cycle it interrupted, or
   *  runs after, then does not end the work. */
  get pending(): boolean {
    return this.waiting.size > 0;
  }

  /** The steers that a result which names the messages `uuids` answers. The
   *  result can have a `human` origin: the steer then ran as a cycle of its own. */
  answered(uuids: readonly string[]): string[] {
    const steers = uuids.filter((uuid) => this.sent.has(uuid));
    for (const uuid of steers) this.waiting.delete(uuid);
    return steers;
  }

  get uuids(): Iterable<string> {
    return this.sent;
  }

  /** Forget the steers that Claude Code has not taken in, and return them: a
   *  cancel drops them from its queue. */
  abandon(): string[] {
    const abandoned = [...this.waiting];
    this.waiting.clear();
    for (const uuid of abandoned) this.sent.delete(uuid);
    return abandoned;
  }
}
