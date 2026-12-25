import { describe, expect, it } from "vitest";
import { bypassRemovalDenial } from "../permissions/bypass-removal-denial.js";

describe("bypassRemovalDenial", () => {
  const removal = {
    signal: new AbortController().signal,
    toolUseID: "toolu_1",
    decisionReason: "Dangerous rm operation on critical path: /x",
    decisionReasonType: "safetyCheck",
  };
  const matchedAskRule = { source: "userSettings", toolName: "Bash", ruleContent: "rm:*" };

  // The reasons that Claude Code 2.1.355 sends.
  it.each([
    ["rm", removal],
    ["rmdir", { ...removal, decisionReason: "Dangerous rmdir operation on critical path: /x" }],
    ["rm in a compound command", { ...removal, decisionReasonType: "subcommandResults" }],
    [
      "rm in a script that could not be checked",
      { ...removal, decisionReason: "This shell -c script runs rm and could not be checked" },
    ],
    [
      "rm in a script with a denied command",
      {
        ...removal,
        decisionReason: "A permission rule denies a command in this shell -c script",
      },
    ],
  ])("denies a dangerous %s", (_name, ask) => {
    const denial = bypassRemovalDenial("bypassPermissions", ask);
    expect(denial).toMatchObject({
      behavior: "deny",
      message: expect.stringContaining(ask.decisionReason),
    });
    // The rewrite hint.
    expect(denial).toMatchObject({ message: expect.stringContaining('"${VAR:?}"/path') });
  });

  it.each([
    ["a dangerous rm in default mode", "default", removal],
    ["a dangerous rm in auto mode", "auto", removal],
    ["a dangerous rm under an ask rule", "bypassPermissions", { ...removal, matchedAskRule }],
    [
      "another safety check",
      "bypassPermissions",
      { ...removal, decisionReason: "Write path goes through a symbolic link" },
    ],
    ["a hook that asks", "bypassPermissions", { ...removal, decisionReasonType: "hook" }],
    ["an ask without a reason", "bypassPermissions", { ...removal, decisionReason: undefined }],
    ["an aborted ask", "bypassPermissions", { ...removal, signal: AbortSignal.abort() }],
  ])("does not deny %s", (_name, mode, ask) => {
    expect(bypassRemovalDenial(mode, ask)).toBeUndefined();
  });
});
