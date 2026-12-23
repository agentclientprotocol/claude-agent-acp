import { describe, expect, it } from "vitest";
import { bypassRemovalDenial } from "../permissions/bypass-removal-denial.js";

describe("bypassRemovalDenial", () => {
  const removal = {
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
  ])("denies a dangerous %s", (_name, ask) => {
    expect(bypassRemovalDenial("bypassPermissions", ask)).toMatchObject({
      behavior: "deny",
      message: expect.stringContaining(ask.decisionReason),
    });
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
    ["an ask without a reason", "bypassPermissions", { toolUseID: "toolu_1" }],
  ])("leaves %s to the user", (_name, mode, ask) => {
    expect(bypassRemovalDenial(mode, ask)).toBeUndefined();
  });
});
