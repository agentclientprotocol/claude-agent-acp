/**
 * Starts, wakes and removes sessions of Claude Code's own supervisor
 * (`claude --bg`), and records how an adapter reaches each one again.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type { McpServer } from "@agentclientprotocol/sdk/unstable";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { claudeCliPath } from "../claude-cli.js";
import { clientSystemPrompt, sessionSystemPrompt } from "../client-system-prompt.js";
import type { NewSessionMeta } from "../new-session-meta.js";
import { Bridge } from "./bridge.js";
import { pluginFiles, SCRIPT_ENV } from "./mod.js";

const exec = promisify(execFile);

/** Opt-in: sessions run in the background service and outlive the adapter. */
export const BACKGROUND_SESSIONS = process.env.CLAUDE_AGENT_ACP_BACKGROUND === "1";

const root = () =>
  join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "acp-background");

/** How an adapter reaches a session again. `key` names its files. */
type Session = { sessionId: string; key: string; job: string };

const socketOf = (key: string) => join(root(), `${key}.sock`);
/** Where the session's prompt images and documents go. */
export const filesOf = (key: string) => join(root(), `${key}-files/`);

async function readSession(sessionId: string): Promise<Session | undefined> {
  const path = join(root(), `${sessionId}.json`);
  return existsSync(path) ? (JSON.parse(await readFile(path, "utf8")) as Session) : undefined;
}

/** The request that starts the session, as far as the launch reads it. */
export type LaunchRequest = {
  cwd: string;
  additionalDirectories?: readonly string[] | null;
  mcpServers?: readonly McpServer[] | null;
  systemPrompt?: unknown;
  _meta?: unknown;
};

const CARRIED = new Set([
  "additionalDirectories",
  "agent",
  "allowedTools",
  "disallowedTools",
  "model",
]);

/** The command line of a new session. A woken one keeps what it was launched with. */
export function launchArgs(request: LaunchRequest): string[] {
  const meta = request._meta as
    (NewSessionMeta & { systemPrompt?: unknown; disableBuiltInTools?: boolean }) | undefined;
  const client: Options = meta?.claudeCode?.options ?? {};
  const refused = Object.keys(client).filter((name) => !CARRIED.has(name));
  if (refused.length > 0)
    throw RequestError.invalidParams(
      { options: refused },
      `A background session cannot take _meta.claudeCode.options.${refused[0]}. Leave it out, or start the adapter without CLAUDE_AGENT_ACP_BACKGROUND.`,
    );
  const directories = [
    ...(client.additionalDirectories ?? []),
    ...(request.additionalDirectories ?? []),
  ];
  const prompt = sessionSystemPrompt(
    clientSystemPrompt(request.systemPrompt as Parameters<typeof clientSystemPrompt>[0]),
    meta?.systemPrompt,
  );
  const append = typeof prompt === "object" && "append" in prompt ? prompt.append : undefined;
  return [
    ...directories.flatMap((directory) => ["--add-dir", directory]),
    ...(typeof prompt === "string" ? ["--system-prompt", prompt] : []),
    ...(append ? ["--append-system-prompt", append] : []),
    ...(client.model ? ["--model", client.model] : []),
    ...(client.agent ? ["--agent", client.agent] : []),
    ...(client.allowedTools?.length ? ["--allowedTools", client.allowedTools.join(",")] : []),
    ...(client.disallowedTools?.length
      ? ["--disallowedTools", client.disallowedTools.join(",")]
      : []),
    ...(meta?.disableBuiltInTools === true ? ["--tools", ""] : []),
  ];
}

/**
 * The session's MCP servers as `--mcp-config` takes them. An `acp` server lives
 * in this adapter, so the session starts `relay` for it, which finds the adapter
 * that is attached.
 */
export function mcpConfig(servers: readonly McpServer[] | null | undefined, relay: string) {
  const pairs = (list: readonly { name: string; value: string }[] | undefined) =>
    Object.fromEntries((list ?? []).map(({ name, value }) => [name, value]));
  const config = (server: any) => {
    if (server.type === "acp")
      return { command: process.execPath, args: [relay, server.name], env: SCRIPT_ENV };
    if (server.type === "http" || server.type === "sse")
      return { type: server.type, url: server.url, headers: pairs(server.headers) };
    return { command: server.command, args: server.args ?? [], env: pairs(server.env) };
  };
  return {
    mcpServers: Object.fromEntries((servers ?? []).map((server) => [server.name, config(server)])),
  };
}

async function claude(args: string[], cwd?: string): Promise<string> {
  const running = exec(await claudeCliPath(), args, { cwd, timeout: 60_000 });
  running.child.stdin?.end();
  try {
    return (await running).stdout;
  } catch (error) {
    const { stdout = "", stderr = "" } = error as { stdout?: string; stderr?: string };
    throw RequestError.internalError(
      undefined,
      `claude ${args[0]} failed: ${`${stderr}${stdout}`.trim() || String(error)}`,
    );
  }
}

