import { randomUUID } from "node:crypto";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getSessionMessages, getSubagentMessages } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AIR_NATIVE_SUBAGENT_SESSIONS_CAPABILITY } from "../air-extension.js";
import type { AcpClient } from "../acp-client.js";
import { AuthStatusReporter } from "../auth-status-reporter.js";
import * as resumedSession from "../resumed-session.js";
import { SessionReads, type SessionReadFrame } from "../session-read.js";
import { launchScanStats } from "../subagent-status.js";
import { ClaudeAcpAgent } from "../v1/acp-agent.js";
import { renderSessionRead } from "../v2/session-read.js";
import {
  initializeClient,
  transcriptAssistant,
  transcriptUser,
  writeTranscript,
} from "./helpers.js";

vi.mock("@anthropic-ai/claude-agent-sdk", async (load) => {
  const sdk = await load<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return {
    ...sdk,
    query: vi.fn(),
    getSessionMessages: vi.fn(sdk.getSessionMessages),
    getSubagentMessages: vi.fn(sdk.getSubagentMessages),
  };
});

const logger = { log() {}, error() {}, warn() {}, info() {}, debug() {} };
const start = { type: "start" };
const invalidCursor = { code: -32602, data: { reason: "invalid_cursor" } };

/** `air` and `rfd` are the v1 subagent forms; `plain` a v1 client without native subagent sessions. */
type Form = "air" | "rfd" | "v2" | "plain";

type Read = (params: Record<string, unknown>) => Promise<{
  response: { cursorId?: string };
  frames: SessionReadFrame[];
}>;

/** A reader on one connection: `read` returns the response and the frames that it sent. */
async function reader(form: Form): Promise<{ read: Read; dispose(): Promise<void> | void }> {
  const updates: SessionReadFrame[] = [];
  if (form === "v2") {
    const reads = new SessionReads();
    return {
      read: async (params) => ({
        response: await reads.read(params, {
          protocol: 2,
          capabilities: null,
          cursors: true,
          subagents: true,
          isOpen: () => false,
          replay: (id, dir, observe, scope) =>
            renderSessionRead(id, dir, logger, null, observe, scope),
          send: (frame) => {
            updates.push(frame);
          },
        }),
        frames: updates.splice(0),
      }),
      dispose: () => {},
    };
  }
  const agent = new ClaudeAcpAgent(
    {
      sessionUpdate: async (frame) => {
        updates.push(frame as SessionReadFrame);
      },
    } as AcpClient,
    logger,
  );
  await initializeClient(agent, {
    session: { cursors: {} },
    ...(form === "rfd" ? { subagents: {} } : {}),
    ...(form === "air"
      ? {
          _meta: {
            jetbrains: {
              air: { version: 1, capabilities: [AIR_NATIVE_SUBAGENT_SESSIONS_CAPABILITY] },
            },
          },
        }
      : {}),
  } as never);
  return {
    read: async (params) => ({
      response: await agent.readSession(params),
      frames: updates.splice(0),
    }),
    dispose: () => agent.dispose(),
  };
}

/** Whether `frame` is the status update of a status read. */
const isStatus = (frame: SessionReadFrame) => subagentsOf(frame) !== undefined;

/** The entries of a status update: `_subagent_status` on v2, `_meta.sessionRead` on v1. */
function subagentsOf(frame: SessionReadFrame): Record<string, unknown>[] | undefined {
  if (frame.update.sessionUpdate === "_subagent_status")
    return frame.update.subagents as Record<string, unknown>[];
  if (frame.update.sessionUpdate !== "session_info_update") return undefined;
  return (frame.update._meta as { sessionRead?: { subagents?: Record<string, unknown>[] } })
    ?.sessionRead?.subagents;
}

const withoutCursorUpdates = (frames: SessionReadFrame[]) =>
  frames.filter((f) => f.update.sessionUpdate !== "cursor_update");

/** A temporary Claude config folder with one project, as `CLAUDE_CONFIG_DIR`. */
async function configFolder() {
  const configDir = await mkdtemp(path.join(tmpdir(), "claude-acp-subagent-read-"));
  const cwd = path.join(configDir, "work");
  await mkdir(cwd);
  vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
  vi.spyOn(AuthStatusReporter.prototype, "probe").mockResolvedValue(undefined);
  const project = path.join(configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const sessionId = randomUUID();
  return {
    configDir,
    cwd,
    project,
    sessionId,
    directory: path.join(project, sessionId, "subagents"),
  };
}

function launch(uuid: string, id: string, prompt: string, extra: object = {}) {
  return {
    ...transcriptAssistant(uuid, ""),
    message: {
      role: "assistant",
      model: "claude-opus-5",
      id: `msg_${uuid}`,
      content: [
        { type: "tool_use", id, name: "Agent", input: { prompt, description: prompt, ...extra } },
      ],
    },
  };
}

function bash(uuid: string, id: string) {
  return [
    {
      ...transcriptAssistant(uuid, ""),
      message: {
        role: "assistant",
        model: "claude-opus-5",
        id: `msg_${uuid}`,
        content: [{ type: "tool_use", id, name: "Bash", input: { command: "date" } }],
      },
    },
    {
      type: "user",
      uuid: `${uuid}r`,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: id, content: "Thu" }],
      },
      toolUseResult: { stdout: "Thu", stderr: "" },
    },
  ];
}

