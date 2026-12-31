import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parallelToolCallRecords } from "./helpers.js";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  stripForkPrefix,
  subagentLineage,
  subagentHistory,
  readSubagentMessages,
  readSubagentMessagesOrFail,
  readSubagentRecords,
} from "../subagent-history.js";

const sessionId = "33333333-3333-4333-8333-333333333333";
const base = {
  sessionId,
  cwd: "/tmp/proj",
  version: "2.0.0",
  userType: "external",
  isSidechain: false,
  timestamp: "2026-10-13T00:00:00.000Z",
};
const user = (uuid: string, text: string) => ({
  ...base,
  type: "user",
  uuid,
  message: { role: "user", content: text },
});
/** An assistant message that launches an agent with the Agent call `launchId`. */
const launch = (uuid: string, launchId: string) => ({
  ...base,
  type: "assistant",
  uuid,
  message: {
    id: `m-${uuid}`,
    role: "assistant",
    model: "claude-opus-5",
    content: [
      {
        type: "tool_use",
        id: launchId,
        name: "Agent",
        input: { description: "Work", prompt: "Work" },
      },
    ],
  },
});
/**
 * The directive message that Claude Code writes after the copy of the launching
 * message in a `subagent_type: "fork"` child's transcript, with the tool_result
 * text of Claude Code before 2.1.307.
 */
const forkDirective = (uuid: string, launchIds: string[], prompt: string) => ({
  ...base,
  type: "user",
  uuid,
  message: {
    role: "user",
    content: [
      ...launchIds.map((id) => ({
        type: "tool_result",
        tool_use_id: id,
        content: [{ type: "text", text: "Fork started — processing in background" }],
      })),
      {
        type: "text",
        text: `<fork-boilerplate>\nYou are a worker fork.\n</fork-boilerplate>\nYour directive: ${prompt}`,
      },
    ],
  },
});
const meta = (toolUseId: string, name: string) => ({
  agentType: "general-purpose",
  description: "Work",
  name,
  toolUseId,
});

