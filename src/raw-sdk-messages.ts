/**
 * `_claude/sdkMessage`: the raw SDK messages that a client asks for with
 * `_meta.claudeCode.emitRawSDKMessages`, sent beside the session's updates
 * from the loop over the query's messages.
 */
import type { SDKMessage, SDKMessageOrigin } from "@anthropic-ai/claude-agent-sdk";
import type { Logger } from "./logger.js";
import type { NewSessionMeta, SDKMessageFilter } from "./new-session-meta.js";

/** The extension notification that carries one raw SDK message: `{ sessionId, message }`. */
export const RAW_SDK_MESSAGE_METHOD = "_claude/sdkMessage";

/**
 * What `_meta.claudeCode.emitRawSDKMessages` of a session request asks for:
 * nothing (`false`, the default), every message (`true`), or the messages a
 * filter names. A value that is neither a boolean nor an array asks for
 * nothing, and an array keeps only its filters with a string `type` and, if
 * given, a string `subtype` and `origin`: `"all"` reads as `false`,
 * `[null, { type: "result" }]` as `[{ type: "result" }]`.
 */
export function rawSDKMessagesOption(meta: unknown): boolean | SDKMessageFilter[] {
  const option: unknown = (meta as NewSessionMeta | undefined)?.claudeCode?.emitRawSDKMessages;
  if (typeof option === "boolean") return option;
  if (!Array.isArray(option)) return false;
  return option.filter(isFilter);
}

function isFilter(value: unknown): value is SDKMessageFilter {
  if (typeof value !== "object" || value === null) return false;
  const { type, subtype, origin } = value as Record<string, unknown>;
  return (
    typeof type === "string" &&
    (subtype === undefined || typeof subtype === "string") &&
    (origin === undefined || typeof origin === "string")
  );
}

/** Whether `_meta.claudeCode.emitRawSDKMessages` (`config`) asks for `message`. */
export function shouldEmitRawMessage(
  config: boolean | SDKMessageFilter[],
  message: { type: string; subtype?: string; origin?: SDKMessageOrigin },
): boolean {
  if (config === true) return true;
  if (config === false) return false;
  return config.some(
    (f) =>
      f.type === message.type &&
      (f.subtype === undefined || f.subtype === message.subtype) &&
      (f.origin === undefined || f.origin === message.origin?.kind),
  );
}

/**
 * Sends `message` of the session `sessionId` as `_claude/sdkMessage` without
 * waiting. A failed send (a closed connection) is only logged, so it cannot
 * stop the caller from handling the message.
 */
export function sendRawSDKMessage(
  notify: (method: string, params: Record<string, unknown>) => Promise<void>,
  logger: Logger,
  sessionId: string,
  message: SDKMessage,
): void {
  notify(RAW_SDK_MESSAGE_METHOD, { sessionId, message }).catch((error: unknown) => {
    logger.error(`Failed to send a raw ${message.type} message:`, error);
  });
}
