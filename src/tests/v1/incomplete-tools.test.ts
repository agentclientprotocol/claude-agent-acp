import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeAcpAgent } from "../../v1/acp-agent.js";
import type { AcpClient } from "../../acp-client.js";
import { clearHookCallbacks, createPostToolUseHook, hasHookCallback } from "../../tools.js";
import { Pushable } from "../../utils.js";
import {
  mockSessionState,
  successfulResultMessage,
  userEcho,
  wrapQuery,
} from "./session-doubles.js";

// The agent reads the CLI's auth status on each prompt. Answer it, so that the
// tests checking `logError` don't see "claude auth status failed". The answer
// makes the agent send the auth status notifications; the client stubs them.
vi.mock("node:child_process", async () => ({
  ...(await vi.importActual<typeof import("node:child_process")>("node:child_process")),
  execFile: (...args: unknown[]) =>
    (args[args.length - 1] as (...values: unknown[]) => void)(null, {
      stdout: JSON.stringify({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" }),
      stderr: "",
    }),
}));

const sessionId = "test-session";
const toolCallId = "unfinished-bash";
/** The id of a question that Claude Code's confirmWithUser asks. */
const confirmId = "confirm_0b7c5f3e-5a7e-4d55-9a54-2f7f0a1c9e11";

afterEach(() => clearHookCallbacks(sessionId));

describe("incomplete foreground tools", () => {
  it.each(["result", "EOF"] as const)(
    "fails the tool and prompt at %s even after the input stream closes",
    async (ending) => {
      const { prompt, updates, logError } = createTestSession((input) =>
        unfinishedToolMessages(input, ending),
      );

      await expect(prompt()).rejects.toMatchObject({ data: { errorKind: "incomplete_tool_call" } });
      expect(updates).toContainEqual(
        expect.objectContaining({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "failed",
        }),
      );
      expect(logError).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(
          /Session test-session, turn .+, stopReason=end_turn:.*unfinished-bash/,
        ),
      );
      const failed = updates.find((u) => u.toolCallId === toolCallId && u.status === "failed");
      expect(failed.content[0].content.text).toContain("without returning a result");
      expect(failed).not.toHaveProperty("rawOutput");
      expect(hasHookCallback(toolCallId)).toBe(false);
    },
  );

  it("detects a tool emitted before the user echo", async () => {
    const { prompt } = createTestSession(toolBeforeUserEchoMessages);

    await expect(prompt()).rejects.toMatchObject({ data: { errorKind: "incomplete_tool_call" } });
  });

  it("detects a permission tool whose streamed tool_use never arrived", async () => {
    const { prompt, updates } = createTestSession(permissionOnlyToolMessages);

    await expect(prompt()).rejects.toMatchObject({ data: { errorKind: "incomplete_tool_call" } });
    expect(updates).toContainEqual(expect.objectContaining({ toolCallId, status: "failed" }));
  });

  it.each([
    {
      client: "answers",
      answer: async () => ({ action: "accept", content: { question_0: "Download" } }),
      toolCall: "completed",
    },
    // A declined form answers the question with nothing selected.
    { client: "declines", answer: async () => ({ action: "decline" }), toolCall: "completed" },
    { client: "cancels", answer: async () => ({ action: "cancel" }), toolCall: "failed" },
    {
      client: "cannot show",
      answer: async () => {
        throw new Error("Invalid params");
      },
      toolCall: "failed",
    },
  ])(
    "ends the turn after a confirmWithUser question that the client $client, with its tool call $toolCall",
    async ({ answer, toolCall }) => {
      const { agent, prompt, updates } = createTestSession(confirmQuestionMessages, {
        createElicitation: answer as AcpClient["createElicitation"],
      });
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
      });

      await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
      // No tool_result comes for the question, so its answer ends the tool call.
      expect(
        updates.filter((update) => update.toolCallId === confirmId).map((update) => update.status),
      ).toEqual(["pending", toolCall]);
    },
  );

  it("ends the turn after a confirmWithUser question that Claude Code withdrew", async () => {
    const { createElicitation, messages } = withdrawnConfirmQuestion(false);
    const { agent, prompt } = createTestSession(messages, { createElicitation });
    await agent.initialize({
      protocolVersion: 1,
      clientCapabilities: { elicitation: { form: {} } },
    });

    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
  });

  it.each([
    {
      cancel: "while the client shows it",
      session: () => withdrawnConfirmQuestion(true),
      // The cancel ends it, as it ends the turn's other open tool calls.
      ends: [["failed", "The turn was cancelled before this tool call returned a result."]],
    },
    {
      cancel: "after the client answered it",
      session: () => ({
        messages: answeredConfirmQuestionThenCancelMessages,
        createElicitation: async () => ({
          action: "accept" as const,
          content: { question_0: "Download" },
        }),
      }),
      // The answer ended it: the cancel does not end it again.
      ends: [["completed", undefined]],
    },
  ])(
    "ends the tool call of a confirmWithUser question once at a cancel $cancel",
    async ({ session, ends }) => {
      const { createElicitation, messages } = session();
      const { agent, prompt, updates } = createTestSession(messages, { createElicitation });
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
      });

      await expect(prompt()).resolves.toMatchObject({ stopReason: "cancelled" });
      expect(
        updates
          .filter((update) => update.toolCallId === confirmId && update.status !== "pending")
          .map((update) => [update.status, update.content?.[0].content.text]),
      ).toEqual(ends);
    },
  );

  it("allows a completed tool with a late PostToolUse hook", async () => {
    const { prompt, logError } = createTestSession(completedToolMessages);

    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(hasHookCallback(toolCallId)).toBe(true);
    await createPostToolUseHook()(
      {
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command: "echo test" },
        tool_response: { stdout: "test", stderr: "", interrupted: false },
      } as any,
      toolCallId,
      { signal: new AbortController().signal },
    );
    expect(logError).not.toHaveBeenCalled();
  });

  it("forgets the subagent of a tool call once the call ends", async () => {
    const seen: { parent?: string } = {};
    const { prompt, agent } = createTestSession((input, agent) =>
      completedSubagentToolMessages(input, agent, seen),
    );

    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });

    expect(seen.parent).toBe("parent-agent");
    expect(agent.sessions[sessionId].toolCallParents?.size ?? 0).toBe(0);
  });

  it.each([
    {
      content: { type: "advisor_result", text: "Check the queue ordering." },
      status: "completed",
      text: "Check the queue ordering.",
    },
    {
      content: { type: "advisor_redacted_result", encrypted_content: "opaque-advice" },
      status: "completed",
      text: "Advisor guidance applied server-side.",
    },
    {
      content: { type: "advisor_tool_result_error", error_code: "overloaded" },
      status: "failed",
      text: "Advisor error: overloaded",
    },
  ] as const)(
    "settles an advisor call with a $content.type result",
    async ({ content, status, text }) => {
      const advisorId = "srvtoolu_advisor";
      const { prompt, updates, logError, agent } = createTestSession(async function* (input) {
        yield* echoNextPrompt(input);
        yield advisorStart(advisorId);
        yield advisorToolUse(advisorId);
        yield advisorResult(advisorId, content);
        expect(hasHookCallback(advisorId)).toBe(false);
        yield successfulResultMessage();
      });

      await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
      const terminal = updates.filter(
        (update) =>
          update.toolCallId === advisorId &&
          (update.status === "completed" || update.status === "failed"),
      );
      expect(terminal).toHaveLength(1);
      expect(terminal[0]).toMatchObject({
        sessionUpdate: "tool_call_update",
        toolCallId: advisorId,
        status,
      });
      expect(JSON.stringify(terminal[0])).toContain(text);
      expect(JSON.stringify(updates)).not.toContain("opaque-advice");
      expect(agent.sessions[sessionId].emittedToolCalls.has(advisorId)).toBe(false);
      // The set stays empty when no client tool was ever dispatched.
      expect(agent.sessions[sessionId].dispatchedToolCalls?.has(advisorId)).not.toBe(true);
      expect(logError).not.toHaveBeenCalled();
    },
  );

  it("ends the turn when an advisor call goes unanswered", async () => {
    const advisorId = "srvtoolu_advisor";
    const { prompt, updates, agent, logError } = createTestSession(async function* (input) {
      yield* echoNextPrompt(input);
      yield advisorStart(advisorId);
      yield advisorToolUse(advisorId);
      yield successfulResultMessage();
    });

    // A server tool runs at Anthropic, never reaches the tool runner, and so
    // is not dispatched: the turn ends normally and the call closes as one
    // that never ran (#1486).
    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
    const terminal = updates.filter(
      (update) =>
        update.toolCallId === advisorId &&
        (update.status === "completed" || update.status === "failed"),
    );
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ status: "failed" });
    expect(terminal[0].content[0].content.text).toBe(
      "Claude stopped this tool call before it ran.",
    );
    expect(agent.sessions[sessionId].emittedToolCalls.has(advisorId)).toBe(false);
    expect(agent.sessions[sessionId].dispatchedToolCalls?.has(advisorId)).not.toBe(true);
    expect(logError).not.toHaveBeenCalled();
  });

  it("closes an advisor call whose reply Claude Code gave up on once the next reply's first block has reached the client, and ends the turn as usual", async () => {
    const advisorId = "srvtoolu_cut_off";
    const nextToolId = "toolu_next";
    const { prompt, updates, logError, agent } = createTestSession(async function* (input) {
      yield* echoNextPrompt(input);
      yield messageStart("msg_cut_off");
      yield advisorStart(advisorId);
      yield advisorToolUse(advisorId, "msg_cut_off");
      // No result: Claude Code gives up on the reply and asks again.
      yield messageStart("msg_asked_again");
      yield toolStart(nextToolId);
      yield blockStart({ type: "text", text: "" }, 1);
      yield {
        ...blockStart({}),
        event: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "Next." },
        },
      };
      yield successfulResultMessage();
    });

    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
    const ends = updates.filter(
      (update) =>
        update.toolCallId === advisorId && ["completed", "failed"].includes(update.status),
    );
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ status: "failed" });
    expect(ends[0].content[0].content.text).toBe(
      "Claude Code replaced the response that made this tool call, and stopped the call. If it had started, some of its effects may have happened.",
    );
    const advisorEnds = updates.indexOf(ends[0]);
    const nextToolStarts = updates.findIndex(
      (update) => update.sessionUpdate === "tool_call" && update.toolCallId === nextToolId,
    );
    const nextText = updates.findIndex(
      (update) => update.sessionUpdate === "agent_message_chunk" && update.content.text === "Next.",
    );
    expect(nextToolStarts).toBeGreaterThanOrEqual(0);
    expect(advisorEnds).toBeGreaterThan(nextToolStarts);
    expect(advisorEnds).toBeLessThan(nextText);
    expect(agent.sessions[sessionId].emittedToolCalls.has(advisorId)).toBe(false);
    expect(logError).not.toHaveBeenCalled();
  });

  it("closes an advisor call whose reply Claude Code gave up on when the next reply does not stream, by its message id", async () => {
    const advisorId = "srvtoolu_cut_off";
    const retryToolId = "toolu_retry";
    const retry = toolUse(retryToolId);
    const { prompt, updates, logError } = createTestSession(async function* (input) {
      yield* echoNextPrompt(input);
      yield messageStart("msg_cut_off");
      yield advisorStart(advisorId);
      yield advisorToolUse(advisorId, "msg_cut_off");
      // Claude Code asks again without streaming, as its fallback after a
      // streaming error does: only the consolidated message comes.
      yield { ...retry, message: { ...retry.message, id: "msg_retry" } };
      yield toolResult(retryToolId);
      yield successfulResultMessage();
    });

    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
    const ends = updates.filter(
      (update) =>
        update.toolCallId === advisorId && ["completed", "failed"].includes(update.status),
    );
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ status: "failed" });
    expect(ends[0].content[0].content.text).toBe(
      "Claude Code replaced the response that made this tool call, and stopped the call. If it had started, some of its effects may have happened.",
    );
    expect(updates).toContainEqual(
      expect.objectContaining({ toolCallId: retryToolId, status: "completed" }),
    );
    expect(logError).not.toHaveBeenCalled();
  });

  it("names the subagent on the close of its advisor call whose reply Claude Code gave up on", async () => {
    const advisorId = "srvtoolu_subagent_cut_off";
    const subagent = { parent_tool_use_id: "toolu_agent" };
    const { prompt, updates } = createTestSession(async function* (input) {
      yield* echoNextPrompt(input);
      yield { ...messageStart("msg_subagent_cut_off"), ...subagent };
      yield { ...advisorStart(advisorId), ...subagent };
      yield { ...messageStart("msg_subagent_asked_again"), ...subagent };
      yield { ...blockStart({ type: "text", text: "" }), ...subagent };
      yield assistantText("Done.");
      yield successfulResultMessage();
    });

    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
    const ends = updates.filter(
      (update) =>
        update.toolCallId === advisorId && ["completed", "failed"].includes(update.status),
    );
    expect(ends).toMatchObject([
      { status: "failed", _meta: { claudeCode: { parentToolUseId: "toolu_agent" } } },
    ]);
    const mainText = updates.findIndex(
      (update) => update.sessionUpdate === "agent_message_chunk" && update.content.text === "Done.",
    );
    expect(updates.indexOf(ends[0])).toBeLessThan(mainText);
  });

  it("leaves an advisor call that its reply left pending for the result that starts the next reply", async () => {
    const advisorId = "srvtoolu_pending";
    const result = { type: "advisor_result", text: "Check the edge case." };
    const { prompt, updates, logError } = createTestSession(async function* (input) {
      yield* echoNextPrompt(input);
      yield messageStart("msg_paused");
      yield advisorStart(advisorId);
      yield advisorToolUse(advisorId, "msg_paused");
      yield messageStart("msg_continued");
      yield advisorResult(advisorId, result, "msg_continued");
      yield blockStart({ type: "text", text: "" }, 1);
      yield successfulResultMessage();
    });

    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
    const ends = updates.filter(
      (update) =>
        update.toolCallId === advisorId && ["completed", "failed"].includes(update.status),
    );
    expect(ends.map((update) => update.status)).toEqual(["completed"]);
    expect(logError).not.toHaveBeenCalled();
  });

  it("allows a tool explicitly handed off to a background task", async () => {
    const { prompt, updates } = createTestSession(backgroundToolMessages);

    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(updates.some((u) => u.toolCallId === toolCallId && u.status === "failed")).toBe(false);
  });

  it("does not claim a subagent's tool as a foreground tool", async () => {
    const { prompt } = createTestSession(subagentToolMessages);

    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
  });

  it("does not claim a workflow agent's permission tool as a foreground tool", async () => {
    const { prompt } = createTestSession(workflowAgentPermissionMessages);

    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
  });

  it("does not treat a request to run in the background as a confirmed handoff", async () => {
    const { prompt } = createTestSession(unconfirmedBackgroundToolMessages);

    await expect(prompt()).rejects.toMatchObject({ data: { errorKind: "incomplete_tool_call" } });
  });

  it("waits for deferred settlement before checking unfinished tools", async () => {
    const { prompt, logError } = createTestSession(deferredSettlementMessages);

    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(logError).not.toHaveBeenCalled();
  });

  it("with backgroundSubagents, settles at the result without failing the running subagent's tool", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { agent, prompt, updates, logError } = createTestSession((input) =>
      gatedBackgroundSubagentMessages(input, gate),
    );
    await agent.initialize({
      protocolVersion: 1,
      clientCapabilities: {
        _meta: { jetbrains: { air: { version: 1, capabilities: ["backgroundSubagents"] } } },
      },
    });

    // The turn is not held, so the check runs while the subagent still runs.
    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(agent.sessions[sessionId].liveBackgroundTasks.has("child")).toBe(true);
    expect(updates.some((u) => u.toolCallId === toolCallId && u.status === "failed")).toBe(false);
    expect(logError).not.toHaveBeenCalled();
    release();
    await agent.sessions[sessionId].consumer;
    expect(agent.sessions[sessionId].liveBackgroundTasks.has("child")).toBe(false);
  });

  it("fails every unfinished tool and allows a later prompt to succeed", async () => {
    const { prompt, updates, agent } = createTestSession(incompleteThenSuccessfulTurnMessages);

    await expect(prompt()).rejects.toMatchObject({ data: { errorKind: "incomplete_tool_call" } });
    expect(updates.filter((u) => u.status === "failed").map((u) => u.toolCallId)).toEqual([
      toolCallId,
      "second-tool",
    ]);
    expect(agent.sessions[sessionId].emittedToolCalls.size).toBe(0);
    expect(agent.sessions[sessionId].toolUseCache).toEqual({});
    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
  });

  it("preserves cancellation, and closes its unfinished tool with the cancelled turn, not the next one", async () => {
    const { prompt, updates } = createTestSession(cancelledThenSuccessfulTurnMessages);
    const failedTool = () =>
      updates.filter((u) => u.toolCallId === toolCallId && u.status === "failed");

    await expect(prompt()).resolves.toMatchObject({ stopReason: "cancelled" });
    // The client has the report before the cancelled response, not as a failure
    // of the next turn.
    expect(failedTool()).toHaveLength(1);
    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(failedTool()).toHaveLength(1);
  });

  it.each(["deferred", "checkpoint"] as const)(
    "terminates unfinished tools when cancel settles a %s turn inline",
    async (settlement) => {
      let releaseStream!: () => void;
      const streamGate = new Promise<void>((resolve) => (releaseStream = resolve));
      const { agent, prompt, updates, logError } = createTestSession(async function* (input) {
        yield* echoNextPrompt(input);
        if (settlement === "deferred") {
          yield toolStart();
          yield toolUse();
          yield toolStart("second-tool");
          yield toolUse("second-tool");
          yield toolStart("completed-tool");
          yield toolResult("completed-tool");
          // A background subagent holds the turn open, and its command runs on.
          yield toolStart("bg-agent", null, "Agent");
          yield toolUse("bg-agent", null, "Agent", { description: "Work", prompt: "Work" });
          yield taskStarted("agent-bg", "bg-agent", "general-purpose", true);
          yield toolResult("bg-agent");
          yield toolStart("bg-child", "bg-agent");
          yield toolUse("bg-child", "bg-agent");
        }
        yield successfulResultMessage();
        await streamGate;
        yield { type: "system", subtype: "session_state_changed", state: "idle" };
        yield* echoNextPrompt(input);
        yield successfulResultMessage();
      });
      if (settlement === "checkpoint") {
        agent.sessions[sessionId].fileChangeReporter = {
          request: vi.fn(),
          report: vi.fn(() => streamGate),
          finish: vi.fn(),
        } as any;
      }

      try {
        const first = prompt();
        await vi.waitFor(() => {
          const active = agent.sessions[sessionId].activeTurn;
          expect(
            settlement === "deferred" ? active?.deferredSettle : active?.settlingOutcome,
          ).toBeDefined();
        });
        if (settlement === "checkpoint") {
          for (const id of [toolCallId, "second-tool"]) {
            await agent.canUseTool(sessionId)("Bash", { command: "echo test" }, {
              toolUseID: id,
              signal: new AbortController().signal,
              suggestions: [],
            } as any);
          }
        }
        const active = agent.sessions[sessionId].activeTurn!;
        const pendingOutcome = active.deferredSettle ?? active.settlingOutcome!;
        await agent.cancel({ sessionId });
        await expect(first).resolves.toEqual({
          ...pendingOutcome,
          stopReason: "cancelled",
        });
        for (const id of [toolCallId, "second-tool"]) {
          const terminals = updates.filter((u) => u.toolCallId === id && u.status === "failed");
          expect(terminals).toHaveLength(1);
          expect(terminals[0].content[0].content.text).toContain("cancelled");
          expect(agent.sessions[sessionId].emittedToolCalls.has(id)).toBe(false);
          expect(agent.sessions[sessionId].toolUseCache).not.toHaveProperty(id);
          expect(agent.sessions[sessionId].dispatchedToolCalls?.has(id)).not.toBe(true);
          expect(hasHookCallback(id)).toBe(false);
        }
        expect(
          updates.some((u) => u.toolCallId === "completed-tool" && u.status === "failed"),
        ).toBe(false);
        if (settlement === "deferred") {
          // The cancel did not stop the background subagent, so its command stays open.
          expect(updates.some((u) => u.toolCallId === "bg-child" && u.status === "failed")).toBe(
            false,
          );
          expect(agent.sessions[sessionId].emittedToolCalls.has("bg-child")).toBe(true);
        }
        await agent.cancel({ sessionId });
        releaseStream();
        await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
        expect(updates.filter((u) => u.status === "failed")).toHaveLength(2);
        expect(logError).not.toHaveBeenCalled();
        await agent.sessions[sessionId].consumer;
      } finally {
        releaseStream();
      }
    },
  );

  it.each(["overlapping", "simultaneous"] as const)(
    "does not duplicate tool terminals with %s cancellations",
    async (ordering) => {
      let releaseStream!: () => void;
      const streamGate = new Promise<void>((resolve) => (releaseStream = resolve));
      let releasePublication!: () => void;
      const publicationGate = new Promise<void>((resolve) => (releasePublication = resolve));
      let firstPublished!: () => void;
      const publicationStarted = new Promise<void>((resolve) => (firstPublished = resolve));
      const { agent, prompt, updates } = createTestSession(async function* (input) {
        yield* echoNextPrompt(input);
        yield toolStart();
        yield toolStart("second-tool");
        yield {
          type: "system",
          subtype: "task_started",
          session_id: sessionId,
          task_id: "child",
          tool_use_id: "parent-agent",
          subagent_type: "Explore",
          description: "investigate",
        };
        yield successfulResultMessage();
        await streamGate;
      });
      const publish = agent.client.sessionUpdate.bind(agent.client);
      agent.client.sessionUpdate = async (notification) => {
        await publish(notification);
        const update = notification.update;
        if (
          update.sessionUpdate === "tool_call_update" &&
          update.toolCallId === toolCallId &&
          update.status === "failed"
        ) {
          firstPublished();
          await publicationGate;
        }
      };

      try {
        const first = prompt();
        await vi.waitFor(() => {
          expect(agent.sessions[sessionId].activeTurn?.deferredSettle).toBeDefined();
        });
        if (ordering === "simultaneous") {
          const cancel = Promise.all([agent.cancel({ sessionId }), agent.cancel({ sessionId })]);
          await publicationStarted;
          releasePublication();
          await cancel;
        } else {
          const cancel = agent.cancel({ sessionId });
          await publicationStarted;
          await agent.cancel({ sessionId });
          releasePublication();
          await cancel;
        }
        await expect(first).resolves.toMatchObject({ stopReason: "cancelled" });
        for (const id of [toolCallId, "second-tool"]) {
          expect(updates.filter((u) => u.toolCallId === id && u.status === "failed")).toHaveLength(
            1,
          );
        }
        expect(agent.sessions[sessionId].emittedToolCalls.size).toBe(0);
        releaseStream();
        await agent.sessions[sessionId].consumer;
      } finally {
        releasePublication();
        releaseStream();
      }
    },
  );

  it("still interrupts the SDK when inline tool terminal publication fails", async () => {
    let releaseCheckpoint!: () => void;
    const checkpointGate = new Promise<void>((resolve) => (releaseCheckpoint = resolve));
    const { agent, prompt, logError } = createTestSession(async function* (input) {
      yield* echoNextPrompt(input);
      yield successfulResultMessage();
    });
    agent.sessions[sessionId].fileChangeReporter = {
      request: vi.fn(),
      report: vi.fn(() => checkpointGate),
      finish: vi.fn(),
    } as any;
    const publish = agent.client.sessionUpdate.bind(agent.client);
    const error = new Error("terminal publication failed");
    agent.client.sessionUpdate = async (notification) => {
      const update = notification.update;
      if (update.sessionUpdate === "tool_call_update" && update.status === "failed") {
        throw error;
      }
      await publish(notification);
    };
    try {
      const first = prompt();
      await vi.waitFor(() => {
        expect(agent.sessions[sessionId].activeTurn?.settlingOutcome).toBeDefined();
      });
      await agent.canUseTool(sessionId)("Bash", { command: "echo test" }, {
        toolUseID: toolCallId,
        signal: new AbortController().signal,
        suggestions: [],
      } as any);
      await expect(agent.cancel({ sessionId })).resolves.toBeUndefined();
      await expect(first).resolves.toMatchObject({ stopReason: "cancelled" });
      expect(agent.sessions[sessionId].query.interrupt).toHaveBeenCalledTimes(1);
      expect(logError).toHaveBeenCalledExactlyOnceWith(
        `Session ${sessionId}: failed to publish cancelled tool state`,
        error,
      );
      releaseCheckpoint();
      await agent.sessions[sessionId].consumer;
    } finally {
      releaseCheckpoint();
    }
  });

  it("keeps cancellation authoritative when a checkpoint finishes during tool cleanup", async () => {
    let releaseCheckpoint!: () => void;
    const checkpointGate = new Promise<void>((resolve) => (releaseCheckpoint = resolve));
    let checkpointDrained!: () => void;
    const consumerAdvanced = new Promise<void>((resolve) => (checkpointDrained = resolve));
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => (releaseStream = resolve));
    let releasePublication!: () => void;
    const publicationGate = new Promise<void>((resolve) => (releasePublication = resolve));
    let firstPublished!: () => void;
    const publicationStarted = new Promise<void>((resolve) => (firstPublished = resolve));
    const { agent, prompt } = createTestSession(async function* (input) {
      yield* echoNextPrompt(input);
      yield successfulResultMessage();
      checkpointDrained();
      await streamGate;
    });
    agent.sessions[sessionId].fileChangeReporter = {
      request: vi.fn(),
      report: vi.fn(() => checkpointGate),
      finish: vi.fn(),
    } as any;
    const publish = agent.client.sessionUpdate.bind(agent.client);
    agent.client.sessionUpdate = async (notification) => {
      await publish(notification);
      const update = notification.update;
      if (
        update.sessionUpdate === "tool_call_update" &&
        update.toolCallId === toolCallId &&
        update.status === "failed"
      ) {
        firstPublished();
        await publicationGate;
      }
    };

    try {
      let responded = false;
      const first = prompt().then((response) => {
        responded = true;
        return response;
      });
      await vi.waitFor(() => {
        expect(agent.sessions[sessionId].activeTurn?.settlingOutcome).toBeDefined();
      });
      await agent.canUseTool(sessionId)("Bash", { command: "echo test" }, {
        toolUseID: toolCallId,
        signal: new AbortController().signal,
        suggestions: [],
      } as any);
      const cancel = agent.cancel({ sessionId });
      await publicationStarted;
      releaseCheckpoint();
      await consumerAdvanced;
      expect(responded).toBe(false);
      releasePublication();
      await cancel;
      await expect(first).resolves.toMatchObject({ stopReason: "cancelled" });
      releaseStream();
      await agent.sessions[sessionId].consumer;
    } finally {
      releaseCheckpoint();
      releasePublication();
      releaseStream();
    }
  });

  it("closes each tool call once, before the response, when a cancel settles a held turn that the consumer is closing", async () => {
    let releasePublication!: () => void;
    const publicationGate = new Promise<void>((resolve) => (releasePublication = resolve));
    let firstHeld!: () => void;
    const publicationHeld = new Promise<void>((resolve) => (firstHeld = resolve));
    const { agent, prompt, updates, logError } = createTestSession(async function* (input, agent) {
      yield* echoNextPrompt(input);
      // A background subagent holds the turn open after its result.
      yield toolStart("bg-agent", null, "Agent");
      yield toolUse("bg-agent", null, "Agent", { description: "Work", prompt: "Work" });
      yield taskStarted("agent-bg", "bg-agent", "general-purpose", true);
      yield toolResult("bg-agent");
      yield successfulResultMessage();
      // The first cancel lands while a follow-up cycle runs two commands, so it
      // leaves the turn to the consumer, which settles it at the idle.
      yield { type: "system", subtype: "session_state_changed", state: "running" };
      yield toolStart();
      yield toolUse();
      yield toolStart("second-tool");
      yield toolUse("second-tool");
      await agent.cancel({ sessionId });
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
    });
    const events: string[] = [];
    const publish = agent.client.sessionUpdate.bind(agent.client);
    agent.client.sessionUpdate = async (notification) => {
      const update = notification.update;
      if (update.sessionUpdate === "tool_call_update" && update.status === "failed") {
        if (update.toolCallId === toolCallId) {
          firstHeld();
          await publicationGate;
        }
        events.push(`end ${update.toolCallId}`);
      }
      await publish(notification);
    };

    try {
      const response = prompt().then((outcome) => {
        events.push("response");
        return outcome;
      });
      await publicationHeld;
      // The session now reads idle, so the second cancel settles the held turn
      // itself, while the consumer's first report is in flight.
      const cancel = agent.cancel({ sessionId });
      await vi.waitFor(() => expect(agent.sessions[sessionId].activeTurn).toBeNull());
      releasePublication();
      await cancel;
      await expect(response).resolves.toMatchObject({ stopReason: "cancelled" });
      expect(events).toEqual([`end ${toolCallId}`, "end second-tool", "response"]);
      expect(logError).not.toHaveBeenCalled();
      await agent.sessions[sessionId].consumer;
      expect(updates.filter((u) => u.status === "failed")).toHaveLength(2);
    } finally {
      releasePublication();
    }
  });

  it("closes a streamed tool_use that never reached a complete message without a failure", async () => {
    const { prompt, updates, logError, agent } = createTestSession(abandonedToolMessages);

    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
    const failed = updates.filter((u) => u.toolCallId === toolCallId && u.status === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].content[0].content.text).toBe("Claude stopped this tool call before it ran.");
    expect(logError).not.toHaveBeenCalled();
    expect(hasHookCallback(toolCallId)).toBe(false);
    expect(agent.sessions[sessionId].emittedToolCalls.size).toBe(0);
    expect(agent.sessions[sessionId].toolUseCache).toEqual({});
  });

  it("closes a tool_use that Claude abandoned in a cycle that Claude Code started, and leaves the rest", async () => {
    const { prompt, updates, logError, agent } = createTestSession(abandonedCycleToolMessages);

    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
    await agent.sessions[sessionId].consumer;

    const ends = (id: string) =>
      updates.filter(
        (u) => u.toolCallId === id && ["completed", "failed", "cancelled"].includes(u.status),
      );
    // The cycle's end closes the call it abandoned, as a turn's end would.
    const [end, ...more] = ends(toolCallId);
    expect(more).toEqual([]);
    expect(end.status).toBe("failed");
    expect(end.content[0].content.text).toBe("Claude stopped this tool call before it ran.");
    // The call that ran has its result, once. The background subagent runs on,
    // and still streams its command's tool_use, so that stays open.
    expect(ends("ran-tool").map((u) => u.status)).toEqual(["completed"]);
    expect(ends("bg-child")).toEqual([]);
    expect([...agent.sessions[sessionId].emittedToolCalls]).toEqual(["bg-child"]);
    expect(logError).not.toHaveBeenCalled();
  });

  it("closes a tool_use that a cycle left when it ends at an idle with no result", async () => {
    const { prompt, updates, logError, agent } = createTestSession(async function* (input) {
      yield* echoNextPrompt(input);
      yield successfulResultMessage();
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
      // Claude Code's follow-up starts a tool_use, and the stream drops before
      // the cycle's result.
      yield toolStart();
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
    });

    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
    await agent.sessions[sessionId].consumer;

    const ends = updates.filter((u) => u.toolCallId === toolCallId && u.status === "failed");
    expect(ends.map((u) => u.content[0].content.text)).toEqual([
      "Claude stopped this tool call before it ran.",
    ]);
    expect(agent.sessions[sessionId].emittedToolCalls.size).toBe(0);
    expect(logError).not.toHaveBeenCalled();
  });

  it("closes an abandoned tool_use and still fails the turn for an unfinished tool", async () => {
    const { prompt, updates } = createTestSession(abandonedAndUnfinishedToolMessages);

    await expect(prompt()).rejects.toMatchObject({
      data: { errorKind: "incomplete_tool_call" },
      message: expect.stringMatching(/second-tool/),
    });
    const failedText = (id: string) =>
      updates.find((u) => u.toolCallId === id && u.status === "failed")?.content[0].content.text;
    expect(failedText(toolCallId)).toBe("Claude stopped this tool call before it ran.");
    expect(failedText("second-tool")).toContain("without returning a result");
  });

  it("closes a tool_use that Claude abandoned for a steering message", async () => {
    const { prompt, updates, logError } = createTestSession(steeredAbandonedToolMessages);

    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(updates).toContainEqual(expect.objectContaining({ toolCallId, status: "failed" }));
    expect(logError).not.toHaveBeenCalled();
  });

  it("preserves an existing SDK failure", async () => {
    const { prompt } = createTestSession(sdkFailureMessages);

    await expect(prompt()).rejects.toThrow("original failure");
  });
});