describe("subagentLineage", () => {
  let configDir: string;
  let originalConfigDir: string | undefined;
  beforeEach(async () => {
    configDir = await mkdtemp(path.join(os.tmpdir(), "claude-acp-lineage-"));
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
  });
  afterEach(async () => {
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    await rm(configDir, { recursive: true, force: true });
  });

  /** Writes the session's transcript and, for each agent, its transcript and metadata. */
  async function writeSession(
    root: object[],
    agents: Record<string, { meta: object; records: object[] }>,
  ): Promise<void> {
    const directory = path.join(configDir, "projects", "-tmp-proj");
    await mkdir(path.join(directory, sessionId, "subagents"), { recursive: true });
    const lines = (records: object[]) => {
      let parentUuid: string | null = null;
      return records
        .map((record) => {
          const linked = "parentUuid" in record ? record : { ...record, parentUuid };
          parentUuid = (record as { uuid: string }).uuid;
          return JSON.stringify(linked);
        })
        .join("\n")
        .concat("\n");
    };
    await writeFile(path.join(directory, `${sessionId}.jsonl`), lines(root));
    for (const [agentId, agent] of Object.entries(agents)) {
      const sidechain = agent.records.map((record) => ({ ...record, isSidechain: true, agentId }));
      await writeFile(
        path.join(directory, sessionId, "subagents", `agent-${agentId}.jsonl`),
        lines(sidechain),
      );
      await writeFile(
        path.join(directory, sessionId, "subagents", `agent-${agentId}.meta.json`),
        JSON.stringify(agent.meta),
      );
    }
  }
  const logger = { error: () => {} };

  it("places an agent that the session launched under the root", async () => {
    await writeSession([user("u1", "Go"), launch("a1", "launch-echoer")], {
      echoer1: { meta: meta("launch-echoer", "echoer"), records: [user("e1", "Work")] },
    });

    await expect(subagentLineage(sessionId, "echoer1", logger)).resolves.toEqual([
      {
        agentId: "echoer1",
        launchId: "launch-echoer",
        name: "echoer",
        agentType: "general-purpose",
        description: "Work",
      },
    ]);
  });

  it("places a nested agent under the agent whose transcript has its launch, root first", async () => {
    await writeSession(
      [user("u1", "Go"), launch("a1", "launch-sibling"), launch("a2", "launch-coordinator")],
      {
        sibling1: { meta: meta("launch-sibling", "sibling"), records: [user("s1", "Work")] },
        coordinator1: {
          meta: meta("launch-coordinator", "coordinator"),
          records: [user("c1", "Work"), launch("c2", "launch-worker")],
        },
        worker1: { meta: meta("launch-worker", "worker"), records: [user("w1", "Work")] },
      },
    );

    const lineage = await subagentLineage(sessionId, "worker1", logger);

    expect(
      lineage.map(({ agentId, launchId, parentAgentId }) => ({ agentId, launchId, parentAgentId })),
    ).toEqual([
      { agentId: "coordinator1", launchId: "launch-coordinator", parentAgentId: undefined },
      { agentId: "worker1", launchId: "launch-worker", parentAgentId: "coordinator1" },
    ]);
  });

  const boundary = (uuid: string) => ({
    ...base,
    type: "system",
    subtype: "compact_boundary",
    uuid,
    parentUuid: null,
    content: "Conversation compacted",
  });

  /** The root's launch comes before a compaction, which drops it from the SDK's active chain. */
  it("places an agent whose launch the root made before a compaction", async () => {
    await writeSession(
      [user("u1", "Go"), launch("a1", "launch-echoer"), boundary("b1"), user("u2", "More")],
      { echoer1: { meta: meta("launch-echoer", "echoer"), records: [user("e1", "Work")] } },
    );

    const lineage = await subagentLineage(sessionId, "echoer1", logger);

    expect(lineage.map(({ agentId, launchId }) => ({ agentId, launchId }))).toEqual([
      { agentId: "echoer1", launchId: "launch-echoer" },
    ]);
  });

  /** An agent's own launch of a nested agent comes before a compaction in that agent's transcript. */
  it("places a nested agent whose launch its parent agent made before a compaction", async () => {
    await writeSession([user("u1", "Go"), launch("a1", "launch-coordinator")], {
      coordinator1: {
        meta: meta("launch-coordinator", "coordinator"),
        records: [
          user("c1", "Work"),
          launch("c2", "launch-worker"),
          boundary("c3"),
          user("c4", "More"),
        ],
      },
      worker1: { meta: meta("launch-worker", "worker"), records: [user("w1", "Work")] },
    });

    const lineage = await subagentLineage(sessionId, "worker1", logger);

    expect(
      lineage.map(({ agentId, launchId, parentAgentId }) => ({ agentId, launchId, parentAgentId })),
    ).toEqual([
      { agentId: "coordinator1", launchId: "launch-coordinator", parentAgentId: undefined },
      { agentId: "worker1", launchId: "launch-worker", parentAgentId: "coordinator1" },
    ]);
  });

  /** A sidechain record in the root file is an agent's launch, so it does not make the root the parent. */
  it("does not take a launch in a sidechain record of the root file for the root's", async () => {
    await writeSession(
      [user("u1", "Go"), { ...launch("a1", "launch-worker"), isSidechain: true }],
      {
        worker1: { meta: meta("launch-worker", "worker"), records: [user("w1", "Work")] },
      },
    );

    await expect(subagentLineage(sessionId, "worker1", logger)).resolves.toEqual([]);
  });

  it("is empty for an agent whose launch no transcript has, since its parent is unknown", async () => {
    await writeSession([user("u1", "Go")], {
      lost1: { meta: meta("launch-lost", "lost"), records: [user("l1", "Work")] },
    });

    await expect(subagentLineage(sessionId, "lost1", logger)).resolves.toEqual([]);
  });

  it("is empty for a nested agent when an ancestor's launch is in no transcript", async () => {
    // The worker's launch is in the coordinator's transcript, but the
    // coordinator's own launch is in none, so the chain has no root.
    await writeSession([user("u1", "Go")], {
      coordinator1: {
        meta: meta("launch-coordinator", "coordinator"),
        records: [user("c1", "Work"), launch("c2", "launch-worker")],
      },
      worker1: { meta: meta("launch-worker", "worker"), records: [user("w1", "Work")] },
    });

    await expect(subagentLineage(sessionId, "worker1", logger)).resolves.toEqual([]);
  });

  it("does not take the launches copied into a fork's transcript for the fork's", async () => {
    // The coordinator launched a worker, then a fork. The fork's transcript
    // starts with a copy of the coordinator's history and of its launching
    // message, so both launch calls appear in it too.
    const coordinatorRecords = [user("c1", "Work"), launch("c2", "launch-worker")];
    await writeSession([user("u1", "Go"), launch("a1", "launch-coordinator")], {
      afork1: {
        meta: { ...meta("launch-fork", "fork"), agentType: "fork" },
        records: [
          ...coordinatorRecords,
          launch("f1", "launch-fork"),
          forkDirective("f2", ["launch-fork"], "Inspect"),
          user("f3", "own work"),
        ],
      },
      coordinator1: {
        meta: meta("launch-coordinator", "coordinator"),
        records: [...coordinatorRecords, launch("c3", "launch-fork")],
      },
      worker1: { meta: meta("launch-worker", "worker"), records: [user("w1", "Work")] },
    });

    const parents = async (agentId: string) =>
      (await subagentLineage(sessionId, agentId, logger)).map((entry) => entry.parentAgentId);
    await expect(parents("worker1")).resolves.toEqual([undefined, "coordinator1"]);
    await expect(parents("afork1")).resolves.toEqual([undefined, "coordinator1"]);
  });

  it("is empty for an agent without metadata", async () => {
    await writeSession([user("u1", "Go"), launch("a1", "launch-echoer")], {
      echoer1: { meta: meta("launch-echoer", "echoer"), records: [user("e1", "Work")] },
    });

    await expect(subagentLineage(sessionId, "other1", logger)).resolves.toEqual([]);
  });
});

