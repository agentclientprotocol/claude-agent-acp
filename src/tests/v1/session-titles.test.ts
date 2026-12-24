import { describe, it, expect, afterEach, beforeEach, onTestFinished, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { ClaudeAcpAgent } from "../../v1/acp-agent.js";
import type { AcpClient } from "../../acp-client.js";
import { appendTitleContext, sanitizeTitle } from "../../session-titles.js";
import { Pushable } from "../../utils.js";
import { getSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import {
  mockSessionState,
  successfulResultMessage,
  userEcho,
  wrapQuery,
} from "./session-doubles.js";

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return { ...actual, getSessionInfo: vi.fn() };
});

describe("sanitizeTitle", () => {
  /** The sanitizer before it learned to read only the start of a long text. */
  function fullScanTitle(text: string): string {
    const sanitized = text
      .replace(/[\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return sanitized.length <= 256 ? sanitized : sanitized.slice(0, 255) + "…";
  }

  it("gives a long text the same title as a scan of the whole text", () => {
    const texts = [
      "lorem ipsum dolor sit amet\n".repeat(400_000),
      " \n\t".repeat(3000) + "word ".repeat(2000),
      // The cut of the scanned prefix falls inside a run of whitespace.
      "x".repeat(300) + " ".repeat(5000) + "tail",
      // Mostly whitespace: the prefix collapses below a title's length.
      "a ".repeat(100) + " ".repeat(10_000) + "b".repeat(300),
      " ".repeat(10_000) + "short",
      "\u00a0\ufeff".repeat(2100) + "😀".repeat(2000),
      "y".repeat(4095) + "😀".repeat(10),
      "z".repeat(257) + " ".repeat(4096),
      "z".repeat(256) + " ".repeat(4096),
    ];
    for (const text of texts) {
      expect(sanitizeTitle(text)).toBe(fullScanTitle(text));
    }
  });
});

describe("SDK title generation contract", () => {
  // Smoke test for the one undeclared SDK method this feature rests on:
  // `generateSessionTitle` is on the runtime `Query` class but absent from
  // `sdk.d.ts`, so nothing else would catch its removal. Method names survive
  // bundling (only module-scope identifiers get mangled), so an SDK upgrade that
  // renames or drops it fails here instead of silently degrading titles back to
  // raw prompts. Runs unconditionally — it reads the shipped bundle and never
  // spawns the CLI.
  it("SDK still ships generateSessionTitle and its control subtype", async () => {
    const sdkEntry = createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk");
    const bundle = await readFile(sdkEntry, "utf8");
    expect({
      method: bundle.includes("async generateSessionTitle("),
      subtype: bundle.includes('subtype:"generate_session_title"'),
    }).toEqual({ method: true, subtype: true });
  });

  it("keeps only the trailing title context", () => {
    expect(appendTitleContext("abc", "def")).toBe("abcdef");
    expect(appendTitleContext(undefined, "abc")).toBe("abc");
    const overflowed = appendTitleContext("x".repeat(1000), "tail");
    expect(overflowed).toHaveLength(1000);
    expect(overflowed.endsWith("tail")).toBe(true);
  });
});

describe("session titles", () => {
  beforeEach(() => {
    vi.mocked(getSessionInfo).mockReset();
  });

  afterEach(() => vi.unstubAllEnvs());

  /** Collect every `session_info_update` an agent pushes. */
  function titleRecorder() {
    const updates: any[] = [];
    const client = {
      sessionUpdate: async (u: any) => {
        if (u.update?.sessionUpdate === "session_info_update") updates.push(u.update);
      },
    } as unknown as AcpClient;
    return { client, titles: () => updates.map((u) => u.title) };
  }

  /** `wrapQuery` plus the undeclared `generateSessionTitle` the real `Query`
   *  exposes, so turn-end takes the generate branch. */
  function wrapTitleQuery(generator: AsyncGenerator<any>, title: string | null) {
    const generateSessionTitle = vi.fn(async (_d: string, _o?: { persist?: boolean }) => title);
    return {
      query: Object.assign(wrapQuery(generator), { generateSessionTitle }),
      generateSessionTitle,
    };
  }

  /** One turn: echo the pushed prompt, succeed, go idle. */
  async function* oneTurn(input: Pushable<any>, turns = 1) {
    const iter = input[Symbol.asyncIterator]();
    for (let i = 0; i < turns; i++) {
      const { value: userMessage } = await iter.next();
      yield userEcho(userMessage);
      yield successfulResultMessage();
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
    }
  }

  function newAgent(client: AcpClient) {
    return new ClaudeAcpAgent(client, { log: () => {}, error: () => {} });
  }

  /** Sends the current title of `test-session` (see `SessionTitles.publishCurrent`). */
  async function publishCurrentSessionInfo(agent: ClaudeAcpAgent) {
    const session = agent.sessions["test-session"]!;
    await session.titles.publishCurrent(session);
  }

  const LONG_PROMPT = "Explain what the add function in hello.py does, in one sentence";

  it("pushes a session_info_update when the SDK generates a title at turn-end", async () => {
    const sessionUpdates: any[] = [];
    const agent = newAgent({
      sessionUpdate: async (u: any) => {
        sessionUpdates.push(u);
      },
    } as unknown as AcpClient);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "Fix the flaky title test",
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    agent.sessions["test-session"] = mockSessionState(
      {
        query: wrapQuery(oneTurn(input)),
        input,
      },
      agent,
    );

    await agent.prompt({ sessionId: "test-session", prompt: [{ type: "text", text: "test" }] });
    await agent.sessions["test-session"]?.consumer;

    const titleUpdate = sessionUpdates.find(
      (u) => u.update?.sessionUpdate === "session_info_update",
    );
    expect(titleUpdate?.update).toEqual({
      sessionUpdate: "session_info_update",
      title: "Fix the flaky title test",
      updatedAt: new Date(1_700_000_000_000).toISOString(),
    });
    expect(getSessionInfo).toHaveBeenCalledWith("test-session", { dir: "/test" });
  });

  it("does not re-push session_info_update when the title is unchanged", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "Stable title",
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    agent.sessions["test-session"] = mockSessionState(
      {
        query: wrapQuery(oneTurn(input, 2)),
        input,
      },
      agent,
    );

    await agent.prompt({ sessionId: "test-session", prompt: [{ type: "text", text: "one" }] });
    await agent.prompt({ sessionId: "test-session", prompt: [{ type: "text", text: "two" }] });
    await agent.sessions["test-session"]?.consumer;

    expect(titles()).toEqual(["Stable title"]);
  });

  it("sends the current title and updatedAt on request, even when already sent", async () => {
    const updates: any[] = [];
    const agent = newAgent({
      sessionUpdate: async (u: any) => {
        updates.push(u.update);
      },
    } as unknown as AcpClient);
    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "Fix the\nbuild",
      lastModified: 1_700_000_000_000,
    } as any);
    const input = new Pushable<any>();
    agent.sessions["test-session"] = mockSessionState(
      { query: wrapQuery(oneTurn(input)), input },
      agent,
    );

    await publishCurrentSessionInfo(agent);
    await publishCurrentSessionInfo(agent);

    const current = {
      sessionUpdate: "session_info_update",
      title: "Fix the build",
      updatedAt: new Date(1_700_000_000_000).toISOString(),
    };
    expect(updates).toEqual([current, current]);
    expect(getSessionInfo).toHaveBeenCalledWith("test-session", { dir: "/test" });
  });

  it("sends the last published title without updatedAt when the session has no file", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);
    const input = new Pushable<any>();
    agent.sessions["test-session"] = mockSessionState(
      { query: wrapQuery(oneTurn(input)), input },
      agent,
    );

    // No file and no title yet: nothing to send.
    vi.mocked(getSessionInfo).mockResolvedValue(undefined);
    await publishCurrentSessionInfo(agent);
    expect(titles()).toEqual([]);

    await agent.sessions["test-session"]!.titles.setExplicitTitle("Renamed", async () => undefined);
    await publishCurrentSessionInfo(agent);
    expect(titles()).toEqual(["Renamed", "Renamed"]);
  });

  it("sends a published title that isn't stored yet instead of the raw first prompt", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);
    const input = new Pushable<any>();
    agent.sessions["test-session"] = mockSessionState(
      { query: wrapQuery(oneTurn(input)), input },
      agent,
    );
    await agent.sessions["test-session"]!.titles.setExplicitTitle("Renamed", async () => undefined);

    // The file has no custom title yet, so `summary` is the raw first prompt.
    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "please fix the build",
      lastModified: 1_700_000_000_000,
    } as any);
    await publishCurrentSessionInfo(agent);

    expect(titles()).toEqual(["Renamed", "Renamed"]);
  });

  /** A stream event carrying one chunk of the assistant's answer. */
  function textDelta(text: string) {
    return {
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      parent_tool_use_id: null,
      uuid: randomUUID(),
      session_id: "test-session",
    };
  }

  /** A promise and the function that resolves it. */
  function deferred<T = void>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }

  it("publishes the generated title while the first turn is still running", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: LONG_PROMPT,
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const turnMayEnd = deferred();
    async function* longTurn() {
      const { value: userMessage } = await input[Symbol.asyncIterator]().next();
      yield userEcho(userMessage);
      await turnMayEnd.promise;
      yield successfulResultMessage();
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
    }
    const { query, generateSessionTitle } = wrapTitleQuery(longTurn(), "Explain add() in hello.py");
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    let turnEnded = false;
    const turn = agent
      .prompt({ sessionId: "test-session", prompt: [{ type: "text", text: LONG_PROMPT }] })
      .then(() => (turnEnded = true));

    await vi.waitFor(() => {
      expect(titles()).toEqual(["Explain add() in hello.py"]);
    });
    expect(turnEnded).toBe(false);
    expect(generateSessionTitle).toHaveBeenCalledWith(LONG_PROMPT, { persist: true });

    turnMayEnd.resolve();
    await turn;
    await agent.sessions["test-session"]?.consumer;

    expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    expect(titles()).toEqual(["Explain add() in hello.py"]);
  });

  it("does not publish the raw prompt at turn end while the title is being generated", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: LONG_PROMPT,
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const generated = deferred<string | null>();
    const generateSessionTitle = vi.fn(() => generated.promise);
    const query = Object.assign(wrapQuery(oneTurn(input)), { generateSessionTitle });
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: LONG_PROMPT }],
    });
    await agent.sessions["test-session"]?.consumer;
    expect(titles()).toEqual([]);

    generated.resolve("Explain add() in hello.py");
    await vi.waitFor(() => {
      expect(titles()).toEqual(["Explain add() in hello.py"]);
    });
    expect(generateSessionTitle).toHaveBeenCalledTimes(1);
  });

  it("titles a prompt too short to title from at turn end, from the prompt and the reply", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "hi",
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    async function* greetingTurn() {
      const { value: userMessage } = await input[Symbol.asyncIterator]().next();
      yield userEcho(userMessage);
      yield textDelta("Hello! What are we working on today?");
      yield successfulResultMessage();
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
    }
    const { query, generateSessionTitle } = wrapTitleQuery(greetingTurn(), "Greeting");
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    await agent.prompt({ sessionId: "test-session", prompt: [{ type: "text", text: "hi" }] });
    await agent.sessions["test-session"]?.consumer;
    await vi.waitFor(() => {
      expect(titles()).toEqual(["Greeting"]);
    });

    expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    expect(generateSessionTitle).toHaveBeenCalledWith("hi\nHello! What are we working on today?", {
      persist: true,
    });
  });

  it("generates a title from the prompt instead of publishing the raw prompt", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    // What an SDK-driven session really looks like: nothing has written a title,
    // so `summary` is just the opening prompt.
    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: LONG_PROMPT,
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(
      oneTurn(input),
      "Explain add() in hello.py",
    );
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: LONG_PROMPT }],
    });
    await agent.sessions["test-session"]?.consumer;
    await vi.waitFor(() => {
      expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    });

    expect(generateSessionTitle).toHaveBeenCalledWith(LONG_PROMPT, { persist: true });
    // The raw prompt was never published — only the generated title.
    expect(titles()).toEqual(["Explain add() in hello.py"]);
  });

  it("adopts a stored title and never generates over it", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    // The SDK folds a `/rename` and an earlier generated title into the same
    // field, so a non-empty `customTitle` means hands off.
    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "Renamed by the user",
      customTitle: "Renamed by the user",
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(oneTurn(input), "Generated instead");
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: LONG_PROMPT }],
    });
    await agent.sessions["test-session"]?.consumer;

    expect(generateSessionTitle).not.toHaveBeenCalled();
    expect(titles()).toEqual(["Renamed by the user"]);
  });

  // A fork's transcript: the copied records, then the title `forkSession`
  // wrote, which the CLI writes again when it resumes the fork, then the
  // fork's own rename, if any.
  it.each([
    {
      name: "replaces the title a fork inherited with one generated from its own prompt",
      stored: "Parent (fork)",
      generatedWith: [[LONG_PROMPT, { persist: false }]],
      renamedTo: [["Set up TestFlight", "test-session"]],
      titles: ["Set up TestFlight"],
    },
    {
      name: "adopts the title a fork was renamed to",
      stored: "Mine",
      generatedWith: [],
      renamedTo: [],
      titles: ["Mine"],
    },
  ])("$name", async ({ stored, generatedWith, renamedTo, titles: expected }) => {
    // Its own config folder: a run against the real CLI has no per-test one.
    const configDir = await mkdtemp(path.join(os.tmpdir(), "claude-acp-fork-title-"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    onTestFinished(() => rm(configDir, { recursive: true, force: true, maxRetries: 10 }));
    const dir = path.join(configDir, "projects", "-repo");
    await mkdir(dir, { recursive: true });
    const forkedFrom = { forkedFrom: { sessionId: randomUUID(), messageUuid: randomUUID() } };
    const records = [
      {
        type: "user",
        sessionId: "test-session",
        message: { role: "user", content: "hi" },
        ...forkedFrom,
      },
      {
        type: "custom-title",
        sessionId: "test-session",
        customTitle: "Parent (fork)",
        uuid: randomUUID(),
      },
      { type: "custom-title", customTitle: "Parent (fork)", sessionId: "test-session" },
      ...(stored === "Parent (fork)"
        ? []
        : [{ type: "custom-title", customTitle: stored, sessionId: "test-session" }]),
    ];
    await writeFile(
      path.join(dir, "test-session.jsonl"),
      records.map((record) => JSON.stringify(record)).join("\n") + "\n",
    );
    let customTitle = stored;
    vi.mocked(getSessionInfo).mockImplementation(
      async () =>
        ({
          sessionId: "test-session",
          summary: customTitle,
          customTitle,
          lastModified: 1_700_000_000_000,
        }) as any,
    );

    const { client, titles } = titleRecorder();
    const agent = newAgent(client);
    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(oneTurn(input), "Set up TestFlight");
    const renameSession = vi.fn(async (title: string, _sessionId?: string) => {
      customTitle = title;
    });
    agent.sessions["test-session"] = mockSessionState(
      { query: Object.assign(query, { renameSession }), input },
      agent,
    );

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: LONG_PROMPT }],
    });
    await agent.sessions["test-session"]?.consumer;
    await vi.waitFor(() => expect(titles()).toEqual(expected));

    expect(generateSessionTitle.mock.calls).toEqual(generatedWith);
    expect(renameSession.mock.calls).toEqual(renamedTo);
  });

  it("generates once per session, and a later turn can't fall back to the prompt", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    // `getSessionInfo` never reports the persisted title here, so the
    // once-per-session latch is the only thing holding the second turn back.
    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: LONG_PROMPT,
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(
      oneTurn(input, 2),
      "Explain add() in hello.py",
    );
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: LONG_PROMPT }],
    });
    await vi.waitFor(() => {
      expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    });
    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: "And what is the capital of France?" }],
    });
    await agent.sessions["test-session"]?.consumer;

    expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    expect(titles()).toEqual(["Explain add() in hello.py"]);
  });

  it("releases the latch when generation yields no title", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: LONG_PROMPT,
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(oneTurn(input, 2), null);
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: LONG_PROMPT }],
    });
    await vi.waitFor(() => {
      expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    });
    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: "And what is the capital of France?" }],
    });
    await agent.sessions["test-session"]?.consumer;
    // One try per prompt: a turn end does not ask again after its prompt did.
    await vi.waitFor(() => {
      expect(generateSessionTitle).toHaveBeenCalledTimes(2);
    });
    expect(generateSessionTitle).toHaveBeenLastCalledWith("And what is the capital of France?", {
      persist: true,
    });

    // Nothing generated, so the client still gets the summary fallback.
    expect(titles()).toEqual([LONG_PROMPT]);
  });

  it("skips argument-less slash commands and bash openers when building the title context", async () => {
    const { client } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "/compact",
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(oneTurn(input), "Compact the session");
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: "/compact" }],
    });
    await agent.sessions["test-session"]?.consumer;

    expect(generateSessionTitle).not.toHaveBeenCalled();
  });

  it("includes slash-command arguments in the title context", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "/investigate-alert kafka lag on prod-3",
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(
      oneTurn(input),
      "Investigate Kafka lag alert on prod-3",
    );
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: "/investigate-alert kafka lag on prod-3" }],
    });
    await agent.sessions["test-session"]?.consumer;

    await vi.waitFor(() => {
      expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    });
    expect(generateSessionTitle).toHaveBeenCalledWith(
      expect.stringContaining("/investigate-alert kafka lag on prod-3"),
      { persist: true },
    );
    expect(titles()).toEqual(["Investigate Kafka lag alert on prod-3"]);
  });

  it("publishes the name Claude Code reports, without updatedAt", async () => {
    const updates: any[] = [];
    const agent = newAgent({
      sessionUpdate: async (u: any) => {
        if (u.update?.sessionUpdate === "session_info_update") updates.push(u.update);
      },
    } as unknown as AcpClient);
    // The turn end finds no title: the name comes from its frame.
    vi.mocked(getSessionInfo).mockResolvedValue(undefined);

    // `/rename` as Claude Code runs it: the name before the result, no echo.
    const input = new Pushable<any>();
    async function* rename() {
      await input[Symbol.asyncIterator]().next();
      yield {
        type: "system",
        subtype: "session_title_changed",
        title: "aaa",
        uuid: randomUUID(),
        session_id: "test-session",
        written_at: new Date().toISOString(),
      };
      yield successfulResultMessage();
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
    }
    agent.sessions["test-session"] = mockSessionState({ query: wrapQuery(rename()), input }, agent);

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: "/rename aaa" }],
    });

    expect(updates).toEqual([{ sessionUpdate: "session_info_update", title: "aaa" }]);
  });

  it("reads the new conversation id after conversation_reset and keeps publishing to the ACP session", async () => {
    const sessionUpdates: Array<{ sessionId: string; update: Record<string, unknown> }> = [];
    const agent = newAgent({
      sessionUpdate: async (u: any) => {
        if (u.update?.sessionUpdate === "session_info_update") sessionUpdates.push(u);
      },
    } as unknown as AcpClient);

    const freshId = randomUUID();
    vi.mocked(getSessionInfo).mockImplementation(async (sessionId: string) => {
      if (sessionId === "test-session") {
        return {
          sessionId: "test-session",
          summary: "Initial plan",
          customTitle: "Initial plan",
          lastModified: 1_700_000_000_000,
        } as any;
      }
      if (sessionId === freshId) {
        return {
          sessionId: freshId,
          summary: "Implement plan",
          customTitle: "Updated after clear context",
          lastModified: 1_700_000_005_000,
        } as any;
      }
      return undefined;
    });

    const input = new Pushable<any>();
    async function* twoTurnsWithReset() {
      const iter = input[Symbol.asyncIterator]();
      const first = await iter.next();
      yield userEcho(first.value);
      yield successfulResultMessage();
      yield { type: "system", subtype: "session_state_changed", state: "idle" };

      const second = await iter.next();
      yield userEcho(second.value);
      yield {
        type: "conversation_reset",
        new_conversation_id: freshId,
        trigger: "plan_mode_exit",
        uuid: randomUUID(),
        session_id: "test-session",
      };
      yield successfulResultMessage();
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
    }

    agent.sessions["test-session"] = mockSessionState(
      { query: wrapQuery(twoTurnsWithReset()), input },
      agent,
    );

    await agent.prompt({ sessionId: "test-session", prompt: [{ type: "text", text: "plan" }] });
    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: "implement" }],
    });
    await agent.sessions["test-session"]?.consumer;

    expect(getSessionInfo).toHaveBeenCalledWith(freshId, { dir: "/test" });
    expect(agent.sessions["test-session"]!.titles.conversationId).toBe(freshId);
    expect(sessionUpdates).toEqual([
      {
        sessionId: "test-session",
        update: {
          sessionUpdate: "session_info_update",
          title: "Initial plan",
          updatedAt: new Date(1_700_000_000_000).toISOString(),
        },
      },
      {
        sessionId: "test-session",
        update: {
          sessionUpdate: "session_info_update",
          title: "Updated after clear context",
          updatedAt: new Date(1_700_000_005_000).toISOString(),
        },
      },
    ]);
  });
});