describe("the display terminal of a command that ends without a result", () => {
  const TERMINAL_CLIENT = { _meta: { terminal_output: true } };
  const AIR_TERMINAL_CLIENT = {
    _meta: { terminal_output: true, jetbrains: { air: { version: 1, capabilities: [] } } },
  };
  /** The reports that end the tool call `id`. */
  const endsOf = (updates: any[], id = toolCallId) =>
    updates.filter(
      (u) => u.toolCallId === id && ["completed", "failed", "cancelled"].includes(u.status),
    );

  /** Runs the cancelled turn of `interruptedSubagentMessages` for a client with `capabilities`. */
  async function cancelledSubagentCommand(capabilities: Record<string, unknown>) {
    const session = createTestSession(interruptedSubagentMessages);
    await session.agent.initialize({ protocolVersion: 1, clientCapabilities: capabilities });
    await expect(session.prompt()).resolves.toMatchObject({ stopReason: "cancelled" });
    return endsOf(session.updates, "child-tool");
  }

  it("ends the terminal of a command that a cancel closes", async () => {
    const [end, ...more] = await cancelledSubagentCommand(TERMINAL_CLIENT);

    expect(more).toEqual([]);
    // The report that ends the call ends its terminal too, and still names the subagent.
    expect(end).toMatchObject({
      status: "failed",
      _meta: {
        terminal_exit: { terminal_id: "child-tool", exit_code: null, signal: null },
        claudeCode: { parentToolUseId: "parent-agent" },
      },
    });
  });

  it("gives an AIR client the number that it reads for a command that did not succeed", async () => {
    const [end] = await cancelledSubagentCommand(AIR_TERMINAL_CLIENT);

    expect(end._meta.terminal_exit).toEqual({
      terminal_id: "child-tool",
      exit_code: 1,
      signal: null,
    });
  });

  it("sends no terminal exit to a client that renders no terminals", async () => {
    const [end] = await cancelledSubagentCommand({});

    expect(end._meta?.terminal_exit).toBeUndefined();
  });

  it("sends no terminal exit for a tool that is not a command", async () => {
    const session = createTestSession(interruptedSubagentReadMessages);
    await session.agent.initialize({ protocolVersion: 1, clientCapabilities: TERMINAL_CLIENT });

    await expect(session.prompt()).resolves.toMatchObject({ stopReason: "cancelled" });

    const [end] = endsOf(session.updates, "child-tool");
    expect(end.status).toBe("failed");
    expect(end._meta.terminal_exit).toBeUndefined();
  });

  it("ends the terminal of a command that ran, but got no result by the end of the turn", async () => {
    const session = createTestSession((input) => unfinishedToolMessages(input, "result"));
    await session.agent.initialize({ protocolVersion: 1, clientCapabilities: TERMINAL_CLIENT });

    await expect(session.prompt()).rejects.toMatchObject({
      data: { errorKind: "incomplete_tool_call" },
    });

    const [end] = endsOf(session.updates);
    expect(end.content[0].content.text).toContain("without returning a result");
    expect(end._meta.terminal_exit).toEqual({
      terminal_id: toolCallId,
      exit_code: null,
      signal: null,
    });
  });

  it("ends the terminal of a command that Claude abandoned before it ran", async () => {
    const session = createTestSession(abandonedToolMessages);
    await session.agent.initialize({ protocolVersion: 1, clientCapabilities: TERMINAL_CLIENT });

    await expect(session.prompt()).resolves.toMatchObject({ stopReason: "end_turn" });

    const [end] = endsOf(session.updates);
    expect(end.content[0].content.text).toBe("Claude stopped this tool call before it ran.");
    expect(end._meta.terminal_exit).toMatchObject({ terminal_id: toolCallId });
  });
});

