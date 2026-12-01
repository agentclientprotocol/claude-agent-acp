import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { Logger } from "../logger.js";
import { readSessionTranscript, type SessionReadFrame } from "../session-read.js";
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
): Promise<{ frames: SessionReadFrame[]; cwd: string; historyEnd: number; title?: string }> {
  const { messages, cwd, transcript, title } = await readSessionTranscript(sessionId, dir);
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
    { transcript },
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
  return { frames, cwd, historyEnd, title };
}
