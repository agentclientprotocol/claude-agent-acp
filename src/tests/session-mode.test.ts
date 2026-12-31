import { describe, expect, it, vi } from "vitest";
import type { PermissionMode, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { Pushable } from "../utils.js";
import { SessionModeStream } from "../session-mode-stream.js";
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import {
  AUTO_MODE_FALLBACK,
  resolveInitialPermissionMode,
  type SessionMode,
  SessionModeManager,
} from "../session-mode.js";

const SESSION_ID = "session-1";

function createSession(overrides: Partial<SessionMode> = {}): SessionMode {
  return {
    query: { setPermissionMode: vi.fn() },
    configOptions: [],
    modes: {
      currentModeId: "default",
      availableModes: [
        { id: "default", name: "Manual" },
        { id: "acceptEdits", name: "Accept edits" },
        { id: "plan", name: "Plan" },
        { id: "auto", name: "Auto" },
      ],
    },
    models: { currentModelId: "opus" },
    modelInfos: [{ value: "opus", displayName: "Opus", description: "", supportsAutoMode: true }],
    ...overrides,
  };
}

function createNotifications(updates: SessionNotification[]) {
  return {
    sessionUpdate: vi.fn(async (update: SessionNotification) => {
      updates.push(update);
    }),
    logError: vi.fn(),
  };
}

function createManager(
  session: SessionMode | undefined,
  updates: SessionNotification[] = [],
  options: {
    supportsNotices?: boolean;
    persistMode?: (sessionId: string, mode: PermissionMode) => Promise<void>;
  } = {},
) {
  const notifications = createNotifications(updates);
  if (session) session.configOptions = [SessionModeManager.configOption(session.modes)];
  const manager = new SessionModeManager({
    ...notifications,
    getSession: () => session,
    sessionEndedMessage: "start a new session",
    ...(options.persistMode ? { persistMode: options.persistMode } : {}),
    ...(options.supportsNotices !== undefined
      ? { supportsNotices: () => options.supportsNotices! }
      : {}),
  });
  return { manager, notifications };
}

function configUpdate(mode: string) {
  return {
    sessionId: SESSION_ID,
    update: {
      sessionUpdate: "config_option_update",
      configOptions: [expect.objectContaining({ id: "mode", currentValue: mode })],
    },
  };
}

describe("session mode", () => {
  it("applies a valid mode to the SDK query", async () => {
    const session = createSession();
    const { manager } = createManager(session);
    await expect(manager.selectMode(SESSION_ID, "plan")).resolves.toBe("plan");
    expect(session.query.setPermissionMode).toHaveBeenCalledWith("plan");
  });

  it("rejects invalid and unavailable modes before touching the query", async () => {
    const session = createSession();
    const { manager } = createManager(session);
    await expect(manager.selectMode(SESSION_ID, "future")).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining("Invalid Mode"),
    });
    await expect(manager.selectMode(SESSION_ID, "bypassPermissions")).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining("Mode bypassPermissions is not available in this session"),
    });
    expect(session.query.setPermissionMode).not.toHaveBeenCalled();
  });

  it("detects model-specific Auto availability", () => {
    const session = createSession({
      modelInfos: [
        { value: "opus", displayName: "Opus", description: "", supportsAutoMode: true },
        { value: "haiku", displayName: "Haiku", description: "" },
      ],
    });
    const { manager } = createManager(session);
    expect(manager.effectiveMode(session, "auto")).toBe("auto");
    session.models.currentModelId = "haiku";
    expect(manager.effectiveMode(session, "auto")).toBe("acceptEdits");
    session.models.currentModelId = "unknown";
    expect(manager.effectiveMode(session, "auto")).toBe("auto");
  });

  it("falls Auto back to Accept edits and warns only once per session", async () => {
    const updates: SessionNotification[] = [];
    const session = createSession({
      models: { currentModelId: "haiku" },
      modelInfos: [{ value: "haiku", displayName: "Haiku", description: "" }],
    });
    const { manager } = createManager(session, updates);

    await expect(manager.selectMode(SESSION_ID, "auto")).resolves.toBe(AUTO_MODE_FALLBACK);
    await manager.selectMode(SESSION_ID, "auto");

    expect(session.query.setPermissionMode).toHaveBeenCalledTimes(2);
    expect(session.query.setPermissionMode).toHaveBeenCalledWith("acceptEdits");
    expect(
      updates.filter((notification) => notification.update.sessionUpdate === "agent_message_chunk"),
    ).toHaveLength(1);
    expect(updates[0].update).toEqual({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "\n\n> **Auto mode unavailable:** the selected model does not support Auto mode; using Accept edits instead.\n\n",
      },
    });
  });

  it("warns about the Auto fallback as a live notice when the client can present one", async () => {
    const updates: SessionNotification[] = [];
    const session = createSession({
      models: { currentModelId: "haiku" },
      modelInfos: [{ value: "haiku", displayName: "Haiku", description: "" }],
    });
    const { manager } = createManager(session, updates, { supportsNotices: true });

    await expect(manager.selectMode(SESSION_ID, "auto")).resolves.toBe(AUTO_MODE_FALLBACK);
    await manager.selectMode(SESSION_ID, "auto");

    expect(updates.map((notification) => notification.update)).toEqual([
      {
        sessionUpdate: "notice",
        severity: "warning",
        title: "Auto mode unavailable",
        description: "The selected model does not support Auto mode; using Accept edits instead.",
      },
    ]);
  });

  it("persists the effective mode after a successful mode selection", async () => {
    const session = createSession();
    const persistMode = vi.fn(async () => {});
    const { manager } = createManager(session, [], { persistMode });

    await manager.setSessionMode({ sessionId: SESSION_ID, modeId: "plan" });

    expect(persistMode).toHaveBeenCalledExactlyOnceWith(SESSION_ID, "plan");
  });

  it.each([
    { choices: ["default", "acceptEdits", "plan"], named: true },
    { choices: ["default", "acceptEdits", "plan"], named: false },
    { choices: ["default", "plan", "default"], named: true },
  ] as const)(
    "saves the last choice in $choices despite earlier mode reports (named=$named)",
    async ({ choices, named }) => {
      const session = createSession();
      session.modes.currentModeId = "plan";
      const persistMode = vi.fn(async () => {});
      const updates: SessionNotification[] = [];
      const { manager } = createManager(session, updates, { persistMode });
      const queued: PermissionMode[] = [];
      vi.mocked(session.query.setPermissionMode).mockImplementation(async (mode) => {
        // The control replies can get ahead of the query's message stream.
        if (queued.length === choices.length - 1) {
          for (const earlier of queued) await manager.modeReported(SESSION_ID, session, earlier);
        }
        queued.push(mode);
        return named ? { mode } : undefined;
      });
      for (const modeId of choices) {
        await manager.setSessionMode({ sessionId: SESSION_ID, modeId });
      }
      const last = choices[2];
      expect(session.modes.currentModeId).toBe(last);
      expect(updates.at(-1)).toEqual(configUpdate(last));
      expect(persistMode).toHaveBeenLastCalledWith(SESSION_ID, last);
    },
  );

  it("keeps a plan entered just after the SDK confirms a mode selection", async () => {
    const session = createSession();
    const persistMode = vi.fn(async () => {});
    const { manager } = createManager(session, [], { persistMode });
    const answer = Promise.withResolvers<{ mode: "acceptEdits" }>();
    vi.mocked(session.query.setPermissionMode).mockReturnValueOnce(answer.promise);
    const selection = manager.setSessionMode({ sessionId: SESSION_ID, modeId: "acceptEdits" });
    answer.resolve({ mode: "acceptEdits" });
    // Let the adapter read the answer before the EnterPlanMode hook runs.
    await Promise.resolve();
    await manager.modeReported(SESSION_ID, session, "plan", "change");
    await selection;
    expect(session.modes.currentModeId).toBe("plan");
    expect(persistMode).toHaveBeenLastCalledWith(SESSION_ID, "plan");
  });

  it("does not save delayed echoes of earlier selections over a confirmed plan", async () => {
    const session = createSession();
    const persistMode = vi.fn(async () => {});
    const { manager } = createManager(session, [], { persistMode });
    vi.mocked(session.query.setPermissionMode).mockImplementation(async (mode) => ({ mode }));
    const selections = ["acceptEdits", "acceptEdits", "plan", "acceptEdits", "plan"] as const;
    for (const modeId of selections) {
      await manager.setSessionMode({ sessionId: SESSION_ID, modeId });
    }
    for (const mode of selections) {
      await manager.modeReported(SESSION_ID, session, mode);
      expect(persistMode).toHaveBeenLastCalledWith(SESSION_ID, "plan");
      expect(session.prePlanMode).toBe("acceptEdits");
    }
    // After the echoes, Claude Code can still change the mode on its own.
    await manager.modeReported(SESSION_ID, session, "acceptEdits");
    expect(persistMode).toHaveBeenLastCalledWith(SESSION_ID, "acceptEdits");
  });

  it.each(["init", "status"] as const)(
    "accepts a fresh mode after %s ends a run of delayed reports",
    async (source) => {
      const session = createSession();
      const persistMode = vi.fn(async () => {});
      const { manager } = createManager(session, [], { persistMode });
      await manager.selectMode(SESSION_ID, "acceptEdits");
      await manager.selectMode(SESSION_ID, "plan");
      // The next init is authoritative, even if it names an earlier choice.
      // An unrelated status also ends the sequence of expected echoes.
      if (source === "status") await manager.modeReported(SESSION_ID, session, "default");
      await manager.modeReported(SESSION_ID, session, "acceptEdits", source);
      expect(persistMode).toHaveBeenLastCalledWith(SESSION_ID, "acceptEdits");
    },
  );

  it.each([
    { initial: "plan", reported: "plan" },
    { initial: "default", reported: "default" },
    // Claude Code can leave Auto at the start of a prompt.
    { initial: "auto", reported: "default" },
  ] as const)(
    "keeps a later plan when the prompt starts in $initial and reports $reported before queued echoes",
    async ({ initial, reported }) => {
      const session = createSession();
      session.modes.currentModeId = initial;
      const persistMode = vi.fn(async () => {});
      const { manager } = createManager(session, [], { persistMode });
      manager.promptQueued(session);
      await manager.selectMode(SESSION_ID, "acceptEdits");
      await manager.selectMode(SESSION_ID, "plan");

      // The stream catches up only as far as the first choice before close.
      await manager.modeReported(SESSION_ID, session, reported, "init");
      await manager.modeReported(SESSION_ID, session, "acceptEdits");
      expect(persistMode.mock.calls).toEqual([
        [SESSION_ID, "acceptEdits"],
        [SESSION_ID, "plan"],
      ]);
    },
  );

  it("accepts a fresh status after the next prompt starts in the selected mode", async () => {
    const session = createSession();
    const persistMode = vi.fn(async () => {});
    const { manager } = createManager(session, [], { persistMode });
    await manager.selectMode(SESSION_ID, "acceptEdits");
    await manager.selectMode(SESSION_ID, "plan");
    manager.promptQueued(session);
    await manager.modeReported(SESSION_ID, session, "plan", "init");
    await manager.modeReported(SESSION_ID, session, "acceptEdits");
    expect(persistMode).toHaveBeenLastCalledWith(SESSION_ID, "acceptEdits");
  });

  function queuedModeReports() {
    const session = createSession();
    session.modes.currentModeId = "auto";
    const persistMode = vi.fn(async () => {});
    const { manager } = createManager(session, [], { persistMode });
    const input = new Pushable<SDKMessage>();
    // The SDK forwards the input stream through an async generator.
    async function* query() {
      for await (const message of input) yield message;
    }
    const messages = manager.messages(session, query());
    const send = (permissionMode: PermissionMode) =>
      input.push({
        type: "system",
        subtype: "status",
        status: null,
        session_id: SESSION_ID,
        uuid: randomUUID(),
        permissionMode,
      });
    const receive = async () => {
      const { value } = await messages.next();
      if (value?.type !== "system" || value.subtype !== "status" || !value.permissionMode) {
        throw new Error("Expected a mode status");
      }
      await manager.modeReported(SESSION_ID, session, value.permissionMode);
    };
    return { session, manager, persistMode, input, messages, send, receive };
  }

  it.each(["hook", "pending read", "approval"])(
    "keeps a plan change when an older status was already queued (%s)",
    async (when) => {
      const { session, manager, persistMode, send, receive } = queuedModeReports();
      const pending = when === "pending read" ? receive() : undefined;
      send("default");
      const mode = when === "approval" ? "acceptEdits" : "plan";
      // EnterPlanMode can have its own status waiting already. ExitPlanMode
      // takes effect when the adapter returns the approval to Claude Code.
      if (when === "approval") {
        await manager.recordMode(SESSION_ID, session, mode);
        send(mode);
      } else {
        send(mode);
        await manager.modeReported(SESSION_ID, session, mode, "change");
      }
      await (pending ?? receive());
      expect(persistMode).toHaveBeenCalledExactlyOnceWith(SESSION_ID, mode);
      await receive();
      send("default");
      await receive();
      expect(persistMode).toHaveBeenLastCalledWith(SESSION_ID, "default");
    },
  );

  it("keeps plan when the hook confirms the displayed mode before queued changes arrive", async () => {
    const { session, manager, persistMode, send, receive } = queuedModeReports();
    session.modes.currentModeId = "plan";
    send("default");
    send("plan");
    await manager.modeReported(SESSION_ID, session, "plan", "change");
    await receive();
    expect(manager.modeToRestore(session)).toBe("plan");
    expect(persistMode).not.toHaveBeenCalled();
  });

  it.each(["after", "backlog", "during", "waiting", "refused"])(
    "orders an independent status queued before a mode request (%s)",
    async (when) => {
      const { session, manager, persistMode, input, messages, send, receive } = queuedModeReports();
      // Claude Code left Auto before the client made its selection.
      if (when === "backlog") {
        for (let i = 0; i < 300; i++) {
          input.push({
            type: "system",
            subtype: "status",
            status: null,
            session_id: SESSION_ID,
            uuid: randomUUID(),
          });
        }
      }
      const pending = when === "waiting" ? receive() : undefined;
      send("default");
      vi.mocked(session.query.setPermissionMode).mockImplementation(async (mode) => {
        if (when === "refused") throw new Error("refused");
        if (when === "during") await receive();
        send(mode);
        if (pending) await pending;
        return undefined;
      });
      if (when === "refused") {
        await expect(manager.selectMode(SESSION_ID, "plan")).rejects.toThrow("refused");
        await receive();
        expect(persistMode).toHaveBeenCalledExactlyOnceWith(SESSION_ID, "default");
        return;
      }
      if (when !== "during" && !pending) await manager.selectMode(SESSION_ID, "acceptEdits");
      await manager.selectMode(SESSION_ID, "plan");
      if (when === "backlog") {
        for (let i = 0; i < 300; i++) await messages.next();
      }
      if (when !== "during" && !pending) {
        await receive();
        await receive();
      }
      expect(persistMode).toHaveBeenLastCalledWith(SESSION_ID, "plan");
      await receive();
      // A genuinely later independent change must still be saved.
      send("default");
      await receive();
      expect(persistMode).toHaveBeenLastCalledWith(SESSION_ID, "default");
    },
  );

  it.each([
    { exit: true, queued: ["default", "plan"] },
    { exit: true, queued: ["plan", "default", "plan"] },
    { exit: false, queued: ["plan", "default", "plan"] },
  ] as const)(
    "keeps the last plan decision while delivering $queued (exit: $exit)",
    async ({ exit, queued }) => {
      const { session, manager, persistMode, send, receive } = queuedModeReports();
      for (const mode of queued) send(mode);
      await manager.modeReported(SESSION_ID, session, "plan", "change");
      if (exit) {
        await manager.recordMode(SESSION_ID, session, "default");
        send("default"); // The approval's own echo follows the answer.
      }
      const selected = exit ? "default" : "plan";
      for (const mode of queued) {
        await receive();
        expect(session.modes.currentModeId).toBe(mode);
        expect(manager.modeToRestore(session)).toBe(selected);
        expect(persistMode).toHaveBeenLastCalledWith(SESSION_ID, selected);
      }
      if (exit) await receive();
      const later = exit ? "plan" : "default";
      send(later);
      await receive();
      expect(persistMode).toHaveBeenLastCalledWith(SESSION_ID, later);
    },
  );

  it("keeps a reported plan when the reply names no mode", async () => {
    const session = createSession();
    const persistMode = vi.fn(async () => {});
    const { manager } = createManager(session, [], { persistMode });
    vi.mocked(session.query.setPermissionMode).mockImplementationOnce(async () => {
      await manager.modeReported(SESSION_ID, session, "plan");
      return undefined;
    });
    await manager.setSessionMode({ sessionId: SESSION_ID, modeId: "acceptEdits" });
    expect(persistMode).toHaveBeenCalledExactlyOnceWith(SESSION_ID, "plan");
  });

  it("skips the Auto fallback warning when Claude Code names plan instead", async () => {
    const session = createSession({
      modelInfos: [
        { value: "opus", displayName: "Opus", description: "", supportsAutoMode: false },
      ],
    });
    const { manager, notifications } = createManager(session);
    vi.mocked(session.query.setPermissionMode).mockResolvedValueOnce({ mode: "plan" });
    await expect(manager.selectMode(SESSION_ID, "auto")).resolves.toBe("plan");
    expect(session.query.setPermissionMode).toHaveBeenCalledWith("acceptEdits");
    expect(notifications.sessionUpdate).not.toHaveBeenCalled();
  });

  it.each([
    { requested: "auto", latest: "acceptEdits" },
    { requested: "auto", latest: "plan" },
    { requested: "acceptEdits", latest: "plan" },
  ])(
    "does not repeat or undo a transition reported during $requested selection (now $latest)",
    async ({ requested, latest }) => {
      const session = createSession({
        modelInfos: [
          { value: "opus", displayName: "Opus", description: "", supportsAutoMode: false },
        ],
      });
      const updates: SessionNotification[] = [];
      const persistMode = vi.fn(async () => {});
      const { manager } = createManager(session, updates, { persistMode, supportsNotices: true });
      vi.mocked(session.query.setPermissionMode).mockImplementationOnce(async () => {
        await manager.modeReported(SESSION_ID, session, "acceptEdits");
        if (latest === "plan") await manager.modeReported(SESSION_ID, session, "plan");
        return { mode: "acceptEdits" };
      });
      await manager.setSessionMode({ sessionId: SESSION_ID, modeId: requested });
      const reports = latest === "plan" ? ["acceptEdits", "plan"] : ["acceptEdits"];
      expect(session.modes.currentModeId).toBe(latest);
      expect(persistMode.mock.calls).toEqual(reports.map((mode) => [SESSION_ID, mode]));
      expect(
        updates.filter(({ update }) => update.sessionUpdate === "current_mode_update"),
      ).toHaveLength(reports.length);
      expect(updates.filter(({ update }) => update.sessionUpdate === "notice")).toHaveLength(
        latest === "plan" ? 0 : 1,
      );
    },
  );

  it("keeps a later CLI mode when an Auto fallback warning finishes late", async () => {
    const session = createSession({
      modelInfos: [
        { value: "opus", displayName: "Opus", description: "", supportsAutoMode: false },
      ],
    });
    const persistMode = vi.fn(async () => {});
    const { manager, notifications } = createManager(session, [], { persistMode });
    const warning = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    notifications.sessionUpdate.mockImplementationOnce(async () => {
      warning.resolve();
      await release.promise;
    });
    const selection = manager.setSessionMode({ sessionId: SESSION_ID, modeId: "auto" });
    try {
      await warning.promise;
      await manager.modeReported(SESSION_ID, session, "plan");
    } finally {
      release.resolve();
      await selection;
    }
    expect(persistMode.mock.calls).toEqual([
      [SESSION_ID, "acceptEdits"],
      [SESSION_ID, "plan"],
    ]);
    expect(session.modes.currentModeId).toBe("plan");
    expect(notifications.sessionUpdate).toHaveBeenLastCalledWith(configUpdate("plan"));
  });

  it.each(["selection", "model switch"])(
    "warns once when status echoes catch up during the Auto fallback save on %s",
    async (via) => {
      const session = createSession();
      const updates: SessionNotification[] = [];
      const first = via === "selection" ? "default" : "auto";
      const { manager } = createManager(session, updates, {
        supportsNotices: true,
        persistMode: async (_, mode) => {
          if (mode !== "acceptEdits") return;
          await manager.modeReported(SESSION_ID, session, first);
          await manager.modeReported(SESSION_ID, session, mode);
        },
      });
      await manager.selectMode(SESSION_ID, first);
      const model = { value: "haiku", displayName: "Haiku", description: "" };
      if (via === "selection") {
        session.modelInfos = [model];
        session.models.currentModelId = model.value;
        await manager.setSessionMode({ sessionId: SESSION_ID, modeId: "auto" });
      } else {
        const change = await manager.reconcileForModel(SESSION_ID, session, model);
        await manager.publishModelModeChange(SESSION_ID, session, change!, false);
      }
      expect(updates.filter(({ update }) => update.sessionUpdate === "notice")).toHaveLength(1);
      expect(
        updates.filter(({ update }) => update.sessionUpdate === "current_mode_update"),
      ).toHaveLength(2);
    },
  );

  it("persists a mode reported by Claude Code", async () => {
    const session = createSession();
    const persistMode = vi.fn(async () => {});
    const { manager } = createManager(session, [], { persistMode });

    await manager.modeReported(SESSION_ID, session, "plan");

    expect(persistMode).toHaveBeenCalledExactlyOnceWith(SESSION_ID, "plan");
  });

  it("logs persistence failures without failing a successful mode selection", async () => {
    const session = createSession();
    const persistMode = vi.fn(async () => {
      throw new Error("disk unavailable");
    });
    const { manager, notifications } = createManager(session, [], { persistMode });

    await expect(
      manager.setSessionMode({ sessionId: SESSION_ID, modeId: "plan" }),
    ).resolves.toEqual({});

    expect(session.query.setPermissionMode).toHaveBeenCalledExactlyOnceWith("plan");
    expect(notifications.logError).toHaveBeenCalledWith(
      expect.stringContaining("Failed to persist permission mode"),
      expect.any(Error),
    );
  });

  it("handles setSessionMode and publishes the updated config option", async () => {
    const updates: SessionNotification[] = [];
    const session = createSession();
    const { manager, notifications } = createManager(session, updates);

    await manager.setSessionMode({ sessionId: SESSION_ID, modeId: "plan" });

    expect(updates).toEqual([configUpdate("plan")]);
    expect(notifications.sessionUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ sessionUpdate: "current_mode_update" }),
      }),
    );
  });

  it.each([
    {
      name: "records the mode that Claude Code names, not the one asked for",
      // What Claude Code 2.1.333 answers, with another mode than the request's.
      answer: { mode: "auto" },
      inEffect: "auto",
    },
    { name: "keeps the mode asked for when Claude Code names none", answer: undefined },
    {
      name: "keeps the mode asked for when the session does not offer the named one",
      answer: { mode: "bypassPermissions" },
    },
  ])("$name", async ({ answer, inEffect = "acceptEdits" }) => {
    const session = createSession();
    vi.mocked(session.query.setPermissionMode).mockResolvedValue(answer as never);
    const updates: SessionNotification[] = [];
    const { manager } = createManager(session, updates);

    await manager.setSessionMode({ sessionId: SESSION_ID, modeId: "acceptEdits" });

    expect(session.query.setPermissionMode).toHaveBeenCalledExactlyOnceWith("acceptEdits");
    // The client hears of a mode other than the one it set.
    expect(updates).toEqual(
      inEffect === "acceptEdits"
        ? [configUpdate(inEffect)]
        : [
            {
              sessionId: SESSION_ID,
              update: { sessionUpdate: "current_mode_update", currentModeId: inEffect },
            },
            configUpdate(inEffect),
          ],
    );
  });

  it.each([
    {
      name: "records a mode that Claude Code reports, and tells the client",
      reported: "plan",
      recorded: "plan",
    },
    { name: "changes nothing for a report of the recorded mode", reported: "default" },
    {
      name: "logs a reported mode that the session does not offer, and keeps the recorded one",
      reported: "dontAsk",
      logged: true,
    },
    {
      name: "changes nothing for a report from a query that the session no longer runs on",
      reported: "plan",
      fromFormerQuery: true,
    },
  ] as const)("$name", async ({ reported, recorded, logged = false, fromFormerQuery = false }) => {
    const session = createSession();
    const updates: SessionNotification[] = [];
    const { manager, notifications } = createManager(session, updates);

    await manager.modeReported(SESSION_ID, fromFormerQuery ? createSession() : session, reported);

    expect(updates).toEqual(
      recorded
        ? [
            {
              sessionId: SESSION_ID,
              update: { sessionUpdate: "current_mode_update", currentModeId: recorded },
            },
            configUpdate(recorded),
          ]
        : [],
    );
    expect(notifications.logError).toHaveBeenCalledTimes(logged ? 1 : 0);
  });

  it("rejects missing and closed sessions", async () => {
    await expect(
      createManager(undefined).manager.setSessionMode({ sessionId: SESSION_ID, modeId: "plan" }),
    ).rejects.toMatchObject({ code: -32002, data: { sessionId: SESSION_ID } });

    await expect(
      createManager(createSession({ queryClosed: true })).manager.setSessionMode({
        sessionId: SESSION_ID,
        modeId: "plan",
      }),
    ).rejects.toThrow("start a new session");
  });

  it("omits bypassPermissions from the catalog when bypass capability is disabled", async () => {
    const setPermissionMode = vi.fn();
    const { manager } = createManager(undefined);
    const result = await manager.initialize({
      query: { setPermissionMode },
      requestedMode: "default",
      currentModelId: "opus",
      allowBypass: false,
      allowAuto: true,
    });

    expect(result.modes.availableModes.map((mode) => mode.id)).not.toContain("bypassPermissions");
  });

  it("initializes the stable mode catalog and falls unsupported Auto back", async () => {
    const setPermissionMode = vi.fn();
    const { manager, notifications } = createManager(undefined);
    const result = await manager.initialize({
      query: { setPermissionMode },
      requestedMode: "auto",
      currentModelInfo: { value: "haiku", displayName: "Haiku", description: "" },
      currentModelId: "haiku",
      allowBypass: true,
      allowAuto: true,
    });

    expect(result.modes.currentModeId).toBe("acceptEdits");
    expect(result.modes.availableModes.map((mode) => mode.id)).toEqual(
      expect.arrayContaining(["default", "acceptEdits", "plan", "auto"]),
    );
    expect(result.autoModeFallbackWarningPending).toBe(true);
    expect(setPermissionMode).toHaveBeenCalledWith("acceptEdits");
    expect(notifications.logError).toHaveBeenCalledWith(expect.stringContaining("falling back"));
  });

  it("starts a built-in Auto default in Manual on a model without Auto", async () => {
    const setPermissionMode = vi.fn();
    const { manager } = createManager(undefined);
    const result = await manager.initialize({
      query: { setPermissionMode },
      requestedMode: "auto",
      builtInDefault: true,
      currentModelInfo: { value: "haiku", displayName: "Haiku", description: "" },
      currentModelId: "haiku",
      allowBypass: true,
      allowAuto: true,
    });

    expect(result.modes.currentModeId).toBe("default");
    expect(result.autoModeFallbackWarningPending).toBe(false);
    expect(setPermissionMode).toHaveBeenCalledWith("default");
  });

  it("keeps mode state and its config option synchronized", () => {
    const session = {
      ...createSession(),
      configOptions: [SessionModeManager.configOption(createSession().modes)],
    };
    createManager(session).manager.syncConfig(session, "plan");

    expect(session.modes.currentModeId).toBe("plan");
    expect(session.configOptions[0].currentValue).toBe("plan");
  });

  it("remembers the mode the session left when it entered plan mode", () => {
    const session = {
      ...createSession(),
      configOptions: [SessionModeManager.configOption(createSession().modes)],
    };
    const { manager } = createManager(session);

    manager.syncConfig(session, "bypassPermissions");
    manager.syncConfig(session, "plan");
    expect(session.prePlanMode).toBe("bypassPermissions");

    // A repeated plan sync (e.g. EnterPlanMode while already planning) keeps it.
    manager.syncConfig(session, "plan");
    expect(session.prePlanMode).toBe("bypassPermissions");

    manager.syncConfig(session, "auto");
    expect(session.prePlanMode).toBeUndefined();
  });

  it("keeps the policy fallback after a failed startup sync", async () => {
    const { manager } = createManager(undefined);
    const setPermissionMode = vi.fn().mockRejectedValue(new Error("Refused"));
    const result = await manager.initialize({
      query: { setPermissionMode },
      requestedMode: "default",
      startedIn: "bypassPermissions",
      currentModelId: "opus",
      allowBypass: false,
      allowAuto: true,
    });
    expect(setPermissionMode).toHaveBeenCalledWith("default");
    expect(result.modes.currentModeId).toBe("default");
    expect(result.modes.availableModes.map((m) => m.id)).not.toContain("bypassPermissions");
  });

  it("does not save a rejected Auto downgrade without a new mode report", async () => {
    const session = createSession();
    session.modes.currentModeId = "auto";
    const persistMode = vi.fn(async () => {});
    const { manager, notifications } = createManager(session, [], { persistMode });
    const refusal = new Error("Mode control request failed");
    vi.mocked(session.query.setPermissionMode).mockRejectedValueOnce(refusal);
    await manager.reconcileForModel(SESSION_ID, session, {
      value: "haiku",
      displayName: "Haiku",
      description: "",
    });
    expect(notifications.logError).toHaveBeenCalledWith(
      expect.stringContaining("acceptEdits"),
      refusal,
    );
    expect(session.modes.currentModeId).toBe("auto");
    expect(persistMode).not.toHaveBeenCalled();
  });

  it("keeps the mode reported while a successful Auto downgrade is pending", async () => {
    const session = createSession();
    session.modes.currentModeId = "auto";
    const persistMode = vi.fn(async () => {});
    const { manager } = createManager(session, [], { persistMode });
    const reply =
      Promise.withResolvers<Awaited<ReturnType<typeof session.query.setPermissionMode>>>();
    vi.mocked(session.query.setPermissionMode).mockReturnValueOnce(reply.promise);
    const switching = manager.reconcileForModel(SESSION_ID, session, {
      value: "haiku",
      displayName: "Haiku",
      description: "",
    });
    expect(session.query.setPermissionMode).toHaveBeenCalledWith("acceptEdits");
    await manager.modeReported(SESSION_ID, session, "plan");
    reply.resolve({ mode: "acceptEdits" });
    await switching;
    expect(session.modes.currentModeId).toBe("plan");
    expect(persistMode).toHaveBeenCalledExactlyOnceWith(SESSION_ID, "plan");
  });

  it("announces the mode named by the SDK after an Auto downgrade", async () => {
    const session = createSession();
    session.modes.currentModeId = "auto";
    const updates: SessionNotification[] = [];
    const persistMode = vi.fn(async () => {});
    const { manager } = createManager(session, updates, { persistMode });
    vi.mocked(session.query.setPermissionMode).mockResolvedValueOnce({ mode: "plan" });
    const change = await manager.reconcileForModel(SESSION_ID, session, {
      value: "haiku",
      displayName: "Haiku",
      description: "",
    });
    expect(change?.modes).toBe(session.modes);
    await manager.publishModelModeChange(SESSION_ID, session, change!, false);
    expect(persistMode).toHaveBeenCalledExactlyOnceWith(SESSION_ID, "plan");
    expect(updates).toEqual([
      {
        sessionId: SESSION_ID,
        update: { sessionUpdate: "current_mode_update", currentModeId: "plan" },
      },
    ]);
  });

  it("reconciles Auto after a model switch", async () => {
    const session = createSession();
    session.modes.currentModeId = "auto";
    const { manager } = createManager(session);

    const change = await manager.reconcileForModel(SESSION_ID, session, {
      value: "haiku",
      displayName: "Haiku",
      description: "",
    });
    expect(change?.modes).toBe(session.modes);
    expect(session.modes.currentModeId).toBe("acceptEdits");
    expect(session.query.setPermissionMode).toHaveBeenCalledWith("acceptEdits");
  });
});