describe("tool calls of a cancelled turn", () => {
  /** The reports that end the tool call `id`. */
  const ends = (updates: any[], id = toolCallId) =>
    updates.filter(
      (u) => u.toolCallId === id && ["completed", "failed", "cancelled"].includes(u.status),
    );
  const textOf = (update: any): string =>
    (update.content ?? []).map((item: any) => item.content?.text).join("");

  it("delivers Claude Code's interrupted result for a running tool before the cancelled response", async () => {
    const { prompt, updates, agent, logError } = createTestSession(interruptedBashMessages);

    await expect(prompt()).resolves.toMatchObject({ stopReason: "cancelled" });

    // Claude Code's own result, with the kind it stamped, not a made-up report.
    const [end, ...more] = ends(updates);
    expect(more).toEqual([]);
    expect(end).toMatchObject({
      status: "failed",
      _meta: { claudeCode: { toolName: "Bash", nonExecutionKind: "user-rejected" } },
    });
    expect(textOf(end)).toContain("doesn't want to proceed with this tool use");
    expect(agent.sessions[sessionId].emittedToolCalls.size).toBe(0);
    expect(logError).not.toHaveBeenCalled();
  });

  it("delivers the result of an Agent call, and closes the tool call of its subagent, which Claude Code reports no result for", async () => {
    const { prompt, updates, agent } = createTestSession(interruptedSubagentMessages);

    await expect(prompt()).resolves.toMatchObject({ stopReason: "cancelled" });

    // Claude Code writes the interrupted result of the subagent's command only
    // to the subagent's own transcript, so the stream carries the Agent call's.
    const [agentEnd, ...agentMore] = ends(updates, "parent-agent");
    expect(agentMore).toEqual([]);
    expect(agentEnd).toMatchObject({
      status: "failed",
      _meta: { claudeCode: { nonExecutionKind: "user-rejected" } },
    });
    const [childEnd, ...childMore] = ends(updates, "child-tool");
    expect(childMore).toEqual([]);
    // It names its subagent, as the call's other updates do, so that a client
    // that groups by it, and the subagent runtime that routes by it, place it.
    expect(childEnd).toMatchObject({
      status: "failed",
      _meta: { claudeCode: { parentToolUseId: "parent-agent" } },
    });
    expect(textOf(childEnd)).toBe(
      "The turn was cancelled before this tool call returned a result.",
    );
    expect(agent.sessions[sessionId].emittedToolCalls.size).toBe(0);
    expect(agent.sessions[sessionId].toolUseCache).toEqual({});
    expect(agent.sessions[sessionId].toolCallParents?.size ?? 0).toBe(0);
  });

  it("names the subagent of a tool call that only a later update attributed to it", async () => {
    const { prompt, updates } = createTestSession(attributedLaterMessages);

    await expect(prompt()).resolves.toMatchObject({ stopReason: "cancelled" });

    // A permission request announced the call before the SDK said which
    // subagent made it; the streamed tool_use named the Agent call afterwards.
    expect(ends(updates, "late-child")).toMatchObject([
      { status: "failed", _meta: { claudeCode: { parentToolUseId: "parent-agent" } } },
    ]);
  });

  it("leaves the tool call of a background subagent open, which the interrupt did not stop, and closes the foreground subagent's", async () => {
    const { prompt, updates, agent } = createTestSession(backgroundSubagentMessages);

    await expect(prompt()).resolves.toMatchObject({ stopReason: "cancelled" });

    expect(ends(updates, "fg-child")).toHaveLength(1);
    // The SDK reported no end for the background subagent, which runs on, and
    // so does its command.
    expect(ends(updates, "bg-child")).toEqual([]);
    expect([...agent.sessions[sessionId].emittedToolCalls]).toEqual(["bg-child"]);
  });

  it("closes every open tool call when the force-cancel backstop ends a turn that gets no results", async () => {
    const { prompt, updates, agent } = createTestSession(wedgedToolMessages);
    agent.forceCancelGraceMs = 20;
    const response = prompt();
    await vi.waitFor(() =>
      expect(updates.some((u) => u.toolCallId === "abandoned-tool")).toBe(true),
    );

    await agent.cancel({ sessionId });

    await expect(response).resolves.toMatchObject({ stopReason: "cancelled" });
    // A tool that ran, and one that Claude abandoned before it ran.
    expect(textOf(ends(updates)[0])).toBe(
      "The turn was cancelled before this tool call returned a result.",
    );
    expect(textOf(ends(updates, "abandoned-tool")[0])).toBe(
      "Claude stopped this tool call before it ran.",
    );
    expect(agent.sessions[sessionId].emittedToolCalls.size).toBe(0);
  });

  it("closes a tool call whose start streams in after the cancel", async () => {
    const { prompt, updates } = createTestSession(startAfterCancelMessages);

    await expect(prompt()).resolves.toMatchObject({ stopReason: "cancelled" });

    expect(textOf(ends(updates)[0])).toBe("Claude stopped this tool call before it ran.");
  });

  describe("of a cycle that Claude Code started on its own, which v1 does not report", () => {
    it("delivers Claude Code's interrupted result for the cycle's command", async () => {
      const { prompt, updates, agent, logError } = createTestSession(cancelledCycleMessages);

      await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
      await agent.sessions[sessionId].consumer;

      // v1 reports nothing for the cycle, so it ends at its result: until then,
      // Claude Code's result for its command still reaches the client.
      const [end, ...more] = ends(updates, "cycle-tool");
      expect(more).toEqual([]);
      expect(end).toMatchObject({
        status: "failed",
        _meta: { claudeCode: { nonExecutionKind: "user-rejected" } },
      });
      expect(textOf(end)).toContain("doesn't want to proceed with this tool use");
      expect(agent.sessions[sessionId].emittedToolCalls.size).toBe(0);
      expect(logError).not.toHaveBeenCalled();
    });

    it("delivers the result of its Agent call, and closes the command of the subagent, which Claude Code reports no result for", async () => {
      const { prompt, updates, agent, logError } = createTestSession(cancelledCycleAgentMessages);

      await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
      await agent.sessions[sessionId].consumer;

      const [agentEnd, ...moreAgentEnds] = ends(updates, "cycle-agent");
      expect(moreAgentEnds).toEqual([]);
      expect(textOf(agentEnd)).toContain("doesn't want to proceed with this tool use");
      const [childEnd, ...moreChildEnds] = ends(updates, "cycle-child");
      expect(moreChildEnds).toEqual([]);
      expect(childEnd).toMatchObject({
        status: "failed",
        _meta: { claudeCode: { parentToolUseId: "cycle-agent" } },
      });
      expect(textOf(childEnd)).toBe(
        "The turn was cancelled before this tool call returned a result.",
      );
      expect(agent.sessions[sessionId].emittedToolCalls.size).toBe(0);
      expect(logError).not.toHaveBeenCalled();
    });

    it("closes a call that gets no result at the idle that ends the cycle, and drops what comes after", async () => {
      const { prompt, updates, agent, logError } = createTestSession(cycleEndedByIdleMessages);

      await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
      await agent.sessions[sessionId].consumer;

      // Claude Code's result comes only after the idle that ended the cycle, so
      // the call was closed at the idle, and the late result is dropped.
      const [end, ...more] = ends(updates, "cycle-tool");
      expect(more).toEqual([]);
      expect(textOf(end)).toBe("The turn was cancelled before this tool call returned a result.");
      expect(agent.sessions[sessionId].emittedToolCalls.size).toBe(0);
      expect(logError).not.toHaveBeenCalled();
    });
  });

  it("drops Claude Code's result for a tool call once the cancelled turn has ended", async () => {
    const responded = Promise.withResolvers<void>();
    const { prompt, updates, agent, logError } = createTestSession((input, agent) =>
      lateInterruptedResultMessages(input, agent, responded.promise),
    );

    await expect(prompt().finally(() => responded.resolve())).resolves.toMatchObject({
      stopReason: "cancelled",
    });
    await agent.sessions[sessionId].consumer;

    // The turn's result came first, so the cancel closed the tool call, and the
    // client got nothing after the response.
    const [end, ...more] = ends(updates);
    expect(more).toEqual([]);
    expect(textOf(end)).toBe("The turn was cancelled before this tool call returned a result.");
    expect(logError).not.toHaveBeenCalled();
  });

  it("reports a tool that finished as the cancel landed as completed", async () => {
    const { prompt, updates } = createTestSession(finishedAtCancelMessages);

    await expect(prompt()).resolves.toMatchObject({ stopReason: "cancelled" });

    expect(ends(updates).map((u) => u.status)).toEqual(["completed"]);
  });

  it("sends nothing for a result of a tool call that the client does not hold open", async () => {
    const { prompt, updates, logError } = createTestSession(strayResultMessages);

    await expect(prompt()).resolves.toMatchObject({ stopReason: "cancelled" });

    expect(updates.some((u) => u.toolCallId === "never-announced")).toBe(false);
    expect(logError).not.toHaveBeenCalled();
  });

  it("drops the result of a tool call that a prompt the cancel abandoned runs", async () => {
    const responded = Promise.withResolvers<void>();
    const { prompt, updates, agent } = createTestSession((input, agent) =>
      abandonedPromptToolMessages(input, agent, responded.promise),
    );

    await expect(prompt().finally(() => responded.resolve())).resolves.toMatchObject({
      stopReason: "cancelled",
    });
    await agent.sessions[sessionId].consumer;

    // The permission request of the abandoned prompt's tool still announces it
    // (see the follow-ups of #1313), but its result is not the cancelled turn's.
    expect(ends(updates, "abandoned-tool")).toEqual([]);
  });
});

