import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ClientCapabilities } from "@agentclientprotocol/sdk/unstable";
import { AcpClient } from "../../acp-client.js";
import { toAcpNotifications, ToolUseCache } from "../../sdk-to-acp.js";
import { ClientCapabilities as ToolCallCapabilities } from "../../tool-calls/client-capabilities.js";
import {
  backgroundedBashToolCall,
  withMonitorTerminal,
  withRunningTerminal,
  streamedTerminals,
  withStreamedTerminal,
} from "../../tool-calls/background.js";
import { foregroundBashTerminal, liveMonitorTask } from "../../v1/background-work.js";
import { ChangedMetaFilter } from "../../v1/tool-calls/changed-meta-filter.js";
import { ToolCallFieldTracker } from "../../tool-calls/field-tracker.js";
import { AcpToolCallRenderer } from "../../tool-calls/renderer.js";
import { changedTaskPlanEntries, createTaskHook, type TaskState } from "../../tools.js";

const logger = { log: () => {}, error: () => {} };

/**
 * An AIR client with terminal snapshots and no AIR capabilities: it gets the
 * contract and a display copy of the input. A client without `_meta.jetbrains.air`
 * gets the upstream shape instead (see `acp-scenarios.test.ts`).
 */
const terminalAir: ClientCapabilities = {
  _meta: { terminal_output: true, jetbrains: { air: { version: 1, capabilities: [] } } },
};

/** AIR: terminal deltas, and it renders rawInput itself. */
const air: ClientCapabilities = {
  _meta: {
    terminal_output: true,
    terminal_output_delta: true,
    jetbrains: {
      air: {
        version: 1,
        capabilities: ["diffPatch", "rawInputRendering", "planFile"],
      },
    },
  },
};

/** An AIR client with neither a terminal nor AIR capabilities. */
const plainAir: ClientCapabilities = {
  _meta: { jetbrains: { air: { version: 1, capabilities: [] } } },
};

function report(
  capabilities: ClientCapabilities,
  name: string,
  input: Record<string, unknown>,
  result?: { content: unknown; is_error?: boolean; structured?: unknown },
) {
  const cache: ToolUseCache = {};
  const map = (chunk: unknown, role: "assistant" | "user", toolUseResult?: unknown) =>
    toAcpNotifications([chunk] as any, role, "s", cache, {} as AcpClient, logger, {
      registerHooks: false,
      clientCapabilities: capabilities,
      cwd: "/work",
      toolUseResult,
    }).map((notification) => notification.update as any);
  const call = map({ type: "tool_use", id: "t", name, input }, "assistant");
  const updates = result
    ? map(
        {
          type: "tool_result",
          tool_use_id: "t",
          content: result.content,
          ...(result.is_error ? { is_error: true } : {}),
        },
        "user",
        result.structured,
      )
    : [];
  return { call: call[0], updates };
}

describe("ClientCapabilities", () => {
  it("reads the AIR capabilities only from _meta.jetbrains.air.capabilities", () => {
    expect(ToolCallCapabilities.from(air)).toMatchObject({
      terminalOutput: true,
      terminalOutputDelta: true,
      diffPatch: true,
      air: { client: true, rawInputRendering: true, planFile: true },
    });
    expect(
      ToolCallCapabilities.from({ _meta: { rawInputRendering: true } } as ClientCapabilities).air,
    ).toEqual({
      client: false,
      rawInputRendering: false,
      planFile: false,
    });
  });
});

