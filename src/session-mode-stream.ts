import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

type Message = IteratorResult<SDKMessage, void>;
const MAX_BUFFERED_MESSAGES = 256;

/** Control replies bypass the SDK message queue. When the consumer is
 * busy, identify frames already available before a mode request. Only
 * the consumer delivers them, in order, through the same pending read. */
export class SessionModeStream implements AsyncIterableIterator<SDKMessage, void> {
  private readonly queue = new Map<number, Promise<Message>>();
  private delivered = 0;
  private received = 0;
  private reading = false;
  private ended = false;
  private overflow = false;

  constructor(private readonly query: AsyncIterator<SDKMessage, void>) {}

  [Symbol.asyncIterator]() {
    return this;
  }

  return() {
    this.ended = true;
    return this.query.return?.() ?? Promise.resolve({ done: true as const, value: undefined });
  }

  private read(): Promise<Message> {
    this.reading = true;
    // Beyond the read-ahead limit, the first next() that waits for I/O
    // tells us we have drained the SDK's buffered messages.
    const idle = this.overflow
      ? setImmediate(() => {
          this.overflow = false;
        })
      : undefined;
    let pending: Promise<Message>;
    try {
      pending = this.query.next();
    } catch (error) {
      pending = Promise.reject(error);
    }
    // Observe completion without adding an await to ordinary delivery.
    void pending.then(
      (result) => {
        if (idle) clearImmediate(idle);
        this.received++;
        this.reading = false;
        if (result.done) this.ended = true;
      },
      () => {
        if (idle) clearImmediate(idle);
        this.ended = true;
      },
    );
    return pending;
  }

  next(): Promise<Message> {
    const index = ++this.delivered;
    const buffered = this.queue.get(index);
    if (!buffered) return this.read();
    this.queue.delete(index);
    return buffered;
  }

  /** Stop at the next event-loop turn. Never wait for the CLI to send
   * another message, or drain an unbounded stream into the adapter. */
  beforeSelection(): number | Promise<number> {
    if (this.reading || this.ended) return this.received;
    return new Promise((resolve) => {
      let collecting = true;
      const collect = () => {
        if (!collecting || this.ended || this.reading) return;
        if (this.queue.size >= MAX_BUFFERED_MESSAGES) {
          this.overflow = true;
          return;
        }
        const pending = this.read();
        this.queue.set(this.received + 1, pending);
        // next() delivers a failed read in its original place too.
        void pending.then(collect, () => {});
      };
      setImmediate(() => {
        collecting = false;
        resolve(this.received);
      });
      collect();
    });
  }

  get position(): number {
    return this.delivered;
  }

  get catchingUp(): boolean {
    return this.overflow;
  }
}
