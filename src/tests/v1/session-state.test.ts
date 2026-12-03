/**
 * The stream messages and the `Stop` hook input have the fields that Claude
 * Code 2.1.331 sends.
 */
import { describe, expect, it, vi } from "vitest";
import type { ClientCapabilities } from "@agentclientprotocol/sdk/unstable";
import type { AcpClient } from "../../acp-client.js";
import { ClaudeAcpAgent } from "../../v1/acp-agent.js";
import { Pushable } from "../../utils.js";
import {
  mockSessionState,
  successfulResultMessage,
  userEcho,
  wrapQuery,
} from "./session-doubles.js";

const air = (...capabilities: string[]): ClientCapabilities => ({
  _meta: { jetbrains: { air: { version: 1, capabilities } } },
});

const state = (value: "running" | "idle" | "requires_action") => ({
  type: "system",
  subtype: "session_state_changed",
  state: value,
  uuid: "uuid",
  session_id: "test-session",
});

const liveTasks = (...tasks: Record<string, unknown>[]) => ({
  type: "system",
  subtype: "background_tasks_changed",
  tasks,
  uuid: "uuid",
  session_id: "test-session",
});

const SHELL = {
  task_id: "bwaf4o6di",
  run_id: "0mx4dn3r1-7fb3b30b",
  task_type: "local_bash",
  description: "Wait 25 seconds in background",
};

const SUBAGENT = {
  task_id: "a49674cb508eac5aa",
  run_id: "0mx4dn4j2-b868df0d",
  task_type: "local_agent",
  subagent_type: "general-purpose",
  description: "Background sleep subagent",
};

/** A ScheduleWakeup of one minute, as `session_crons` lists it. */
const WAKE_UP = {
  id: "e49a9f5d",
  schedule: "32 8 * * *",
  recurring: false,
  prompt: "Reply with the single word DONE.",
};

/**
 * Without `crons` the input has no `session_crons`, as from a Claude Code that
 * predates the field. `background_tasks` stays empty: the report takes the
 * tasks from `background_tasks_changed`.
 */
const stop = (crons?: (typeof WAKE_UP)[]) => ({
  stop: {
    session_id: "test-session",
    transcript_path: "/test/transcript.jsonl",
    cwd: "/test",
    prompt_id: "cc99b846-f9ea-4208-8a3c-c93dc1b8e69e",
    permission_mode: "default",
    effort: { level: "medium" },
    hook_event_name: "Stop",
    stop_hook_active: false,
    last_assistant_message: "WAITING",
    ...(crons && { background_tasks: [], session_crons: crons }),
  },
});

const ECHO = { echo: true };
/** Keeps the stream open, as a Claude Code process that waits for the next prompt does. */
const OPEN = { until: new Promise<void>(() => {}) };
const fail = (message: string) => ({ fail: new Error(message) });
const RESULT = successfulResultMessage();
/** The result of a cycle that the end of a background task started. */
const FOLLOW_UP_RESULT = successfulResultMessage({
  origin: { kind: "task-notification", producer: "session-task", runId: "0mx4dn3r3-bdf4ed3e" },
});

/**
 * A `stop` step runs the session's `Stop` hook, as the SDK does when it reads
 * the hook request off the stream. The stream ends after the last step, as the
 * stream of a Claude Code process that ends on its own does.
 */
function stream(agent: ClaudeAcpAgent, input: Pushable<any>, steps: Record<string, unknown>[]) {
  return (async function* () {
    const { value: userMessage } = await input[Symbol.asyncIterator]().next();
    for (const step of steps) {
      if (step === ECHO) {
        yield userEcho(userMessage);
      } else if ("until" in step) {
        await step.until;
      } else if ("fail" in step) {
        throw step.fail;
      } else if ("stop" in step) {
        await agent.sessions["test-session"].sessionState?.stopHook(step.stop as any, undefined, {
          signal: new AbortController().signal,
        });
      } else {
        yield step;
      }
    }
  })();
}

const PROMPT = { sessionId: "test-session", prompt: [{ type: "text" as const, text: "prompt" }] };

async function session(clientCapabilities: ClientCapabilities, steps: Record<string, unknown>[]) {
  const reports: unknown[] = [];
  const client = {
    sessionUpdate: async (notification: any) => {
      if (notification.update._meta?.jetbrains?.air?.sessionState !== undefined) {
        reports.push(notification);
      }
    },
  } as unknown as AcpClient;
  const agent = new ClaudeAcpAgent(client, { log: () => {}, error: () => {} });
  await agent.initialize({ protocolVersion: 1, clientCapabilities });
  const input = new Pushable<any>();
  agent.sessions["test-session"] = mockSessionState(
    { query: wrapQuery(stream(agent, input, steps)), input },
    agent,
  );
  return { agent, reports };
}

async function run(clientCapabilities: ClientCapabilities, steps: Record<string, unknown>[]) {
  const { agent, reports } = await session(clientCapabilities, steps);
  await agent.prompt(PROMPT);
  // The reports after the result go out when the consumer reads on.
  await agent.sessions["test-session"]?.consumer;
  return reports;
}

const ENDED = { state: "ended" };

const report = (sessionState: Record<string, unknown>) => ({
  sessionId: "test-session",
  update: {
    sessionUpdate: "session_info_update",
    _meta: { jetbrains: { air: { version: 1, sessionState } } },
  },
});