describe("the ACP tool call contract", () => {
  describe("Bash", () => {
    const input = { command: "ls", description: "List files" };

    it("keeps the Zed terminal conventions for AIR", () => {
      const { call, updates } = report(terminalAir, "Bash", input, { content: "a\nb" });
      expect(call).toMatchObject({
        title: "ls",
        kind: "execute",
        content: [{ type: "terminal", terminalId: "t" }],
        rawInput: input,
        _meta: {
          terminal_info: { terminal_id: "t" },
          jetbrains: { air: { commandTitle: "List files" } },
        },
      });
      expect(updates).toEqual([
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "t",
          _meta: { terminal_output: { terminal_id: "t", data: "a\nb" } },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "t",
          status: "completed",
          _meta: {
            claudeCode: { toolName: "Bash" },
            terminal_exit: { terminal_id: "t", exit_code: 0, signal: null },
          },
        },
      ]);
    });

    it("appends output deltas for AIR", () => {
      const { updates } = report(air, "Bash", input, { content: "a" });
      expect(updates[0]._meta).toEqual({
        terminal_output_delta: { terminal_id: "t", data: "a" },
      });
    });

    it("shows one display copy of the description without a terminal", () => {
      const { call, updates } = report(plainAir, "Bash", input, { content: "a" });
      expect(call.content).toEqual([
        { type: "content", content: { type: "text", text: "List files" } },
      ]);
      expect(updates[0].content).toEqual([
        { type: "content", content: { type: "text", text: "```console\na\n```" } },
      ]);
      expect(updates[0]).not.toHaveProperty("rawOutput");
    });
  });

  it("leaves the Read text out for AIR, which shows the viewed file", () => {
    const { call, updates } = report(
      terminalAir,
      "Read",
      { file_path: "/work/a.ts" },
      { content: "x" },
    );
    expect(call).toMatchObject({ title: "Read a.ts", kind: "read", content: [] });
    expect(updates[0]).not.toHaveProperty("content");
    expect(updates[0]).not.toHaveProperty("rawOutput");
  });

  it("leaves the Grep text out for AIR only when the input names a path", () => {
    const withPath = report(air, "Grep", { pattern: "a", path: "/work/src" }, { content: "a.ts" });
    expect(withPath.updates[0]).not.toHaveProperty("content");
    expect(withPath.updates[0]).not.toHaveProperty("rawOutput");

    const withoutPath = report(air, "Grep", { pattern: "a" }, { content: "a.ts" });
    expect(withoutPath.updates[0].content).toEqual([
      { type: "content", content: { type: "text", text: "a.ts" } },
    ]);
  });

  it("reads the Grep file_path alias like path", () => {
    const aliased = report(
      air,
      "Grep",
      { pattern: "a", file_path: "/work/src" },
      { content: "a.ts" },
    );
    expect(aliased.call.title).toBe('grep "a" /work/src');
    expect(aliased.updates[0]).not.toHaveProperty("content");

    const both = report(terminalAir, "Grep", { pattern: "a", path: "/p", file_path: "/f" });
    expect(both.call.title).toBe('grep "a" /p');
  });

  it("reads the Grep -l and -c flags like output_mode", () => {
    expect(report(air, "Grep", { pattern: "a", "-c": true }).call.title).toBe('grep -c "a"');
    expect(report(air, "Grep", { pattern: "a", "-l": "true" }).call.title).toBe('grep -l "a"');
    const both = report(air, "Grep", { pattern: "a", "-c": true, output_mode: "content" });
    expect(both.call.title).toBe('grep "a"');
  });

  it("reads the Bash command_description alias like description", () => {
    const { call } = report(terminalAir, "Bash", {
      command: "ls",
      command_description: "List files",
    });
    expect(call).toMatchObject({
      title: "ls",
      _meta: { jetbrains: { air: { commandTitle: "List files" } } },
    });

    const plain = report(plainAir, "Bash", { command: "ls", command_description: "List files" });
    expect(plain.call.content).toEqual([
      { type: "content", content: { type: "text", text: "List files" } },
    ]);

    const both = report(terminalAir, "Bash", {
      command: "ls",
      description: "Canonical",
      command_description: "Alias",
    });
    expect(both.call._meta).toMatchObject({ jetbrains: { air: { commandTitle: "Canonical" } } });
  });

  it("keeps the Read error text for AIR", () => {
    const { updates } = report(
      terminalAir,
      "Read",
      { file_path: "/work/a.ts" },
      { content: "File does not exist.", is_error: true },
    );
    expect(updates[0].status).toBe("failed");
    expect(updates[0].content).toBeDefined();
  });

  it("keeps the Write file text only in the diff", () => {
    const input = { file_path: "/work/a.ts", content: "text" };
    for (const capabilities of [terminalAir, plainAir]) {
      const { call } = report(capabilities, "Write", input);
      expect(call.rawInput).toEqual({ file_path: "/work/a.ts" });
      expect(call.content).toEqual([
        { type: "diff", path: "/work/a.ts", oldText: null, newText: "text" },
      ]);
    }
  });

  it("keeps the Write file text of an alias key only in the diff", () => {
    for (const input of [
      { path: "/work/a.ts", file_text: "text" },
      { path: "/work/a.ts", file_content: "text" },
    ]) {
      const { call } = report(plainAir, "Write", input);
      expect(call.title).toBe("Write a.ts");
      expect(call.locations).toEqual([{ path: "/work/a.ts" }]);
      expect(call.rawInput).toEqual({ path: "/work/a.ts" });
      expect(call.content).toEqual([
        { type: "diff", path: "/work/a.ts", oldText: null, newText: "text" },
      ]);
    }
  });

  it("keeps the Edit text only in the diff", () => {
    const input = { file_path: "/work/a.ts", old_string: "a", new_string: "b", replace_all: true };
    const { call, updates } = report(terminalAir, "Edit", input, {
      content: "The file was updated",
    });
    expect(call.rawInput).toEqual({ file_path: "/work/a.ts", replace_all: true });
    expect(call.content).toEqual([
      { type: "diff", path: "/work/a.ts", oldText: "a", newText: "b" },
    ]);
    // The confirmation has no display form.
    expect(updates[0].rawOutput).toBe("The file was updated");
  });

  it("keeps the NotebookEdit source in rawInput with one display copy for Zed", () => {
    const input = { notebook_path: "/work/a.ipynb", cell_id: "c", new_source: "x = 1" };
    const zedReport = report(terminalAir, "NotebookEdit", input, {
      content: "Updated c with x = 1",
    });
    expect(zedReport.call.rawInput).toEqual(input);
    expect(zedReport.call.content).toEqual([
      { type: "content", content: { type: "text", text: "```\nx = 1\n```" } },
    ]);
    expect(zedReport.updates[0]).not.toHaveProperty("content");
    expect(zedReport.updates[0]).not.toHaveProperty("rawOutput");

    const airReport = report(air, "NotebookEdit", input);
    expect(airReport.call.content).toEqual([]);
    expect(airReport.call.rawInput).toEqual(input);
  });

  it("reports Grep and Glob hits without a path as content", () => {
    const grep = report(terminalAir, "Grep", { pattern: "todo" }, { content: "a.ts:1" });
    expect(grep.call.title).toBe('grep "todo"');
    expect(grep.updates[0].content).toEqual([
      { type: "content", content: { type: "text", text: "a.ts:1" } },
    ]);
    const glob = report(terminalAir, "Glob", { pattern: "*.ts" }, { content: "a.ts" });
    expect(glob.call.title).toBe("Find `*.ts`");
    expect(glob.updates[0].content).toEqual([
      { type: "content", content: { type: "text", text: "a.ts" } },
    ]);
    expect(glob.updates[0]).not.toHaveProperty("rawOutput");
  });

  it("shows the WebFetch prompt once to Zed and never to AIR", () => {
    const input = { url: "https://e.com", prompt: "Summarize" };
    expect(report(terminalAir, "WebFetch", input).call.content).toEqual([
      { type: "content", content: { type: "text", text: "Summarize" } },
    ]);
    expect(report(air, "WebFetch", input).call.content).toEqual([]);
  });

  it("shows the WebFetch offset in the title", () => {
    const input = { url: "https://e.com", prompt: "Summarize", offset: 100000 };
    expect(report(terminalAir, "WebFetch", input).call.title).toBe(
      "Fetch https://e.com (from char 100000)",
    );
  });

  it("reports WebSearch hits from the structured result", () => {
    const { updates } = report(
      terminalAir,
      "WebSearch",
      { query: "acp" },
      {
        content: "Web search results: ...",
        structured: { results: [{ content: [{ title: "ACP", url: "https://acp" }] }] },
      },
    );
    expect(updates[0].content).toEqual([
      { type: "content", content: { type: "text", text: "ACP (https://acp)" } },
    ]);
  });

  it("marks an Agent as a subagent and shows its prompt only to Zed", () => {
    const input = { description: "Explore", prompt: "Inspect the project" };
    const zedCall = report(terminalAir, "Agent", input).call;
    expect(zedCall).toMatchObject({
      title: "Explore",
      content: [{ type: "content", content: { type: "text", text: "Inspect the project" } }],
      _meta: { claudeCode: { toolName: "Agent" }, jetbrains: { air: { subagent: true } } },
    });
    expect(zedCall._meta.claudeCode).not.toHaveProperty("subagent");
    expect(report(air, "Task", input).call.content).toEqual([]);
  });

  it("shows a requested Agent effort in the title", () => {
    const input = { description: "Explore", prompt: "Inspect", effort: "high" };
    expect(report(terminalAir, "Agent", input).call.title).toBe("Explore (high effort)");
  });

  it("does not show an effort for a fork, which runs at the parent's effort", () => {
    const input = {
      description: "Explore",
      prompt: "Inspect",
      effort: "high",
      subagent_type: "fork",
    };
    expect(report(terminalAir, "Agent", input).call.title).toBe("Explore");
  });

  it("reports TodoWrite as a plan, not as a tool call", () => {
    const { call } = report(terminalAir, "TodoWrite", {
      todos: [{ content: "Test", status: "pending", activeForm: "Testing" }],
    });
    expect(call).toEqual({
      sessionUpdate: "plan",
      entries: [{ content: "Test", status: "pending", priority: "medium" }],
    });
  });

  describe("agent control tools", () => {
    const text = (value: string) => [{ type: "content", content: { type: "text", text: value } }];

    it("sends the ListAgents result to AIR as plain text", () => {
      const list = "This session is ultimate-f5.\n\nSubagents (1): reviewer";
      const { updates } = report(air, "ListAgents", {}, { content: list });
      expect(updates[0]).toMatchObject({ status: "completed", content: text(list) });
      expect(updates[0]).not.toHaveProperty("rawOutput");
    });

    it("sends the exact SendMessage and TaskStop JSON to AIR", () => {
      for (const name of ["SendMessage", "TaskStop"]) {
        const json = '{"success":true,"message":"Message sent"}';
        const { updates } = report(air, name, {}, { content: [{ type: "text", text: json }] });
        expect(updates[0]).toMatchObject({ status: "completed", content: text(json) });
      }
    });

    it("sends an error result to AIR without a fence", () => {
      for (const name of ["SendMessage", "TaskStop", "ListAgents", "Monitor"]) {
        const error = "Permission to use Bash was denied.";
        const { updates } = report(air, name, {}, { content: error, is_error: true });
        expect(updates[0]).toMatchObject({ status: "failed", content: text(error) });
      }
    });

    it("keeps the fenced error result for a client that is not AIR", () => {
      const error = "Invalid Markdown:\n```js\nx\n```\nTry again.";
      const { updates } = report({}, "Monitor", {}, { content: error, is_error: true });
      expect(updates[0]).toMatchObject({
        status: "failed",
        content: text("````\n" + error + "\n````"),
      });
    });
  });

  describe("ExitPlanMode", () => {
    const input = { plan: "1. Do it" };

    it("shows the plan once and sends no approval text", () => {
      const { call, updates } = report(terminalAir, "ExitPlanMode", input, {
        content: "User has approved your plan.\n\n## Approved Plan:\n1. Do it",
      });
      expect(call.content).toEqual([
        { type: "content", content: { type: "text", text: "1. Do it" } },
      ]);
      expect(updates[0]).toMatchObject({ status: "completed", title: "Exited Plan Mode" });
      expect(updates[0]).not.toHaveProperty("rawOutput");
      expect(updates[0]).not.toHaveProperty("content");
      expect(report(air, "ExitPlanMode", input).call.content).toEqual([]);
    });

    it("sends the rejection reason once, unfenced, in rawOutput", () => {
      const { updates } = report(terminalAir, "ExitPlanMode", input, {
        content: "```\nKeep the tests\n```",
        is_error: true,
      });
      expect(updates[0]).toMatchObject({ status: "failed", rawOutput: "Keep the tests" });
      expect(updates[0]).not.toHaveProperty("content");
    });

    describe("with a plan file", () => {
      let dir: string;
      let planFilePath: string;
      const planFileAir: ClientCapabilities = {
        _meta: { jetbrains: { air: { version: 1, capabilities: ["planFile"] } } },
      };

      beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-file-"));
        planFilePath = path.join(dir, "plan.md");
        fs.writeFileSync(planFilePath, "1. Do it");
      });

      afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
      });

      it("sends the plan file path and no plan text to a planFile client", () => {
        const { call, updates } = report(
          planFileAir,
          "ExitPlanMode",
          { plan: "1. Do it", planFilePath },
          { content: "User has approved your plan.\n\n## Approved Plan:\n1. Do it" },
        );
        expect(call.rawInput).toEqual({ planFilePath });
        expect(call.content).toEqual([]);
        expect(updates[0]).toMatchObject({
          status: "completed",
          title: "Exited Plan Mode",
          rawInput: { planFilePath },
        });
        expect(JSON.stringify([call, updates])).not.toContain("Do it");
      });

      it("clears the plan file for AIR in a call of its own when the plan is approved", () => {
        const { updates } = report(
          planFileAir,
          "ExitPlanMode",
          { plan: "1. Do it", planFilePath },
          { content: "User has approved your plan." },
        );
        expect(updates).toHaveLength(2);
        expect(updates[1]).toEqual({
          toolCallId: "t:plan-file-clear",
          sessionUpdate: "tool_call",
          title: "Exited Plan Mode",
          kind: "switch_mode",
          status: "completed",
          rawInput: { planFilePath: "" },
          content: [],
        });
      });

      it("keeps the plan file when the plan is rejected", () => {
        const { updates } = report(
          planFileAir,
          "ExitPlanMode",
          { plan: "1. Do it", planFilePath },
          { content: "```\nKeep the tests\n```", is_error: true },
        );
        expect(updates).toHaveLength(1);
      });

      it("sends the plan file path with the rejection reason", () => {
        const { updates } = report(
          planFileAir,
          "ExitPlanMode",
          { plan: "1. Do it", planFilePath },
          { content: "```\nKeep the tests\n```", is_error: true },
        );
        expect(updates[0]).toMatchObject({
          status: "failed",
          rawOutput: "Keep the tests",
          rawInput: { planFilePath },
        });
      });

      it("sends the plan file of the structured result when the input names none", () => {
        const { call, updates } = report(planFileAir, "ExitPlanMode", input, {
          content: "User has approved your plan.",
          structured: { plan: "1. Do it", isAgent: false, filePath: planFilePath },
        });
        expect(call.rawInput).toEqual(input);
        expect(updates[0]).toMatchObject({ rawInput: { planFilePath } });
      });

      it("sends the plan text when the plan file does not exist", () => {
        const missing = { plan: "1. Do it", planFilePath: path.join(dir, "missing.md") };
        const { call, updates } = report(planFileAir, "ExitPlanMode", missing, {
          content: "User has approved your plan.",
        });
        expect(call.rawInput).toEqual(missing);
        expect(call.content).toEqual([
          { type: "content", content: { type: "text", text: "1. Do it" } },
        ]);
        expect(updates[0]).not.toHaveProperty("rawInput");
      });

      it("sends the plan text to an AIR client without planFile", () => {
        const withFile = { plan: "1. Do it", planFilePath };
        const { call } = report(terminalAir, "ExitPlanMode", withFile);
        expect(call.rawInput).toEqual(withFile);
        expect(call.content).toEqual([
          { type: "content", content: { type: "text", text: "1. Do it" } },
        ]);
      });

      it("sends the whole input to a client that is not AIR", () => {
        const withFile = { plan: "1. Do it", planFilePath };
        const { call, updates } = report({}, "ExitPlanMode", withFile, {
          content: "User has approved your plan.",
          structured: { plan: "1. Do it", isAgent: false, filePath: planFilePath },
        });
        expect(call.rawInput).toEqual(withFile);
        expect(updates.every((update) => !("rawInput" in update))).toBe(true);
      });
    });
  });

  it("keeps the AskUserQuestion question out of the title", () => {
    const input = { questions: [{ question: "Which mode?", header: "Mode", options: [] }] };
    const { call } = report(terminalAir, "AskUserQuestion", input);
    expect(call.title).toBe("Asking for your input");
    expect(call.content).toEqual([
      { type: "content", content: { type: "text", text: "Which mode?" } },
    ]);
    expect(report(air, "AskUserQuestion", input).call.content).toEqual([]);
  });

  it("sends the Skill under jetbrains.air.skill and its confirmation as rawOutput", () => {
    const { call, updates } = report(
      terminalAir,
      "Skill",
      { skill: "commits" },
      { content: "Launching skill: commits" },
    );
    expect(call._meta).toEqual({
      claudeCode: { toolName: "Skill" },
      jetbrains: { air: { version: 1, skill: { name: "commits" } } },
    });
    expect(updates[0].rawOutput).toBe("Launching skill: commits");
  });

  it("marks an MCP tool call and shows its text result once", () => {
    const { call, updates } = report(
      terminalAir,
      "mcp__github__list",
      { repo: "acp" },
      {
        content: [{ type: "text", text: "3 issues" }],
      },
    );
    expect(call._meta).toMatchObject({ is_mcp_tool_call: true });
    expect(updates[0].content).toEqual([
      { type: "content", content: { type: "text", text: "3 issues" } },
    ]);
    expect(updates[0]).not.toHaveProperty("rawOutput");
  });

  /** An AIR client gets the MCP server and tool under jetbrains.air.mcp; other clients do not. */
  it("sends the MCP server and tool under jetbrains.air.mcp for AIR only", () => {
    const { call } = report(terminalAir, "mcp__docs__search", { q: "x" });
    expect(call._meta).toEqual({
      claudeCode: { toolName: "mcp__docs__search" },
      jetbrains: { air: { version: 1, mcp: { server: "docs", tool: "search" } } },
      is_mcp_tool_call: true,
    });
    const plain = report({}, "mcp__docs__search", { q: "x" });
    expect(plain.call._meta).toEqual({ claudeCode: { toolName: "mcp__docs__search" } });
  });

  /** A refinement that carries jetbrains.air.mcp again loses it once the tool_call sent it. */
  it("does not repeat jetbrains.air.mcp on the tool_call_update", () => {
    const renderer = AcpToolCallRenderer.for(terminalAir);
    const toolUse = { id: "t", name: "mcp__docs__search", input: { q: "x" } };
    const filter = new ChangedMetaFilter();
    filter.apply(renderer.toolCall(toolUse, { cwd: "/work" }) as any);
    const refinement = renderer.refinement(toolUse, "/work");
    expect((refinement._meta as any).jetbrains.air.mcp).toEqual({ server: "docs", tool: "search" });
    const update = filter.apply(refinement as any) as any;
    expect(update?._meta?.jetbrains).toBeUndefined();
  });

  it.each(["TaskOutput", "TaskStop"])("reports %s through the generic reporter", (name) => {
    const { call, updates } = report(terminalAir, name, { task_id: "b1" }, { content: "done" });
    expect(call).toMatchObject({ title: name, kind: "other", content: [] });
    expect(updates[0].content).toEqual([
      { type: "content", content: { type: "text", text: "done" } },
    ]);
  });
});

