import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { Logger } from "../logger.js";
import {
  readSessionTranscript,
  type SessionReadFrame,
  type SessionReadScope,
} from "../session-read.js";
import { replayEndUpdate } from "./setup.js";
import { SessionOutput } from "./stream.js";
import { replaySessionHistory, SubagentReplay } from "./subagent-replay.js";
import { V2UpdateTranslator } from "./update-translator.js";

/** Renders a stored history without the connection's live tool calls or child sessions. */
export async function renderSessionRead(
  sessionId: string,
  dir: string | undefined,
  logger: Logger,
  capabilities: v2.ClientCapabilities | null | undefined,
  observeStorage: boolean,
  scope: SessionReadScope = {},
) {
  const { messages, cwd, transcript, title, storage, child, rewound, subagentStatus } =
    await readSessionTranscript(sessionId, dir, observeStorage, scope);
  const frames: SessionReadFrame[] = [];
  const translator = new V2UpdateTranslator();
  const send = (notification: v2.UpdateSessionNotification): void => {
    frames.push(notification);
  };
  const output = new SessionOutput(
    sessionId,
    cwd,
    translator,
    (update) => send({ sessionId, update }),
    logger,
    { detached: true },
  );
  const subagents = await SubagentReplay.load(
    { sessionId, cwd, logger, translator, send },
    messages,
    { transcript, child, status: subagentStatus },
  );
  let historyEnd = 0;
  replaySessionHistory(send, output, messages, subagents, {
    // Child end states follow the parent history even when the parent appends more messages.
    beforeFinish: () => {
      historyEnd = frames.length;
    },
  });
  const end = replayEndUpdate(capabilities);
  if (end) send({ sessionId, update: end });
  subagents?.reportMissingHistory();
  if (child) {
    return {
      frames,
      cwd,
      historyEnd,
      storage: child.storage(transcript, rewound),
      stream: child.streamId("rfd"),
    };
  }
  if (subagentStatus) {
    subagentStatus.report(subagents?.statusEntries() ?? []);
    return { frames, cwd, historyEnd, title, storage, status: subagentStatus.frame(sessionId, 2) };
  }
  return { frames, cwd, historyEnd, title, storage };
}
