import type { SessionMessage, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { replyBranchOrder, withReplyBranches } from "../transcript-branches.js";
import { parallelToolCallRecords } from "./helpers.js";

/** The records of the `results` fixture, with the records of `extra` after them. */
function records(...extra: Record<string, unknown>[]): SessionStoreEntry[] {
  return [...parallelToolCallRecords("results"), ...extra] as SessionStoreEntry[];
}

/** The records of the `results` fixture, with a Skill text on the first result before the second result. */
function withSkillText(): SessionStoreEntry[] {
  const fixture = records();
  return [
    ...fixture.slice(0, 4),
    text("skill", "p135", { isMeta: true }),
    ...fixture.slice(4),
  ] as SessionStoreEntry[];
}

const text = (uuid: string, parentUuid: string, fields: Record<string, unknown> = {}) => ({
  type: "user",
  uuid,
  parentUuid,
  message: { role: "user", content: [{ type: "text", text: uuid }] },
  ...fields,
});
const reply = (uuid: string, parentUuid: string) => ({
  type: "assistant",
  uuid,
  parentUuid,
  message: { id: `msg_${uuid}`, role: "assistant", content: [{ type: "text", text: uuid }] },
});
const messages = (uuids: string[]) => uuids.map((uuid) => ({ uuid }) as SessionMessage);

describe("replyBranchOrder", () => {
  it("adds a record that grows from a result of another branch, such as the text of a Skill", () => {
    const entries = withSkillText();
    // The SDK chain follows the second result and drops the text on the first one.
    const plan = replyBranchOrder(entries, ["p132", "p133", "p134", "p135", "p136"]);
    expect(plan?.order).toEqual(["p132", "p133", "p134", "p135", "skill", "p136"]);
  });

  it("leaves out a branch that leads to another reply, such as the prompt before a rewind", () => {
    const entries = records(text("old prompt", "p135"), reply("old answer", "old prompt"));
    expect(replyBranchOrder(entries, ["p132", "p133", "p134", "p135", "p136"])).toBeUndefined();
  });

  it("leaves out a record that comes after the next record of the chain", () => {
    const entries = records(reply("next", "p136"), text("late", "p135", { isMeta: true }));
    expect(
      replyBranchOrder(entries, ["p132", "p133", "p134", "p135", "p136", "next"]),
    ).toBeUndefined();
  });
});

describe("withReplyBranches", () => {
  const entries = withSkillText();
  const chain = messages(["p132", "p133", "p134", "p135", "p136"]);

  it.each([
    ["drops a message of the chain", ["p132", "p133", "p134", "skill", "p136"]],
    ["gives another order", ["p132", "p133", "p134", "skill", "p135", "p136"]],
  ])("keeps the SDK chain when the read %s", async (_name, read) => {
    expect(await withReplyBranches(entries, chain, async () => messages(read))).toBe(chain);
  });

  it("gives a read that leaves out a planned record, such as a meta prompt that the SDK hides", async () => {
    const read = messages(["p132", "p133", "p134", "p135", "p136"]);
    expect(await withReplyBranches(entries, chain, async () => read)).toBe(read);
  });
});