describe("stripForkPrefix", () => {
  /** A transcript record as the SDK's `getSubagentMessages` returns it. */
  const record = (entry: { type: string; uuid: string; message: unknown }): SessionMessage => ({
    type: entry.type as SessionMessage["type"],
    uuid: entry.uuid,
    session_id: sessionId,
    message: entry.message,
    parent_tool_use_id: null,
    parent_agent_id: null,
  });

  it("drops the copy of the launching message and keeps only the directive's prompt", () => {
    const clone = record(launch("clone", "launch-fork"));
    const directive = record(forkDirective("d1", ["launch-fork"], "Inspect the parser"));
    const work = record(user("w1", "own work"));

    expect(stripForkPrefix([clone, directive, work])).toEqual([
      {
        ...directive,
        message: { role: "user", content: [{ type: "text", text: "Inspect the parser" }] },
      },
      work,
    ]);
  });

  it("drops the inherited history of a fork launched from inside a subagent", () => {
    const inherited = [record(user("c1", "Work")), record(launch("c2", "launch-worker"))];
    const clone = record(launch("clone", "launch-fork"));
    const directive = record(forkDirective("d1", ["launch-fork"], "Inspect"));
    const work = record(user("w1", "own work"));

    const stripped = stripForkPrefix([...inherited, clone, directive, work]);

    expect(stripped.map((message) => message.uuid)).toEqual(["d1", "w1"]);
  });

  it("returns a transcript without a fork directive unchanged", () => {
    const messages = [record(user("u1", "Work")), record(launch("a1", "launch-worker"))];
    expect(stripForkPrefix(messages)).toBe(messages);
  });
});