describe.each(["rfd", "air", "v2"] as const)("child _session/read (%s)", (form) => {
  let configDir: string;
  let cwd: string;
  let project: string;
  let sessionId: string;
  let directory: string;
  const childA = "a1111111111111111";
  const childB = "b2222222222222222";
  const root = () => [
    transcriptUser("u1", "Start"),
    launch("l1", "toolu_a", "Check A"),
    launch("l2", "toolu_b", "Check B"),
    transcriptAssistant("a1", "Launched"),
  ];
  const childRecords = (prefix: string, count: number) => [
    transcriptUser(`${prefix}0`, `Check ${prefix}`),
    ...Array.from({ length: count }, (_, i) => [
      ...bash(`${prefix}b${i}`, `toolu_${prefix}${i}`),
      transcriptAssistant(`${prefix}t${i}`, `Report ${prefix} ${i}`),
    ]).flat(),
  ];

  beforeEach(async () => {
    ({ configDir, cwd, project, sessionId, directory } = await configFolder());
    await writeTranscript(
      project,
      sessionId,
      root().map((r) => ({ cwd, ...r })),
    );
    await mkdir(directory, { recursive: true });
    for (const [agentId, launchId] of [
      [childA, "toolu_a"],
      [childB, "toolu_b"],
    ]) {
      await writeFile(
        path.join(directory, `agent-${agentId}.meta.json`),
        JSON.stringify({ toolUseId: launchId, description: launchId }),
      );
    }
    await writeChild(childA, 1);
    await writeChild(childB, 1);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(configDir, { recursive: true, force: true });
  });

  function writeChild(agentId: string, count: number, edit = "") {
    return writeTranscript(
      directory,
      `agent-${agentId}`,
      childRecords(agentId.slice(0, 1) + edit, count).map((record) => ({
        sessionId,
        cwd,
        agentId,
        isSidechain: true,
        ...record,
      })),
    );
  }

  const streamOf = (agentId: string, launchId: string) =>
    form === "air" ? `${sessionId}:replay-subagent:${launchId}` : agentId;

  it("reads one child's stream: the same frames as a full read, then quiet, append, and invalid", async () => {
    const r = await reader(form);
    try {
      const stream = streamOf(childA, "toolu_a");
      const full = await r.read({ sessionId, replayFrom: start });
      const expected = withoutCursorUpdates(full.frames.filter((f) => f.sessionId === stream));
      expect(expected.length).toBeGreaterThan(0);

      const initial = await r.read({ sessionId, subagentSessionId: stream, replayFrom: start });
      expect(initial.frames.every((f) => f.sessionId === stream)).toBe(true);
      expect(withoutCursorUpdates(initial.frames)).toEqual(expected);
      const cursorId = initial.response.cursorId!;
      expect(cursorId).toMatch(/^read:v1:/);
      expect(initial.frames.filter((f) => f.update.sessionUpdate === "cursor_update")).toEqual([
        expect.objectContaining({ update: expect.objectContaining({ cursorId }) }),
      ]);

      // Quiet: a checkpoint of the child's files skips the render, even after the root and B grow.
      await writeChild(childB, 3);
      vi.mocked(getSessionMessages).mockClear();
      const quiet = await r.read({
        sessionId,
        subagentSessionId: stream,
        replayFrom: { type: "cursor", cursorId },
      });
      expect(quiet.response).toEqual({ cursorId });
      expect(quiet.frames.map((f) => f.update.sessionUpdate)).toEqual(
        form === "v2" ? ["replay_complete"] : [],
      );
      expect(getSessionMessages).not.toHaveBeenCalled();

      // Append to the child: only its new frames.
      await writeChild(childA, 2);
      const appended = await r.read({
        sessionId,
        subagentSessionId: stream,
        replayFrom: { type: "cursor", cursorId },
      });
      const next = appended.response.cursorId!;
      expect(next).not.toBe(cursorId);
      const fullAfter = await r.read({ sessionId, replayFrom: start });
      const all = withoutCursorUpdates(fullAfter.frames.filter((f) => f.sessionId === stream));
      const boundary = (f: SessionReadFrame) => f.update.sessionUpdate === "replay_complete";
      expect(withoutCursorUpdates(appended.frames).filter((f) => !boundary(f))).toEqual(
        all.filter((f) => !boundary(f)).slice(expected.filter((f) => !boundary(f)).length),
      );

      // A root cursor does not continue a child, nor a child cursor the root.
      const rootCursor = fullAfter.response.cursorId!;
      await expect(
        r.read({
          sessionId,
          subagentSessionId: stream,
          replayFrom: { type: "cursor", cursorId: rootCursor },
        }),
      ).rejects.toMatchObject(invalidCursor);
      await expect(
        r.read({ sessionId, replayFrom: { type: "cursor", cursorId: next } }),
      ).rejects.toMatchObject(invalidCursor);

      // A rewritten child history (as after a compaction) invalidates its cursor.
      await writeChild(childA, 2, "x");
      await expect(
        r.read({
          sessionId,
          subagentSessionId: stream,
          replayFrom: { type: "cursor", cursorId: next },
        }),
      ).rejects.toMatchObject(invalidCursor);
    } finally {
      await r.dispose();
    }
  });

  it.each([
    ["TodoWrite", { todos: [{ content: "Step", status: "pending", activeForm: "Step" }] }, false],
    ["mcp__docs__search", { query: "cursor" }, false],
    ["Skill", { skill: "example" }, true],
    ["SendMessage", { to: "b2222222222222222", message: "Continue" }, true],
  ] as const)(
    "renders a quiet child poll with a %s call only when it reads other files",
    async (name, input, renders) => {
      await writeTranscript(
        directory,
        `agent-${childA}`,
        [
          ...childRecords("a", 1),
          {
            ...transcriptAssistant("tool", ""),
            message: {
              role: "assistant",
              id: "msg_tool",
              content: [{ type: "tool_use", id: "toolu_tool", name, input }],
            },
          },
        ].map((record) => ({ sessionId, cwd, agentId: childA, isSidechain: true, ...record })),
      );
      const r = await reader(form);
      try {
        const params = { sessionId, subagentSessionId: streamOf(childA, "toolu_a") };
        const { cursorId } = (await r.read({ ...params, replayFrom: start })).response;
        vi.mocked(getSessionMessages).mockClear();
        const quiet = await r.read({ ...params, replayFrom: { type: "cursor", cursorId } });
        expect(quiet.response).toEqual({ cursorId });
        expect(vi.mocked(getSessionMessages).mock.calls.length > 0).toBe(renders);
      } finally {
        await r.dispose();
      }
    },
  );

  /** The SDK's `SessionMessage` does not declare `timestamp`, so this reads
   *  the transcripts through the real SDK. */
  it("sends when each message was stored with its text and thoughts, and not with tool calls", async () => {
    const at = (minute: number) => `2026-10-11T14:${minute}:00.000Z`;
    const reply = transcriptAssistant("a1", "Launched");
    reply.message.content.unshift({ type: "thinking", thinking: "Both run" } as never);
    await writeTranscript(
      project,
      sessionId,
      [
        { ...transcriptUser("u1", "Start"), timestamp: at(10) },
        { ...launch("l1", "toolu_a", "Check A"), timestamp: at(11) },
        { ...reply, timestamp: at(12) },
        { ...transcriptUser("u2", "A record without a time"), timestamp: undefined },
      ].map((record) => ({ cwd, ...record })),
    );
    const [prompt, call, result, report] = childRecords("a", 1);
    await writeTranscript(
      directory,
      `agent-${childA}`,
      [
        prompt,
        { ...call, timestamp: at(20) },
        { ...result, timestamp: at(21) },
        { ...report, timestamp: at(22) },
      ].map((record) => ({ sessionId, cwd, agentId: childA, isSidechain: true, ...record })),
    );
    const { read, dispose } = await reader(form);
    const { frames } = await read({ sessionId, replayFrom: start });

    const timestampOf = ({ update }: SessionReadFrame) =>
      (update._meta as { claudeCode?: { timestamp?: string } } | null | undefined)?.claudeCode
        ?.timestamp;
    const messages = frames.filter((f) => /_(message|thought)_chunk$/.test(f.update.sessionUpdate));
    expect(
      messages.map((f) => [(f.update.content as { text: string }).text, timestampOf(f)]),
    ).toEqual(
      expect.arrayContaining([
        ["Start", at(10)],
        ["Both run", at(12)],
        ["Launched", at(12)],
        ["A record without a time", undefined],
        ["Report a 0", at(22)],
      ]),
    );
    const others = frames.filter((f) => !messages.includes(f));
    expect(others.some((f) => f.update.toolCallId === "toolu_a0")).toBe(true);
    expect(others.map(timestampOf).filter(Boolean)).toEqual([]);
    await dispose();
  });

  it("reads a nested child through its ancestors only, with the frames of a full read", async () => {
    const nested = "c3333333333333333";
    // A launches the nested child; its metadata names A as its parent.
    await writeTranscript(
      directory,
      `agent-${childA}`,
      [
        transcriptUser("a0", "Check A"),
        launch("al", "toolu_c", "Check C"),
        transcriptAssistant("at", "A done"),
      ].map((record) => ({ sessionId, cwd, agentId: childA, isSidechain: true, ...record })),
    );
    await writeFile(
      path.join(directory, `agent-${nested}.meta.json`),
      JSON.stringify({ toolUseId: "toolu_c", parentAgentId: childA, spawnDepth: 2 }),
    );
    await writeChild(nested, 2);
    const r = await reader(form);
    try {
      const stream = streamOf(nested, "toolu_c");
      const full = await r.read({ sessionId, replayFrom: start });
      const expected = withoutCursorUpdates(full.frames.filter((f) => f.sessionId === stream));
      expect(expected.length).toBeGreaterThan(2);
      // B's transcript becomes unreadable: a full read fails, the nested read never opens it.
      await rm(path.join(directory, `agent-${childB}.jsonl`));
      await mkdir(path.join(directory, `agent-${childB}.jsonl`));
      await expect(r.read({ sessionId, replayFrom: start })).rejects.toMatchObject({
        data: { reason: "history_read_failed" },
      });
      const child = await r.read({ sessionId, subagentSessionId: stream, replayFrom: start });
      expect(withoutCursorUpdates(child.frames)).toEqual(expected);
    } finally {
      await r.dispose();
    }
  });

  it("accepts the agent id with a generation suffix and refuses an unknown child", async () => {
    const r = await reader(form);
    try {
      const stream = streamOf(childA, "toolu_a");
      const plain = await r.read({ sessionId, subagentSessionId: stream, replayFrom: start });
      const generation = await r.read({
        sessionId,
        subagentSessionId: `${childA}:generation:3`,
        replayFrom: start,
      });
      expect(generation.frames).toEqual(plain.frames);
      await expect(
        r.read({ sessionId, subagentSessionId: "a0000000000000000", replayFrom: start }),
      ).rejects.toMatchObject({ code: -32002, data: { reason: "subagent_not_found" } });
      await expect(
        r.read({
          sessionId,
          subagentSessionId: stream,
          replayFrom: start,
          filters: { subagents: "status" },
        }),
      ).rejects.toMatchObject({ code: -32602, data: { reason: "subagent_read_with_status" } });
    } finally {
      await r.dispose();
    }
  });

  it("returns no cursor for a child without a transcript until its first record", async () => {
    await rm(path.join(directory, `agent-${childB}.jsonl`));
    const r = await reader(form);
    try {
      const stream = streamOf(childB, "toolu_b");
      const empty = await r.read({ sessionId, subagentSessionId: stream, replayFrom: start });
      expect(empty.response).toEqual({});
      await writeChild(childB, 1);
      const written = await r.read({ sessionId, subagentSessionId: stream, replayFrom: start });
      expect(written.response.cursorId).toMatch(/^read:v1:/);
    } finally {
      await r.dispose();
    }
  });
});