describe("tool calls of a background subagent that a cancel stops", () => {
  /** The reports that end the tool call `id`. */
  const ends = (updates: any[], id: string) =>
    updates.filter(
      (u) => u.toolCallId === id && ["completed", "failed", "cancelled"].includes(u.status),
    );
  const textOf = (update: any): string =>
    (update.content ?? []).map((item: any) => item.content?.text).join("");

  /**
   * Runs the fixture until two background subagents each run a command, and
   * the cancel (if any) came. `settlement` is what the cancel finds: a turn
   * that v1 holds open for the subagents, which the cancel settles at once, or
   * no turn, because it ended earlier. Then the SDK reports how the first
   * subagent ended (`reports`). Returns the updates that its reports caused.
   */
  async function endFirstSubagent(
    settlement: "held turn" | "no turn",
    options: { cancel?: boolean; reports?: SubagentEndReports } = {},
  ) {
    const { cancel = true, reports = "both" } = options;
    const reported = Promise.withResolvers<void>();
    const session = createTestSession((input) =>
      backgroundSubagentsEndMessages(input, settlement, reported.promise, reports),
    );
    const { agent, updates } = session;
    const first = session.prompt();
    await vi.waitFor(() => {
      const state = agent.sessions[sessionId];
      expect(state.emittedToolCalls.has("bg-child-2")).toBe(true);
      if (settlement === "held turn") expect(state.activeTurn?.deferredSettle).toBeDefined();
    });
    if (cancel) await agent.cancel({ sessionId });
    if (settlement === "held turn" && cancel) {
      await expect(first).resolves.toMatchObject({ stopReason: "cancelled" });
    }
    const before = updates.length;
    reported.resolve();
    await agent.sessions[sessionId].consumer;
    return { ...session, before, afterReports: updates.slice(before) };
  }

  it.each([
    ["held turn", "both"],
    ["no turn", "both"],
    // Each report alone ends the subagent, and the SDK can send either.
    ["no turn", "update only"],
    ["no turn", "notification only"],
  ] as const)(
    "closes the command of a subagent that the SDK reports stopped after the cancel (%s, %s)",
    async (settlement, reports) => {
      const { updates, agent, logError, before, afterReports } = await endFirstSubagent(
        settlement,
        { reports },
      );

      // The cancel left the command open, since its subagent ran. The SDK then
      // stopped the subagent, and Claude Code's result for the command came after
      // the work's end, which is dropped like all output after it.
      expect(ends(updates.slice(0, before), "bg-child-1")).toEqual([]);
      const [end, ...more] = ends(afterReports, "bg-child-1");
      expect(more).toEqual([]);
      expect(end).toMatchObject({
        status: "failed",
        _meta: { claudeCode: { parentToolUseId: "bg-agent-1" } },
      });
      expect(textOf(end)).toBe("The turn was cancelled before this tool call returned a result.");
      expect(logError).not.toHaveBeenCalled();
      // The other subagent runs on, and so does its command.
      expect(ends(updates, "bg-child-2")).toEqual([]);
      expect([...agent.sessions[sessionId].emittedToolCalls]).toEqual(["bg-child-2"]);
      expect([...(agent.sessions[sessionId].toolCallParents ?? [])]).toEqual([
        ["bg-child-2", "bg-agent-2"],
      ]);
    },
  );

  it.each(["held turn", "no turn"] as const)(
    "delivers the result of a command of a subagent that the cancel did not stop, which then completes (%s)",
    async (settlement) => {
      const { afterReports, agent, logError } = await endFirstSubagent(settlement, {
        reports: "completed",
      });

      // The cancel did not stop the subagent: its command's own result reaches
      // the client, though the cancel was reported, and nothing is made up.
      const [end, ...more] = ends(afterReports, "bg-child-1");
      expect(more).toEqual([]);
      expect(end).toMatchObject({
        status: "completed",
        _meta: { claudeCode: { parentToolUseId: "bg-agent-1" } },
      });
      expect(agent.sessions[sessionId].emittedToolCalls.has("bg-child-1")).toBe(false);
      expect(logError).not.toHaveBeenCalled();
    },
  );

  it("delivers what a subagent that the cancel did not stop does after the cancel was reported", async () => {
    const { afterReports, agent } = await endFirstSubagent("held turn", {
      reports: "new work",
    });

    // It starts and runs another command: the streamed start, the complete
    // message, and the result all reach the client.
    expect(
      afterReports.filter((u) => u.toolCallId === "bg-child-3").map((u) => u.sessionUpdate),
    ).toEqual(expect.arrayContaining(["tool_call", "tool_call_update"]));
    expect(ends(afterReports, "bg-child-3").map((u) => u.status)).toEqual(["completed"]);
    expect(agent.sessions[sessionId].emittedToolCalls.has("bg-child-3")).toBe(false);
  });

  it("lets a subagent that the cancel did not stop ask for permissions after the cancel was reported", async () => {
    const decisions: unknown[] = [];
    const reported = Promise.withResolvers<void>();
    const { agent, prompt, updates } = createTestSession(async function* (input, agent) {
      yield* echoNextPrompt(input);
      yield toolStart("bg-agent", null, "Agent");
      yield toolUse("bg-agent", null, "Agent", { description: "Work", prompt: "Work" });
      yield taskStarted("agent-bg", "bg-agent", "general-purpose", true);
      yield toolResult("bg-agent");
      // v1 holds the turn for the subagent.
      yield successfulResultMessage();
      await reported.promise;
      const ask = (id: string) =>
        agent.canUseTool(sessionId)("Bash", { command: "ls" }, {
          toolUseID: id,
          agentID: "agent-bg",
          signal: new AbortController().signal,
          suggestions: [],
        } as any);
      // A tool use that streams first, and one that only its complete message holds.
      yield toolStart("bg-streamed", "bg-agent");
      decisions.push(await ask("bg-streamed"));
      yield toolUse("bg-whole", "bg-agent");
      decisions.push(await ask("bg-whole"));
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
    });
    const first = prompt();
    await vi.waitFor(() =>
      expect(agent.sessions[sessionId].activeTurn?.deferredSettle).toBeDefined(),
    );
    await agent.cancel({ sessionId });
    await expect(first).resolves.toMatchObject({ stopReason: "cancelled" });
    reported.resolve();
    await agent.sessions[sessionId].consumer;

    // #1334 denies only the tools of the work that the cancel stopped.
    expect(decisions).toEqual([
      expect.objectContaining({ behavior: "allow" }),
      expect.objectContaining({ behavior: "allow" }),
    ]);
    expect(updates.filter((u) => u.sessionUpdate === "tool_call").map((u) => u.toolCallId)).toEqual(
      expect.arrayContaining(["bg-streamed", "bg-whole"]),
    );
  });

  const task = { type: "system", session_id: sessionId, task_id: "agent-bg" };
  const taskUpdate = (run_id: string, status: string) => ({
    ...task,
    subtype: "task_updated",
    run_id,
    patch: { status },
  });
  const resumeResult = (id: string) => ({
    ...toolResult(id),
    tool_use_result: { success: true, resumedAgentId: task.task_id },
  });

  /** The SDK names the SendMessage on the new run, but its output can
   *  still name the original Agent call. */
  function* startResumedAgent() {
    yield toolUse("launch", null, "Agent", {
      description: "Work",
      prompt: "Work",
      run_in_background: true,
    });
    yield { ...taskStarted(task.task_id, "launch", "general-purpose", true), run_id: "1" };
    yield toolResult("launch");
    yield taskUpdate("1", "completed");
    yield toolUse("send", null, "SendMessage", { to: task.task_id, message: "Continue" });
    yield { ...taskStarted(task.task_id, "send", "general-purpose", true), run_id: "2" };
  }

  it.each(["launch", "send-again"])(
    "checks permissions after cancel for a resumed subagent reporting under %s",
    async (parent) => {
      const requested: string[] = [];
      const decisions: unknown[] = [];
      const reported = Promise.withResolvers<void>();
      const { agent, prompt, updates } = createTestSession(
        async function* (input, agent) {
          yield* echoNextPrompt(input);
          yield* startResumedAgent();
          yield resumeResult("send");
          yield taskUpdate("2", "completed");
          yield toolUse("send-again", null, "SendMessage", { to: task.task_id, message: "Retry" });
          yield taskUpdate("3", "running");
          yield {
            ...taskStarted(task.task_id, "send-again", "general-purpose", true),
            run_id: "3",
          };
          yield resumeResult("send-again");
          yield { ...taskStopped(task.task_id, "send"), run_id: "2" };
          yield toolUse("open", parent);
          yield successfulResultMessage();
          await reported.promise;
          yield toolResult("open", parent);
          const ask = async (toolUseID: string) => {
            const decision = await agent.canUseTool(sessionId)("Bash", { command: "ls" }, {
              toolUseID,
              agentID: task.task_id,
              signal: new AbortController().signal,
              suggestions: [],
            } as any);
            decisions.push(decision);
          };
          yield toolStart("streamed", parent);
          await ask("streamed");
          yield toolUse("whole", parent);
          await ask("whole");
          yield toolUse("previous", "send");
          await ask("previous");
          yield {
            type: "system",
            subtype: "background_tasks_changed",
            session_id: sessionId,
            tasks: [],
          };
          yield toolUse("absent", parent);
          await ask("absent");
          yield taskUpdate("3", "completed");
          yield toolUse("ended", parent);
          await ask("ended");
        },
        {
          requestPermission: async ({ toolCall }) => {
            requested.push(toolCall.toolCallId);
            const optionId = toolCall.toolCallId === "streamed" ? "allow-once" : "reject";
            return { outcome: { outcome: "selected", optionId } };
          },
        },
      );
      const response = prompt();
      await vi.waitFor(() =>
        expect(agent.sessions[sessionId].activeTurn?.deferredSettle).toBeDefined(),
      );
      await agent.cancel({ sessionId });
      await expect(response).resolves.toMatchObject({ stopReason: "cancelled" });
      reported.resolve();
      await agent.sessions[sessionId].consumer;

      expect(requested).toEqual(["streamed", "whole"]);
      const cancelled = { behavior: "deny", message: "The user cancelled this prompt." };
      expect(decisions).toMatchObject([
        { behavior: "allow" },
        { behavior: "deny", message: "User refused permission to run tool" },
        cancelled,
        cancelled,
        cancelled,
      ]);
      expect(ends(updates, "open").map((u) => u.status)).toEqual(["completed"]);
    },
  );

  it.each(["update", "notification"])(
    "closes both parents' open tools when a resumed subagent stops after cancel (%s)",
    async (report) => {
      const reported = Promise.withResolvers<void>();
      const { agent, prompt, updates } = createTestSession(async function* (input) {
        yield* echoNextPrompt(input);
        yield* startResumedAgent();
        yield resumeResult("send");
        yield toolUse("first", "launch");
        yield toolUse("second", "send");
        yield successfulResultMessage();
        await reported.promise;
        yield report === "update" ? taskUpdate("2", "killed") : taskStopped(task.task_id, "send");
      });
      const response = prompt();
      await vi.waitFor(() =>
        expect(agent.sessions[sessionId].activeTurn?.deferredSettle).toBeDefined(),
      );
      await agent.cancel({ sessionId });
      await response;
      const before = updates.length;
      reported.resolve();
      await agent.sessions[sessionId].consumer;

      for (const id of ["first", "second"]) {
        expect(ends(updates.slice(before), id).map((u) => u.status)).toEqual(["failed"]);
      }
    },
  );

  it.each(["last", "earlier", "duplicate"])(
    "does not revive a finished run on a late SendMessage result (%s)",
    async (which) => {
      const { agent, prompt } = createTestSession(async function* (input) {
        yield* echoNextPrompt(input);
        yield* startResumedAgent();
        if (which === "duplicate") yield resumeResult("send");
        yield taskUpdate("2", "completed");
        if (which === "earlier") {
          yield toolUse("again", null, "SendMessage", { to: task.task_id, message: "Retry" });
          yield { ...taskStarted(task.task_id, "again", "general-purpose", true), run_id: "3" };
          yield resumeResult("again");
          yield taskUpdate("3", "completed");
        }
        yield resumeResult("send");
        yield successfulResultMessage();
      });
      await prompt();
      expect(agent.sessions[sessionId].liveBackgroundTasks.has(task.task_id)).toBe(false);
    },
  );

  it("still drops what a stopped subagent sends after its stop was reported", async () => {
    const { afterReports } = await endFirstSubagent("held turn");

    // The SDK reported the subagent killed first, so its command's late result
    // is the stopped work's, and the made-up report closed the call instead.
    expect(ends(afterReports, "bg-child-1").map(textOf)).toEqual([
      "The turn was cancelled before this tool call returned a result.",
    ]);
  });

  it("leaves a subagent that stopped without a cancel to Claude Code's result", async () => {
    const { updates, logError } = await endFirstSubagent("no turn", { cancel: false });

    // For example, the model stops the subagent. Its command gets Claude Code's
    // own result, and no report is made up for it first.
    const [end, ...more] = ends(updates, "bg-child-1");
    expect(more).toEqual([]);
    expect(textOf(end)).toContain("doesn't want to proceed with this tool use");
    expect(logError).not.toHaveBeenCalled();
  });

  it("leaves the command of a subagent that stopped before the work's end to Claude Code's result", async () => {
    const { prompt, updates, logError } = createTestSession(stoppedMidTurnSubagentMessages);

    await expect(prompt()).resolves.toMatchObject({ stopReason: "cancelled" });

    // The turn still runs, so the result of the command reaches the client.
    const [end, ...more] = ends(updates, "bg-child-1");
    expect(more).toEqual([]);
    expect(textOf(end)).toContain("doesn't want to proceed with this tool use");
    expect(logError).not.toHaveBeenCalled();
  });
});