describe("tool call reports outside the tool_use stream", () => {
  const renderer = AcpToolCallRenderer.for(terminalAir);

  it("reports a memory recall as a completed read", () => {
    expect(
      renderer.memoryRecall({ uuid: "m", mode: "select", memories: [{ path: "/mem/a.md" }] }),
    ).toEqual({
      sessionUpdate: "tool_call",
      toolCallId: "m",
      title: "Recalled 1 memory",
      kind: "read",
      status: "completed",
      locations: [{ path: "/mem/a.md" }],
      _meta: { claudeCode: { toolName: "memory_recall", toolResponse: { mode: "select" } } },
    });
    expect(
      renderer.memoryRecall({
        uuid: "m",
        mode: "synthesize",
        memories: [{ path: "/mem/a.md", content: "Use pnpm" }],
      }),
    ).toMatchObject({
      title: "Recalled synthesized memory",
      content: [{ type: "content", content: { type: "text", text: "Use pnpm" } }],
    });
  });

  it("sends the denial reason once", () => {
    const denied = renderer.permissionDenied({
      toolCallId: "t",
      toolName: "Bash",
      decisionReasonType: "rule",
      decisionReason: "Denied by rule Bash(rm:*)",
      message: "Denied by rule Bash(rm:*)",
    }) as any;
    expect(denied.content).toEqual([
      {
        type: "content",
        content: { type: "text", text: "Permission denied: Denied by rule Bash(rm:*)" },
      },
    ]);
    expect(denied._meta.claudeCode.toolResponse).toEqual({ decisionReasonType: "rule" });
  });

  it("sends the in_progress status of progress beats once", () => {
    const tracker = new ToolCallFieldTracker();
    tracker.apply(renderer.toolCall({ id: "t", name: "Agent", input: {} }));
    const beat = (elapsedTimeSeconds: number) => {
      const update = renderer.progress({
        toolCallId: "t",
        toolName: "Agent",
        elapsedTimeSeconds,
        subagentType: "Explore",
      }) as any;
      tracker.apply(update);
      return update;
    };
    expect(beat(1).status).toBe("in_progress");
    const second = beat(2);
    expect(second).not.toHaveProperty("status");
    expect(second._meta.claudeCode.toolResponse).toEqual({
      elapsedTimeSeconds: 2,
      subagentType: "Explore",
    });
  });
});