describe("mode changes while the query consumer is busy", () => {
  it.each(["closed", "removed", "replaced"])(
    "rejects a selection when the session is %s before the SDK call",
    async (end) => {
      const session = createSession();
      let current: SessionMode | undefined = session;
      const persistMode = vi.fn(async () => {});
      const manager = new SessionModeManager({
        ...createNotifications([]),
        getSession: () => current,
        sessionEndedMessage: "start a new session",
        persistMode,
      });
      const input = new Pushable<SDKMessage>();
      manager.messages(session, input[Symbol.asyncIterator]());
      const selection = manager.setSessionMode({ sessionId: SESSION_ID, modeId: "plan" });
      // The manager is checking for buffered reports before sending plan.
      if (end === "closed") session.queryClosed = true;
      else current = end === "removed" ? undefined : createSession();
      input.end();

      await expect(selection).rejects.toThrow("start a new session");
      expect(session.query.setPermissionMode).not.toHaveBeenCalled();
      if (current) expect(current.query.setPermissionMode).not.toHaveBeenCalled();
      expect(persistMode).not.toHaveBeenCalled();
    },
  );

  it("delivers the pending read once, including a later error", async () => {
    const pending = Promise.withResolvers<IteratorResult<SDKMessage, void>>();
    const next = vi.fn(() => pending.promise);
    const messages = new SessionModeStream({ next });
    expect(await messages.beforeSelection()).toBe(0);
    expect(await messages.beforeSelection()).toBe(0);
    const message = messages.next();
    expect(next).toHaveBeenCalledTimes(1);
    pending.reject(new Error("stream ended"));
    await expect(message).rejects.toThrow("stream ended");
  });

  it("keeps a bounded backlog in order and stops reading at the end", async () => {
    const frames = Array.from(
      { length: 300 },
      () =>
        ({
          type: "system",
          subtype: "status",
          status: null,
          session_id: SESSION_ID,
          uuid: randomUUID(),
        }) as const,
    );
    let read = 0;
    const messages = new SessionModeStream({
      next: async () =>
        read < frames.length
          ? { done: false, value: frames[read++] }
          : { done: true, value: undefined },
    });
    const boundary = await messages.beforeSelection();
    expect(boundary).toBeGreaterThan(0);
    expect(boundary).toBeLessThan(frames.length);
    const seen = [];
    for await (const message of messages) seen.push(message);
    expect(seen).toEqual(frames);
  });
});

