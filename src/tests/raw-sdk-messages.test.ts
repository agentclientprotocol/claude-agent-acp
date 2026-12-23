import { describe, expect, it, vi } from "vitest";
import type { SDKMessage, SDKMessageOrigin } from "@anthropic-ai/claude-agent-sdk";
import type { SDKMessageFilter } from "../new-session-meta.js";
import {
  assertRawSDKMessagesOption,
  rawSDKMessagesOption,
  sendRawSDKMessage,
  shouldEmitRawMessage,
} from "../raw-sdk-messages.js";

const INIT = { type: "system", subtype: "init" };
const HUMAN = { type: "user", origin: { kind: "human" } as SDKMessageOrigin };

describe("shouldEmitRawMessage", () => {
  it.each<[boolean | SDKMessageFilter[], typeof HUMAN | typeof INIT, boolean]>([
    [true, INIT, true],
    [false, INIT, false],
    [[{ type: "result" }, { type: "system" }], INIT, true],
    [[{ type: "system", subtype: "status" }], INIT, false],
    [[{ type: "user", origin: "human" }], HUMAN, true],
    [[{ type: "user", origin: "task-notification" }], HUMAN, false],
  ])("%j for %j: %s", (config, message, emitted) => {
    expect(shouldEmitRawMessage(config, message)).toBe(emitted);
  });
});

describe("rawSDKMessagesOption", () => {
  it.each([
    [undefined, false],
    [true, true],
    ["all", false],
    [[null, { type: 1 }, { type: "system", subtype: 2 }, { type: "result" }], [{ type: "result" }]],
  ])("reads %j as %j", (emitRawSDKMessages, option) => {
    expect(rawSDKMessagesOption({ claudeCode: { emitRawSDKMessages } })).toEqual(option);
  });
});

describe("assertRawSDKMessagesOption", () => {
  it.each([undefined, true, [{ type: "system", subtype: "init", origin: "human" }]])(
    "accepts %j",
    (emitRawSDKMessages) => {
      expect(() =>
        assertRawSDKMessagesOption({ claudeCode: { emitRawSDKMessages } }),
      ).not.toThrow();
    },
  );

  it.each(["all", [{ type: "result" }, null], [{ type: "system", subtype: 2 }]])(
    "rejects %j",
    (emitRawSDKMessages) => {
      expect(() => assertRawSDKMessagesOption({ claudeCode: { emitRawSDKMessages } })).toThrow(
        expect.objectContaining({ code: -32602 }),
      );
    },
  );
});

describe("sendRawSDKMessage", () => {
  const message = { type: "result" } as SDKMessage;

  it("sends the message with its session, and only logs a send that rejects", async () => {
    const notify = vi.fn(() => Promise.reject(new Error("closed")));
    const logger = { log: vi.fn(), error: vi.fn() };
    sendRawSDKMessage(notify, logger, "s1", message);
    expect(notify).toHaveBeenCalledWith("_claude/sdkMessage", { sessionId: "s1", message });
    await vi.waitFor(() =>
      expect(logger.error).toHaveBeenCalledWith(
        "Failed to send a raw result message:",
        expect.any(Error),
      ),
    );
  });
});
