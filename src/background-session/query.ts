/**
 * Stands in for the SDK's `query()` for a session of the background service
 * (`supervisor.ts`). It turns what the session's mod reports into the messages
 * that the SDK would send, so the cores need not know the difference. Closing
 * it only lets go of the session.
 */
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import {
  query,
  renameSession,
  type Options,
  type PermissionMode,
  type PermissionUpdate,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { Bridge, BridgeEvent } from "./bridge.js";
import { attach, detach, filesOf, type LaunchRequest } from "./supervisor.js";

const GREETING_MS = 15_000;
/** How long the catalog's Claude Code stays after its last use. */
const CATALOG_IDLE_MS = 10_000;
/** What only a person answers, whatever the mode. */
const PERSON_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);
const ROUTE_ENV = /^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH_TOKEN$)/;

type Ask = {
  tool: string;
  input: string;
  id: string;
  agentId?: string;
  /** Allowed anyway: asked only so the answer can switch the mode. */
  quiet: boolean;
  setMode?: PermissionMode;
  /** Of the call of an MCP App's page, outside the turn. */
  page?: boolean;
};
type Agent = {
  agentId: string;
  toolUseId: string;
  prompt: string;
  description: string;
  subagentType: string;
  background: boolean;
};

/**
 * A Claude Code process that never gets a prompt. It answers what the session's
 * mod cannot: the models, commands, agents and MCP servers. It starts on demand
 * and ends when it is idle, so an open session does not hold a second process.
 */
class Catalog {
  private running?: Query;
  private uses = 0;
  private timer?: ReturnType<typeof setTimeout>;
  /** Names the methods that the installed SDK has. */
  readonly shape: Query;
  readonly initialization: ReturnType<Query["initializationResult"]>;

  constructor(private readonly options: Options) {
    this.shape = this.open();
    this.initialization = this.use((q) => q.initializationResult());
    this.initialization.catch(() => {});
  }