/**
 * A session whose children end in every recorded way, written as Claude Code
 * 2.1.330 writes them. Each child is `a<name>` padded to 17 characters, and
 * its launch is `toolu_<name>`.
 */
class StatusSession {
  private clock = 0;
  private readonly leaves = new Map<string, string | null>();
  readonly agents = new Map<string, { agentId: string; launch: string }>();

  constructor(
    readonly sessionId: string,
    private readonly project: string,
    readonly directory: string,
    private readonly cwd: string,
  ) {}

  private fileOf(agentId?: string): string {
    return agentId
      ? path.join(this.directory, `agent-${agentId}.jsonl`)
      : path.join(this.project, `${this.sessionId}.jsonl`);
  }

  private async write(agentId: string | undefined, record: Record<string, unknown>) {
    const uuid = `00000000-0000-4000-8000-${String(++this.clock).padStart(12, "0")}`;
    const line = {
      parentUuid: this.leaves.get(agentId ?? "") ?? null,
      isSidechain: agentId !== undefined,
      ...(agentId ? { agentId } : {}),
      userType: "external",
      cwd: this.cwd,
      sessionId: this.sessionId,
      version: "2.1.330",
      timestamp: new Date(Date.UTC(2026, 11, 1, 0, 0, this.clock)).toISOString(),
      uuid,
      ...record,
    };
    this.leaves.set(agentId ?? "", uuid);
    await appendFile(this.fileOf(agentId), JSON.stringify(line) + "\n");
  }

  user(agentId: string | undefined, content: unknown, extra: object = {}) {
    return this.write(agentId, { type: "user", message: { role: "user", content }, ...extra });
  }

