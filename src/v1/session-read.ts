import type { ClientCapabilities, SessionNotification } from "@agentclientprotocol/sdk/unstable";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AcpClient } from "../acp-client.js";
import type { AcpSessionNotification } from "../acp-subagents.js";
import {
  readSessionTranscript,
  SessionReads,
  type SessionReadChild,
  type SessionReadFrame,
} from "../session-read.js";
import type { SubagentStatus } from "../subagent-status.js";
import { ChangedMetaFilter } from "./tool-calls/changed-meta-filter.js";

/** A render whose updates are held until the read cursor is validated. */
export type DetachedReplay = {
  messages: SessionMessage[];
  transcript: string;
  publish: AcpClient["sessionUpdate"];
  endHistory: () => void;
  signal: AbortSignal;
  /** A child read: the replay reads only the transcripts that `child` expands. */
  child?: SessionReadChild;
  /** A status read: the replay reads no child transcript and reports each child to it. */
  subagentStatus?: SubagentStatus;
};

export class V1SessionReads {
  private readonly reads = new SessionReads();
  private readonly closed = new AbortController();

  constructor(private readonly client: Pick<AcpClient, "sessionUpdate">) {}

  dispose(): void {
    this.closed.abort();
  }

  readonly transition = this.reads.transition.bind(this.reads);

  read(
    params: unknown,
    options: {
      capabilities: ClientCapabilities | undefined;
      airClient: boolean;
      /** The subagent form of the client, undefined without native subagent sessions. */
      subagentForm: "air" | "rfd" | undefined;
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
      subagents: options.subagentForm !== undefined,
      isOpen: options.isOpen,
      assertRoot: options.assertRoot,
      signal,
      replay: async (sessionId, cwd, observeStorage, scope) => {
        const transcript = await readSessionTranscript(
          sessionId,
          cwd,
          observeStorage,
          scope,
          options.airClient,
        );
        const { child, subagentStatus } = transcript;
        const form = options.subagentForm;
        // `SessionReads` refuses a child read without native subagent sessions.
        if (child && !form) throw new Error("A subagent read needs native subagent sessions");
        signal.throwIfAborted();
        const frames: SessionReadFrame[] = [];
        let historyEnd: number | undefined;
        const filter = options.airClient ? new ChangedMetaFilter() : undefined;
        await options.render(sessionId, transcript.cwd, {
          ...transcript,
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
          storage: child
            ? child.storage(transcript.transcript, transcript.rewound)
            : transcript.storage,
          ...(child && form ? { stream: child.streamId(form) } : {}),
          ...(subagentStatus ? { status: subagentStatus.frame(sessionId, 1) } : {}),
          historyEnd,
          title: transcript.title === undefined ? undefined : options.clientTitle(transcript.title),
        };
      },
      send: (frame) => this.client.sessionUpdate(frame as AcpSessionNotification),
    });
  }
}
