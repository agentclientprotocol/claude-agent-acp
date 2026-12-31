/** ACP's session archive on v1 and v2, over the SDK's real archive on disk. */
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AnyMessage } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { listSessions } from "@anthropic-ai/claude-agent-sdk";
import { acpProtocolRouter } from "../serve.js";
import { transcriptUser, writeTranscript } from "./helpers.js";

const KEPT = "11111111-1111-4111-8111-111111111111";
const ARCHIVED = "22222222-2222-4222-8222-222222222222";
const AIR = { _meta: { jetbrains: { air: {} } } };

let cwd: string;
let dispose = () => {};

beforeEach(async () => {
  cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "session-archive-")));
  const project = path.join(
    process.env.CLAUDE_CONFIG_DIR!,
    "projects",
    cwd.replace(/[^a-zA-Z0-9]/g, "-"),
  );
  await mkdir(project, { recursive: true });
  for (const id of [KEPT, ARCHIVED])
    await writeTranscript(project, id, [transcriptUser("u1", `Prompt of ${id}`, { cwd })]);
});

afterEach(async () => {
  dispose();
  await rm(cwd, { recursive: true, force: true });
});

/** A client that speaks plain JSON-RPC, so one test covers both versions. */
async function connect(version: 1 | 2, capabilities: object = {}) {
  const toAgent = new TransformStream<AnyMessage, AnyMessage>();
  const toClient = new TransformStream<AnyMessage, AnyMessage>();
  acpProtocolRouter(undefined, (agent) => (dispose = () => agent.dispose()), "auto", {
    onV2Agent: (agent) => (dispose = () => void agent.dispose()),
  }).connect({ readable: toAgent.readable, writable: toClient.writable });
  const writer = toAgent.writable.getWriter();
  const reader = toClient.readable.getReader();
  let id = 0;
  const request = async (method: string, params: object) => {
    const sent = ++id;
    await writer.write({ jsonrpc: "2.0", id: sent, method, params } as AnyMessage);
    for (;;) {
      const message = (await reader.read()).value as {
        id?: number;
        result?: unknown;
        error?: { code: number };
      };
      if (message.id !== sent) continue;
      return message.error ? { code: message.error.code } : message.result;
    }
  };
  const initialized = await request("initialize", {
    protocolVersion: version,
    ...(version === 1
      ? { clientCapabilities: capabilities }
      : { info: { name: "test", version: "0" }, capabilities }),
  });
  const listed = async (archived?: string) => {
    const answer = (await request("session/list", { cwd, ...(archived && { archived }) })) as {
      sessions?: { sessionId: string; archived?: boolean }[];
      code?: number;
    };
    return (
      answer.sessions?.map(({ sessionId, archived }) => [sessionId, archived]).sort() ?? answer.code
    );
  };
  return { request, listed, initialized: JSON.stringify(initialized) };
}

describe.each([1, 2] as const)("session archive on ACP v%i", (version) => {
  it("archives a session as Claude Code does, and lists by archive state", async () => {
    const { request, listed, initialized } = await connect(version);
    expect(initialized).toContain('"archive":{}');

    expect(await request("session/archive", { sessionId: ARCHIVED })).toEqual({});
    expect(await request("session/archive", { sessionId: ARCHIVED })).toEqual({});
    const stored = await listSessions({ dir: cwd });
    expect(stored.find(({ sessionId }) => sessionId === ARCHIVED)?.archived).toBe(true);

    expect(await listed()).toEqual([[KEPT, false]]);
    expect(await listed("only")).toEqual([[ARCHIVED, true]]);
    expect(await listed("include")).toEqual([
      [KEPT, false],
      [ARCHIVED, true],
    ]);
    expect(await listed("unarchived")).toBe(-32602);

    expect(await request("session/unarchive", { sessionId: ARCHIVED })).toEqual({});
    expect(await listed()).toEqual([
      [KEPT, false],
      [ARCHIVED, false],
    ]);
  });

  it("fails for a session that is not stored", async () => {
    const { request } = await connect(version);
    for (const sessionId of ["33333333-3333-4333-8333-333333333333", "../x"])
      for (const method of ["session/archive", "session/unarchive"])
        expect(await request(method, { sessionId })).toEqual({ code: -32002 });
  });

  it("does not offer it to an AIR client", async () => {
    const { initialized } = await connect(version, AIR);
    expect(initialized).not.toContain('"archive":{}');
  });
});