describe("resolveInitialPermissionMode", () => {
  const logger = () => ({ error: vi.fn() });
  const initialMode = (
    sources: Parameters<typeof resolveInitialPermissionMode>[0],
    log: { error: (...args: unknown[]) => void },
    allowBypass: boolean,
    allowAuto = true,
  ) => resolveInitialPermissionMode(sources, log, { allowBypass, allowAuto }).mode;

  it.each([
    { allowAuto: true, expected: "auto" },
    { allowAuto: false, expected: "default" },
  ])(
    "starts in $expected without defaultMode when allowAuto is $allowAuto",
    ({ allowAuto, expected }) => {
      expect(resolveInitialPermissionMode({}, logger(), { allowBypass: true, allowAuto })).toEqual({
        mode: expected,
        builtInDefault: true,
      });
    },
  );

  it("falls back to defaultMode for a resumed auto when Auto is disabled", () => {
    expect(initialMode({ resumed: "auto", defaultMode: "plan" }, logger(), true, false)).toBe(
      "plan",
    );
  });

  it("falls back to the prompt when policy removes the persisted mode", () => {
    const sources = { resumed: "plan", persisted: "auto", defaultMode: "acceptEdits" };
    expect(initialMode(sources, logger(), true, true)).toBe("auto");
    expect(initialMode(sources, logger(), true, false)).toBe("plan");
  });

  it("uses defaultMode when nothing else is given", () => {
    expect(initialMode({ defaultMode: "plan" }, logger(), true)).toBe("plan");
  });

  it.each(["default", "acceptEdits", "plan", "auto"])(
    "continues in the supported restored mode %s instead of defaultMode",
    (resumed) => {
      expect(initialMode({ resumed, defaultMode: "dontAsk" }, logger(), true)).toBe(resumed);
    },
  );

  it("lets an explicit mode win over the resumed transcript", () => {
    expect(
      initialMode(
        { explicit: "acceptEdits", resumed: "auto", defaultMode: "plan" },
        logger(),
        true,
      ),
    ).toBe("acceptEdits");
  });

  it.each(["warp", "dontAsk", "bypassPermissions"])(
    "falls back to defaultMode for resumed mode %s",
    (resumed) => {
      expect(initialMode({ resumed, defaultMode: "acceptEdits" }, logger(), true)).toBe(
        "acceptEdits",
      );
    },
  );

  it.each([
    { defaultMode: "plan", allowBypass: true, expected: "plan" },
    { defaultMode: "bypassPermissions", allowBypass: true, expected: "bypassPermissions" },
    { defaultMode: "bypassPermissions", allowBypass: false, expected: "default" },
    { defaultMode: "dontAsk", allowBypass: true, expected: "default" },
    { defaultMode: "warp", allowBypass: true, expected: "default" },
    { defaultMode: undefined, allowBypass: true, expected: "auto" },
  ])(
    "uses available settings fallback $defaultMode for an unavailable restored mode",
    ({ defaultMode, allowBypass, expected }) => {
      expect(initialMode({ resumed: "dontAsk", defaultMode }, logger(), allowBypass)).toBe(
        expected,
      );
    },
  );
});