describe("MCP tool names", () => {
  it.each([
    [
      "mcp__plugin_documents_docs__doc_export__v2",
      { server: "plugin_documents_docs", tool: "doc_export__v2" },
    ],
    ["mcp__x", undefined],
    ["mcp____tool", undefined],
    ["mcp__srv__", undefined],
    ["custom__tool", undefined],
  ] as const)("formats only complete MCP names: %s", (name, mcp) => {
    const { call } = report(terminalAir, name, {});
    expect(call.title).toBe(mcp ? `${mcp.server}: ${mcp.tool}` : name);
    expect(call._meta.jetbrains?.air?.mcp).toEqual(mcp);
  });
});

describe("ChangedMetaFilter", () => {
  it("sends each _meta key of a tool call only when it changes", () => {
    const filter = new ChangedMetaFilter();
    filter.apply({
      sessionUpdate: "tool_call",
      toolCallId: "t",
      title: "ls",
      _meta: {
        claudeCode: { toolName: "Bash" },
        jetbrains: { air: { version: 1, commandTitle: "List" } },
        terminal_info: { terminal_id: "t" },
      },
    });

    expect(
      filter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "t",
        _meta: {
          claudeCode: { toolName: "Bash" },
          jetbrains: { air: { version: 1, commandTitle: "List" } },
        },
      }),
    ).toBeNull();
    expect(
      filter.apply({
        sessionUpdate: "tool_call_update",
        toolCallId: "t",
        status: "completed",
        _meta: {
          claudeCode: { toolName: "Bash", toolResponse: { status: "completed" } },
          terminal_exit: { terminal_id: "t", exit_code: 0, signal: null },
        },
      }),
    ).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "t",
      status: "completed",
      _meta: {
        claudeCode: { toolResponse: { status: "completed" } },
        terminal_exit: { terminal_id: "t", exit_code: 0, signal: null },
      },
    });
  });

  it("never compares appended terminal output", () => {
    const filter = new ChangedMetaFilter();
    filter.apply({ sessionUpdate: "tool_call", toolCallId: "t", title: "ls" });
    const chunk = {
      sessionUpdate: "tool_call_update" as const,
      toolCallId: "t",
      _meta: { terminal_output: { terminal_id: "t", data: "." } },
    };
    expect(filter.apply(chunk)).toEqual(chunk);
    expect(filter.apply(chunk)).toEqual(chunk);
  });
});