  private open(): Query {
    const idle: AsyncIterable<SDKUserMessage> = {
      [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
    };
    return (this.running ??= query({
      prompt: idle,
      options: { ...this.options, persistSession: false },
    }));
  }

  async use<T>(ask: (q: Query) => Promise<T> | T): Promise<T> {
    clearTimeout(this.timer);
    this.uses++;
    try {
      return await ask(this.open());
    } finally {
      if (--this.uses === 0) {
        this.timer = setTimeout(() => this.close(), CATALOG_IDLE_MS);
        this.timer.unref();
      }
    }
  }

  close(): void {
    clearTimeout(this.timer);
    this.running?.close();
    this.running = undefined;
  }
}

const usageOf = (usage: object | undefined) => ({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  ...usage,
});

/** The prompt as text. Its images and documents go to files that Claude reads. */
export async function promptText(
  content: SDKUserMessage["message"]["content"],
  directory: string,
): Promise<string> {
  if (typeof content === "string") return content;
  const parts = await Promise.all(
    content.map(async (block) => {
      if (block.type === "text") return block.text;
      if (block.type !== "image" && block.type !== "document")
        throw new Error(`A background session cannot take a ${block.type} block in a prompt`);
      const { source } = block;
      if (source.type === "url") return source.url;
      if (source.type !== "base64" && source.type !== "text")
        throw new Error(`A background session cannot take a ${block.type} of type ${source.type}`);
      const extension = source.type === "text" ? "txt" : source.media_type.split("/")[1];
      const path = join(directory, `${randomUUID()}.${extension}`);
      await writeFile(path, source.data, source.type === "text" ? "utf8" : "base64");
      return `@${path}`;
    }),
  );
  return parts.join("\n");
}

/**
 * A mod gets the model's copy of a result, which has the structured content only
 * as the JSON text of its last block.
 */
export function withStructuredContent(result: {
  content: { type: string; text?: string }[];
  structuredContent?: unknown;
}) {
  const last = result.content.at(-1);
  if (result.structuredContent !== undefined || last?.type !== "text") return result;
  try {
    const value: unknown = JSON.parse(last.text ?? "");
    if (typeof value === "object" && value !== null && !Array.isArray(value))
      return { ...result, structuredContent: value };
  } catch {
    // Plain text.
  }
  return result;
}

type Decision =
  | {
      behavior: "allow";
      updatedInput?: Record<string, unknown>;
      updatedPermissions?: PermissionUpdate[];
    }
  | { behavior: "deny"; message: string; interrupt?: boolean };

/** What a request gets with no person asked. `undefined`: ask. */
export function decideAlone(
  { tool_name: tool, permission_suggestions: suggestions = [] }: any,
  { mode, quiet, disallowed }: { mode: PermissionMode; quiet?: boolean; disallowed?: string[] },
): Decision | undefined {
  if (disallowed?.includes(tool))
    return { behavior: "deny", message: `${tool} is not available in this session.` };
  if (quiet) return { behavior: "allow" };
  if (PERSON_TOOLS.has(tool)) return undefined;
  if (mode === "bypassPermissions") return { behavior: "allow" };
  if (mode === "dontAsk")
    return { behavior: "deny", message: `Permission to use ${tool} was denied: nobody is asked.` };
  // Claude Code suggests the mode for exactly the edits that it covers.
  const edits = (suggestions as PermissionUpdate[]).filter(
    (update) => update.type === "setMode" && update.mode === "acceptEdits",
  );
  if (mode === "acceptEdits" && edits.length > 0)
    return { behavior: "allow", updatedPermissions: edits };
  return undefined;
}

/** Rejects unless the rules, or `ask` where they ask, allow a page's call. */
export async function permitPageCall(
  { decision, reason }: { decision: "allow" | "ask" | "deny"; reason?: string },
  ask: () => Decision | Promise<Decision>,
): Promise<void> {
  if (decision === "allow") return;
  const answer = decision === "ask" ? await ask() : { behavior: "deny", message: reason };
  if (answer.behavior !== "allow")
    throw new Error(`The tool did not run: ${"message" in answer ? answer.message : "denied"}`);
}

/** How to decide a page's call: as Claude's call to `tool`, if Claude has it. */
export type PageCheck = { tool: string; pagesOnly: boolean };

type PageResult = { content: { type: string; text?: string }[]; isError?: boolean };

export function backgroundQuery(
  { prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options },
  request: LaunchRequest,
  log: (...args: unknown[]) => void,
): Query {
  const sessionId = (options.resume ?? options.sessionId)!;
  for (const name of Object.keys(options.env ?? {}))
    if (ROUTE_ENV.test(name) && options.env![name] !== process.env[name])
      throw new Error(
        `A background session takes its provider and login from the adapter's environment, and ${name} differs. Set it there, or start the adapter without CLAUDE_AGENT_ACP_BACKGROUND.`,
      );
  const { resumeSessionAt, hooks, canUseTool } = options;
  const catalog = new Catalog({
    ...options,
    resume: undefined,
    resumeSessionAt: undefined,
    sessionId: undefined,
    hooks: undefined,
  });

  const out: SDKMessage[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const push = (message: object) => {
    out.push({
      session_id: sessionId,
      uuid: randomUUID(),
      parent_tool_use_id: null,
      ...message,
    } as unknown as SDKMessage);
    wake?.();
  };
  const system = (subtype: string, fields: object) => push({ type: "system", subtype, ...fields });
  const stream = (event: object) => push({ type: "stream_event", event });
  const state = (name: string) => system("session_state_changed", { state: name });

  let bridge!: Bridge;
  let mode: PermissionMode = options.permissionMode ?? "default";
  const waiting: { uuid: string; text: string; message: SDKUserMessage }[] = [];
  let served: string[] = [];
  const asked: Ask[] = [];
  const agents = new Map<string, Agent>();
  let messageId = "";
  let block = -1;
  let started!: () => void;
  /** The core reads this query's messages, so it can answer a request. */
  const reading = new Promise<void>((resolve) => (started = resolve));

  const begin = (step: { turnId: string; index: number; model: string }) => {
    messageId = `msg_${step.turnId}_${step.index}`;
    block = -1;
    const message = { id: messageId, type: "message", role: "assistant", model: step.model };
    const empty = { content: [], stop_reason: null, stop_sequence: null, usage: usageOf({}) };
    stream({ type: "message_start", message: { ...message, ...empty } });
  };
  const endBlock = () => {
    if (block >= 0) stream({ type: "content_block_stop", index: block });
    block = -1;
  };
  const blockStart = (chunk: any) =>
    chunk.kind === "tool"
      ? { type: "tool_use", id: chunk.id, name: chunk.name, input: {} }
      : chunk.kind === "thinking"
        ? { type: "thinking", thinking: "", signature: "" }
        : { type: "text", text: "" };
  const chunkDelta = (chunk: any) =>
    chunk.kind === "text"
      ? { type: "text_delta", text: chunk.text }
      : chunk.kind === "thinking"
        ? { type: "thinking_delta", thinking: chunk.text }
        : chunk.kind === "input"
          ? { type: "input_json_delta", partial_json: chunk.json }
          : undefined;
  const chunk = (c: any) => {
    if (c.kind === "stop") {
      endBlock();
      const delta = { stop_reason: c.stopReason, stop_sequence: null };
      stream({ type: "message_delta", delta, usage: usageOf(c.usage) });
      return stream({ type: "message_stop" });
    }
    if (c.index !== block) {
      endBlock();
      block = c.index;
      stream({ type: "content_block_start", index: block, content_block: blockStart(c) });
    }
    const delta = chunkDelta(c);
    if (delta) stream({ type: "content_block_delta", index: block, delta });
  };

  const row = ({ uuid, message, model, agentId, result }: BridgeEvent) => {
    const agent = agentId === undefined ? undefined : agents.get(agentId);
    if (agentId !== undefined && !agent) return;
    const from = agent
      ? {
          parent_tool_use_id: agent.toolUseId,
          agent_id: agentId,
          subagent_type: agent.subagentType,
        }
      : {};
    if (message.type === "user") {
      const body = { role: "user", content: message.content };
      const read =
        typeof result === "string"
          ? withStructuredContent({ content: [{ type: "text", text: result }] })
          : {};
      const output = "structuredContent" in read ? read : result;
      const structured = output === undefined ? {} : { tool_use_result: output };
      return push({ type: "user", uuid, message: body, ...structured, ...from });
    }
    const id = agent ? `msg_${uuid}` : messageId;
    const body = { id, type: "message", role: "assistant", model: model ?? "" };
    const end = { stop_reason: null, stop_sequence: null, usage: usageOf({}) };
    push({
      type: "assistant",
      uuid,
      message: { ...body, content: message.content, ...end },
      ...from,
    });
  };

  /** Runs the core's hook callbacks. They observe: a session that runs on does not wait for an answer. */
  const runHooks = async (input: { hook_event_name: string; [key: string]: unknown }) => {
    const { hook_event_name: event, tool_name: tool, tool_use_id: toolUseId } = input;
    const full = { session_id: sessionId, cwd: options.cwd, transcript_path: "", ...input };
    const signal = new AbortController().signal;
    for (const { matcher, hooks: callbacks } of hooks?.[event as keyof typeof hooks] ?? [])
      if (!matcher || new RegExp(`^(?:${matcher})$`).test(String(tool)))
        for (const callback of callbacks)
          await callback(full as never, toolUseId as string | undefined, { signal }).catch(
            (error: unknown) => log(`${event} hook failed:`, error),
          );
  };

  const taskOf = (agent: Agent) => ({ task_id: agent.agentId, tool_use_id: agent.toolUseId });
  const agentStarted = (agent: Agent) => {
    agents.set(agent.agentId, agent);
    void runHooks({
      hook_event_name: "SubagentStart",
      agent_id: agent.agentId,
      agent_type: agent.subagentType,
    });
    const { description, subagentType: subagent_type, prompt, background } = agent;
    const details = { description, subagent_type, prompt, is_backgrounded: background };
    system("task_started", { ...taskOf(agent), ...details, task_type: "local_agent" });
  };
  const agentEnded = ({ agent, status, text }: BridgeEvent) => {
    void runHooks({
      hook_event_name: "SubagentStop",
      agent_id: agent.agentId,
      agent_type: agent.subagentType,
      last_assistant_message: text,
    });
    system("task_updated", { ...taskOf(agent), patch: { status, end_time: Date.now() } });
    system("task_notification", { ...taskOf(agent), status, output_file: "", summary: text });
  };

  const toMode = (name: PermissionMode): PermissionUpdate => ({
    type: "setMode",
    mode: name,
    destination: "session",
  });
  const answer = async (message: any, res: ServerResponse) => {
    const gone = new AbortController();
    res.on("close", () => !res.writableEnded && gone.abort());
    const input = JSON.stringify(message.tool_input);
    const find = (): Ask | undefined =>
      message.ask ?? asked.findLast((a) => a.tool === message.tool_name && a.input === input);
    await reading;
    // The mod names the tool use on a connection of its own, about when the request comes.
    for (let tries = 0; tries < 20 && !find() && !bridge.leavingPlan; tries++)
      await new Promise((resolve) => setTimeout(resolve, 25));
    const ask = find();
    if (ask && !message.ask) asked.splice(asked.indexOf(ask), 1);
    let decision: Decision | undefined;
    if (message.tool_name === "ExitPlanMode" && bridge.leavingPlan) {
      bridge.leavingPlan = false;
      decision = { behavior: "allow", updatedInput: message.tool_input ?? {} };
    } else
      decision = decideAlone(message, {
        mode,
        quiet: ask?.quiet,
        disallowed: options.disallowedTools,
      });
    if (!decision) {
      if (!ask?.page) state("requires_action");
      decision = (await canUseTool!(message.tool_name, message.tool_input, {
        signal: gone.signal,
        suggestions: message.permission_suggestions,
        toolUseID: ask?.id ?? randomUUID(),
        ...(ask?.agentId ? { agentID: ask.agentId } : {}),
      } as Parameters<NonNullable<typeof canUseTool>>[2])) as Decision;
      if (!ask?.page) state("running");
    }
    if (decision.behavior === "allow") {
      const chosen = decision.updatedPermissions?.findLast((update) => update.type === "setMode");
      // Leaving plan mode puts the earlier mode back over the one in the answer.
      if (chosen && message.tool_name === "ExitPlanMode") void setMode(chosen.mode);
      else if (ask?.setMode && !chosen)
        decision.updatedPermissions = [...(decision.updatedPermissions ?? []), toMode(ask.setMode)];
    }
    const hookSpecificOutput = { hookEventName: "PermissionRequest", decision };
    res.end(JSON.stringify({ hookSpecificOutput }));
  };
  const setMode = (name: PermissionMode) => {
    mode = name;
    return bridge.request("mode", { mode: name });
  };

  const serve = (storedAs: string, is: (text: string) => boolean) => {
    const index = waiting.findIndex((p) => is(p.text));
    if (index < 0) return;
    const [{ uuid, message }] = waiting.splice(index, 1);
    served.push(uuid);
    push({ ...message, isReplay: true, uuid, storedAs });
  };
  const done = (event: BridgeEvent) => {
    const aborted = event.reason === "aborted";
    const { usage = {}, context, model } = event;
    const outcome = aborted
      ? { subtype: "error_during_execution", terminal_reason: "aborted_streaming", errors: [] }
      : { subtype: "success", terminal_reason: "completed", result: event.answer };
    const modelUsage = context && {
      [model ?? "default"]: {
        inputTokens: usage.input_tokens ?? 0,
        outputTokens: usage.output_tokens ?? 0,
        cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
        cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
        webSearchRequests: 0,
        costUSD: event.costUsd ?? 0,
        contextWindow: context.window,
      },
    };
    push({
      type: "result",
      ...outcome,
      is_error: event.reason === "error",
      duration_ms: event.durationMs,
      duration_api_ms: event.durationMs,
      num_turns: 1,
      stop_reason: "end_turn",
      total_cost_usd: event.costUsd ?? 0,
      usage: usageOf(usage),
      modelUsage: modelUsage ?? {},
      permission_denials: [],
      user_message_uuids: served,
    });
    served = [];
    state("idle");
  };

  const event = (e: BridgeEvent) => {
    switch (e.t) {
      case "hello":
        asked.push(...e.asked);
        e.agents.forEach(agentStarted);
        if (e.turn) state("running");
        e.open.forEach(row);
        if (e.step) {
          begin(e.step);
          e.step.chunks.forEach(chunk);
        }
        return;
      case "prompt":
        return serve(e.uuid, (text) => text === e.text);
      case "steered":
        return serve(e.uuid, (text) => e.text.includes(text));
      case "turn":
        return state("running");
      case "step":
        return begin(e as unknown as Parameters<typeof begin>[0]);
      case "chunk":
        return chunk(e.c);
      case "row":
        return row(e);
      case "agent":
        return agentStarted(e.agent);
      case "agentBackground":
        return system("task_updated", { ...taskOf(e.agent), patch: { is_backgrounded: true } });
      case "agentEnd":
        return agentEnded(e);
      case "asked":
        return void asked.push(e.a);
      case "ask":
        return void answer(e.message, e.res).catch((error) => {
          // The hook asks again: this adapter's next query, or the next adapter.
          log("A permission request was not answered:", error);
          e.res.destroy();
        });
      case "done":
        return done(e);
      default:
    }
  };

  const owner = { event, hook: runHooks };
  const sendPrompts = async (directory: string) => {
    for await (const message of prompt) {
      const uuid = message.uuid ?? randomUUID();
      try {
        const text = await promptText(message.message.content, directory);
        waiting.push({ uuid, text, message });
        await bridge.request("prompt", { text, steer: message.priority === "next" });
      } catch (error) {
        if (closed) return;
        const index = waiting.findIndex((p) => p.uuid === uuid);
        if (index >= 0) waiting.splice(index, 1);
        push({ ...message, isReplay: true, uuid });
        const errors = [error instanceof Error ? error.message : String(error)];
        const failed = {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors,
        };
        const zero = { duration_ms: 0, duration_api_ms: 0, num_turns: 0, total_cost_usd: 0 };
        const rest = {
          stop_reason: null,
          usage: usageOf({}),
          modelUsage: {},
          permission_denials: [],
        };
        push({ ...failed, ...zero, ...rest, user_message_uuids: [uuid] });
        state("idle");
      }
    }
  };
  const ready = (async () => {
    await catalog.initialization;
    const session = await attach(sessionId, request);
    bridge = session.bridge;
    bridge.mcp = options.mcpServers as Bridge["mcp"];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      const why = `Background session ${sessionId} does not answer. \`claude agents\` shows it.`;
      timer = setTimeout(() => reject(new Error(why)), GREETING_MS);
    });
    await Promise.race([bridge.greeted, late]).finally(() => clearTimeout(timer));
    // The query that this one replaces hears nothing more.
    bridge.own(owner);
    if (resumeSessionAt) await bridge.request("rewind", { at: resumeSessionAt });
    await setMode(mode);
    void sendPrompts(filesOf(session.key));
  })();
  ready.catch((error) => {
    log(`Background session ${sessionId} did not start:`, error);
    finish();
  });
  const finish = () => {
    closed = true;
    wake?.();
  };
  const messages = (async function* (): AsyncGenerator<SDKMessage, void> {
    await ready;
    started();
    for (;;) {
      while (out.length > 0) yield out.shift()!;
      if (closed) return;
      await new Promise<void>((resolve) => (wake = resolve));
    }
  })();