// The model can write an input that Claude Code rejects when it runs the tool,
// after the adapter reported the tool use (issue #1308).
describe("a tool use whose input Claude Code rejects", () => {
  it("reports a Read with a number for file_path as failed, and ends the turn", async () => {
    const id = "toolu_number_path";
    const error =
      "InputValidationError: Read failed due to the following issue:\n" +
      "The parameter `file_path` type is expected as `string` but provided as `number`";
    const { prompt, updates, logError } = createTestSession(async function* (prompts) {
      yield* echoNextPrompt(prompts);
      yield toolUse(id, null, "Read", { file_path: 12345 });
      yield {
        ...toolResult(id),
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: error }],
        },
      };
      yield successfulResultMessage();
    });

    await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });

    const reports = updates.filter((update) => update.toolCallId === id);
    expect(reports[0]).toMatchObject({
      sessionUpdate: "tool_call",
      title: "Read File",
      locations: [],
      rawInput: { file_path: 12345 },
    });
    expect(reports.at(-1)).toMatchObject({ status: "failed" });
    expect(logError).not.toHaveBeenCalled();
  });
});

/** The stream event that starts an API reply, which carries its message id. */
function messageStart(id: string) {
  return {
    type: "stream_event",
    session_id: sessionId,
    uuid: `stream-${id}`,
    parent_tool_use_id: null,
    event: {
      type: "message_start",
      message: { id, model: "claude-test", usage: successfulResultMessage().usage },
    },
  };
}