describe("the session state report", () => {
  it.each([
    {
      name: "reports each state, and an empty list at an idle with no work pending",
      steps: [state("running"), ECHO, state("requires_action"), state("running"), stop([]), RESULT],
      idle: { state: "idle", background: [] },
      before: [{ state: "running" }, { state: "requires_action" }, { state: "running" }],
    },
    {
      name: "lists the live background tasks and the scheduled wake-ups at idle",
      steps: [state("running"), ECHO, liveTasks(SHELL, SUBAGENT), stop([WAKE_UP]), RESULT],
      idle: {
        state: "idle",
        background: [
          { type: "shell", title: "Wait 25 seconds in background" },
          { type: "local_agent", title: "Background sleep subagent" },
          { type: "scheduled", title: "Reply with the single word DONE." },
        ],
      },
    },
    {
      name: "replaces the tasks with each task list",
      steps: [state("running"), ECHO, liveTasks(SHELL, SUBAGENT), liveTasks(), stop([]), RESULT],
      idle: { state: "idle", background: [] },
    },
    {
      name: "leaves out a task that is not activity",
      steps: [
        state("running"),
        ECHO,
        liveTasks(SHELL, { ...SUBAGENT, ambient: true }),
        stop([]),
        RESULT,
      ],
      idle: {
        state: "idle",
        background: [{ type: "shell", title: "Wait 25 seconds in background" }],
      },
    },
    {
      name: "has no list when the model cycle ran no Stop hook",
      steps: [state("running"), ECHO, liveTasks(SHELL), RESULT],
      idle: { state: "idle" },
    },
    {
      name: "has no list when the Stop hook input has no session_crons",
      steps: [state("running"), ECHO, liveTasks(SHELL), stop(), RESULT],
      idle: { state: "idle" },
    },
    {
      name: "takes the wake-ups of the last result when two cycles end before one idle",
      steps: [state("running"), ECHO, stop([WAKE_UP]), RESULT, stop([]), FOLLOW_UP_RESULT],
      idle: { state: "idle", background: [] },
    },
    {
      name: "has no list when the last of two cycles ran no Stop hook",
      steps: [state("running"), ECHO, stop([]), RESULT, FOLLOW_UP_RESULT],
      idle: { state: "idle" },
    },
  ])("$name", async ({ steps, idle, before = [{ state: "running" }] }) => {
    const reports = await run(air("sessionState"), [...steps, state("idle")]);

    expect(reports).toEqual([...before, idle, ENDED].map(report));
  });

  it("has no list at an idle whose cycle sent no result", async () => {
    const reports = await run(air("sessionState"), [
      state("running"),
      ECHO,
      stop([]),
      RESULT,
      state("idle"),
      // A cycle that an interrupt ended before its result.
      state("running"),
      state("idle"),
    ]);

    expect(reports.slice(2)).toEqual([{ state: "running" }, { state: "idle" }, ENDED].map(report));
  });

  it("sends no report to a client that did not declare the capability", async () => {
    const reports = await run(air(), [
      state("running"),
      ECHO,
      liveTasks(SHELL),
      stop([WAKE_UP]),
      RESULT,
      state("idle"),
    ]);

    expect(reports).toEqual([]);
  });

  it.each([
    { name: "ends", steps: [state("running")], refusal: "session has ended" },
    {
      name: "fails",
      steps: [state("running"), ECHO, fail("stream decode error")],
      refusal: "stream decode error",
    },
    {
      name: "dies",
      steps: [state("running"), ECHO, fail("Claude Code process terminated by signal SIGKILL")],
      refusal: "exited unexpectedly",
    },
  ])(
    "refuses the prompt and reports `ended` once when the stream of Claude Code $name",
    async ({ steps, refusal }) => {
      const { agent, reports } = await session(air("sessionState"), steps);

      await expect(agent.prompt(PROMPT)).rejects.toThrow(refusal);

      expect(reports).toEqual([{ state: "running" }, ENDED].map(report));
    },
  );

  it.each([
    { name: "ends", then: [] },
    { name: "fails", then: [fail("Query closed")] },
  ])("reports no end of a stream that $name after the adapter closed it", async ({ then }) => {
    let close!: () => void;
    const closed = new Promise<void>((resolve) => (close = resolve));
    const { agent, reports } = await session(air("sessionState"), [
      state("running"),
      ECHO,
      stop([]),
      RESULT,
      state("idle"),
      { until: closed },
      ...then,
    ]);
    await agent.prompt(PROMPT);
    await vi.waitFor(() => expect(reports).toHaveLength(2));
    const held = agent.sessions["test-session"];
    const reader = held.consumer;

    // The first step of each restart of a query (a rewind, a provider change, a sign-out).
    (agent as any).closeQueryStream(held);
    close();
    await reader;

    expect(reports).toEqual([{ state: "running" }, { state: "idle", background: [] }].map(report));
  });

  it("reports no end of a session that the client closes", async () => {
    const { agent, reports } = await session(air("sessionState"), [
      state("running"),
      ECHO,
      stop([]),
      RESULT,
      state("idle"),
      OPEN,
    ]);
    await agent.prompt(PROMPT);
    await vi.waitFor(() => expect(reports).toHaveLength(2));
    const reader = agent.sessions["test-session"].consumer;

    await agent.closeSession({ sessionId: "test-session" });
    await reader;

    expect(reports).toEqual([{ state: "running" }, { state: "idle", background: [] }].map(report));
  });
});