type Job = { id: string; sessionId?: string; pid?: number };
const jobs = async () => JSON.parse(await claude(["agents", "--json"])) as Job[];

async function start(args: string[], cwd: string, key: string): Promise<Session> {
  const job = /backgrounded · ([0-9a-f]+)/.exec(await claude(["--bg", ...args], cwd))?.[1];
  if (!job) throw RequestError.internalError(undefined, "claude --bg named no session");
  for (let tries = 0; tries < 40; tries++) {
    const sessionId = (await jobs()).find(({ id }) => id === job)?.sessionId;
    if (sessionId) {
      const session = { sessionId, key, job };
      await writeFile(join(root(), `${sessionId}.json`), JSON.stringify(session));
      return session;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw RequestError.internalError(undefined, `Background session ${job} did not appear`);
}

/** Writes the session's plugin and MCP servers, and returns the flags that name them. */
async function prepare(request: LaunchRequest, key: string): Promise<string[]> {
  const plugin = join(root(), `${key}-plugin`);
  for (const [name, text] of Object.entries(pluginFiles(socketOf(key), filesOf(key)))) {
    await mkdir(dirname(join(plugin, name)), { recursive: true });
    await writeFile(join(plugin, name), text);
  }
  await mkdir(filesOf(key), { recursive: true });
  // Its headers and env can hold credentials.
  const mcp = join(root(), `${key}-mcp.json`);
  await writeFile(mcp, JSON.stringify(mcpConfig(request.mcpServers, join(plugin, "relay.mjs"))), {
    mode: 0o600,
  });
  const settings = {
    // As the SDK starts Claude Code, so the adapter's servers answer it alike.
    env: { MCP_PROTOCOL_NEGOTIATION: "auto" },
    // Work in the session's own directory, as a session of the SDK does.
    worktree: { bgIsolation: "none" },
  };
  return [
    ...["--plugin-dir", plugin, "--mcp-config", mcp],
    ...["--settings", JSON.stringify(settings), "--permission-mode", "default"],
    ...launchArgs(request),
  ];
}

export type Attached = { bridge: Bridge; key: string };
const attached = new Map<string, Attached>();

async function bridgeFor(key: string): Promise<Bridge> {
  await mkdir(root(), { recursive: true, mode: 0o700 });
  return new Bridge(socketOf(key)).open();
}

/** Starts a session, whose id the supervisor picks, or one that continues the transcript `resume`. */
export async function launch(request: LaunchRequest, resume?: string): Promise<string> {
  const key = randomUUID().slice(0, 8);
  const bridge = await bridgeFor(key);
  try {
    const args = await prepare(request, key);
    const session = await start(
      [...(resume ? ["--resume", resume] : []), ...args],
      request.cwd,
      key,
    );
    if (resume && session.sessionId !== resume)
      throw RequestError.internalError(
        { sessionId: resume },
        `Claude Code continued session ${resume} as ${session.sessionId}`,
      );
    attached.set(session.sessionId, { bridge, key });
    return session.sessionId;
  } catch (error) {
    bridge.close();
    throw error;
  }
}

/** Reaches a session that runs, or wakes it, or takes over one that never ran in the background. */
export async function attach(sessionId: string, request: LaunchRequest): Promise<Attached> {
  const live = attached.get(sessionId);
  if (live) return live;
  const session = await readSession(sessionId);
  if (!session) {
    await launch(request, sessionId);
    return attached.get(sessionId)!;
  }
  const bridge = await bridgeFor(session.key);
  try {
    const running = (await jobs()).some((job) => job.sessionId === sessionId && job.pid);
    // It wakes with the flags of its launch. Repeating them starts a copy.
    if (!running) await start(["--resume", sessionId], request.cwd, session.key);
  } catch (error) {
    bridge.close();
    throw error;
  }
  const result = { bridge, key: session.key };
  attached.set(sessionId, result);
  return result;
}

/** Lets go of the session, which runs on. */
export function detach(sessionId: string): void {
  attached.get(sessionId)?.bridge.close();
  attached.delete(sessionId);
}

/** Ends the session and removes what the adapter keeps for it. */
export async function remove(sessionId: string): Promise<void> {
  const session = await readSession(sessionId);
  if (!session) return;
  detach(sessionId);
  // One that is gone from the list has nothing to stop.
  if ((await jobs()).some(({ id }) => id === session.job)) {
    await claude(["stop", session.job]);
    await claude(["rm", session.job]);
  }
  for (const name of await readdir(root()))
    if (name.startsWith(session.key) || name === `${sessionId}.json`)
      await rm(join(root(), name), { recursive: true, force: true });
}