/** The stream event that starts a block of the reply streaming: `block` at `index`. */
function blockStart(block: Record<string, unknown>, index = 0) {
  return {
    type: "stream_event",
    session_id: sessionId,
    uuid: "stream-message",
    parent_tool_use_id: null,
    event: { type: "content_block_start", index, content_block: block },
  };
}

function toolStart(id = toolCallId, parent: string | null = null, name = "Bash") {
  return {
    type: "stream_event",
    session_id: sessionId,
    uuid: "stream-message",
    parent_tool_use_id: parent,
    event: {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id, name, input: {} },
    },
  };
}

/** The complete assistant message that sends the tool_use to the tool runner. */
function toolUse(
  id = toolCallId,
  parent: string | null = null,
  name = "Bash",
  input: Record<string, unknown> = { command: "echo test" },
) {
  return {
    type: "assistant",
    session_id: sessionId,
    parent_tool_use_id: parent,
    message: {
      role: "assistant",
      usage: successfulResultMessage().usage,
      content: [{ type: "tool_use", id, name, input }],
    },
  };
}

function advisorStart(id: string) {
  return {
    ...toolStart(id),
    event: {
      type: "content_block_start",
      index: 0,
      content_block: { type: "server_tool_use", id, name: "advisor", input: {} },
    },
  };
}

/** The complete assistant message that dispatches the advisor server tool. */
function advisorToolUse(id: string, messageId?: string) {
  return {
    type: "assistant",
    session_id: sessionId,
    parent_tool_use_id: null,
    message: {
      ...(messageId && { id: messageId }),
      role: "assistant",
      usage: successfulResultMessage().usage,
      content: [{ type: "server_tool_use", id, name: "advisor", input: {} }],
    },
  };
}

function advisorResult(id: string, content: unknown, messageId?: string) {
  return {
    type: "assistant",
    session_id: sessionId,
    parent_tool_use_id: null,
    message: {
      ...(messageId && { id: messageId }),
      role: "assistant",
      usage: successfulResultMessage().usage,
      content: [{ type: "advisor_tool_result", tool_use_id: id, content }],
    },
  };
}

function assistantText(text: string) {
  return {
    type: "assistant",
    session_id: sessionId,
    parent_tool_use_id: null,
    message: {
      role: "assistant",
      usage: successfulResultMessage().usage,
      content: [{ type: "text", text }],
    },
  };
}

function toolResult(id = toolCallId, parent: string | null = null) {
  return {
    type: "user",
    session_id: sessionId,
    parent_tool_use_id: parent,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content: "done" }],
    },
  };
}

function createTestSession(
  createSdkMessages: (input: Pushable<any>, agent: ClaudeAcpAgent) => AsyncGenerator<any>,
  client: Partial<AcpClient> = {},
) {
  const updates: any[] = [];
  const logError = vi.fn();
  const input = new Pushable<any>();
  const agent = new ClaudeAcpAgent(
    {
      sessionUpdate: async (notification: any) => {
        updates.push(notification.update);
      },
      requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow-once" } }),
      extNotification: async () => {},
      authStatusUpdate: async () => {},
      ...client,
    } as unknown as AcpClient,
    { log: () => {}, error: logError },
  );
  agent.sessions[sessionId] = mockSessionState({
    input,
    // The real consumer reads the scripted SDK events from this generator.
    query: wrapQuery(createSdkMessages(input, agent)),
  });
  const prompt = () => agent.prompt({ sessionId, prompt: [{ type: "text", text: "continue" }] });
  return { agent, updates, logError, prompt };
}

// Wait for prompt() to submit input, then echo it as the SDK would.
async function* echoNextPrompt(input: Pushable<any>) {
  const { value } = await input[Symbol.asyncIterator]().next();
  yield userEcho(value);
}

async function* unfinishedToolMessages(input: Pushable<any>, ending: "result" | "EOF") {
  yield* echoNextPrompt(input);
  yield toolStart();
  yield {
    ...toolStart(),
    event: { type: "content_block_stop", index: 0 },
  };
  yield toolUse();
  // The tool ran, but no tool_result arrived. Returning ends the stream.
  if (ending === "result") yield successfulResultMessage();
}

async function* toolBeforeUserEchoMessages(input: Pushable<any>) {
  const { value } = await input[Symbol.asyncIterator]().next();
  yield toolStart();
  yield userEcho(value);
  yield toolUse();
  yield successfulResultMessage();
}

async function* permissionOnlyToolMessages(input: Pushable<any>, agent: ClaudeAcpAgent) {
  yield* echoNextPrompt(input);
  await agent.canUseTool(sessionId)("Bash", { command: "echo test" }, {
    toolUseID: toolCallId,
    signal: new AbortController().signal,
    suggestions: [],
  } as any);
  yield successfulResultMessage();
}

/** A workflow agent asks for permission while the turn runs. The workflow's
 *  task_started names the Workflow call, not the agent, and the agent's
 *  tool_use and tool_result never stream on the root query. */
async function* workflowAgentPermissionMessages(input: Pushable<any>, agent: ClaudeAcpAgent) {
  yield* echoNextPrompt(input);
  yield toolStart("workflow", null, "Workflow");
  yield toolUse("workflow", null, "Workflow", { script: "await agent('Stamp the date')" });
  yield {
    type: "system",
    subtype: "task_started",
    session_id: sessionId,
    task_id: "wzr1bosoo",
    tool_use_id: "workflow",
    description: "Stamp the date",
    task_type: "local_workflow",
  };
  yield {
    ...toolResult("workflow"),
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "workflow",
          content: "Workflow launched in background. Task ID: wzr1bosoo",
        },
      ],
    },
  };
  await agent.canUseTool(sessionId)("Bash", { command: "date > stamp.txt; cat stamp.txt" }, {
    toolUseID: toolCallId,
    agentID: "a2a57f1ad0803996a",
    signal: new AbortController().signal,
    suggestions: [],
  } as any);
  yield successfulResultMessage();
}

async function* completedToolMessages(input: Pushable<any>) {
  yield* echoNextPrompt(input);
  yield toolStart();
  yield toolResult();
  yield successfulResultMessage();
}

async function* backgroundToolMessages(input: Pushable<any>) {
  yield* echoNextPrompt(input);
  yield toolStart();
  yield {
    type: "system",
    subtype: "task_started",
    session_id: sessionId,
    task_id: "background-shell",
    tool_use_id: toolCallId,
    description: "dev server",
  };
  yield successfulResultMessage();
}

