/**
 * The adapter's end of a background session: the Unix socket that the session
 * dials (see `mod.ts`). It outlives an adapter: the next one listens on it again.
 */
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { connect } from "node:net";
import { RequestError } from "@agentclientprotocol/sdk/unstable";

/** A command long poll ends after this, so a dead connection is noticed. */
const POLL_MS = 20_000;
const MCP_WAIT_MS = 10_000;

/** What the mod reports, or a permission request that waits on `res`. */
export type BridgeEvent = { t: string; [key: string]: any };

export type BridgeOwner = {
  event(event: BridgeEvent): void;
  hook(input: any): Promise<void>;
};

async function body(req: IncomingMessage): Promise<any> {
  let text = "";
  for await (const chunk of req) text += chunk;
  return JSON.parse(text);
}

export class Bridge {
  /** Tells the mod that another adapter answers, so it sends its snapshot. */
  private readonly epoch = randomUUID();
  private commands: object[] = [];
  private polling?: ServerResponse;
  private early: BridgeEvent[] = [];
  private readonly server = createServer((req, res) => {
    void this.serve(req, res).catch(() => res.destroy());
  });
  private readonly calls = new Map<
    string,
    { resolve(value: any): void; reject(error: Error): void }
  >();
  private greet!: () => void;
  /** The mod dialled this adapter and said what runs. */
  readonly greeted = new Promise<void>((resolve) => (this.greet = resolve));
  /** The query that drives the session. A restart hands it to the next one. */
  owner?: BridgeOwner;
  /** The session leaves plan mode because the client asked for another mode. */
  leavingPlan = false;
  /** Where each of this adapter's own MCP servers listens, once known. */
  mcp?: Record<string, { url: string; headers?: Record<string, string> }>;

  constructor(private readonly socket: string) {}

  async open(): Promise<this> {
    // A socket file stays behind when its adapter is killed.
    const inUse = await new Promise<boolean>((resolve) => {
      const probe = connect(this.socket, () => {
        probe.destroy();
        resolve(true);
      }).on("error", () => resolve(false));
    });
    if (inUse)
      throw RequestError.internalError(
        undefined,
        "Another adapter has this background session open. Close it there first.",
      );
    rmSync(this.socket, { force: true });
    await new Promise<void>((resolve, reject) =>
      this.server.once("error", reject).listen(this.socket, resolve),
    );
    return this;
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.url?.startsWith("/mcp/")) return this.forward(req, res);
    const message = await body(req);
    switch (req.url) {
      case "/hook":
        await this.owner?.hook(message);
        return void res.end("{}");
      case "/leave-plan":
        this.leavingPlan = true;
        return void res.end("{}");
      case "/ask":
        return this.deliver({ t: "ask", message, res });
      case "/events":
        if (message.epoch === this.epoch)
          for (const event of message.events as BridgeEvent[]) {
            if (event.t === "hello") this.greet();
            if (event.t === "reply") this.settle(event);
            else this.deliver(event);
          }
        return void res.end("{}");
      case "/commands": {
        this.flush();
        this.polling = res;
        const timer = setTimeout(() => this.polling === res && this.flush(), POLL_MS);
        res.on("close", () => {
          clearTimeout(timer);
          if (this.polling === res) this.polling = undefined;
        });
        if (message.epoch !== this.epoch || this.commands.length > 0) this.flush();
        return;
      }
      default:
        res.writeHead(404).end();
    }
  }

  private async forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Claude Code connects while it starts, before this session's servers are known.
    for (const end = Date.now() + MCP_WAIT_MS; !this.mcp && Date.now() < end;)
      await new Promise((resolve) => setTimeout(resolve, 50));
    const target = this.mcp?.[decodeURIComponent(req.url?.split("/")[2] ?? "")];
    if (!target) return void res.writeHead(503).end();
    const headers = { ...req.headers, ...target.headers, host: new URL(target.url).host };
    const upstream = httpRequest(target.url, { method: req.method, headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  }

  private flush(): void {
    const res = this.polling;
    if (!res) return;
    this.polling = undefined;
    res.end(JSON.stringify({ epoch: this.epoch, commands: this.commands.splice(0) }));
  }

  /** Has the mod run `op`, and resolves with what it answered. */
  request<T = void>(op: string, args: object = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = randomUUID();
      this.calls.set(id, { resolve, reject });
      this.commands.push({ op, id, ...args });
      this.flush();
    });
  }

  private settle({ id, result, error }: BridgeEvent): void {
    const call = this.calls.get(id);
    this.calls.delete(id);
    if (error === undefined) call?.resolve(result);
    else call?.reject(new Error(error));
  }

  private deliver(event: BridgeEvent): void {
    if (this.owner) this.owner.event(event);
    else this.early.push(event);
  }

  /** `owner` hears the session from now on, the snapshot before anything that came with it. */
  own(owner: BridgeOwner): void {
    this.owner = owner;
    const early = this.early.splice(0);
    for (const event of early.filter((e) => e.t === "hello")) owner.event(event);
    for (const event of early.filter((e) => e.t !== "hello")) owner.event(event);
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
    for (const { reject } of this.calls.values()) reject(new Error("The session was detached"));
    this.calls.clear();
  }
}
