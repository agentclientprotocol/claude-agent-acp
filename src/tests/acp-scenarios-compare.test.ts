import { describe, expect, it } from "vitest";
import { compareWithBaseline } from "./acp-scenarios/compare.js";
import type { Recorded } from "./acp-scenarios/harness.js";

function update(fields: Record<string, unknown>): Recorded {
  return { kind: "sessionUpdate", payload: { sessionId: "s", update: fields } };
}

const toolCall = update({
  sessionUpdate: "tool_call",
  toolCallId: "t",
  title: "Read",
  status: "pending",
  _meta: { claudeCode: { toolName: "Read" } },
});

const result = {
  sessionUpdate: "tool_call_update",
  toolCallId: "t",
  title: "Read",
  status: "completed",
  rawOutput: "text",
  _meta: { claudeCode: { toolName: "Read" } },
};

const baseline = [toolCall, update(result)];

/** A copy of `value` without `key`. */
function omit(value: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...value };
  delete copy[key];
  return copy;
}

describe("compareWithBaseline", () => {
  it("accepts the baseline itself", () => {
    expect(compareWithBaseline(baseline, baseline)).toEqual([]);
  });

  it("accepts an update without a field that did not change", () => {
    expect(compareWithBaseline(baseline, [toolCall, update(omit(result, "title"))])).toEqual([]);
  });

  it("reports a dropped _meta key", () => {
    expect(compareWithBaseline(baseline, [toolCall, update(omit(result, "_meta"))])).toContainEqual(
      expect.stringMatching(/^origin\/main sent .*"toolName":"Read"/u),
    );
  });

  it("reports a changed rawOutput", () => {
    const changed = update({ ...result, rawOutput: "other" });
    expect(compareWithBaseline(baseline, [toolCall, changed])).toContainEqual(
      expect.stringMatching(/but the adapter sent .*"rawOutput":"other"/u),
    );
  });

  it("reports an extra update", () => {
    const extra = update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "failed" });
    expect(compareWithBaseline(baseline, [...baseline, extra])).toEqual([
      expect.stringMatching(/^origin\/main did not send /u),
    ]);
  });

  describe("agent_thought_chunk", () => {
    const thought = (text: string, messageId = "a") =>
      update({ sessionUpdate: "agent_thought_chunk", messageId, content: { type: "text", text } });

    it("accepts one chunk with the text of the chunks that origin/main sent", () => {
      expect(
        compareWithBaseline([thought("Check "), thought("it.")], [thought("Check it.")]),
      ).toEqual([]);
    });

    it("reports one chunk with the text of two messages", () => {
      expect(
        compareWithBaseline([thought("Check "), thought("it.", "b")], [thought("Check it.")]),
      ).toContainEqual(expect.stringMatching(/^origin\/main sent .*"text":"Check "/u));
    });
  });

  describe("model and effort config options", () => {
    const options = (model: string, effort: string, withDefault: boolean) =>
      update({
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            id: "model",
            type: "select",
            currentValue: model,
            options: [
              ...(withDefault ? [{ value: "default", name: "Default" }] : []),
              { value: "opus", name: "Opus" },
              { value: "sonnet", name: "Sonnet" },
            ],
          },
          {
            id: "effort",
            type: "select",
            currentValue: effort,
            options: [
              ...(withDefault ? [{ value: "default", name: "Default" }] : []),
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
            ],
          },
        ],
      });

    it("accepts concrete values where origin/main showed a default row", () => {
      expect(
        compareWithBaseline(
          [options("default", "default", true)],
          [options("opus", "medium", false)],
        ),
      ).toEqual([]);
      expect(
        compareWithBaseline([options("sonnet", "low", true)], [options("sonnet", "low", false)]),
      ).toEqual([]);
    });

    it("reports a value that origin/main did not list, or a changed pick", () => {
      expect(
        compareWithBaseline(
          [options("default", "default", true)],
          [options("haiku", "medium", false)],
        ),
      ).not.toEqual([]);
      expect(
        compareWithBaseline([options("sonnet", "low", true)], [options("opus", "low", false)]),
      ).not.toEqual([]);
    });
  });

  describe("available_commands_update", () => {
    const commands = (...names: string[]) =>
      update({
        sessionUpdate: "available_commands_update",
        availableCommands: names.map((name) => ({ name, description: name })),
      });

    it("accepts the mcp command of the adapter", () => {
      expect(compareWithBaseline([commands("compact")], [commands("compact", "mcp")])).toEqual([]);
      expect(compareWithBaseline([commands()], [commands("mcp")])).toEqual([]);
    });

    it("reports any other extra command", () => {
      expect(compareWithBaseline([commands()], [commands("mcp", "other")])).toContainEqual(
        expect.stringMatching(/but the adapter sent .*"name":"other"/u),
      );
    });

    it("reports a dropped command", () => {
      expect(compareWithBaseline([commands("compact")], [commands("mcp")])).toContainEqual(
        expect.stringMatching(/^origin\/main sent .*"name":"compact"/u),
      );
    });

    it("reports a changed mcp command that origin/main listed", () => {
      const changed = update({
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "mcp", description: "other" }],
      });
      expect(compareWithBaseline([commands("mcp")], [changed])).toContainEqual(
        expect.stringMatching(/but the adapter sent .*"description":"other"/u),
      );
    });
  });
});