async function* subagentToolMessages(input: Pushable<any>) {
  yield* echoNextPrompt(input);
  yield toolStart("child-tool", "parent-agent");
  yield successfulResultMessage();
}

async function* unconfirmedBackgroundToolMessages(input: Pushable<any>) {
  yield* echoNextPrompt(input);
  yield {
    type: "assistant",
    parent_tool_use_id: null,
    message: {
      role: "assistant",
      usage: successfulResultMessage().usage,
      content: [
        {
          type: "tool_use",
          id: toolCallId,
          name: "Bash",
          input: { command: "sleep 100", run_in_background: true },
        },
      ],
    },
  };
  yield successfulResultMessage();
}

async function* completedSubagentToolMessages(
  input: Pushable<any>,
  agent: ClaudeAcpAgent,
  seen: { parent?: string },
) {
  yield* echoNextPrompt(input);
  yield toolStart("child-tool", "parent-agent");
  yield toolUse("child-tool", "parent-agent");
  // The consumer has recorded the call when it asks for the next message.
  seen.parent = agent.sessions[sessionId].toolCallParents?.get("child-tool");
  yield toolResult("child-tool", "parent-agent");
  yield successfulResultMessage();
}

async function* deferredSettlementMessages(input: Pushable<any>) {
  yield* echoNextPrompt(input);
  yield toolStart();
  yield {
    type: "system",
    subtype: "task_started",
    session_id: sessionId,
    task_id: "child",
    tool_use_id: "parent-agent",
    subagent_type: "Explore",
    description: "investigate",
  };
  // The result arrives while the subagent is still running, so settlement waits.
  yield successfulResultMessage();
  yield toolResult();
  yield {
    type: "system",
    subtype: "task_notification",
    session_id: sessionId,
    task_id: "child",
    tool_use_id: "parent-agent",
    status: "completed",
    summary: "done",
  };
  yield { type: "system", subtype: "session_state_changed", state: "idle" };
}

/** The tool call of a subagent that still runs in the background when the
 *  result arrives. Its tool result comes after the result. */
async function* gatedBackgroundSubagentMessages(input: Pushable<any>, gate: Promise<void>) {
  yield* echoNextPrompt(input);
  yield toolStart();
  yield toolUse();
  yield {
    type: "system",
    subtype: "task_started",
    session_id: sessionId,
    task_id: "child",
    tool_use_id: toolCallId,
    subagent_type: "Explore",
    description: "investigate",
  };
  yield successfulResultMessage();
  yield { type: "system", subtype: "session_state_changed", state: "idle" };
  await gate;
  yield toolResult();
  yield {
    type: "system",
    subtype: "task_notification",
    session_id: sessionId,
    task_id: "child",
    tool_use_id: toolCallId,
    status: "completed",
    summary: "done",
  };
}

async function* incompleteThenSuccessfulTurnMessages(input: Pushable<any>) {
  const messages = input[Symbol.asyncIterator]();
  yield userEcho((await messages.next()).value);
  yield toolStart();
  yield toolStart("second-tool");
  yield toolUse();
  yield toolUse("second-tool");
  yield successfulResultMessage();
  yield { type: "system", subtype: "session_state_changed", state: "idle" };

  // Keep the SDK stream open for the next prompt in the same session.
  yield userEcho((await messages.next()).value);
  yield successfulResultMessage();
}

async function* cancelledThenSuccessfulTurnMessages(input: Pushable<any>, agent: ClaudeAcpAgent) {
  const messages = input[Symbol.asyncIterator]();
  yield userEcho((await messages.next()).value);
  yield toolStart();
  await agent.cancel({ sessionId });
  yield { type: "system", subtype: "session_state_changed", state: "idle" };

  yield userEcho((await messages.next()).value);
  yield successfulResultMessage();
}

/** The text that Claude Code 2.1.293 gives the result of a tool that an interrupt stopped. */
const rejection =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";

/** How Claude Code ends a tool that an interrupt stopped: an error result that the SDK stamps `user-rejected`. */
function interruptedResult(id = toolCallId, parent: string | null = null) {
  return {
    type: "user",
    session_id: sessionId,
    parent_tool_use_id: parent,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: rejection }],
    },
    tool_result_meta: [{ id, non_execution_kind: "user-rejected" }],
  };
}

/** The note that Claude Code adds after the tools that an interrupt stopped. */
const interruptNote = {
  type: "user",
  session_id: sessionId,
  parent_tool_use_id: null,
  message: {
    role: "user",
    content: [{ type: "text", text: "[Request interrupted by user for tool use]" }],
  },
};

/** The result that ends a turn that an interrupt stopped while a tool ran. */
function abortedResult() {
  return successfulResultMessage({
    subtype: "error_during_execution",
    is_error: true,
    stop_reason: null,
    terminal_reason: "aborted_tools",
  });
}

/** The task that Claude Code starts for a command, or for a subagent with a `subagentType`. */
function taskStarted(
  taskId: string,
  toolUseId: string,
  subagentType?: string,
  backgrounded?: boolean,
) {
  return {
    type: "system",
    subtype: "task_started",
    session_id: sessionId,
    task_id: taskId,
    tool_use_id: toolUseId,
    description: "work",
    ...(subagentType ? { subagent_type: subagentType } : {}),
    ...(backgrounded ? { is_backgrounded: true } : {}),
  };
}

/** What the SDK reports for a task that the interrupt stopped. */
function taskStopped(taskId: string, toolUseId: string) {
  return {
    type: "system",
    subtype: "task_notification",
    session_id: sessionId,
    task_id: taskId,
    tool_use_id: toolUseId,
    status: "stopped",
    summary: "stopped",
    output_file: "",
  };
}

/** A command that the cancel stops: the stream ends in Claude Code's order. */
async function* interruptedBashMessages(input: Pushable<any>, agent: ClaudeAcpAgent) {
  yield* echoNextPrompt(input);
  yield toolStart();
  yield toolUse();
  yield taskStarted("bash-task", toolCallId);
  await agent.cancel({ sessionId });
  yield taskStopped("bash-task", toolCallId);
  yield interruptedResult();
  yield interruptNote;
  yield abortedResult();
}

/** A foreground Agent call whose subagent runs a command when the cancel stops it. */
async function* interruptedSubagentMessages(input: Pushable<any>, agent: ClaudeAcpAgent) {
  yield* echoNextPrompt(input);
  yield toolStart("parent-agent", null, "Agent");
  yield toolUse("parent-agent", null, "Agent", {
    description: "Run a slow command",
    subagent_type: "general-purpose",
    prompt: "Run it",
  });
  yield taskStarted("agent-1", "parent-agent", "general-purpose");
  yield toolStart("child-tool", "parent-agent");
  yield toolUse("child-tool", "parent-agent");
  yield taskStarted("bash-task", "child-tool");
  await agent.cancel({ sessionId });
  // Only the Agent call gets a result in the stream.
  yield taskStopped("bash-task", "child-tool");
  yield interruptedResult("parent-agent");
  yield taskStopped("agent-1", "parent-agent");
  yield interruptNote;
  yield abortedResult();
}

/** Like `interruptedSubagentMessages`, but the subagent reads a file, not runs a command. */
async function* interruptedSubagentReadMessages(input: Pushable<any>, agent: ClaudeAcpAgent) {
  yield* echoNextPrompt(input);
  yield toolStart("parent-agent", null, "Agent");
  yield toolUse("parent-agent", null, "Agent", {
    description: "Read a file",
    subagent_type: "general-purpose",
    prompt: "Read it",
  });
  yield taskStarted("agent-1", "parent-agent", "general-purpose");
  yield toolStart("child-tool", "parent-agent", "Read");
  yield toolUse("child-tool", "parent-agent", "Read", { file_path: "/test/file.txt" });
  await agent.cancel({ sessionId });
  yield taskStopped("agent-1", "parent-agent");
  yield interruptedResult("parent-agent");
  yield interruptNote;
  yield abortedResult();
}

/** A command that a permission request announced without its subagent, and the stream attributed to it. */
async function* attributedLaterMessages(input: Pushable<any>, agent: ClaudeAcpAgent) {
  yield* echoNextPrompt(input);
  await agent.canUseTool(sessionId)("Bash", { command: "echo test" }, {
    toolUseID: "late-child",
    signal: new AbortController().signal,
    suggestions: [],
  } as any);
  yield toolUse("late-child", "parent-agent");
  await agent.cancel({ sessionId });
  yield abortedResult();
}

/** A foreground and a background subagent, each running a command, when the cancel arrives. */
async function* backgroundSubagentMessages(input: Pushable<any>, agent: ClaudeAcpAgent) {
  yield* echoNextPrompt(input);
  for (const [parent, task, background] of [
    ["fg-agent", "agent-fg", false],
    ["bg-agent", "agent-bg", true],
  ] as const) {
    yield toolStart(parent, null, "Agent");
    yield toolUse(parent, null, "Agent", { description: "Work", prompt: "Work" });
    yield taskStarted(task, parent, "general-purpose", background);
  }
  // The background Agent call is answered when its subagent launches.
  yield toolResult("bg-agent");
  for (const child of ["fg-child", "bg-child"]) {
    const parent = child === "fg-child" ? "fg-agent" : "bg-agent";
    yield toolStart(child, parent);
    yield toolUse(child, parent);
  }
  await agent.cancel({ sessionId });
  // The SDK stops the foreground subagent, and nothing says that the
  // background one ended.
  yield taskStopped("agent-fg", "fg-agent");
  yield interruptedResult("fg-agent");
  yield interruptNote;
  yield abortedResult();
}

/** The reports with which the SDK ends a subagent: a patch and a notification, or one of them. */
type SubagentEndReports = "both" | "update only" | "notification only" | "completed" | "new work";

/**
 * Two background subagents each run a command. With a "held turn", the turn's
 * result came while they run, so v1 holds the turn for them; with "no turn",
 * Claude Code's own follow-up started them after the turn ended, and that
 * follow-up ended too. After `reported`, the SDK reports how the first
 * subagent ended, and Claude Code's result for its command.
 */
async function* backgroundSubagentsEndMessages(
  input: Pushable<any>,
  settlement: "held turn" | "no turn",
  reported: Promise<void>,
  reports: SubagentEndReports,
) {
  yield* echoNextPrompt(input);
  if (settlement === "no turn") {
    yield successfulResultMessage();
    yield { type: "system", subtype: "session_state_changed", state: "idle" };
  }
  for (const n of [1, 2]) {
    yield toolStart(`bg-agent-${n}`, null, "Agent");
    yield toolUse(`bg-agent-${n}`, null, "Agent", { description: "Work", prompt: "Work" });
    yield taskStarted(`agent-bg-${n}`, `bg-agent-${n}`, "general-purpose", true);
    yield toolResult(`bg-agent-${n}`);
    yield toolStart(`bg-child-${n}`, `bg-agent-${n}`);
    yield toolUse(`bg-child-${n}`, `bg-agent-${n}`);
  }
  if (settlement === "held turn") yield successfulResultMessage();
  else {
    yield successfulResultMessage({ origin: { kind: "task-notification" } });
    yield { type: "system", subtype: "session_state_changed", state: "idle" };
  }
  await reported;
  const done = { type: "system", session_id: sessionId, task_id: "agent-bg-1" };
  if (reports === "new work") {
    // The subagent runs on, and starts more work.
    yield toolStart("bg-child-3", "bg-agent-1");
    yield toolUse("bg-child-3", "bg-agent-1");
    yield toolResult("bg-child-3", "bg-agent-1");
  } else if (reports === "completed") {
    // The command ends with its own result, and then the subagent completes.
    yield toolResult("bg-child-1", "bg-agent-1");
    yield { ...done, subtype: "task_updated", patch: { status: "completed" } };
    yield {
      ...done,
      subtype: "task_notification",
      tool_use_id: "bg-agent-1",
      status: "completed",
      summary: "done",
      output_file: "",
    };
  } else {
    if (reports !== "notification only") {
      yield { ...done, subtype: "task_updated", patch: { status: "killed" } };
    }
    if (reports !== "update only") yield taskStopped("agent-bg-1", "bg-agent-1");
    // Claude Code's result for the command comes after the stop.
    yield interruptedResult("bg-child-1", "bg-agent-1");
  }
  yield { type: "system", subtype: "session_state_changed", state: "idle" };
}

