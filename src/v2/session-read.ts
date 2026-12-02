import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { Logger } from "../logger.js";
import { readSessionTranscript, type SessionReadFrame } from "../session-read.js";
import type { TranscriptCache } from "../transcript-cache.js";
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
  cache?: TranscriptCache,
) {
  const { messages, cwd, transcript, title, storage } = await readSessionTranscript(
    sessionId,
    dir,
    observeStorage,
    cache,
  );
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
    { transcript, cache },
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
  return { frames, cwd, historyEnd, title, storage };
}