describe("task plans", () => {
  it("publishes a Task* change once when the hook reports it first", async () => {
    const taskState: TaskState = new Map();
    const plans: unknown[] = [];
    const hook = createTaskHook({
      taskState,
      onChange: async () => {
        const entries = changedTaskPlanEntries(taskState, true);
        if (entries) plans.push(entries);
      },
    });
    await hook(
      {
        hook_event_name: "TaskCreated",
        task_id: "1",
        task_subject: "Write tests",
      } as any,
      undefined,
      { signal: new AbortController().signal },
    );
    const cache: ToolUseCache = {
      t: { type: "tool_use", id: "t", name: "TaskCreate", input: { subject: "Write tests" } },
    } as any;
    const updates = toAcpNotifications(
      [
        {
          type: "tool_result",
          tool_use_id: "t",
          content: "Task #1 created successfully: Write tests",
        },
      ],
      "user",
      "s",
      cache,
      {} as AcpClient,
      logger,
      { taskState, clientCapabilities: air },
    );

    expect(plans).toHaveLength(1);
    expect(updates).toEqual([]);
  });
});

describe("background Bash", () => {
  const completed = {
    sessionId: "s",
    update: {
      sessionUpdate: "tool_call_update" as const,
      toolCallId: "t",
      status: "completed" as const,
    },
  };

  it("marks the tool call of a command that became an async task", () => {
    expect(backgroundedBashToolCall(completed, new Set(["t"]), true)).toEqual({
      ...completed,
      update: {
        ...completed.update,
        _meta: { jetbrains: { air: { version: 1, asyncTasks: { backgrounded: true } } } },
      },
    });
  });

  it("marks only a tool call that went to the background", () => {
    expect(backgroundedBashToolCall(completed, new Set(["other"]), true)).toBe(completed);
  });

  it("sends no marker to a client without the asyncTasks capability", () => {
    expect(backgroundedBashToolCall(completed, new Set(["t"]), false)).toBe(completed);
  });

  const exit = { terminal_id: "t", exit_code: null, signal: null };

  it("keeps the terminal of a command in the background running", () => {
    const withExit = {
      ...completed,
      update: {
        ...completed.update,
        _meta: { claudeCode: { toolName: "Bash" }, terminal_exit: exit },
      },
    };
    expect(withRunningTerminal(withExit, "t")).toEqual({
      ...completed,
      update: { ...completed.update, _meta: { claudeCode: { toolName: "Bash" } } },
    });
    expect(withRunningTerminal(withExit, "other")).toBe(withExit);
  });

  it("leaves out a `_meta` that held only the terminal's exit, which v2 would store as empty", () => {
    const onlyExit = {
      ...completed,
      update: { ...completed.update, _meta: { terminal_exit: exit } },
    };
    expect(withRunningTerminal(onlyExit, "t")).toEqual(completed);
  });

  it("gives a Monitor's result a terminal that stands for its running watch", () => {
    const monitorResult = {
      ...completed,
      update: { ...completed.update, _meta: { claudeCode: { toolName: "Monitor" } } },
    };
    expect(withMonitorTerminal(monitorResult, "t")).toEqual({
      ...completed,
      update: {
        ...completed.update,
        _meta: { claudeCode: { toolName: "Monitor" }, terminal_info: { terminal_id: "t" } },
      },
    });
    expect(withMonitorTerminal(monitorResult, "other")).toBe(monitorResult);
    expect(withMonitorTerminal(monitorResult, undefined)).toBe(monitorResult);
  });

  describe("liveMonitorTask", () => {
    const toolUseCache = { m: { name: "Monitor" }, b: { name: "Bash" } };
    const running = new Map([
      ["task-m", { parentToolUseId: "m" }],
      ["task-b", { parentToolUseId: "b" }],
    ]);
    const result = (id: string, isError = false) => [
      { type: "tool_result", tool_use_id: id, content: "Monitor started", is_error: isError },
    ];

    it.each([
      { why: "a Monitor whose watch runs", id: "m", isError: false, tasks: running, found: true },
      { why: "another tool's result", id: "b", isError: false, tasks: running, found: false },
      { why: "a failed Monitor call", id: "m", isError: true, tasks: running, found: false },
      {
        why: "a Monitor whose watch ended",
        id: "m",
        isError: false,
        tasks: new Map(),
        found: false,
      },
    ])("finds the watch only for $why", ({ id, isError, tasks, found }) => {
      expect(
        liveMonitorTask(result(id, isError), { toolUseCache, liveBackgroundTasks: tasks }),
      ).toEqual(found ? { taskId: "task-m", toolCallId: "m" } : undefined);
    });
  });

  describe("the result of a command whose terminal showed output as the command ran", () => {
    const output = { terminal_id: "t", data: "line1\nline2" };
    const resultWith = (meta: Record<string, unknown>) => ({
      ...completed,
      update: { ...completed.update, _meta: meta },
    });
    // A client that appends chunks gets the result as a chunk, any other
    // client, such as a v2 client, as the terminal's whole output.
    const asChunk = resultWith({ terminal_output_delta: output });
    const asWhole = resultWith({ terminal_output: output });

    it.each([
      { how: "replace" as const, sent: asChunk, expected: asWhole },
      { how: "replace" as const, sent: asWhole, expected: asWhole },
      { how: "append" as const, sent: asWhole, expected: asChunk },
      { how: "append" as const, sent: asChunk, expected: asChunk },
    ])("makes the output $how what the terminal showed", ({ how, sent, expected }) => {
      expect(withStreamedTerminal(sent, new Map([["t", how]]))).toEqual(expected);
    });

    it("leaves the result of any other command as it is", () => {
      expect(withStreamedTerminal(asChunk, new Map([["other", "replace"]]))).toBe(asChunk);
    });

    it("replaces with a result that carries the command's output, and appends a text of Claude Code", () => {
      // What CLI 2.1.325 stamps on the result of a command that an interrupt
      // stopped, and on one that ran after the user allowed it.
      const toolResultMeta = [
        { id: "stopped", non_execution_kind: "user-rejected" },
        { id: "ran", permission_decision: { decision: "accept", source: "user_temporary" } },
      ];
      expect([
        ...streamedTerminals(["ran", "stopped", "backgrounded"], "backgrounded", toolResultMeta),
      ]).toEqual([
        ["ran", "replace"],
        ["stopped", "append"],
        ["backgrounded", "append"],
      ]);
    });
  });

  describe("foregroundBashTerminal", () => {
    const owner = {
      liveBackgroundTasks: new Map([
        ["agent1", { parentToolUseId: "toolu_agent", isSubagent: true }],
      ]),
      toolUseCache: {
        toolu_bash: { name: "Bash" },
        toolu_powershell: { name: "PowerShell" },
        toolu_read: { name: "Read" },
      },
      emittedToolCalls: new Set(["toolu_bash", "toolu_powershell", "toolu_read"]),
    };
    const started = {
      task_type: "local_bash",
      is_backgrounded: false,
      tool_use_id: "toolu_bash",
    };

    it("names the terminal of a foreground command, under its subagent's Agent call if any", () => {
      expect(foregroundBashTerminal(owner, started)).toEqual({ toolCallId: "toolu_bash" });
      expect(
        foregroundBashTerminal(owner, { ...started, tool_use_id: "toolu_powershell" }),
      ).toEqual({ toolCallId: "toolu_powershell" });
      expect(foregroundBashTerminal(owner, { ...started, parent_task_id: "agent1" })).toEqual({
        toolCallId: "toolu_bash",
        parentToolUseId: "toolu_agent",
      });
    });

    it.each([
      ["a command in the background", { is_backgrounded: true }],
      ["a task that is not a command", { task_type: "local_agent" }],
      ["a tool call that runs no command", { tool_use_id: "toolu_read" }],
      ["a tool call the client was not sent", { tool_use_id: "toolu_other" }],
      ["a subagent whose Agent call is not known", { parent_task_id: "agent2" }],
    ])("names none for %s", (_case, fields) => {
      expect(foregroundBashTerminal(owner, { ...started, ...fields })).toBeUndefined();
    });
  });
});