/** A background subagent stops while the cancelled turn still runs, and Claude Code sends the result of its command. */
async function* stoppedMidTurnSubagentMessages(input: Pushable<any>, agent: ClaudeAcpAgent) {
  yield* echoNextPrompt(input);
  yield toolStart("bg-agent-1", null, "Agent");
  yield toolUse("bg-agent-1", null, "Agent", { description: "Work", prompt: "Work" });
  yield taskStarted("agent-bg-1", "bg-agent-1", "general-purpose", true);
  yield toolResult("bg-agent-1");
  yield toolStart("bg-child-1", "bg-agent-1");
  yield toolUse("bg-child-1", "bg-agent-1");
  await agent.cancel({ sessionId });
  yield taskStopped("agent-bg-1", "bg-agent-1");
  yield interruptedResult("bg-child-1", "bg-agent-1");
  yield interruptNote;
  yield abortedResult();
}

/** A turn that the SDK never answers after the cancel, with a tool that ran and one that did not. */
async function* wedgedToolMessages(input: Pushable<any>) {
  yield* echoNextPrompt(input);
  yield toolStart();
  yield toolUse();
  // Claude abandoned this tool_use: no complete message holds it.
  yield toolStart("abandoned-tool");
  await new Promise<never>(() => {});
}

/** The stream still sends a tool_use start after the cancel, and the turn ends at the idle. */
async function* startAfterCancelMessages(input: Pushable<any>, agent: ClaudeAcpAgent) {
  yield* echoNextPrompt(input);
  await agent.cancel({ sessionId });
  yield toolStart();
  yield { type: "system", subtype: "session_state_changed", state: "idle" };
}

/** After the turn ended, Claude Code's own follow-up starts a command, and the cancel stops it. */
async function* cancelledCycleMessages(input: Pushable<any>, agent: ClaudeAcpAgent) {
  yield* echoNextPrompt(input);
  yield successfulResultMessage();
  yield { type: "system", subtype: "session_state_changed", state: "idle" };
  yield toolStart("cycle-tool");
  yield toolUse("cycle-tool");
  await agent.cancel({ sessionId });
  yield interruptedResult("cycle-tool");
  yield { ...abortedResult(), origin: { kind: "task-notification" } };
  yield { type: "system", subtype: "session_state_changed", state: "idle" };
}

/**
 * After the turn ended, Claude Code's own follow-up runs a foreground subagent
 * that runs a command, and the cancel stops both. As seen live: the SDK reports
 * the subagent stopped, and Claude Code sends the Agent call's interrupted
 * result, but none for the subagent's command.
 */
async function* cancelledCycleAgentMessages(input: Pushable<any>, agent: ClaudeAcpAgent) {
  yield* echoNextPrompt(input);
  yield successfulResultMessage();
  yield { type: "system", subtype: "session_state_changed", state: "idle" };
  yield toolStart("cycle-agent", null, "Agent");
  yield toolUse("cycle-agent", null, "Agent", { description: "Work", prompt: "Work" });
  yield taskStarted("agent-fg", "cycle-agent", "general-purpose");
  yield toolStart("cycle-child", "cycle-agent");
  yield toolUse("cycle-child", "cycle-agent");
  await agent.cancel({ sessionId });
  yield taskStopped("agent-fg", "cycle-agent");
  yield interruptedResult("cycle-agent");
  yield interruptNote;
  yield { ...abortedResult(), origin: { kind: "task-notification" } };
  yield { type: "system", subtype: "session_state_changed", state: "idle" };
}

/** A cancelled follow-up ends at an idle with no result, and Claude Code's result for its command comes after. */
async function* cycleEndedByIdleMessages(input: Pushable<any>, agent: ClaudeAcpAgent) {
  yield* echoNextPrompt(input);
  yield successfulResultMessage();
  yield { type: "system", subtype: "session_state_changed", state: "idle" };
  yield toolStart("cycle-tool");
  yield toolUse("cycle-tool");
  await agent.cancel({ sessionId });
  yield { type: "system", subtype: "session_state_changed", state: "idle" };
  yield interruptedResult("cycle-tool");
}

/** The result of the turn comes before Claude Code's result for the tool. */
async function* lateInterruptedResultMessages(
  input: Pushable<any>,
  agent: ClaudeAcpAgent,
  responded: Promise<void>,
) {
  yield* echoNextPrompt(input);
  yield toolStart();
  yield toolUse();
  await agent.cancel({ sessionId });
  yield abortedResult();
  await responded;
  yield interruptedResult();
}

async function* finishedAtCancelMessages(input: Pushable<any>, agent: ClaudeAcpAgent) {
  yield* echoNextPrompt(input);
  yield toolStart();
  yield toolUse();
  await agent.cancel({ sessionId });
  yield toolResult();
  yield abortedResult();
}

async function* strayResultMessages(input: Pushable<any>, agent: ClaudeAcpAgent) {
  yield* echoNextPrompt(input);
  await agent.cancel({ sessionId });
  yield interruptedResult("never-announced");
  yield abortedResult();
}

/** After the cancelled response, Claude Code runs a prompt that the cancel abandoned. */
async function* abandonedPromptToolMessages(
  input: Pushable<any>,
  agent: ClaudeAcpAgent,
  responded: Promise<void>,
) {
  yield* echoNextPrompt(input);
  await agent.cancel({ sessionId });
  yield abortedResult();
  await responded;
  await agent.canUseTool(sessionId)("Bash", { command: "echo abandoned" }, {
    toolUseID: "abandoned-tool",
    signal: new AbortController().signal,
    suggestions: [],
  } as any);
  yield toolResult("abandoned-tool");
}

async function* sdkFailureMessages(input: Pushable<any>) {
  yield* echoNextPrompt(input);
  yield toolStart();
  yield successfulResultMessage({
    subtype: "error_during_execution",
    is_error: true,
    errors: ["original failure"],
  });
}

async function* abandonedToolMessages(input: Pushable<any>) {
  yield* echoNextPrompt(input);
  // Claude starts a tool_use, but no complete message ever holds it.
  yield toolStart();
  yield assistantText("Here is the answer.");
  yield successfulResultMessage();
}

/**
 * After the turn ended, Claude Code's own follow-up runs a command, starts a
 * background subagent, which is streaming a tool_use as the follow-up ends,
 * and starts a tool_use that no complete message ever holds.
 */
async function* abandonedCycleToolMessages(input: Pushable<any>) {
  yield* echoNextPrompt(input);
  yield successfulResultMessage();
  yield { type: "system", subtype: "session_state_changed", state: "idle" };
  yield toolStart("ran-tool");
  yield toolUse("ran-tool");
  yield toolResult("ran-tool");
  yield toolStart("bg-agent", null, "Agent");
  yield toolUse("bg-agent", null, "Agent", { description: "Work", prompt: "Work" });
  yield taskStarted("agent-bg", "bg-agent", "general-purpose", true);
  yield toolResult("bg-agent");
  yield toolStart("bg-child", "bg-agent");
  yield toolStart();
  yield assistantText("The build passed.");
  yield successfulResultMessage({ origin: { kind: "task-notification" } });
  yield { type: "system", subtype: "session_state_changed", state: "idle" };
}

async function* abandonedAndUnfinishedToolMessages(input: Pushable<any>) {
  yield* echoNextPrompt(input);
  yield toolStart();
  yield toolStart("second-tool");
  yield toolUse("second-tool");
  yield successfulResultMessage();
}

async function* steeredAbandonedToolMessages(input: Pushable<any>, agent: ClaudeAcpAgent) {
  const messages = input[Symbol.asyncIterator]();
  yield userEcho((await messages.next()).value);
  yield toolStart();
  await expect(
    agent.steer({ sessionId, prompt: [{ type: "text", text: "answer first" }] }),
  ).resolves.toEqual({ outcome: "injected" });
  yield userEcho((await messages.next()).value);
  yield assistantText("Done as you asked.");
  yield successfulResultMessage();
}

/** How Claude Code's confirmWithUser asks the user: through AskUserQuestion,
 *  under a synthetic `confirm_` id, with no tool_use or tool_result. */
function askConfirmQuestion(agent: ClaudeAcpAgent, signal = new AbortController().signal) {
  const questions = [
    {
      question: "Download report.pdf from Drive?",
      header: "Download",
      options: [
        { label: "Download", description: "" },
        { label: "Don't download", description: "" },
      ],
      multiSelect: false,
    },
  ];
  return agent.canUseTool(sessionId)(
    "AskUserQuestion",
    { questions, metadata: { source: "mcp_connector_download" } },
    { toolUseID: confirmId, signal, suggestions: [] } as any,
  );
}

async function* confirmQuestionMessages(input: Pushable<any>, agent: ClaudeAcpAgent) {
  yield* echoNextPrompt(input);
  // A question that the client cancelled rejects.
  await askConfirmQuestion(agent).catch(() => {});
  yield successfulResultMessage();
}

/**
 * A confirmWithUser question whose request Claude Code withdraws while the
 * client still shows it: at a `session/cancel` (`cancel`), or with the turn
 * going on, as when another client of the session answered it.
 */
function withdrawnConfirmQuestion(cancel: boolean) {
  let asked!: () => void;
  const shown = new Promise<void>((resolve) => (asked = resolve));
  return {
    // The ACP connection rejects a request whose signal aborts.
    createElicitation: ((_request: unknown, signal: AbortSignal) => {
      asked();
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("Request cancelled"))),
      );
    }) as unknown as AcpClient["createElicitation"],
    async *messages(input: Pushable<any>, agent: ClaudeAcpAgent) {
      yield* echoNextPrompt(input);
      const withdrawal = new AbortController();
      const answer = askConfirmQuestion(agent, withdrawal.signal).catch(() => {});
      await shown;
      if (cancel) void agent.cancel({ sessionId });
      withdrawal.abort();
      await answer;
      if (cancel) {
        yield interruptNote;
        yield abortedResult();
      } else {
        yield successfulResultMessage();
      }
    },
  };
}

/** A `session/cancel` later in the turn of a confirmWithUser question that the client answered. */
async function* answeredConfirmQuestionThenCancelMessages(
  input: Pushable<any>,
  agent: ClaudeAcpAgent,
) {
  yield* echoNextPrompt(input);
  await askConfirmQuestion(agent);
  await agent.cancel({ sessionId });
  yield interruptNote;
  yield abortedResult();
}