  assistant(agentId: string | undefined, content: unknown[], stop: string | null = null) {
    return this.write(agentId, {
      type: "assistant",
      message: {
        id: `msg_${this.clock}`,
        type: "message",
        role: "assistant",
        model: agentId ? "claude-haiku-5" : "claude-opus-5",
        content,
        stop_reason: stop,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
  }

  async bash(agentId: string | undefined) {
    const id = `toolu_bash${this.clock}`;
    await this.assistant(agentId, [
      { type: "tool_use", id, name: "Bash", input: { command: "date" } },
    ]);
    await this.user(agentId, [{ type: "tool_result", tool_use_id: id, content: "ok" }], {
      toolUseResult: { stdout: "ok", stderr: "" },
    });
  }

  result(owner: string | undefined, launch: string, text: string, isError = false) {
    return this.user(owner, [
      {
        type: "tool_result",
        tool_use_id: launch,
        content: [{ type: "text", text }],
        is_error: isError,
      },
    ]);
  }

  /** A hand-back of the child `agentId`: its call and the result, which ends its transcript. */
  async handback(agentId: string, message = "Report") {
    const id = `toolu_handback${this.clock}`;
    await this.assistant(
      agentId,
      [{ type: "tool_use", id, name: "SubagentHandback", input: { message } }],
      "tool_use",
    );
    const delivered = { success: true, message: "Report delivered to your caller." };
    await this.user(
      agentId,
      [
        {
          type: "tool_result",
          tool_use_id: id,
          content: [{ type: "text", text: JSON.stringify(delivered) }],
        },
      ],
      { toolUseResult: delivered },
    );
  }

  /**
   * A `turn_duration` record that the next record names as its parent. The
   * SDK starts a child's history after it, so that history has no prompt.
   */
  turnDuration(agentId: string) {
    return this.write(agentId, { type: "system", subtype: "turn_duration", durationMs: 1000 });
  }

  /** The record that Claude Code writes when the API fails: no model wrote it. */
  apiError(agentId: string) {
    return this.write(agentId, {
      type: "assistant",
      isApiErrorMessage: true,
      message: {
        id: `msg_${this.clock}`,
        type: "message",
        role: "assistant",
        model: "<synthetic>",
        content: [{ type: "text", text: "API Error: 500 Internal server error" }],
        stop_reason: "stop_sequence",
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  answer(agentId: string | undefined, text = "Report") {
    return this.assistant(agentId, [{ type: "text", text }], "end_turn");
  }

  /** The transcript of the child `agentId`, or of the root when undefined. */
  transcript(agentId?: string): string {
    return this.fileOf(agentId);
  }

  /** Launches the child `name` from `owner` (the root when undefined): metadata, prompt, work. */
  async agent(
    name: string,
    owner?: string,
    {
      background = false,
      stopped = false,
      finish = true,
    }: { background?: boolean; stopped?: boolean; finish?: boolean } = {},
  ) {
    const agentId = `a${name.padEnd(16, "0").slice(0, 16)}`;
    const launch = `toolu_${name}`;
    this.agents.set(name, { agentId, launch });
    await this.assistant(this.agentIdOf(owner), [
      {
        type: "tool_use",
        id: launch,
        name: "Agent",
        input: {
          description: `Task ${name}`,
          prompt: `Do ${name}`,
          subagent_type: "general-purpose",
          ...(background ? { run_in_background: true } : {}),
        },
      },
    ]);
    await writeFile(
      path.join(this.directory, `agent-${agentId}.meta.json`),
      JSON.stringify({
        agentType: "general-purpose",
        toolUseId: launch,
        description: `Task ${name}`,
        ...(background ? { requestShape: "background" } : {}),
        ...(stopped ? { stoppedByUser: true } : {}),
        ...(owner ? { parentAgentId: this.agentIdOf(owner) } : {}),
      }),
    );
    await this.user(agentId, `Do ${name}`);
    await this.bash(agentId);
    if (finish) await this.answer(agentId, `Report of ${name}`);
    if (background) {
      await this.result(
        this.agentIdOf(owner),
        launch,
        `Async agent launched successfully. agentId: ${agentId}`,
      );
    }
  }

  notify(name: string, status: string) {
    const { agentId, launch } = this.agents.get(name)!;
    return this.user(
      undefined,
      `<task-notification>\n<task-id>${agentId}</task-id>\n<tool-use-id>${launch}</tool-use-id>\n<status>${status}</status>\n<summary>Agent ${status}</summary>\n</task-notification>`,
      { origin: { kind: "task-notification" } },
    );
  }

  /** The user stops the child `name`: its metadata gets `stoppedByUser`. */
  async stop(name: string) {
    const file = path.join(this.directory, `agent-${this.agentIdOf(name)}.meta.json`);
    const meta = JSON.parse(await readFile(file, "utf8")) as object;
    await writeFile(file, JSON.stringify({ ...meta, stoppedByUser: true }));
  }

  /** A custom title of the root, as Claude Code records it. */
  title(customTitle: string) {
    return appendFile(
      this.fileOf(undefined),
      JSON.stringify({ type: "custom-title", customTitle, sessionId: this.sessionId }) + "\n",
    );
  }

  agentIdOf(name: string | undefined): string | undefined {
    return name === undefined ? undefined : this.agents.get(name)!.agentId;
  }

  launchOf(name: string): string {
    return this.agents.get(name)!.launch;
  }

  async create() {
    await mkdir(this.directory, { recursive: true });
    await this.user(undefined, "Start the work");
    await this.agent("done");
    await this.result(undefined, this.launchOf("done"), "Report of done");
    await this.agent("failed", undefined, { finish: false });
    await this.result(undefined, this.launchOf("failed"), "Agent failed: boom", true);
    await this.agent("cancelled", undefined, { finish: false });
    await this.result(
      undefined,
      this.launchOf("cancelled"),
      "[Request interrupted by user for tool use]",
      true,
    );
    await this.agent("stopped", undefined, { stopped: true, finish: false });
    await this.result(undefined, this.launchOf("stopped"), "Stopped", true);
    await this.agent("bgdone", undefined, { background: true });
    await this.agent("bgkilled", undefined, { background: true, finish: false });
    await this.agent("bgrun", undefined, { background: true, finish: false });
    await this.agent("bgidle", undefined, { background: true });
    // An outer child launches one nested child that finished and one that still runs.
    await this.agent("outer", undefined, { finish: false });
    await this.agent("nesteddone", "outer");
    await this.result(this.agentIdOf("outer"), this.launchOf("nesteddone"), "Report");
    await this.agent("nestedrun", "outer", { finish: false });
    await this.bash(undefined);
    await this.notify("bgdone", "completed");
    await this.notify("bgkilled", "killed");
    // A foreground child that still runs.
    await this.agent("fgrun", undefined, { finish: false });
  }
}

const RFD_STATES = {
  completed: { state: "idle", stopReason: "end_turn" },
  failed: { state: "idle", stopReason: "error" },
  cancelled: { state: "idle", stopReason: "cancelled" },
  running: { state: "running" },
  idle: { state: "idle" },
};

describe.each(["air", "rfd", "v2"] as const)("status _session/read (%s)", (form) => {
  let configDir: string;
  let session: StatusSession;
  let sessionId: string;
  let cwd: string;
  const status = { filters: { subagents: "status" } };

  beforeEach(async () => {
    const folder = await configFolder();
    ({ configDir, sessionId, cwd } = folder);
    session = new StatusSession(sessionId, folder.project, folder.directory, folder.cwd);
    await session.create();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(configDir, { recursive: true, force: true });
  });

  const idOf = (name: string) =>
    form === "air"
      ? `${sessionId}:replay-subagent:${session.launchOf(name)}`
      : session.agentIdOf(name)!;
  const stateOf = (state: keyof typeof RFD_STATES) => (form === "air" ? state : RFD_STATES[state]);

  function statusOf(frames: SessionReadFrame[]) {
    const updates = frames.filter(isStatus);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.sessionId).toBe(sessionId);
    expect(updates[0]!.update.sessionUpdate).toBe(
      form === "v2" ? "_subagent_status" : "session_info_update",
    );
    return subagentsOf(updates[0]!)!;
  }

  function statesOf(frames: SessionReadFrame[]) {
    return Object.fromEntries(statusOf(frames).map((entry) => [entry.sessionId, entry.state]));
  }

  const expectStates = (frames: SessionReadFrame[], states: Record<string, string>) =>
    expect(statesOf(frames)).toEqual(
      Object.fromEntries(
        Object.entries(states).map(([name, state]) => [
          idOf(name),
          stateOf(state as keyof typeof RFD_STATES),
        ]),
      ),
    );

  const initialStates = {
    done: "completed",
    failed: "failed",
    cancelled: "cancelled",
    stopped: "cancelled",
    bgdone: "completed",
    bgkilled: "cancelled",
    bgrun: "running",
    bgidle: "idle",
    outer: "running",
    nesteddone: "completed",
    nestedrun: "running",
    fgrun: "running",
  };

  it("reports every child once, outside the cursor, without reading a child transcript", async () => {
    const reads = vi.spyOn(resumedSession, "readTranscriptEntries");
    vi.mocked(getSubagentMessages).mockClear();
    const r = await reader(form);
    try {
      const first = await r.read({ sessionId, replayFrom: start, ...status });
      expectStates(first.frames, initialStates);
      expect(reads.mock.calls.filter(([file]) => file.includes(session.directory))).toEqual([]);
      expect(getSubagentMessages).not.toHaveBeenCalled();

      // The launches of a nested child are found again in the appended bytes only.
      const outer = path.join(session.directory, `agent-${session.agentIdOf("outer")}.jsonl`);
      const before = (await stat(outer)).size;
      await session.bash(session.agentIdOf("outer"));
      const appended = (await stat(outer)).size - before;
      const scanned = launchScanStats.bytes;
      const again = await r.read({ sessionId, replayFrom: start, ...status });
      expect(launchScanStats.bytes - scanned).toBe(appended);
      expect(statesOf(again.frames)).toEqual(statesOf(first.frames));
      expect(getSubagentMessages).not.toHaveBeenCalled();
      const entries = statusOf(first.frames);
      const byId = (name: string) => entries.find((entry) => entry.sessionId === idOf(name));
      expect(byId("bgrun")).toEqual({
        sessionId: idOf("bgrun"),
        state: stateOf("running"),
        background: true,
        agentType: "general-purpose",
        model: "claude-haiku-5",
        updatedAt: expect.stringMatching(/^2026-12-01T/),
        size: expect.any(Number),
      });
      expect(byId("nestedrun")).toMatchObject({ parentSessionId: idOf("outer") });
      expect(byId("done")).not.toHaveProperty("parentSessionId");
      // After the replay and its cursor; the title follows, outside the cursor on v1 too.
      const at = first.frames.findIndex(isStatus);
      expect(
        first.frames.findIndex((f) => f.update.sessionUpdate === "cursor_update"),
      ).toBeLessThan(at);
      expect(at).toBe(first.frames.length - 2);
      // The fixture has no title, so it is cleared.
      expect(first.frames.at(-1)!.update).toEqual({
        sessionUpdate: "session_info_update",
        title: null,
      });

      // A full read reads them: the spy sees child transcripts.
      await r.read({ sessionId, replayFrom: start });
      expect(reads.mock.calls.some(([file]) => file.includes(session.directory))).toBe(true);
    } finally {
      await r.dispose();
    }
  });

  it("sends the parent-stream frames of a full read without the child ends, and no child history", async () => {
    const r = await reader(form);
    try {
      const full = await r.read({ sessionId, replayFrom: start });
      const lazy = await r.read({ sessionId, replayFrom: start, ...status });
      // The ends that a full read sends after the history, and the title, which a status read sends outside the cursor.
      const isEnd = (f: SessionReadFrame) =>
        f.update.sessionUpdate === "subagent_state_update" ||
        (f.update.sessionUpdate === "subagent_update" &&
          (f.update.state as { state?: string } | undefined)?.state !== "running");
      const isTitle = (f: SessionReadFrame) =>
        f.update.sessionUpdate === "session_info_update" && "title" in f.update;
      expect(full.frames.some(isEnd)).toBe(true);
      expect(lazy.frames.filter(isEnd)).toEqual([]);
      const rootFrames = (frames: SessionReadFrame[]) =>
        withoutCursorUpdates(frames).filter(
          (f) => f.sessionId === sessionId && !isStatus(f) && !isEnd(f) && !isTitle(f),
        );
      expect(rootFrames(lazy.frames)).toEqual(rootFrames(full.frames));
      const lifecycle = (frames: SessionReadFrame[]) =>
        frames.filter((f) =>
          ["subagent_spawned", "subagent_state_update", "subagent_update"].includes(
            f.update.sessionUpdate,
          ),
        );
      expect(lifecycle(lazy.frames)).toEqual(lifecycle(full.frames).filter((f) => !isEnd(f)));
      // No message or tool call of a child's own history.
      const history = (frames: SessionReadFrame[]) =>
        frames.filter(
          (f) =>
            f.sessionId !== sessionId &&
            ["agent_message_chunk", "tool_call", "tool_call_update"].includes(
              f.update.sessionUpdate,
            ),
        );
      expect(history(full.frames).length).toBeGreaterThan(0);
      expect(history(lazy.frames)).toEqual([]);
      // A full read sends no status update.
      expect(full.frames.filter(isStatus)).toEqual([]);
    } finally {
      await r.dispose();
    }
  });

  it("follows the children's files: quiet, resumed, nested end, new launch and background end", async () => {
    const r = await reader(form);
    try {
      const first = await r.read({ sessionId, replayFrom: start, ...status });
      const cursorId = first.response.cursorId!;
      let current = cursorId;
      // As a client polls. The ends are in the status update, outside the
      // cursor, so no end invalidates the cursor.
      const poll = async () => {
        const next = await r.read({
          sessionId,
          replayFrom: { type: "cursor", cursorId: current },
          ...status,
        });
        current = next.response.cursorId ?? current;
        return next;
      };

      // Unchanged files: the checkpoint skips the render and repeats the status.
      vi.mocked(getSessionMessages).mockClear();
      const quiet = await poll();
      expect(quiet.response).toEqual({ cursorId });
      expect(getSessionMessages).not.toHaveBeenCalled();
      expect(statusOf(quiet.frames)).toEqual(statusOf(first.frames));

      // A finished child that is resumed grows: same cursor, the same end, a larger size.
      const sizeOf = (frames: SessionReadFrame[], name: string) =>
        statusOf(frames).find((entry) => entry.sessionId === idOf(name))!.size as number;
      await session.user(session.agentIdOf("done"), "Check once more", {
        origin: { kind: "coordinator" },
      });
      await session.bash(session.agentIdOf("done"));
      const resumed = await poll();
      expect(resumed.response).toEqual({ cursorId });
      expect(statesOf(resumed.frames)[idOf("done")]).toEqual(stateOf("completed"));
      expect(sizeOf(resumed.frames, "done")).toBeGreaterThan(sizeOf(first.frames, "done"));

      // A nested child ends in its parent's transcript.
      await session.answer(session.agentIdOf("nestedrun")!);
      await session.result(session.agentIdOf("outer"), session.launchOf("nestedrun"), "Report");
      const nested = await poll();
      expect(statesOf(nested.frames)[idOf("nestedrun")]).toEqual(stateOf("completed"));
      expect(statesOf(nested.frames)[idOf("outer")]).toEqual(stateOf("running"));

      // A new launch in the root is announced, and reported as running.
      await session.agent("late", undefined, { finish: false });
      const before = current;
      const late = await poll();
      expect(late.response.cursorId).not.toBe(before);
      expect(statesOf(late.frames)[idOf("late")]).toEqual(stateOf("running"));

      // A background child ends with its task notification in the root.
      await session.answer(session.agentIdOf("bgrun")!);
      await session.notify("bgrun", "completed");
      const ended = await poll();
      expect(statesOf(ended.frames)).toEqual(
        expect.objectContaining({
          [idOf("bgrun")]: stateOf("completed"),
          [idOf("late")]: stateOf("running"),
        }),
      );

      // A foreground child ends with its result in the root.
      await session.answer(session.agentIdOf("fgrun")!);
      await session.result(undefined, session.launchOf("fgrun"), "Report of fgrun");
      expect(statesOf((await poll()).frames)[idOf("fgrun")]).toEqual(stateOf("completed"));

      // The user stops a running child.
      await session.stop("late");
      expect(statesOf((await poll()).frames)[idOf("late")]).toEqual(stateOf("cancelled"));

      // A title and a changed title come after the status, outside the cursor on v1 too.
      for (const title of ["First title", "Second title"]) {
        await session.title(title);
        const titled = await poll();
        expect(titled.frames.at(-1)!.update).toEqual({
          sessionUpdate: "session_info_update",
          title,
        });
      }
    } finally {
      await r.dispose();
    }
  });

  it("skips the render of a quiet poll with TodoWrite, MCP and Skill calls in the root", async () => {
    const calls = [
      ["TodoWrite", { todos: [{ content: "Step", status: "pending", activeForm: "Step" }] }],
      ["mcp__docs__search", { query: "cursor" }],
      ["Skill", { skill: "example" }],
    ] as const;
    for (const [name, input] of calls) {
      const id = `toolu_${name}`;
      await session.assistant(undefined, [{ type: "tool_use", id, name, input }], "tool_use");
      await session.user(undefined, [{ type: "tool_result", tool_use_id: id, content: "ok" }]);
    }
    const r = await reader(form);
    try {
      const first = await r.read({ sessionId, replayFrom: start, ...status });
      const cursorId = first.response.cursorId!;
      const poll = () => r.read({ sessionId, replayFrom: { type: "cursor", cursorId }, ...status });
      vi.mocked(getSessionMessages).mockClear();
      expect((await poll()).response).toEqual({ cursorId });
      expect(getSessionMessages).not.toHaveBeenCalled();

      // A child's append is in the status of the next poll.
      const sizeOf = (frames: SessionReadFrame[]) =>
        statusOf(frames).find((entry) => entry.sessionId === idOf("bgrun"))!.size as number;
      await session.bash(session.agentIdOf("bgrun"));
      expect(sizeOf((await poll()).frames)).toBeGreaterThan(sizeOf(first.frames));

      // On AIR, the link of the Skill call names its SKILL.md: a new one renders
      // the history again, also together with a child's append.
      const skill = path.join(cwd, ".claude", "skills", "example", "SKILL.md");
      await mkdir(path.dirname(skill), { recursive: true });
      await writeFile(skill, "---\nname: example\n---\nExample skill\n");
      await session.bash(session.agentIdOf("bgrun"));
      vi.mocked(getSessionMessages).mockClear();
      if (form === "air") {
        await expect(poll()).rejects.toMatchObject(invalidCursor);
        expect(getSessionMessages).toHaveBeenCalled();
      } else {
        expect((await poll()).response).toEqual({ cursorId });
        expect(getSessionMessages).not.toHaveBeenCalled();
      }
    } finally {
      await r.dispose();
    }
  });

  it("rebuilds only the status after an append to a child that launched no children", async () => {
    const r = await reader(form);
    try {
      const first = await r.read({ sessionId, replayFrom: start, ...status });
      const cursorId = first.response.cursorId!;
      const sizeOf = (frames: SessionReadFrame[]) =>
        statusOf(frames).find((entry) => entry.sessionId === idOf("bgrun"))!.size as number;
      await session.bash(session.agentIdOf("bgrun"));
      await session.answer(session.agentIdOf("bgrun")!);
      vi.mocked(getSessionMessages).mockClear();
      const reads = vi.spyOn(resumedSession, "readTranscriptEntries");
      const next = await r.read({
        sessionId,
        replayFrom: { type: "cursor", cursorId },
        ...status,
      });
      // No render: the root part is the same, the status is new.
      expect(getSessionMessages).not.toHaveBeenCalled();
      expect(reads).not.toHaveBeenCalled();
      expect(next.response).toEqual({ cursorId });
      expect(statesOf(next.frames)[idOf("bgrun")]).toEqual(stateOf("idle"));
      expect(sizeOf(next.frames)).toBeGreaterThan(sizeOf(first.frames));
      // The status of a full render, and the cursor of the read from the start.
      const fresh = await r.read({ sessionId, replayFrom: start, ...status });
      expect(statusOf(next.frames)).toEqual(statusOf(fresh.frames));
      expect(fresh.response).toEqual({ cursorId });
      // The checkpoint has the new versions: the next poll is quiet.
      vi.mocked(getSessionMessages).mockClear();
      const quiet = await r.read({
        sessionId,
        replayFrom: { type: "cursor", cursorId },
        ...status,
      });
      expect(getSessionMessages).not.toHaveBeenCalled();
      expect(statusOf(quiet.frames)).toEqual(statusOf(fresh.frames));
    } finally {
      await r.dispose();
    }
  });

  it("rebuilds only the status after an append to a child that launched children, while its launches stay", async () => {
    const r = await reader(form);
    try {
      const first = await r.read({ sessionId, replayFrom: start, ...status });
      const cursorId = first.response.cursorId!;
      const owner = session.agentIdOf("outer")!;
      const sizeOf = (frames: SessionReadFrame[]) =>
        statusOf(frames).find((entry) => entry.sessionId === idOf("outer"))!.size as number;
      const poll = () => r.read({ sessionId, replayFrom: { type: "cursor", cursorId }, ...status });
      // Work of the parent that holds no launch, no launch result and no task notification.
      await session.bash(owner);
      vi.mocked(getSessionMessages).mockClear();
      const next = await poll();
      expect(getSessionMessages).not.toHaveBeenCalled();
      expect(next.response).toEqual({ cursorId });
      expect(sizeOf(next.frames)).toBeGreaterThan(sizeOf(first.frames));
      const fresh = await r.read({ sessionId, replayFrom: start, ...status });
      expect(statusOf(next.frames)).toEqual(statusOf(fresh.frames));
      expect(fresh.response).toEqual({ cursorId });
      // A nested child ends in its parent's transcript: the root render shows the launch result.
      await session.answer(session.agentIdOf("nestedrun")!);
      await session.result(owner, session.launchOf("nestedrun"), "Report");
      vi.mocked(getSessionMessages).mockClear();
      const answer = (read: Read) =>
        read({ sessionId, replayFrom: { type: "cursor", cursorId }, ...status }).catch(
          (error: { data?: { reason?: string } }) => error.data?.reason,
        );
      const ended = await answer(r.read);
      expect(getSessionMessages).toHaveBeenCalled();
      // The answer of a reader without a checkpoint.
      const other = await reader(form);
      try {
        expect(ended).toEqual(await answer(other.read));
      } finally {
        await other.dispose();
      }
    } finally {
      await r.dispose();
    }
  });

  it("renders again after an append to a child that launched children, and finds its new launch", async () => {
    const r = await reader(form);
    try {
      let { cursorId } = (await r.read({ sessionId, replayFrom: start, ...status })).response;
      const poll = async () => {
        const next = await r.read({
          sessionId,
          replayFrom: { type: "cursor", cursorId },
          ...status,
        });
        cursorId = next.response.cursorId ?? cursorId;
        return next;
      };
      // The metadata of a child of `bgrun` comes before its launch call in `bgrun`'s transcript.
      const owner = session.agentIdOf("bgrun")!;
      const agentId = "adeep000000000000";
      session.agents.set("deep", { agentId, launch: "toolu_deep" });
      await writeFile(
        path.join(session.directory, `agent-${agentId}.meta.json`),
        JSON.stringify({ agentType: "Explore", toolUseId: "toolu_deep", parentAgentId: owner }),
      );
      expect(statesOf((await poll()).frames)).not.toHaveProperty(idOf("deep"));
      const before = cursorId;
      await session.assistant(owner, [
        {
          type: "tool_use",
          id: "toolu_deep",
          name: "Agent",
          input: { description: "Task deep", prompt: "Do deep", subagent_type: "Explore" },
        },
      ]);
      vi.mocked(getSessionMessages).mockClear();
      const launched = await poll();
      expect(getSessionMessages).toHaveBeenCalled();
      expect(cursorId).not.toBe(before);
      expect(statusOf(launched.frames).find((entry) => entry.sessionId === idOf("deep"))).toEqual(
        expect.objectContaining({ parentSessionId: idOf("bgrun"), state: stateOf("running") }),
      );
    } finally {
      await r.dispose();
    }
  });

  it("scans only the appended bytes of a parent for a new nested launch, and a rewritten parent again", async () => {
    const r = await reader(form);
    try {
      let { cursorId } = (await r.read({ sessionId, replayFrom: start, ...status })).response;
      const poll = async () => {
        const next = await r.read({
          sessionId,
          replayFrom: { type: "cursor", cursorId },
          ...status,
        });
        cursorId = next.response.cursorId ?? cursorId;
        return next;
      };
      const outer = path.join(session.directory, `agent-${session.agentIdOf("outer")}.jsonl`);
      // Sizes come from the read bytes, not `stat`, so the file is never checked and then used.
      const sizeOf = async () => (await readFile(outer)).length;
      const before = await sizeOf();
      await session.agent("nestedlate", "outer", { finish: false });
      const appended = (await sizeOf()) - before;
      let scanned = launchScanStats.bytes;
      const launched = await poll();
      expect(launchScanStats.bytes - scanned).toBe(appended);
      expect(statusOf(launched.frames).find((e) => e.sessionId === idOf("nestedlate"))).toEqual(
        expect.objectContaining({ parentSessionId: idOf("outer"), state: stateOf("running") }),
      );

      // A rewrite in place keeps the file identity but moves the lines: the scan starts again.
      const text = await readFile(outer, "utf8");
      await writeFile(outer, text.replace('"content":"Do outer"', '"content":"Do outer now"'));
      scanned = launchScanStats.bytes;
      const rewritten = await poll();
      expect(launchScanStats.bytes - scanned).toBe(await sizeOf());
      expect(statesOf(rewritten.frames)).toEqual(statesOf(launched.frames));

      // A rewrite of the same size that turns a Bash call into a launch keeps every line end.
      // The metadata names a launch that the scan did not find, so the scan starts again.
      const before2 = await readFile(outer, "utf8");
      const call = /"id":"(toolu_bash\d+)","name":"Bash","input":\{"command":"date"\}/.exec(
        before2,
      )!;
      const launchId = call[1]!;
      const after = before2.replace(
        call[0],
        `"id":"${launchId}","name":"Agent","input":{"prompt":"date"}`,
      );
      expect(after.length).toBe(before2.length);
      await writeFile(outer, after);
      const agentId = "ainplace000000000";
      session.agents.set("inplace", { agentId, launch: launchId });
      await writeFile(
        path.join(session.directory, `agent-${agentId}.meta.json`),
        JSON.stringify({
          agentType: "Explore",
          toolUseId: launchId,
          parentAgentId: session.agentIdOf("outer"),
        }),
      );
      // The new launch is before others on the stream of `outer`, so the cursor cannot continue.
      await expect(poll()).rejects.toMatchObject(invalidCursor);
      const inPlace = await r.read({ sessionId, replayFrom: start, ...status });
      expect(statusOf(inPlace.frames).find((e) => e.sessionId === idOf("inplace"))).toEqual(
        expect.objectContaining({ parentSessionId: idOf("outer") }),
      );
    } finally {
      await r.dispose();
    }
  });

  /** Runs `during` once, in the next read of the root transcript, after the read. */
  function duringRootRead(during: () => Promise<void>) {
    const read = resumedSession.readTranscriptEntriesOf;
    return vi
      .spyOn(resumedSession, "readTranscriptEntriesOf")
      .mockImplementationOnce(async (...args) => {
        const records = await read(...args);
        await during();
        return records;
      });
  }

  it("sends the history that it read when the root grows during the read", async () => {
    const r = await reader(form);
    try {
      const first = await r.read({ sessionId, replayFrom: start, ...status });
      await session.bash(undefined);
      // The terminal appends while the reader reads the root.
      const entries = duringRootRead(() => session.answer(undefined, "Written during the read"));
      const during = await r.read({
        sessionId,
        replayFrom: { type: "cursor", cursorId: first.response.cursorId },
        ...status,
      });
      // One render: the root only grew after it.
      expect(entries).toHaveBeenCalledTimes(1);
      entries.mockRestore();
      const texts = (frames: SessionReadFrame[]) => JSON.stringify(frames);
      expect(during.response.cursorId).not.toBe(first.response.cursorId);
      expect(texts(during.frames)).toContain("toolu_bash");
      expect(texts(during.frames)).not.toContain("Written during the read");
      // The next poll sends the rest.
      const next = await r.read({
        sessionId,
        replayFrom: { type: "cursor", cursorId: during.response.cursorId },
        ...status,
      });
      expect(texts(next.frames)).toContain("Written during the read");
      expect(texts(next.frames)).not.toContain("toolu_bash");
    } finally {
      await r.dispose();
    }
  });

  it("renders again when the history changes between the renders of a read", async () => {
    // ExitPlanMode keeps no storage, so the read checks its render with a second one.
    await session.assistant(undefined, [
      { type: "tool_use", id: "toolu_plan", name: "ExitPlanMode", input: { plan: "Plan" } },
    ]);
    const r = await reader(form);
    try {
      const first = await r.read({ sessionId, replayFrom: start, ...status });
      await session.bash(undefined);
      const entries = duringRootRead(() => session.answer(undefined, "Written during the read"));
      const params = {
        sessionId,
        replayFrom: { type: "cursor", cursorId: first.response.cursorId },
        ...status,
      };
      const during = await r.read(params);
      // The first render, the second one that differs, and the third one that checks it.
      expect(entries).toHaveBeenCalledTimes(3);
      entries.mockRestore();
      expect(JSON.stringify(during.frames)).toContain("Written during the read");
      const fresh = await reader(form);
      try {
        expect(during).toEqual(await fresh.read(params));
      } finally {
        await fresh.dispose();
      }
    } finally {
      await r.dispose();
    }
  });

  it("does not take a root that changed in place and grew during the read as an append", async () => {
    await session.answer(undefined, "Original answer");
    const r = await reader(form);
    try {
      const first = await r.read({ sessionId, replayFrom: start, ...status });
      await session.bash(undefined);
      // A rewrite in place keeps the file and grows it, but changes the delivered history.
      const file = session.transcript();
      const entries = duringRootRead(async () => {
        const text = await readFile(file, "utf8");
        await writeFile(file, text.replace("Original answer", "Changed answer"));
        await session.answer(undefined, "Written during the read");
      });
      // The second render differs, and the retry with it finds the change of the delivered history.
      await expect(
        r.read({
          sessionId,
          replayFrom: { type: "cursor", cursorId: first.response.cursorId },
          ...status,
        }),
      ).rejects.toMatchObject(invalidCursor);
      expect(entries).toHaveBeenCalledTimes(2);
    } finally {
      await r.dispose();
    }
  });

  it("reports a child that handed back its report as the full read does, past long records", async () => {
    // A hand-back whose call is longer than the 64 KB window, and a child whose last record is.
    await session.agent("handback", undefined, { background: true, finish: false });
    await session.handback(session.agentIdOf("handback")!, "Long report ".repeat(10_000));
    await session.agent("longtail", undefined, { background: true, finish: false });
    const id = "toolu_long";
    await session.assistant(session.agentIdOf("longtail"), [
      { type: "tool_use", id, name: "Bash", input: { command: "cat log" } },
    ]);
    await session.user(
      session.agentIdOf("longtail"),
      [{ type: "tool_result", tool_use_id: id, content: "x".repeat(200_000) }],
      { toolUseResult: { stdout: "x".repeat(200_000), stderr: "" } },
    );
    const r = await reader(form);
    try {
      const lazy = await r.read({ sessionId, replayFrom: start, ...status });
      const entries = statusOf(lazy.frames);
      const entryOf = (name: string) => entries.find((entry) => entry.sessionId === idOf(name))!;
      expect(entryOf("handback")).toMatchObject({
        state: stateOf("idle"),
        model: "claude-haiku-5",
        updatedAt: expect.stringMatching(/^2026-12-01T/),
      });
      expect(entryOf("longtail")).toMatchObject({
        state: stateOf("running"),
        model: "claude-haiku-5",
        updatedAt: expect.stringMatching(/^2026-12-01T/),
      });
      if (form !== "air") {
        // The full read's last state of the child, which has no end.
        const full = await r.read({ sessionId, replayFrom: start });
        const last = full.frames
          .filter(
            (f) =>
              f.update.sessionUpdate === "subagent_update" &&
              f.update.sessionId === idOf("handback"),
          )
          .at(-1)!;
        expect(entryOf("handback").state).toEqual(last.update.state);
      }
    } finally {
      await r.dispose();
    }
  });

  it("ends a turn on any final stop reason and on an API error, with the last real model", async () => {
    for (const [name, stop] of [
      ["maxtokens", "max_tokens"],
      ["refusal", "refusal"],
    ] as const) {
      await session.agent(name, undefined, { background: true, finish: false });
      await session.assistant(session.agentIdOf(name), [{ type: "text", text: "Cut" }], stop);
    }
    await session.agent("apierror", undefined, { background: true, finish: false });
    await session.apiError(session.agentIdOf("apierror")!);
    const r = await reader(form);
    try {
      const entries = statusOf((await r.read({ sessionId, replayFrom: start, ...status })).frames);
      for (const name of ["maxtokens", "refusal", "apierror"]) {
        expect(entries.find((entry) => entry.sessionId === idOf(name))).toMatchObject({
          state: stateOf("idle"),
          model: "claude-haiku-5",
        });
      }
    } finally {
      await r.dispose();
    }
  });

  it.runIf(form === "air")(
    "reports a launch without a metadata file or an end as disconnected, as the full read does",
    async () => {
      const launch = "toolu_nometa";
      await session.assistant(undefined, [
        {
          type: "tool_use",
          id: launch,
          name: "Agent",
          input: { description: "Task nometa", prompt: "Do nometa", subagent_type: "Explore" },
        },
      ]);
      const id = `${sessionId}:replay-subagent:${launch}`;
      const r = await reader(form);
      try {
        const lazy = await r.read({ sessionId, replayFrom: start, ...status });
        const full = await r.read({ sessionId, replayFrom: start });
        const last = full.frames
          .filter(
            (f) =>
              f.update.sessionUpdate === "subagent_state_update" &&
              f.update.subagentSessionId === id,
          )
          .at(-1)!;
        expect(last.update.state).toBe("disconnected");
        expect(statesOf(lazy.frames)[id]).toBe("disconnected");
      } finally {
        await r.dispose();
      }
    },
  );

  it("keeps no checkpoint of a child transcript that is not a regular file", async () => {
    // A symbolic link keeps its own file version while its target grows.
    const file = path.join(session.directory, `agent-${session.agentIdOf("bgrun")}.jsonl`);
    const target = path.join(configDir, "bgrun.jsonl");
    await rename(file, target);
    await symlink(target, file);
    const r = await reader(form);
    try {
      const first = await r.read({ sessionId, replayFrom: start, ...status });
      const sizeOf = (frames: SessionReadFrame[]) =>
        statusOf(frames).find((entry) => entry.sessionId === idOf("bgrun"))!.size as number;
      await session.bash(session.agentIdOf("bgrun"));
      const next = await r.read({
        sessionId,
        replayFrom: { type: "cursor", cursorId: first.response.cursorId },
        ...status,
      });
      expect(sizeOf(next.frames)).toBeGreaterThan(sizeOf(first.frames));
    } finally {
      await r.dispose();
    }
  });

  it.each([
    ["an unknown filter", { updates: ["user_message"] }, ["updates"]],
    ["an unknown subagents value", { subagents: "none" }, ["subagents"]],
  ])("refuses %s", async (_name, filters, names) => {
    const r = await reader(form);
    try {
      await expect(r.read({ sessionId, replayFrom: start, filters })).rejects.toMatchObject({
        code: -32602,
        data: { reason: "unsupported_filter", filters: names },
      });
    } finally {
      await r.dispose();
    }
  });

  it("keeps a status cursor and a full cursor apart", async () => {
    const r = await reader(form);
    try {
      const lazy = await r.read({ sessionId, replayFrom: start, ...status });
      const full = await r.read({ sessionId, replayFrom: start });
      // `"full"` is the default read: it shares the default cursor.
      const explicit = await r.read({
        sessionId,
        replayFrom: start,
        filters: { subagents: "full" },
      });
      expect(explicit).toEqual(full);
      await expect(
        r.read({ sessionId, replayFrom: { type: "cursor", cursorId: lazy.response.cursorId } }),
      ).rejects.toMatchObject(invalidCursor);
      await expect(
        r.read({
          sessionId,
          replayFrom: { type: "cursor", cursorId: full.response.cursorId },
          ...status,
        }),
      ).rejects.toMatchObject(invalidCursor);
    } finally {
      await r.dispose();
    }
  });
});

describe("_session/read on v1 without native subagent sessions", () => {
  let configDir: string;
  let sessionId: string;

  beforeEach(async () => {
    const folder = await configFolder();
    ({ configDir, sessionId } = folder);
    await new StatusSession(sessionId, folder.project, folder.directory, folder.cwd).create();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(configDir, { recursive: true, force: true });
  });

  it("ignores the status request and refuses a child read", async () => {
    const r = await reader("plain");
    try {
      const full = await r.read({ sessionId, replayFrom: start });
      const lazy = await r.read({ sessionId, replayFrom: start, filters: { subagents: "status" } });
      expect(lazy).toEqual(full);
      await expect(
        r.read({ sessionId, subagentSessionId: "adone000000000000", replayFrom: start }),
      ).rejects.toMatchObject({ code: -32602, data: { reason: "subagent_read_unsupported" } });
    } finally {
      await r.dispose();
    }
  });
});

describe.each(["air", "rfd", "v2"] as const)(
  "_session/read cursors after a child's append (%s)",
  (form) => {
    let configDir: string;
    let session: StatusSession;
    let sessionId: string;

    beforeEach(async () => {
      const folder = await configFolder();
      ({ configDir, sessionId } = folder);
      session = new StatusSession(sessionId, folder.project, folder.directory, folder.cwd);
      await session.create();
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await rm(configDir, { recursive: true, force: true });
    });

    const idOf = (name: string) =>
      form === "air"
        ? `${sessionId}:replay-subagent:${session.launchOf(name)}`
        : session.agentIdOf(name)!;
    const isBoundary = (f: SessionReadFrame) =>
      f.update.sessionUpdate === "cursor_update" || f.update.sessionUpdate === "replay_complete";

    /** The frames of the stream `stream` in a full read from the start, without boundaries. */
    async function fullStream(r: Awaited<ReturnType<typeof reader>>, stream: string) {
      const full = await r.read({ sessionId, replayFrom: start });
      return full.frames.filter((f) => f.sessionId === stream && !isBoundary(f));
    }

    /**
     * Reads the child `name` from `cursorId` after `append`: the read sends the
     * frames that a full read has after the `seen` ones, and a new cursor.
     */
    async function continues(
      r: Awaited<ReturnType<typeof reader>>,
      name: string,
      cursorId: string,
      seen: number,
      append: () => Promise<void>,
    ) {
      const stream = idOf(name);
      await append();
      const next = await r.read({
        sessionId,
        subagentSessionId: stream,
        replayFrom: { type: "cursor", cursorId },
      });
      const expected = await fullStream(r, stream);
      const added = next.frames.filter((f) => !isBoundary(f));
      expect(added.length).toBeGreaterThan(0);
      expect(added).toEqual(expected.slice(seen));
      expect(next.response.cursorId).toMatch(/^read:v1:/);
      expect(next.response.cursorId).not.toBe(cursorId);
      return { cursorId: next.response.cursorId!, seen: expected.length };
    }

    for (const prompt of [true, false]) {
      it(`continues a child read of a running child, after its end and after more work${
        prompt ? "" : ", with a history that does not start with the prompt"
      }`, async () => {
        const agentId = session.agentIdOf("fgrun")!;
        if (!prompt) {
          await session.turnDuration(agentId);
          await session.bash(agentId);
        }
        const r = await reader(form);
        try {
          const stream = idOf("fgrun");
          const first = await r.read({ sessionId, subagentSessionId: stream, replayFrom: start });
          const own = first.frames.filter((f) => !isBoundary(f));
          expect(own).toEqual(await fullStream(r, stream));
          if (form !== "air") {
            // The prompt comes first, also when the history does not start with it.
            expect(own[0]!.update).toMatchObject({
              sessionUpdate: "session_message",
              messageId: session.launchOf("fgrun"),
            });
          }
          let state = { cursorId: first.response.cursorId!, seen: own.length };
          // The child still runs.
          state = await continues(r, "fgrun", state.cursorId, state.seen, () =>
            session.bash(agentId),
          );
          // The child ends: its answer, then the launch's result on the root.
          state = await continues(r, "fgrun", state.cursorId, state.seen, async () => {
            await session.answer(agentId, "Report of fgrun");
            await session.result(undefined, session.launchOf("fgrun"), "Report of fgrun");
          });
          // The child works again after its end, as after a SendMessage.
          await continues(r, "fgrun", state.cursorId, state.seen, () => session.bash(agentId));
        } finally {
          await r.dispose();
        }
      });
    }

    it("continues a default read after appends to a child whose history does not start with the prompt", async () => {
      const agentId = session.agentIdOf("bgidle")!;
      await session.turnDuration(agentId);
      await session.bash(agentId);
      const stream = idOf("bgidle");
      const r = await reader(form);
      try {
        const first = await r.read({ sessionId, replayFrom: start });
        let cursorId = first.response.cursorId!;
        let seen = first.frames.filter((f) => f.sessionId === stream && !isBoundary(f)).length;
        for (const append of [() => session.bash(agentId), () => session.answer(agentId)]) {
          await append();
          const next = await r.read({ sessionId, replayFrom: { type: "cursor", cursorId } });
          const expected = await fullStream(r, stream);
          const added = next.frames.filter((f) => f.sessionId === stream && !isBoundary(f));
          expect(added.length).toBeGreaterThan(0);
          expect(added).toEqual(expected.slice(seen));
          expect(next.response.cursorId).not.toBe(cursorId);
          cursorId = next.response.cursorId!;
          seen = expected.length;
        }
      } finally {
        await r.dispose();
      }
    });
  },
);