  const refuse = (what: string) => async () => {
    throw new Error(
      `A background session cannot ${what}. Start the adapter without CLAUDE_AGENT_ACP_BACKGROUND to use it.`,
    );
  };
  const close = () => {
    if (closed) return;
    finish();
    catalog.close();
    if (bridge?.owner === owner) detach(sessionId);
    (options as { onProcessExit?: (code: number) => void }).onProcessExit?.(0);
  };
  const own: Record<PropertyKey, unknown> = {
    initializationResult: async () => {
      await ready;
      return catalog.initialization;
    },
    interrupt: async () => {
      await bridge.request("abort");
      return { still_queued: [] };
    },
    setModel: (model?: string) =>
      bridge.request("model", { model: model && model !== "default" ? model : null }),
    setPermissionMode: async (name: PermissionMode) => {
      await setMode(name);
      return { mode: name };
    },
    applyFlagSettings: async (settings: Record<string, unknown>) => {
      if (settings.ultracode === true) await refuse("run ultracode")();
      if (settings.fastMode === true) await refuse("use Fast mode")();
      if (settings.env !== undefined) await refuse("change its provider")();
      if ("effortLevel" in settings)
        await bridge.request("effort", { effort: settings.effortLevel ?? null });
    },
    getContextUsage: async () => {
      const { tokens = 0, window } = await bridge.request<{ tokens?: number; window: number }>(
        "usage",
      );
      return { totalTokens: tokens, maxTokens: window, rawMaxTokens: window };
    },
    // The catalog's query runs another session, so the stored title is written directly.
    renameSession: (title: string, id: string = sessionId) =>
      renameSession(id, title, options.cwd ? { dir: options.cwd } : {}),
    stopTask: (taskId: string) => bridge.request("stopTask", { taskId }),
    mcpCall: async (server: string, tool: string, args: object, check?: PageCheck) => {
      const run = async (op: string, as?: string) =>
        withStructuredContent(await bridge.request<PageResult>(op, { server, tool, args, as }));
      if (!check) return run("mcpCall");
      const { tool: as, pagesOnly } = check;
      if (!pagesOnly) return run("checkedCall", as);
      // Claude Code decides no call to a tool that Claude does not have.
      const verdict = await bridge.request<Parameters<typeof permitPageCall>[0]>("mcpCheck", {
        server,
        as,
      });
      await permitPageCall(verdict, async () => {
        const alone = decideAlone({ tool_name: as }, { mode, disallowed: options.disallowedTools });
        const ask = { signal: new AbortController().signal, toolUseID: randomUUID() };
        return (
          alone ??
          ((await canUseTool!(
            as,
            args as Record<string, unknown>,
            ask as Parameters<NonNullable<typeof canUseTool>>[2],
          )) as Decision)
        );
      });
      return run("mcpCall");
    },
    // Claude Code took the prompt when the mod submitted it.
    cancelAsyncMessage: async () => false,
    rewindFiles: async () => ({ canRewind: false, error: "Not kept for a background session" }),
    getTaskOutput: undefined,
    toggleMcpServer: refuse("turn an MCP server on or off"),
    reconnectMcpServer: refuse("reconnect an MCP server"),
    mcpAuthenticate: refuse("sign in to an MCP server"),
    reloadPlugins: refuse("reload plugins"),
    enableRemoteControl: refuse("turn on Remote Control"),
    close,
    next: () => messages.next(),
    return: async () => {
      close();
      return { done: true, value: undefined };
    },
    [Symbol.asyncIterator]: () => messages,
  };
  return new Proxy(catalog.shape, {
    get: (shape, name) =>
      name in own
        ? own[name]
        : typeof shape[name as keyof Query] === "function"
          ? (...args: unknown[]) => catalog.use((q) => (q as any)[name](...args))
          : shape[name as keyof Query],
    has: (shape, name) => (name in own ? own[name] !== undefined : name in shape),
  });
}
