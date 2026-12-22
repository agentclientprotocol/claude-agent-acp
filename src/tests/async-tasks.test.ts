import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import type { AcpSessionNotification } from "../acp-subagents.js";
import {
  AsyncTaskRuntime,
  backgroundBashTaskFromToolResult,
  clientSupportsAsyncTasks,
} from "../async-tasks.js";

const result = (aborted: boolean, origin?: { kind: string }) =>
  ({
    type: "result",
    terminal_reason: aborted ? "aborted_streaming" : "completed",
    origin,
  }) as unknown as Extract<SDKMessage, { type: "result" }>;

describe("AsyncTaskRuntime", () => {
  it("keeps an autonomous turn open across the SDK task list and fails it at shutdown", async () => {
    const updates: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "root", async (notification) => {
      updates.push(notification);
    });

    await runtime.autonomousTurnStarted();
    await runtime.autonomousTurnStarted();
    await runtime.backgroundTasksChanged([]);
    expect(runtime.autonomousTurnOpen).toBe(true);
    await runtime.finishAll("failed");

    expect(runtime.autonomousTurnOpen).toBe(false);
    expect(
      updates.map(({ update }) => (update as { state?: string }).state ?? update.sessionUpdate),
    ).toEqual(["async_task_spawned", "failed"]);
  });

  // [aborted, answersPrompt] per result, in stream order.
  it.each([
    ["an aborted result that names no waiting prompt", false, [[true, false]], [true]],
    ["a non-aborted result", false, [[false, false]], [false]],
    ["an aborted result that names a waiting prompt", false, [[true, true]], [false]],
    [
      "only the first result",
      false,
      [
        [false, false],
        [true, false],
      ],
      [false, false],
    ],
    ["a failed interrupt", true, [[true, false]], [false]],
  ] as const)("owes the stopped turn's result to %s", (_name, failed, results, expected) => {
    const runtime = new AsyncTaskRuntime(true, "root", async () => {});
    runtime.autonomousTurnInterrupting();
    if (failed) runtime.autonomousTurnInterruptFailed();

    expect(
      results.map(([aborted, answers]) => runtime.startedByClaudeCode(result(aborted), answers)),
    ).toEqual(expected);
  });

  it("clears the debt on a result with an autonomous origin", () => {
    const runtime = new AsyncTaskRuntime(true, "root", async () => {});
    runtime.autonomousTurnInterrupting();

    expect(runtime.startedByClaudeCode(result(false, { kind: "task-notification" }), false)).toBe(
      true,
    );
    expect(runtime.startedByClaudeCode(result(true), false)).toBe(false);
  });

  it("recovers a background Bash task from its structured tool result", async () => {
    const updates: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "root", async (notification) => {
      updates.push(notification);
    });
    const task = backgroundBashTaskFromToolResult(
      [
        {
          type: "tool_result",
          tool_use_id: "bash-tool",
          content:
            "Command running in background with ID: bpux8xmfg. Output is being written to: /private/tmp/claude/tasks/bpux8xmfg.output. You will be notified when it completes.",
        },
      ],
      { backgroundTaskId: "bpux8xmfg", stdout: "", stderr: "" },
      {
        "bash-tool": {
          name: "Bash",
          input: { command: "npm run build", run_in_background: true },
        },
      },
    );

    expect(task).toEqual({
      taskId: "bpux8xmfg",
      taskType: "local_bash",
      description: "npm run build",
      isBackgrounded: true,
      outputFilePath: "/private/tmp/claude/tasks/bpux8xmfg.output",
      toolCallId: "bash-tool",
      resultText: expect.stringMatching(/^Command running in background/),
    });
    // The SDK can report local_bash before the Bash result proves that it was
    // backgrounded. The structured result must promote that existing task.
    await runtime.taskStarted({
      taskId: "bpux8xmfg",
      taskType: "local_bash",
      description: "Shell",
    });
    await runtime.taskBackgrounded(task!);
    await runtime.taskNotification("bpux8xmfg", "completed", "Build finished");

    expect(updates.map((notification) => notification.update.sessionUpdate)).toEqual([
      "async_task_spawned",
      "async_task_state_update",
    ]);
    expect(updates[0].update).toMatchObject({
      asyncTaskId: "bpux8xmfg",
      name: "npm run build",
      taskType: "shell",
      description: "npm run build",
      showInTranscript: true,
      canStop: true,
      outputFilePath: "/private/tmp/claude/tasks/bpux8xmfg.output",
      toolCallId: "bash-tool",
    });
  });

  it("sends every update of a task to the session that owned its tool call at the spawn", async () => {
    const published: AcpSessionNotification[] = [];
    let owner: string | undefined = "child";
    const runtime = new AsyncTaskRuntime(
      true,
      "root",
      async (notification) => {
        published.push(notification);
      },
      {
        routeOf: (toolCallId) => {
          const sessionId = owner;
          return toolCallId === "child-tool" && sessionId
            ? (notification) => ({ ...notification, sessionId })
            : undefined;
        },
      },
    );

    await runtime.taskStarted({
      taskId: "child-task",
      taskType: "local_bash",
      isBackgrounded: true,
      toolCallId: "child-tool",
    });
    await runtime.taskStarted({
      taskId: "root-task",
      taskType: "local_bash",
      isBackgrounded: true,
      toolCallId: "root-tool",
    });
    owner = "later-child";
    await runtime.taskProgress({ taskId: "child-task", summary: "halfway" });
    expect(runtime.claimStop("child-task")).toBe(true);
    await runtime.taskStopped("child-task");
    await runtime.taskNotification("root-task", "completed");

    expect(
      published.map(({ sessionId, update }) => [
        sessionId,
        update.sessionUpdate,
        "asyncTaskId" in update ? update.asyncTaskId : undefined,
      ]),
    ).toEqual([
      ["child", "async_task_spawned", "child-task"],
      ["root", "async_task_spawned", "root-task"],
      ["child", "async_task_progress", "child-task"],
      ["child", "async_task_state_update", "child-task"],
      ["child", "agent_message_chunk", undefined],
      ["root", "async_task_state_update", "root-task"],
    ]);
  });

  it("publishes a stopped terminal after a task-specific stop", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.taskStarted({
      taskId: "task-1",
      taskType: "local_workflow",
      description: "Build generated assets",
      toolCallId: "workflow-tool",
    });
    expect(runtime.canStop("task-1")).toBe(true);
    expect(runtime.claimStop("task-1")).toBe(true);
    expect(runtime.claimStop("task-1")).toBe(false);

    await runtime.taskStopped("task-1");
    await runtime.taskStopped("task-1");

    expect(runtime.canStop("task-1")).toBe(false);
    expect(published.map(({ update }) => update.sessionUpdate)).toEqual([
      "async_task_spawned",
      "async_task_state_update",
      "agent_message_chunk",
    ]);
    expect(published[1]?.update).toMatchObject({
      asyncTaskId: "task-1",
      state: "stopped",
    });
    // The panel drops a stopped task immediately; a summary there is unread.
    expect(published[1]?.update).not.toHaveProperty("summary");
    expect(published.at(-1)?.update).toMatchObject({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "\n\n> **Task stopped by user:** Build generated assets.\n\n",
      },
    });
  });

  it("acknowledges a stop as a live notice for a client on the notice contract", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(
      true,
      "session",
      async (notification) => {
        published.push(notification);
      },
      { notices: true },
    );

    await runtime.taskStarted({
      taskId: "task-1",
      taskType: "local_workflow",
      description: "Build generated assets",
      toolCallId: "workflow-tool",
    });
    await runtime.taskStopped("task-1");
    await runtime.taskStopped("task-1");

    // The acknowledgement of a user action is transient by nature: it need not
    // become conversation history when the client can show it live.
    expect(published.map(({ update }) => update.sessionUpdate)).toEqual([
      "async_task_spawned",
      "async_task_state_update",
      "notice",
    ]);
    expect(published.at(-1)?.update).toEqual({
      sessionUpdate: "notice",
      severity: "info",
      title: "Task stopped by user",
      description: "Build generated assets.",
    });
  });

  it("still announces a stop whose SDK notification landed first", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.taskStarted({
      taskId: "task-1",
      taskType: "local_bash",
      description: "npm run build",
      isBackgrounded: true,
      toolCallId: "bash-tool",
    });
    expect(runtime.claimStop("task-1")).toBe(true);
    // The SDK kills the process and reports it before `stopTask` resolves, so
    // the task is already terminal by the time the stop path resumes. The
    // acknowledgement is still owed to the user who clicked.
    await runtime.taskNotification({ taskId: "task-1", status: "killed" });
    await runtime.taskStopped("task-1");

    expect(published.map(({ update }) => update.sessionUpdate)).toEqual([
      "async_task_spawned",
      "async_task_state_update",
      "agent_message_chunk",
    ]);
    expect(published.at(-1)?.update).toMatchObject({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "\n\n> **Task stopped by user:** npm run build.\n\n" },
    });
  });

  it("announces a stop for a panel-only task too", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    // A background Bash task is panel-only because its tool call already draws
    // it in the transcript. That must not swallow the stop acknowledgement --
    // it is the only signal the user gets that their click landed.
    await runtime.taskStarted({
      taskId: "task-1",
      taskType: "local_bash",
      description: "npm run build",
      isBackgrounded: true,
      skipTranscript: true,
      toolCallId: "bash-tool",
    });
    expect(runtime.claimStop("task-1")).toBe(true);
    await runtime.taskStopped("task-1");

    expect(published[0]?.update).toMatchObject({
      sessionUpdate: "async_task_spawned",
      showInTranscript: false,
    });
    expect(published.at(-1)?.update).toMatchObject({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "\n\n> **Task stopped by user:** npm run build.\n\n" },
    });
  });

  it("correlates a background Bash result inside a batched structured message", () => {
    const toolUseResult = { backgroundTaskId: "task-1" };
    const tools = {
      read: { name: "Read", input: { file_path: "package.json" } },
      bash: { name: "Bash", input: { command: "npm run build" } },
    };

    expect(
      backgroundBashTaskFromToolResult(
        [
          { type: "tool_result", tool_use_id: "read", content: "package" },
          {
            type: "tool_result",
            tool_use_id: "bash",
            content: [
              { type: "text", text: "Command running. Output is being written to: " },
              {
                type: "text",
                text: "/private/tmp/claude/tasks/task-1.output. You will be notified when done.",
              },
            ],
          },
        ],
        toolUseResult,
        tools,
      ),
    ).toMatchObject({
      taskId: "task-1",
      toolCallId: "bash",
      description: "npm run build",
      outputFilePath: "/private/tmp/claude/tasks/task-1.output",
    });
  });

  // The four texts by which Claude Code 2.1.287 reports a background command.
  const backgroundTexts = (id: string, path: string) => [
    `Command was manually backgrounded by user with ID: ${id}. Output is being written to: ${path}.`,
    `Command was moved to the background (ID: ${id}) so that a message could be sent. Output is being written to: ${path}.`,
    `Command did not complete within its 120s timeout and was moved to the background (ID: ${id}). Output is being written to: ${path}.`,
    `Command running in background with ID: ${id}. Output is being written to: ${path}. You will be notified when it completes.`,
  ];

  it("creates no task from the text of a foreground tool result", async () => {
    const tools = { bash: { name: "Bash", input: { command: "sed -n 1,40p src/async-tasks.ts" } } };
    const texts = [
      ...backgroundTexts("bg1", "/tmp/tasks/bg1.output"),
      'const marker = "Command running in background with ID: ";\n  const start = text',
      "Command running in background with ID: You will be notified when it.",
      "Command running in background with ID: ${e}. Output is being written to: ${Sp(e)}.",
    ];
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    for (const text of texts) {
      const content = [{ type: "tool_result", tool_use_id: "bash", content: text }];
      expect(backgroundBashTaskFromToolResult(content, undefined, tools)).toBeUndefined();
      await runtime.toolResults(content);
    }
    await runtime.releaseHeld();

    expect(published).toEqual([]);
    expect(runtime.isBackgroundedToolCall("bash")).toBe(false);
  });

  describe("output path from the tool result of a known task", () => {
    const path = "/private/tmp/claude-501/project/session/tasks/bq7x.output";
    const started = {
      task_id: "bq7x",
      task_type: "local_bash",
      description: "npm test",
      tool_use_id: "bash",
    };
    const runtime = () => {
      const published: AcpSessionNotification[] = [];
      return {
        published,
        runtime: new AsyncTaskRuntime(true, "session", async (notification) => {
          published.push(notification);
        }),
      };
    };
    const result = (text: string) => [{ type: "tool_result", tool_use_id: "bash", content: text }];

    it.each(backgroundTexts("bq7x", path).map((text, index) => [index + 1, text]))(
      "takes the path of format %i when the tool result comes first",
      async (_, text) => {
        const { runtime: tasks, published } = runtime();
        await tasks.toolResults(result(text as string));
        await tasks.taskStarted({ ...started, is_backgrounded: true });

        expect(published[0]?.update).toMatchObject({
          sessionUpdate: "async_task_spawned",
          outputFilePath: path,
        });
      },
    );

    it.each(backgroundTexts("bq7x", path).map((text, index) => [index + 1, text]))(
      "takes the path of format %i when the task goes to the background first",
      async (_, text) => {
        const { runtime: tasks, published } = runtime();
        // The order of a command that hits its timeout.
        await tasks.taskStarted({ ...started, is_backgrounded: false });
        await tasks.taskUpdated({ task_id: "bq7x", patch: { is_backgrounded: true } });
        expect(tasks.isBackgroundedToolCall("bash")).toBe(true);
        await tasks.toolResults(result(text as string));
        await tasks.taskNotification({ task_id: "bq7x", status: "completed", tool_use_id: "bash" });

        expect(published.map(({ update }) => update)).toEqual([
          expect.not.objectContaining({ outputFilePath: expect.anything() }),
          { sessionUpdate: "async_task_progress", asyncTaskId: "bq7x", outputFilePath: path },
          { sessionUpdate: "async_task_state_update", asyncTaskId: "bq7x", state: "completed" },
        ]);
      },
    );

    const windowsPath =
      "C:\\Users\\John Doe\\AppData\\Local\\Temp\\claude-0\\C--work-my-repo\\" +
      "5f0c2a1e-session\\tasks\\bq7x.output";
    const posixPath = "/Users/John Doe/Library/Caches/claude-501/my repo/session/tasks/bq7x.output";
    const spacedCases = [
      ...backgroundTexts("bq7x", windowsPath).map((text, index) => [
        `Windows format ${index + 1}`,
        text,
        windowsPath,
      ]),
      ...backgroundTexts("bq7x", posixPath).map((text, index) => [
        `POSIX format ${index + 1}`,
        text,
        posixPath,
      ]),
      [
        "Windows path with forward slashes",
        "Output is being written to: C:/Users/John Doe/Temp/tasks/bq7x.output.",
        "C:/Users/John Doe/Temp/tasks/bq7x.output",
      ],
      [
        "UNC path",
        "Output is being written to: \\\\server\\share\\my tasks\\tasks\\bq7x.output",
        "\\\\server\\share\\my tasks\\tasks\\bq7x.output",
      ],
    ];

    it.each(spacedCases)("takes a path with spaces: %s", async (_, text, expected) => {
      const { runtime: tasks, published } = runtime();
      await tasks.toolResults(result(text));
      await tasks.taskStarted({ ...started, is_backgrounded: true });

      // The sentence period after the path is not part of it.
      expect(published[0]?.update).toMatchObject({ outputFilePath: expected });
    });

    it.each(spacedCases)(
      "takes a path with spaces when the task comes first: %s",
      async (_, text, expected) => {
        const { runtime: tasks, published } = runtime();
        await tasks.taskStarted({ ...started, is_backgrounded: true });
        await tasks.toolResults(result(text));

        expect(published[1]?.update).toEqual({
          sessionUpdate: "async_task_progress",
          asyncTaskId: "bq7x",
          outputFilePath: expected,
        });
      },
    );

    it.each([
      ["another task", "bash", backgroundTexts("other", "/tmp/tasks/other.output")[3]],
      ["another tool call", "read", "Output is being written to: /tmp/tasks/bq7x.output."],
      ["a longer extension", "bash", "Output is being written to: /tmp/tasks/bq7x.outputs."],
      ["a file after the suffix", "bash", "Output is being written to: /tmp/tasks/bq7x.output.txt"],
      ["no colon and space boundary", "bash", "see /tmp/tasks/bq7x.output"],
      ["a relative path", "bash", "Output is being written to: tmp/tasks/bq7x.output."],
      ["a path across a line", "bash", "Output: /tmp\n/claude/tasks/bq7x.output"],
      ["a task id that only ends the same", "bash", "Output: /tmp/tasks/xbq7x.output"],
    ])("does not take the path of %s", async (_, toolUseId, text) => {
      const { runtime: tasks, published } = runtime();
      await tasks.toolResults([{ type: "tool_result", tool_use_id: toolUseId, content: text }]);
      await tasks.taskStarted({ ...started, is_backgrounded: true });

      expect(published[0]?.update).not.toHaveProperty("outputFilePath");
    });

    it("does not glue two paths on one line", async () => {
      const line = (b1: string) => [
        {
          type: "tool_result",
          tool_use_id: "bash",
          content: `files: /a/tasks/b0.output ${b1}`,
        },
      ];
      const b1 = { ...started, task_id: "b1", is_backgrounded: true };

      const glued = runtime();
      await glued.runtime.toolResults(line("/b/tasks/b1.output"));
      await glued.runtime.taskStarted(b1);
      expect(glued.published[0]?.update).not.toHaveProperty("outputFilePath");

      const separated = runtime();
      await separated.runtime.toolResults(line("and output: /b/tasks/b1.output."));
      await separated.runtime.taskStarted(b1);
      expect(separated.published[0]?.update).toMatchObject({
        outputFilePath: "/b/tasks/b1.output",
      });
    });

    it("reads a long text without a boundary in linear time", async () => {
      const { runtime: tasks, published } = runtime();
      const text = "/private/tmp/claude/project/session/tasks/bX.output\n".repeat(42_000);
      expect(text.length).toBeGreaterThan(2_000_000);

      const startedAt = performance.now();
      await tasks.toolResults(result(text));
      await tasks.toolResults(result(text.replaceAll("\n", " ")));
      const elapsed = performance.now() - startedAt;
      await tasks.taskStarted({ ...started, task_id: "bX", is_backgrounded: true });

      expect(elapsed).toBeLessThan(2_000);
      expect(published[0]?.update).not.toHaveProperty("outputFilePath");
    });

    it("lets a structured output path win over the tool result", async () => {
      const { runtime: tasks, published } = runtime();
      await tasks.toolResults(result(backgroundTexts("bq7x", "/tmp/tasks/bq7x.output")[1]));
      await tasks.taskStarted({ ...started, is_backgrounded: true, output_file: path });

      expect(published[0]?.update).toMatchObject({ outputFilePath: path });
    });

    it("sends the output path of the terminal notification after a level close", async () => {
      const { runtime: tasks, published } = runtime();
      await tasks.taskStarted({ ...started, is_backgrounded: true });
      await tasks.backgroundTasksChanged([]);
      await tasks.taskNotification({
        task_id: "bq7x",
        status: "completed",
        tool_use_id: "bash",
        output_file: path,
      });

      expect(published.map(({ update }) => update).slice(1)).toEqual([
        { sessionUpdate: "async_task_state_update", asyncTaskId: "bq7x", state: "stopped" },
        {
          sessionUpdate: "async_task_state_update",
          asyncTaskId: "bq7x",
          state: "completed",
          outputFilePath: path,
        },
      ]);
    });
  });

  it("does not infer a background task without an unambiguous Bash result", () => {
    const toolUseResult = { backgroundTaskId: "task-1" };
    const bash = { bash: { name: "Bash", input: { command: "npm run build" } } };

    expect(backgroundBashTaskFromToolResult([], toolUseResult, bash)).toBeUndefined();
    expect(
      backgroundBashTaskFromToolResult(
        [
          { type: "tool_result", tool_use_id: "bash-1" },
          { type: "tool_result", tool_use_id: "bash-2" },
        ],
        toolUseResult,
        {
          "bash-1": { name: "Bash", input: { command: "first" } },
          "bash-2": { name: "Bash", input: { command: "second" } },
        },
      ),
    ).toBeUndefined();
    expect(
      backgroundBashTaskFromToolResult(
        [{ type: "tool_result", tool_use_id: "read" }],
        toolUseResult,
        { read: { name: "Read", input: {} } },
      ),
    ).toBeUndefined();
    expect(
      backgroundBashTaskFromToolResult(
        [
          {
            type: "tool_result",
            tool_use_id: "bash",
            content:
              "Output is being written to: /private/tmp/claude/tasks/not-task-1.output. You will be notified",
          },
        ],
        toolUseResult,
        bash,
      )?.outputFilePath,
    ).toBeUndefined();
    expect(
      backgroundBashTaskFromToolResult(
        [{ type: "tool_result", tool_use_id: "bash" }],
        [{ backgroundTaskId: "task-1" }, { backgroundTaskId: "task-2" }],
        bash,
      ),
    ).toBeUndefined();
  });

  it("uses a structured result tool id to disambiguate batched Bash results", () => {
    expect(
      backgroundBashTaskFromToolResult(
        [
          { type: "tool_result", tool_use_id: "bash-1", content: "first" },
          { type: "tool_result", tool_use_id: "bash-2", content: "second" },
        ],
        { tool_use_id: "bash-2", background_task_id: "task-2" },
        {
          "bash-1": { name: "Bash", input: { command: "first" } },
          "bash-2": { name: "Bash", input: { command: "second" } },
        },
      ),
    ).toMatchObject({ taskId: "task-2", toolCallId: "bash-2", description: "second" });

    expect(
      backgroundBashTaskFromToolResult(
        [{ type: "tool_result", tool_use_id: "bash-1", content: "first" }],
        { tool_use_id: "read", background_task_id: "task-2" },
        {
          "bash-1": { name: "Bash", input: { command: "first" } },
          read: { name: "Read", input: {} },
        },
      ),
    ).toBeUndefined();
  });

  it("detects the negotiated AIR capability", () => {
    expect(
      clientSupportsAsyncTasks({
        _meta: { jetbrains: { air: { version: 1, capabilities: ["asyncTasks"] } } },
      }),
    ).toBe(true);
    expect(clientSupportsAsyncTasks({})).toBe(false);
  });

  it("publishes one durable lifecycle with progress and a terminal state", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.taskStarted({
      taskId: "task-1",
      taskType: "local_workflow",
      description: "Build generated assets",
      workflowName: "assets",
    });
    await runtime.taskProgress({
      taskId: "task-1",
      summary: "Generated 3 files",
      lastToolName: "Write",
      usage: { total_tokens: 12, tool_uses: 3, duration_ms: 500 },
    });
    await runtime.taskUpdated("task-1", { status: "paused" });
    await runtime.taskUpdated("task-1", { status: "running" });
    await runtime.taskNotification("task-1", "completed", "Done");
    await runtime.taskProgress({ taskId: "task-1", summary: "late" });
    await runtime.taskNotification("task-1", "failed", "duplicate terminal");

    expect(published.map((notification) => notification.update.sessionUpdate)).toEqual([
      "async_task_spawned",
      "async_task_progress",
      "async_task_state_update",
      "async_task_state_update",
      "async_task_state_update",
    ]);
    expect(published[0]?.update).toMatchObject({
      asyncTaskId: "task-1",
      name: "assets",
      taskType: "workflow",
      showInTranscript: true,
    });
    expect(published[1]?.update).toMatchObject({
      summary: "Generated 3 files",
      usage: { totalTokens: 12, toolUses: 3, durationMs: 500 },
    });
    expect(published.at(-1)?.update).toMatchObject({ state: "completed", summary: "Done" });
  });

  it("waits until foreground shell work is backgrounded and excludes subagents", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.taskStarted({
      taskId: "foreground-shell",
      taskType: "local_bash",
      description: "Read one file",
    });
    await runtime.taskNotification("foreground-shell", "completed", "Done");
    await runtime.taskStarted({
      taskId: "shell",
      taskType: "local_bash",
      description: "Run tests",
      toolCallId: "bash-tool",
    });
    await runtime.taskStarted({
      taskId: "agent",
      taskType: "local_agent",
      description: "Research",
      subagentType: "Explore",
    });
    await runtime.taskStarted({
      task_id: "agent-without-subtype",
      task_type: "local_agent",
      description: "Research",
      is_backgrounded: true,
    });
    expect(published).toEqual([]);

    await runtime.taskUpdated("shell", { isBackgrounded: true });
    expect(published).toHaveLength(1);
    expect(published[0]?.update).toMatchObject({ asyncTaskId: "shell", taskType: "shell" });
  });

  it("normalizes snake_case SDK task events and propagates a late output file", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.taskStarted({
      task_id: "shell",
      task_type: "local_bash",
      description: "Run build",
      is_backgrounded: true,
      tool_use_id: "bash-tool",
    });
    await runtime.taskProgress({
      task_id: "shell",
      last_tool_name: "Bash",
      usage: { totalTokens: 2, toolUses: 1, durationMs: 50 },
    });
    await runtime.taskNotification({
      task_id: "shell",
      status: "completed",
      summary: "Done",
      output_file: "/tmp/tasks/shell.output",
    });

    expect(published[0]?.update).toMatchObject({
      asyncTaskId: "shell",
      taskType: "shell",
      toolCallId: "bash-tool",
    });
    expect(published[1]?.update).toMatchObject({
      lastToolName: "Bash",
      usage: { totalTokens: 2, toolUses: 1, durationMs: 50 },
    });
    expect(published[2]?.update).toMatchObject({
      state: "completed",
      summary: "Done",
      outputFilePath: "/tmp/tasks/shell.output",
    });
  });

  it("keeps a terminal tombstone until a late Bash result proves the task was backgrounded", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.taskNotification({
      task_id: "fast-shell",
      status: "completed",
      summary: "Already done",
      output_file: "/tmp/tasks/fast-shell.output",
    });
    expect(published).toEqual([]);

    await runtime.taskBackgrounded({
      taskId: "fast-shell",
      taskType: "local_bash",
      description: "Fast build",
      isBackgrounded: true,
      toolCallId: "bash-tool",
    });
    await runtime.taskUpdated("fast-shell", { status: "running" });

    expect(published.map((notification) => notification.update.sessionUpdate)).toEqual([
      "async_task_spawned",
      "async_task_state_update",
    ]);
    expect(published[0]?.update).toMatchObject({
      description: "Fast build",
      outputFilePath: "/tmp/tasks/fast-shell.output",
    });
    // The spawn carried the output path and the tool call. The state does not repeat them.
    expect(published[1]?.update).toEqual({
      sessionUpdate: "async_task_state_update",
      asyncTaskId: "fast-shell",
      state: "completed",
      summary: "Already done",
    });
  });

  it("sends only the progress fields that changed", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });
    await runtime.taskStarted({
      task_id: "shell",
      task_type: "local_bash",
      description: "Build",
      isBackgrounded: true,
      tool_use_id: "bash-tool",
    } as any);
    await runtime.taskProgress({ task_id: "shell", description: "Build", summary: "Step 1" });
    await runtime.taskProgress({ task_id: "shell", description: "Build", summary: "Step 1" });
    await runtime.taskProgress({ task_id: "shell", description: "Build", summary: "Step 2" });

    expect(published.slice(1).map((notification) => notification.update)).toEqual([
      { sessionUpdate: "async_task_progress", asyncTaskId: "shell", summary: "Step 1" },
      { sessionUpdate: "async_task_progress", asyncTaskId: "shell", summary: "Step 2" },
    ]);
  });

  it("retains a terminal task_updated tombstone until background promotion", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.taskUpdated({
      task_id: "fast-shell",
      patch: { status: "failed", error: "boom" },
    });
    await runtime.taskBackgrounded({
      task_id: "fast-shell",
      task_type: "local_bash",
      description: "Fast build",
      is_backgrounded: true,
    });

    expect(published.map((notification) => notification.update.sessionUpdate)).toEqual([
      "async_task_spawned",
      "async_task_state_update",
    ]);
    expect(published[1]?.update).toMatchObject({ state: "failed", summary: "boom" });
  });

  it("publishes a mutable output path after an already announced task", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.taskStarted({
      taskId: "shell",
      taskType: "local_bash",
      description: "Build",
      isBackgrounded: true,
      toolCallId: "bash-tool",
    });
    await runtime.taskUpdated("shell", { output_file: "/tmp/tasks/one.output" });
    await runtime.taskUpdated("shell", { outputFilePath: "/tmp/tasks/two.output" });

    expect(published.slice(1).map((notification) => notification.update)).toEqual([
      expect.objectContaining({
        sessionUpdate: "async_task_progress",
        outputFilePath: "/tmp/tasks/one.output",
      }),
      expect.objectContaining({
        sessionUpdate: "async_task_progress",
        outputFilePath: "/tmp/tasks/two.output",
      }),
    ]);
  });

  it("holds the spawn until the Bash result brings the tool id", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.taskStarted({
      task_id: "shell",
      task_type: "local_bash",
      description: "Build",
      is_backgrounded: true,
    });
    expect(published).toEqual([]);
    await runtime.taskBackgrounded({
      task_id: "shell",
      task_type: "local_bash",
      description: "Build",
      is_backgrounded: true,
      tool_use_id: "bash-tool",
    });

    expect(published.map(({ update }) => update)).toEqual([
      expect.objectContaining({ sessionUpdate: "async_task_spawned", toolCallId: "bash-tool" }),
    ]);
  });

  it("publishes a tool id that arrives after the turn released the spawn", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.taskStarted({
      task_id: "shell",
      task_type: "local_bash",
      description: "Build",
      is_backgrounded: true,
    });
    await runtime.releaseHeld();
    await runtime.taskBackgrounded({
      task_id: "shell",
      task_type: "local_bash",
      description: "Build",
      is_backgrounded: true,
      tool_use_id: "bash-tool",
    });

    expect(published[0]?.update).not.toHaveProperty("toolCallId");
    expect(published[1]?.update).toMatchObject({
      sessionUpdate: "async_task_progress",
      asyncTaskId: "shell",
      toolCallId: "bash-tool",
    });
  });

  it("reconciles foreground promotion and a lost terminal edge from the live task level", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.taskStarted({
      task_id: "shell",
      task_type: "local_bash",
      description: "Build",
      is_backgrounded: false,
    });
    await runtime.backgroundTasksChanged({
      tasks: [{ task_id: "shell", task_type: "local_bash", description: "Build" }],
    });
    await runtime.backgroundTasksChanged([]);

    expect(published.map((notification) => notification.update.sessionUpdate)).toEqual([
      "async_task_spawned",
      "async_task_state_update",
    ]);
    expect(published[1]?.update).toMatchObject({ state: "stopped" });

    // The level is deliberately best-effort: an authoritative edge that was
    // merely ordered after it may correct the terminal state.
    await runtime.taskNotification("shell", "completed", "Done");
    expect(published[2]?.update).toMatchObject({ state: "completed", summary: "Done" });
  });

  it("lets the terminal edge win when the live level is ordered before it", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.taskStarted({
      task_id: "shell",
      task_type: "local_bash",
      description: "Build",
      is_backgrounded: true,
    });
    await runtime.backgroundTasksChanged([]);
    await runtime.taskNotification("shell", "completed", "Done");

    expect(published.map((notification) => notification.update.sessionUpdate)).toEqual([
      "async_task_spawned",
      "async_task_state_update",
      "async_task_state_update",
    ]);
    expect(published[1]?.update).toMatchObject({ state: "stopped" });
    expect(published[2]?.update).toMatchObject({ state: "completed", summary: "Done" });
  });

  it("heals a lone lost terminal edge at the replace-level boundary", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.taskStarted({
      task_id: "shell",
      task_type: "local_bash",
      description: "Build",
      is_backgrounded: true,
    });
    await runtime.backgroundTasksChanged([]);

    expect(published.at(-1)?.update).toMatchObject({
      sessionUpdate: "async_task_state_update",
      asyncTaskId: "shell",
      state: "stopped",
    });
  });

  it("recovers a live task whose task_started edge was lost", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.backgroundTasksChanged([
      { task_id: "lost-start", task_type: "local_bash", description: "Build" },
    ]);
    // The level carries no tool call id. The spawn waits for the end of the turn.
    expect(published).toEqual([]);
    await runtime.releaseHeld();

    expect(published[0]?.update).toMatchObject({
      sessionUpdate: "async_task_spawned",
      asyncTaskId: "lost-start",
      taskType: "shell",
      description: "Build",
      showInTranscript: false,
    });
  });

  it("keeps level-only recovery panel-only when task_started arrives late", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.backgroundTasksChanged([
      { task_id: "lost-start", task_type: "local_workflow", description: "Build assets" },
    ]);
    await runtime.taskStarted({
      task_id: "lost-start",
      task_type: "local_workflow",
      workflow_name: "assets",
      description: "Build generated assets",
      skip_transcript: true,
      is_backgrounded: true,
    });
    await runtime.releaseHeld();

    expect(published).toHaveLength(1);
    expect(published[0]?.update).toMatchObject({
      sessionUpdate: "async_task_spawned",
      asyncTaskId: "lost-start",
      // The held spawn takes the name of the late task_started.
      name: "assets",
      showInTranscript: false,
    });
  });

  it("sends the changed fields again when a retry follows a failed send", async () => {
    const published: AcpSessionNotification[] = [];
    let failNext = false;
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      if (failNext) {
        failNext = false;
        throw new Error("client disconnected");
      }
      published.push(notification);
    });
    await runtime.taskStarted({
      task_id: "build",
      task_type: "local_bash",
      description: "build",
      is_backgrounded: true,
      tool_use_id: "bash-tool",
    });

    failNext = true;
    await expect(
      runtime.taskNotification("build", "completed", "Done", "/tmp/build.output"),
    ).rejects.toThrow("client disconnected");
    await runtime.taskNotification("build", "completed", "Done", "/tmp/build.output");

    expect(published.at(-1)?.update).toMatchObject({
      sessionUpdate: "async_task_state_update",
      state: "completed",
      outputFilePath: "/tmp/build.output",
    });
  });

  it("finishes remaining tasks and can retry a task whose terminal publication failed", async () => {
    const published: AcpSessionNotification[] = [];
    let failFirstTask = true;
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      if (
        failFirstTask &&
        notification.update.sessionUpdate === "async_task_state_update" &&
        notification.update.asyncTaskId === "first"
      ) {
        failFirstTask = false;
        throw new Error("client disconnected");
      }
      published.push(notification);
    });
    for (const taskId of ["first", "second"]) {
      await runtime.taskStarted({
        task_id: taskId,
        task_type: "local_bash",
        description: taskId,
        is_backgrounded: true,
      });
    }

    await expect(runtime.finishAll("failed")).rejects.toThrow("client disconnected");
    expect(published).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: "async_task_state_update",
            asyncTaskId: "second",
            state: "failed",
          }),
        }),
      ]),
    );

    await expect(runtime.finishAll("failed")).resolves.toBeUndefined();
    const terminalIds = published.flatMap(({ update }) =>
      update.sessionUpdate === "async_task_state_update" ? [update.asyncTaskId] : [],
    );
    expect(terminalIds).toEqual(["second", "first"]);
  });

  it("keeps the updates of a held task behind its spawn", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.taskStarted({
      task_id: "workflow",
      task_type: "local_workflow",
      description: "Watch the logs",
    });
    await runtime.taskProgress({ task_id: "workflow", summary: "First line" });
    await runtime.taskUpdated("workflow", { status: "paused" });
    expect(published).toEqual([]);

    await runtime.taskProgress({
      task_id: "workflow",
      summary: "Second line",
      tool_use_id: "workflow-tool",
    });

    expect(published.map(({ update }) => update)).toEqual([
      expect.objectContaining({
        sessionUpdate: "async_task_spawned",
        asyncTaskId: "workflow",
        toolCallId: "workflow-tool",
      }),
      { sessionUpdate: "async_task_progress", asyncTaskId: "workflow", summary: "First line" },
      { sessionUpdate: "async_task_state_update", asyncTaskId: "workflow", state: "paused" },
      { sessionUpdate: "async_task_progress", asyncTaskId: "workflow", summary: "Second line" },
    ]);
  });

  it("sends the spawn without a tool id when a held task ends first", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.taskStarted({
      task_id: "workflow",
      task_type: "local_workflow",
      description: "Build assets",
    });
    await runtime.taskProgress({ task_id: "workflow", summary: "Half done" });
    await runtime.taskNotification({ task_id: "workflow", status: "completed", summary: "Done" });

    expect(published.map(({ update }) => update)).toEqual([
      expect.objectContaining({ sessionUpdate: "async_task_spawned", asyncTaskId: "workflow" }),
      { sessionUpdate: "async_task_progress", asyncTaskId: "workflow", summary: "Half done" },
      {
        sessionUpdate: "async_task_state_update",
        asyncTaskId: "workflow",
        state: "completed",
        summary: "Done",
      },
    ]);
    expect(published[0]?.update).not.toHaveProperty("toolCallId");
    await runtime.releaseHeld();
    expect(published).toHaveLength(3);
  });

  it("takes the tool id of the terminal notification of a held task", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.taskStarted({
      task_id: "workflow",
      task_type: "local_workflow",
      description: "Build assets",
    });
    await runtime.taskNotification({
      task_id: "workflow",
      status: "failed",
      tool_use_id: "workflow-tool",
    });

    expect(published.map(({ update }) => update.sessionUpdate)).toEqual([
      "async_task_spawned",
      "async_task_state_update",
    ]);
    expect(published[0]?.update).toMatchObject({ toolCallId: "workflow-tool" });
  });

  it("finishes a held task at shutdown", async () => {
    const published: AcpSessionNotification[] = [];
    const runtime = new AsyncTaskRuntime(true, "session", async (notification) => {
      published.push(notification);
    });

    await runtime.taskStarted({
      task_id: "workflow",
      task_type: "local_workflow",
      description: "Build assets",
    });
    await runtime.finishAll("stopped");

    expect(published.map(({ update }) => update.sessionUpdate)).toEqual([
      "async_task_spawned",
      "async_task_state_update",
    ]);
    expect(published[1]?.update).toMatchObject({ state: "stopped" });
  });

  describe("Monitor tasks", () => {
    const toolNames: Record<string, string> = {
      "monitor-tool": "Monitor",
      "bash-tool": "Bash",
    };
    const monitorRuntime = () => {
      const published: AcpSessionNotification[] = [];
      const runtime = new AsyncTaskRuntime(
        true,
        "session",
        async (notification) => {
          published.push(notification);
        },
        { toolNameOf: (toolCallId) => toolNames[toolCallId] },
      );
      return { runtime, published };
    };

    const updateKinds = (published: AcpSessionNotification[]) =>
      published.map(({ update }) => update.sessionUpdate);
    const MONITOR_SPAWN = {
      sessionUpdate: "async_task_spawned",
      taskType: "monitor",
      showInTranscript: false,
      canStop: false,
    };

    /**
     * Scenario:
     * 1. The SDK starts a `local_bash` task for a Monitor tool call.
     * 2. The task reports progress, then its notification completes it.
     * 3. The client asks to stop the task.
     * Expected:
     * - The spawn is a monitor with no transcript card and no Stop.
     * - Progress and the completed state follow.
     * - `canStop` and `claimStop` are false.
     */
    it("publishes a task that a Monitor tool call started as a monitor", async () => {
      const { runtime, published } = monitorRuntime();

      await runtime.taskStarted({
        task_id: "monitor",
        task_type: "local_bash",
        description: "Watch the logs",
        is_backgrounded: true,
        tool_use_id: "monitor-tool",
      });
      await runtime.taskProgress({ task_id: "monitor", summary: "First line" });
      const stoppable = runtime.canStop("monitor");
      const claimed = runtime.claimStop("monitor");
      await runtime.taskNotification({
        task_id: "monitor",
        status: "completed",
        tool_use_id: "monitor-tool",
      });

      expect(published[0]?.update).toMatchObject({
        ...MONITOR_SPAWN,
        asyncTaskId: "monitor",
        toolCallId: "monitor-tool",
      });
      expect(updateKinds(published)).toEqual([
        "async_task_spawned",
        "async_task_progress",
        "async_task_state_update",
      ]);
      expect(published[2]?.update).toMatchObject({ state: "completed" });
      expect(stoppable).toBe(false);
      expect(claimed).toBe(false);
    });

    /**
     * Scenario:
     * 1. A task starts without a tool call id and is held.
     * 2. A later progress carries the Monitor tool call id.
     * Expected:
     * - The task is spawned as a monitor once the id arrives, not before.
     * - It is not stoppable.
     */
    it("spawns a held task as a monitor when its tool call id names a Monitor", async () => {
      const { runtime, published } = monitorRuntime();

      await runtime.taskStarted({
        task_id: "monitor",
        task_type: "local_workflow",
        description: "Watch the logs",
      });
      await runtime.taskProgress({ task_id: "monitor", summary: "First line" });
      const spawnedBeforeId = published.length;
      await runtime.taskProgress({
        task_id: "monitor",
        summary: "Second line",
        tool_use_id: "monitor-tool",
      });

      expect(spawnedBeforeId).toBe(0);
      expect(published[0]?.update).toMatchObject({ ...MONITOR_SPAWN, toolCallId: "monitor-tool" });
      expect(runtime.canStop("monitor")).toBe(false);
    });

    /**
     * Scenario:
     * 1. A task starts without a tool call id and is held.
     * 2. A notification with the Monitor tool call id completes it.
     * Expected:
     * - The task is spawned as a monitor, then reaches the completed state.
     */
    it("spawns a held task that a Monitor ends as a monitor", async () => {
      const { runtime, published } = monitorRuntime();

      await runtime.taskStarted({ task_id: "monitor", task_type: "local_workflow" });
      await runtime.taskNotification({
        task_id: "monitor",
        status: "completed",
        tool_use_id: "monitor-tool",
      });

      expect(updateKinds(published)).toEqual(["async_task_spawned", "async_task_state_update"]);
      expect(published[0]?.update).toMatchObject(MONITOR_SPAWN);
      expect(published[1]?.update).toMatchObject({ state: "completed" });
    });

    /**
     * Scenario:
     * 1. The SDK starts a `local_monitor` task for a Bash tool call.
     * 2. The SDK reports another `local_monitor` task only in the task level.
     * 3. The turn ends (`releaseHeld`), which spawns the level-only task without a tool call.
     * Expected:
     * - Both tasks are spawned as monitors and neither is stoppable.
     */
    it("spawns a local_monitor task as a monitor", async () => {
      const { runtime, published } = monitorRuntime();

      await runtime.taskStarted({
        task_id: "started",
        task_type: "local_monitor",
        tool_use_id: "bash-tool",
      });
      await runtime.backgroundTasksChanged([
        { task_id: "started", task_type: "local_monitor" },
        { task_id: "level", task_type: "local_monitor" },
      ]);
      await runtime.releaseHeld();

      const spawns = published.map(({ update }) => update);
      expect(spawns).toHaveLength(2);
      expect(spawns[0]).toMatchObject({ ...MONITOR_SPAWN, asyncTaskId: "started" });
      expect(spawns[1]).toMatchObject({ ...MONITOR_SPAWN, asyncTaskId: "level" });
      expect(runtime.canStop("started")).toBe(false);
      expect(runtime.canStop("level")).toBe(false);
    });

    /**
     * Scenario:
     * 1. The SDK starts a background `local_bash` task for a Bash tool call.
     * Expected:
     * - The spawn is a shell that stays in the transcript and can be stopped.
     */
    it("still announces a task of another tool", async () => {
      const { runtime, published } = monitorRuntime();

      await runtime.taskStarted({
        task_id: "shell",
        task_type: "local_bash",
        description: "npm test",
        is_backgrounded: true,
        tool_use_id: "bash-tool",
      });

      expect(published.map(({ update }) => update.sessionUpdate)).toEqual(["async_task_spawned"]);
      expect(published[0]?.update).toMatchObject({
        taskType: "shell",
        showInTranscript: true,
        canStop: true,
      });
      expect(runtime.canStop("shell")).toBe(true);
    });
  });
});
