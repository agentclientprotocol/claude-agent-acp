import { describe, expect, it } from "vitest";
import { bypassSafetyDenial } from "../permissions/bypass-safety-denial.js";

describe("bypassSafetyDenial", () => {
  const safetyAsk = {
    toolUseID: "toolu_1",
    decisionReason: "Dangerous rm operation on critical path: /etc",
    decisionReasonType: "safetyCheck",
  };
  const matchedAskRule = { source: "userSettings", toolName: "Bash", ruleContent: "rm:*" };

  it.each([
    ["a safety check in default mode", "default", safetyAsk],
    ["a safety check in auto mode", "auto", safetyAsk],
    ["an ask rule", "bypassPermissions", { toolUseID: "toolu_1", decisionReasonType: "rule" }],
    ["a safety check under an ask rule", "bypassPermissions", { ...safetyAsk, matchedAskRule }],
    ["a hook", "bypassPermissions", { ...safetyAsk, decisionReasonType: "hook" }],
    ["an ask without a reason", "bypassPermissions", { toolUseID: "toolu_1" }],
  ])("leaves %s to the user", (_name, mode, ask) => {
    expect(bypassSafetyDenial(mode, ask)).toBeUndefined();
  });
});
