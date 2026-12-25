import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Bridge, type BridgeEvent } from "../background-session/bridge.js";
import { pluginFiles } from "../background-session/mod.js";
import {
  decideAlone,
  permitPageCall,
  promptText,
  withStructuredContent,
} from "../background-session/query.js";
import { launchArgs, mcpConfig } from "../background-session/supervisor.js";

let directory: string;
let socket: string;
const cleanups: (() => unknown)[] = [];
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "bg-"));
  socket = join(directory, "s.sock");
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await rm(directory, { recursive: true, force: true });
});

const post = (path: string, body: object) =>
  new Promise<any>((resolve, reject) => {
    const req = request({ socketPath: socket, path, method: "POST" }, async (res) => {
      let text = "";
      try {
        for await (const chunk of res) text += chunk;
        resolve(JSON.parse(text));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });

async function openBridge(): Promise<Bridge> {
  const bridge = await new Bridge(socket).open();
  cleanups.push(() => bridge.close());
  return bridge;
}

async function script(name: string, args: string[] = []): Promise<ChildProcess> {
  const path = join(directory, "script.mjs");
  await writeFile(path, pluginFiles(socket, `${directory}/`)[name]!);
  const child = spawn(process.execPath, [path, ...args], { stdio: ["pipe", "pipe", "inherit"] });
  cleanups.push(() => child.kill());
  return child;
}

describe("the launch of a background session", () => {
  it("carries the prompt, directories and tools of the request", () => {
    const args = launchArgs({
      cwd: "/w",
      additionalDirectories: ["/extra"],
      systemPrompt: { mode: "append", content: [{ type: "text", text: "Be brief." }] },
      _meta: { claudeCode: { options: { model: "haiku", disallowedTools: ["Bash", "Write"] } } },
    });
    expect(args).toEqual([
      ...["--add-dir", "/extra"],
      ...["--append-system-prompt", "Be brief."],
      ...["--model", "haiku"],
      ...["--disallowedTools", "Bash,Write"],
    ]);
  });

  it("refuses an option that it cannot carry", () => {
    const _meta = { claudeCode: { options: { maxTurns: 3 } } };
    expect(() => launchArgs({ cwd: "/w", _meta })).toThrow(/options\.maxTurns/);
  });

  it("starts the relay for an acp server and passes the others on", () => {
    const { mcpServers } = mcpConfig(
      [
        { type: "acp", name: "mine", serverId: "1" } as never,
        { type: "http", name: "web", url: "http://x/mcp", headers: [{ name: "k", value: "v" }] },
        { name: "cmd", command: "run", args: ["a"], env: [{ name: "E", value: "1" }] },
      ],
      "/p/relay.mjs",
    );
    expect(mcpServers.mine).toMatchObject({ args: ["/p/relay.mjs", "mine"] });
    expect(mcpServers.web).toEqual({ type: "http", url: "http://x/mcp", headers: { k: "v" } });
    expect(mcpServers.cmd).toEqual({ command: "run", args: ["a"], env: { E: "1" } });
  });
});

describe("Bridge", () => {
  it("asks a session that another adapter drove for its snapshot, and hears it first", async () => {
    const bridge = await openBridge();
    const { epoch } = await post("/commands", { epoch: "earlier" });
    await post("/events", { epoch, events: [{ t: "row" }, { t: "hello" }] });
    const heard: string[] = [];
    bridge.own({ event: ({ t }: BridgeEvent) => heard.push(t), hook: async () => {} });
    await bridge.greeted;
    expect(heard).toEqual(["hello", "row"]);
  });

  it("drops what the session sent to an earlier adapter", async () => {
    const bridge = await openBridge();
    const heard: BridgeEvent[] = [];
    bridge.own({ event: (event) => heard.push(event), hook: async () => {} });
    await post("/events", { epoch: "earlier", events: [{ t: "row" }] });
    expect(heard).toEqual([]);
  });

  it("resolves a command with what the mod answers, or its error", async () => {
    const bridge = await openBridge();
    const { epoch } = await post("/commands", { epoch: null });
    const usage = bridge.request("usage");
    const rewind = bridge.request("rewind", { at: "x" });
    const { commands } = await post("/commands", { epoch });
    expect(commands).toMatchObject([{ op: "usage" }, { op: "rewind", at: "x" }]);
    const [first, second] = commands;
    void post("/events", {
      epoch,
      events: [
        { t: "reply", id: first.id, result: { window: 5 } },
        { t: "reply", id: second.id, error: "no such row" },
      ],
    });
    await expect(usage).resolves.toEqual({ window: 5 });
    await expect(rewind).rejects.toThrow("no such row");
  });

  it("refuses a session that another adapter holds, and takes over a dead one's socket", async () => {
    const first = await openBridge();
    await expect(new Bridge(socket).open()).rejects.toThrow(/Another adapter/);
    first.close();
    await writeFile(socket, "");
    await expect(openBridge()).resolves.toBeInstanceOf(Bridge);
  });
});

describe("the permission hook", () => {
  const edit = [{ type: "setMode", mode: "acceptEdits", destination: "session" }];
  it.each([
    ["default", "Bash", {}, undefined],
    ["default", "Write", { suggestions: edit }, undefined],
    ["default", "Read", { quiet: true }, "allow"],
    ["plan", "Bash", {}, undefined],
    ["acceptEdits", "Write", { suggestions: edit }, "allow"],
    ["acceptEdits", "Bash", {}, undefined],
    ["dontAsk", "Bash", {}, "deny"],
    ["bypassPermissions", "Bash", {}, "allow"],
    ["bypassPermissions", "AskUserQuestion", {}, undefined],
    ["bypassPermissions", "ExitPlanMode", {}, undefined],
    ["bypassPermissions", "Bash", { disallowed: ["Bash"] }, "deny"],
    ["default", "Read", { quiet: true, disallowed: ["Read"] }, "deny"],
  ] as const)("in %s mode decides %s %o alone as %s", (mode, tool_name, given, behavior) => {
    const { suggestions, quiet, disallowed } = given as {
      suggestions?: object[];
      quiet?: boolean;
      disallowed?: string[];
    };
    const message = { tool_name, permission_suggestions: suggestions };
    expect(decideAlone(message, { mode, quiet, disallowed })?.behavior).toBe(behavior);
  });

  it("asks again when the adapter that it asked goes away", async () => {
    const first = await openBridge();
    const asked = new Promise<void>((resolve) =>
      first.own({ event: () => resolve(), hook: async () => {} }),
    );
    const hook = await script("hooks/ask.mjs");
    hook.stdin!.end(JSON.stringify({ tool_name: "Bash" }));
    let output = "";
    hook.stdout!.on("data", (data) => (output += data));
    await asked;
    first.close();
    const second = await openBridge();
    second.own({ event: ({ message, res }) => res.end(message.tool_name), hook: async () => {} });
    await new Promise((resolve) => hook.on("close", resolve));
    expect(output).toBe("Bash");
  });
});

describe("the MCP relay", () => {
  const call = (id: number, method: string) => ({
    ...{ jsonrpc: "2.0", id, method },
    params: { name: "t", _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
  });

  async function listen(server: Server): Promise<string> {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => (server.closeAllConnections(), server.close()));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  }

  /** Sends `message` through a relay, and resolves with the line it answers. */
  async function relayed(message: object): Promise<{ line: Promise<any> }> {
    const relay = await script("relay.mjs", ["mine"]);
    const line = new Promise<any>((resolve) =>
      createInterface({ input: relay.stdout! }).once("line", (text) => resolve(JSON.parse(text))),
    );
    relay.stdin!.write(`${JSON.stringify(message)}\n`);
    return { line };
  }

  it("holds a call until an adapter is attached, with the headers that MCP asks for", async () => {
    const { line } = await relayed(call(7, "tools/call"));
    await new Promise((resolve) => setTimeout(resolve, 400));
    const url = await listen(
      createServer(({ headers }, res) => {
        const answer = { jsonrpc: "2.0", id: 7, result: { headers } };
        res.setHeader("content-type", "text/event-stream");
        res.end(`event: message\ndata: ${JSON.stringify(answer)}\n\n`);
      }),
    );
    (await openBridge()).mcp = { mine: { url } };
    const { id, result } = await line;
    expect(id).toBe(7);
    expect(result.headers).toMatchObject({
      "mcp-method": "tools/call",
      "mcp-name": "t",
      "mcp-protocol-version": "2026-07-28",
    });
  });

  it("does not send a tool call twice when the adapter goes away during it", async () => {
    let calls = 0;
    const bridge = await openBridge();
    bridge.mcp = { mine: { url: await listen(createServer(() => calls++)) } };
    const { line } = await relayed(call(1, "tools/call"));
    await expect.poll(() => calls, { timeout: 4_000 }).toBe(1);
    bridge.close();
    expect((await line).error.message).toMatch(/may have run/);
    expect(calls).toBe(1);
  });
});

describe("a prompt", () => {
  it("names the file that its image went to", async () => {
    const image = { type: "base64", media_type: "image/png", data: "aGk=" } as const;
    const content = [
      { type: "text" as const, text: "Look" },
      { type: "image" as const, source: image },
    ];
    const [text, path] = (await promptText(content, directory)).split("\n@");
    expect(text).toBe("Look");
    expect(await readFile(path!, "utf8")).toBe("hi");
  });
});

describe("the result of a page's tool call", () => {
  it("has the structured content that Claude Code put in the text", () => {
    const content = [{ type: "text", text: '{"points":[1]}' }];
    expect(withStructuredContent({ content })).toEqual({
      content,
      structuredContent: { points: [1] },
    });
    const plain = { content: [{ type: "text", text: "done" }] };
    expect(withStructuredContent(plain)).toBe(plain);
  });
});

it("runs a page's checked call only when the rules or the user allow it", async () => {
  const user = (behavior: "allow" | "deny") => () =>
    ({ behavior, message: "no" }) as ReturnType<typeof decideAlone> & object;
  await permitPageCall({ decision: "allow" }, user("deny"));
  await permitPageCall({ decision: "ask" }, user("allow"));
  await expect(permitPageCall({ decision: "ask" }, user("deny"))).rejects.toThrow("no");
  await expect(
    permitPageCall({ decision: "deny", reason: "a rule" }, user("allow")),
  ).rejects.toThrow("a rule");
});
