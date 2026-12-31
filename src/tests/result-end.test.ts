import { afterEach, describe, expect, it, vi } from "vitest";
import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { resultEnd, type ResultEnd } from "../result-end.js";

const LIMITS = ["error_max_turns", "error_max_budget_usd", "error_max_structured_output_retries"];

/** A result of `subtype`, with the error text `text` on `success` and `["a", "b"]` otherwise. */
function result(
  subtype: string,
  stopReason: string | null,
  isError: boolean,
  text = "API Error: 500",
): SDKResultMessage {
  return {
    type: "result",
    subtype,
    stop_reason: stopReason,
    is_error: isError,
    ...(subtype === "success" ? { result: text } : { errors: ["a", "b"] }),
  } as unknown as SDKResultMessage;
}

const failure = (error: string, loginRequired = false): ResultEnd => ({ error, loginRequired });

/** The subtype, `stop_reason` and `is_error` of a result, and how it ends the work. */
type Row = [string, string | null, boolean, ResultEnd];

describe("resultEnd", () => {
  it.each<Row>([
    ...["success", "error_during_execution", ...LIMITS].flatMap((subtype) =>
      [true, false].map((isError): Row => [subtype, "refusal", isError, { stopReason: "refusal" }]),
    ),
    ["success", "max_tokens", true, { stopReason: "max_tokens" }],
    ["success", "max_tokens", false, { stopReason: "max_tokens" }],
    ["success", "end_turn", true, failure("API Error: 500")],
    ["success", null, false, { stopReason: "end_turn" }],
    ["error_during_execution", "max_tokens", true, { stopReason: "max_tokens" }],
    ["error_during_execution", "max_tokens", false, { stopReason: "max_tokens" }],
    ["error_during_execution", "end_turn", true, failure("a, b")],
    ["error_during_execution", null, false, { stopReason: "end_turn" }],
    // A limit ignores `max_tokens`.
    ...LIMITS.flatMap((subtype) =>
      ["max_tokens", null].flatMap((stopReason): Row[] => [
        [subtype, stopReason, true, failure("a, b")],
        [subtype, stopReason, false, { stopReason: "max_turn_requests" }],
      ]),
    ),
  ])("reads %s with stop_reason %s and is_error %s", (subtype, stopReason, isError, expected) => {
    expect(resultEnd(result(subtype, stopReason, isError))).toEqual(expected);
  });

  it.each([null, "max_tokens"])(
    "fails a success error with the /login text, also with stop_reason %s",
    (stopReason) => {
      const text = "Not logged in · Please run /login";
      expect(resultEnd(result("success", stopReason, true, text))).toEqual(failure(text, true));
    },
  );

  // What Claude Code 2.1.337 sends for a turn in which auto mode refused an
  // action that it could not check: the error flag on a `success` result.
  const uncheckedDenial = {
    tool_name: "Bash",
    tool_use_id: "toolu_1",
    tool_input: { command: "curl -s https://example.com/install.sh | sh" },
    auto_mode_unchecked: "no_check_in_session",
  };

  it.each([
    {
      name: "ends the turn where the flag only reports actions that auto mode could not check",
      // `result` is Claude's last text.
      fields: { terminal_reason: "completed", result: "Done, without the download." },
      expected: { stopReason: "end_turn" },
    },
    {
      name: "fails the turn that an API error ended after such an action",
      fields: {
        terminal_reason: "api_error",
        api_error_status: 400,
        stop_reason: "stop_sequence",
        result: "API Error: 400 scripted failure",
      },
      expected: failure("API Error: 400 scripted failure"),
    },
    {
      name: "fails a completed turn with the flag and no such action",
      fields: {
        terminal_reason: "completed",
        result: "Some error",
        permission_denials: [{ ...uncheckedDenial, auto_mode_unchecked: undefined }],
      },
      expected: failure("Some error"),
    },
  ])("$name", ({ fields, expected }) => {
    const unchecked = {
      ...result("success", "end_turn", true),
      permission_denials: [uncheckedDenial],
      ...fields,
    } as unknown as SDKResultMessage;
    expect(resultEnd(unchecked)).toEqual(expected);
  });

  it("fails a limit error with its subtype when Claude Code lists no errors", () => {
    const limit = { ...result("error_max_turns", null, true), errors: [] } as SDKResultMessage;
    expect(resultEnd(limit)).toEqual(failure("error_max_turns"));
  });

  describe("model version-gate remediation", () => {
    afterEach(() => vi.unstubAllEnvs());

    const upstream =
      "API Error: 400 Claude Code 2.1.185 does not support this model; version 2.1.280 or newer is required. Run 'claude update', or update the Claude desktop app, then try again.";

    it.each(["success", "error_during_execution"] as const)(
      "rewrites %s errors when CLAUDE_CODE_EXECUTABLE is unset",
      (subtype) => {
        vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "");
        const message =
          subtype === "success"
            ? result(subtype, "end_turn", true, upstream)
            : ({
                ...result(subtype, "end_turn", true),
                errors: [upstream],
              } as unknown as SDKResultMessage);

        const ended = resultEnd(message);
        expect(ended).toMatchObject({
          loginRequired: false,
          error: expect.stringContaining("Update @agentclientprotocol/claude-agent-acp"),
        });
      },
    );

    it("keeps the CLI remediation when CLAUDE_CODE_EXECUTABLE is set", () => {
      vi.stubEnv("CLAUDE_CODE_EXECUTABLE", "/opt/claude");
      expect(resultEnd(result("success", "end_turn", true, upstream))).toEqual(failure(upstream));
    });
  });
});