describe("strict subagent history", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "claude-acp-strict-child-"));
  });
  afterEach(async () => await rm(dir, { recursive: true, force: true }));

  it("fails on an unreadable metadata file and leaves a missing child empty", async () => {
    const transcript = path.join(dir, `${sessionId}.jsonl`);
    const directory = path.join(dir, sessionId, "subagents");
    await mkdir(path.join(directory, "agent-bad.meta.json"), { recursive: true });
    await expect(subagentHistory(sessionId, { strict: true, transcript })).rejects.toMatchObject({
      path: path.join(directory, "agent-bad.meta.json"),
    });
    await rm(path.join(directory, "agent-bad.meta.json"), { recursive: true });
    const history = await subagentHistory(sessionId, { strict: true, transcript });
    await expect(
      readSubagentMessagesOrFail(sessionId, "missing", history, "launch"),
    ).resolves.toEqual([]);
  });

  it("replays a child's actual messages in conversation order", async () => {
    const file = path.join(dir, "agent-child.jsonl");
    const first = {
      ...user("child-1", "work"),
      isSidechain: true,
      agentId: "child",
      parentUuid: null,
    };
    const second = {
      ...user("child-2", "more"),
      isSidechain: true,
      agentId: "child",
      parentUuid: "child-1",
    };
    await writeFile(
      file,
      [first, second].map((record) => JSON.stringify(record)).join("\n") + "\n",
    );
    const messages = await readSubagentMessagesOrFail(
      sessionId,
      "child",
      {
        agents: new Map(),
        directory: dir,
      },
      "launch",
    );
    expect(messages[0]?.parent_tool_use_id).toBe("launch");
    expect(messages.map((message) => message.uuid)).toEqual(["child-1", "child-2"]);
  });

  it.each(["results", "third call", "streamed call", "skill text"] as const)(
    "keeps each record of parallel tool calls in file order: %s",
    async (variant) => {
      const file = path.join(dir, "agent-child.jsonl");
      const records = parallelToolCallRecords(variant).map((record): Record<string, unknown> => ({
        ...base,
        ...record,
        isSidechain: true,
        agentId: "child",
      }));
      const history = { agents: new Map(), directory: dir };
      let previous: string[] = [];
      for (let count = 1; count <= records.length; count++) {
        await writeFile(
          file,
          records
            .slice(0, count)
            .map((record) => JSON.stringify(record) + "\n")
            .join(""),
        );
        const uuids = (await readSubagentMessagesOrFail(sessionId, "child", history, "launch")).map(
          (message) => message.uuid,
        );
        expect(uuids.slice(0, previous.length)).toEqual(previous);
        previous = uuids;
      }
      expect(previous).toEqual(records.map((record) => record.uuid));
    },
  );

  it("fails rather than silently accepting an unreadable child transcript", async () => {
    const file = path.join(dir, "agent-bad.jsonl");
    await mkdir(file);
    await expect(
      readSubagentMessagesOrFail(sessionId, "bad", { agents: new Map(), directory: dir }, "launch"),
    ).rejects.toMatchObject({ path: file });
  });

  it("derives the subagents directory from the transcript name instead of sessionId", async () => {
    const nested = path.join(dir, "projects", "-workspace");
    const transcript = path.join(nested, `${sessionId}.jsonl`);
    const outside = path.join(dir, "outside", "subagents");
    const sibling = path.join(nested, sessionId, "subagents");
    await mkdir(outside, { recursive: true });
    await mkdir(sibling, { recursive: true });
    await writeFile(
      path.join(outside, "agent-bad.meta.json"),
      JSON.stringify({ toolUseId: "toolu_outside" }),
    );
    await writeFile(
      path.join(sibling, "agent-good.meta.json"),
      JSON.stringify({ toolUseId: "toolu_sibling" }),
    );
    const history = await subagentHistory("../../outside", { strict: true, transcript });
    expect(history.directory).toBe(sibling);
    expect([...history.agents.keys()]).toEqual(["toolu_sibling"]);
  });

  it.each(["", ".", "..", "../../outside", "..\\..\\outside", "C:outside", "foo\0bar"])(
    "ignores unsafe sessionId %j in subagentHistory and readSubagentRecords",
    async (badId) => {
      const configDir = await mkdtemp(path.join(os.tmpdir(), "claude-acp-subagent-guard-"));
      vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
      try {
        expect((await subagentHistory(badId)).agents.size).toBe(0);
        expect(await readSubagentRecords(badId, "child")).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
        await rm(configDir, { recursive: true, force: true });
      }
    },
  );
});

describe("subagent load replay", () => {
  let config: string;
  beforeEach(async () => {
    config = await mkdtemp(path.join(os.tmpdir(), "claude-acp-subagent-load-"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", config);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(config, { recursive: true, force: true });
  });

  it.each(["results", "third call", "streamed call", "skill text"] as const)(
    "loads each record of parallel tool calls in file order: %s",
    async (variant) => {
      const cwd = path.join(config, "work");
      await mkdir(cwd);
      const project = path.join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
      const children = path.join(project, sessionId, "subagents");
      await mkdir(children, { recursive: true });
      await writeFile(
        path.join(project, `${sessionId}.jsonl`),
        [
          { ...user("u1", "Go"), parentUuid: null, cwd },
          { ...launch("a1", "toolu_agent"), parentUuid: "u1", cwd },
        ]
          .map((record) => JSON.stringify(record) + "\n")
          .join(""),
      );
      await writeFile(
        path.join(children, "agent-child.meta.json"),
        JSON.stringify({ agentType: "Explore", toolUseId: "toolu_agent", description: "Work" }),
      );
      const records = parallelToolCallRecords(variant).map((record): Record<string, unknown> => ({
        ...base,
        cwd,
        ...record,
        isSidechain: true,
        agentId: "child",
      }));
      const logger = { error: vi.fn() };
      let previous: string[] = [];
      for (let count = 1; count <= records.length; count++) {
        await writeFile(
          path.join(children, "agent-child.jsonl"),
          records
            .slice(0, count)
            .map((record) => JSON.stringify(record) + "\n")
            .join(""),
        );
        const history = await subagentHistory(sessionId);
        const messages = await readSubagentMessages(sessionId, "child", history, logger);
        expect(messages.every((message) => message.parent_tool_use_id === "toolu_agent")).toBe(
          true,
        );
        const uuids = messages.map((message) => message.uuid);
        expect(uuids.slice(0, previous.length)).toEqual(previous);
        previous = uuids;
      }
      expect(previous).toEqual(records.map((record) => record.uuid));
      expect(logger.error).not.toHaveBeenCalled();
    },
  );
});
