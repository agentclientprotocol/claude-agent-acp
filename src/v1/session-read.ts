import type { ClientCapabilities, SessionNotification } from "@agentclientprotocol/sdk/unstable";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AcpClient } from "../acp-client.js";
import type { AcpSessionNotification } from "../acp-subagents.js";
import { readSessionTranscript, SessionReads, type SessionReadFrame } from "../session-read.js";
import type { TranscriptCache } from "../transcript-cache.js";
import { ChangedMetaFilter } from "./tool-calls/changed-meta-filter.js";

/** A render whose updates are held until the read cursor is validated. */
export type DetachedReplay = {
  messages: SessionMessage[];
  transcript: string;
  publish: AcpClient["sessionUpdate"];
  endHistory: () => void;
  signal: AbortSignal;
  /** The parsed transcripts of the connection's reads (see `SessionReads`). */
  cache?: TranscriptCache;
};

export class V1SessionReads {
  private readonly reads = new SessionReads();
  private readonly closed = new AbortController();

  constructor(private readonly client: Pick<AcpClient, "sessionUpdate">) {}

  dispose(): void {
    this.closed.abort();
    this.reads.dispose();
  }

  readonly transition = this.reads.transition.bind(this.reads);

  read(
    params: unknown,
    options: {
      capabilities: ClientCapabilities | undefined;
      airClient: boolean;
      signal?: AbortSignal;
      isOpen: (sessionId: string) => boolean;
      assertRoot: (sessionId: string) => void;
      clientTitle: (title: string) => string;
      render: (sessionId: string, cwd: string, replay: DetachedReplay) => Promise<void>;
    },
  ): Promise<{ cursorId?: string }> {
    const signal = options.signal
      ? AbortSignal.any([options.signal, this.closed.signal])
      : this.closed.signal;
    return this.reads.read(params, {
      protocol: 1,
      capabilities: options.capabilities,
      cursors: options.capabilities?.session?.cursors != null,
      isOpen: options.isOpen,
      assertRoot: options.assertRoot,
      signal,
      replay: async (sessionId, cwd, observeStorage, cache) => {
        const transcript = await readSessionTranscript(sessionId, cwd, observeStorage, cache);
        signal.throwIfAborted();
        const frames: SessionReadFrame[] = [];
        let historyEnd: number | undefined;
        const filter = options.airClient ? new ChangedMetaFilter() : undefined;
        await options.render(sessionId, transcript.cwd, {
          ...transcript,
          cache,
          signal,
          endHistory: () => {
            historyEnd = frames.length;
          },
          publish: async (notification) => {
            signal.throwIfAborted();
            const update = filter
              ? filter.apply(notification.update as SessionNotification["update"])
              : notification.update;
            if (update) {
              frames.push({
                ...notification,
                update:
                  update.sessionUpdate === "async_task_spawned"
                    ? { ...update, canStop: false }
                    : update,
              });
            }
          },
        });
        return {
          frames,
          cwd: transcript.cwd,
          storage: transcript.storage,
          historyEnd,
          title: transcript.title === undefined ? undefined : options.clientTitle(transcript.title),
        };
      },
      send: (frame) => this.client.sessionUpdate(frame as AcpSessionNotification),
    });
  }
}
