import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "vitest";
import { askSideQuestion, parseSideQuestionRequest } from "../side-question.js";

const queryWith = (askSideQuestion?: (...args: unknown[]) => Promise<unknown>) =>
  (askSideQuestion ? { askSideQuestion } : {}) as unknown as Query;

describe("parseSideQuestionRequest", () => {
  it("trims the question", () => {
    expect(parseSideQuestionRequest({ sessionId: "s", question: "  why?  " })).toEqual({
      sessionId: "s",
      question: "why?",
    });
  });

  it.each<[string, unknown]>([
    ["a non-object", "s"],
    ["an empty sessionId", { sessionId: "", question: "why?" }],
    ["a missing question", { sessionId: "s" }],
    ["a blank question", { sessionId: "s", question: "   " }],
  ])("rejects %s", (_, params) => {
    expect(() => parseSideQuestionRequest(params)).toThrow(/side question params/);
  });
});

describe("askSideQuestion", () => {
  it("returns Claude Code's answer and passes the signal", async () => {
    const ask = vi.fn(async () => ({ response: "Green.", synthetic: false }));
    const signal = new AbortController().signal;

    await expect(askSideQuestion(queryWith(ask), "color?", signal)).resolves.toEqual({
      answer: "Green.",
    });
    expect(ask).toHaveBeenCalledWith("color?", { signal });
  });

  it.each<[string, Query, RegExp]>([
    ["a CLI without side questions", queryWith(), /can't answer side questions/],
    ["no answer", queryWith(async () => null), /returned no answer/],
  ])("refuses %s", async (_, query, message) => {
    await expect(askSideQuestion(query, "q")).rejects.toThrow(message);
  });

  it("reports a cancelled question as cancelled", async () => {
    const controller = new AbortController();
    const ask = async () => {
      controller.abort();
      throw new DOMException("This operation was aborted", "AbortError");
    };

    await expect(askSideQuestion(queryWith(ask), "q", controller.signal)).rejects.toMatchObject({
      message: expect.stringContaining("The side question was cancelled."),
    });
  });
});
