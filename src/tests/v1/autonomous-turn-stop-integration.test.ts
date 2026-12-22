import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpClient } from "../../acp-client.js";
import { ClaudeAcpAgent } from "../../v1/acp-agent.js";
import { cleanUp, isolateFromMachine, scriptedModel } from "../scripted-model.js";

type Update = { sessionId: string; update: Record<string, any> };

/**
 * Stopping the "Claude is working" row of an autonomous turn (one that a
 * background task's notification started) while the user's next prompt waits
 * behind it. The adapter must interrupt the turn and Claude Code must then run
 * the waiting prompt.
 *
 * Only the model is scripted: the real adapter runs the bundled Claude Code CLI
 * against a server on 127.0.0.1, in an empty home directory.
 */
describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)(
  "stopping an autonomous turn with a queued prompt",
  () => {
    let home: string;
    let model: Server;
    let scripted: ReturnType<typeof scriptedModel>;
    let agent: ClaudeAcpAgent | undefined;

    beforeEach(async () => {
      home = await realpath(await mkdtemp(path.join(tmpdir(), "acp-autonomous-stop-")));
      await mkdir(path.join(home, "workspace"));
      scripted = scriptedModel();
      model = scripted.server;
      await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
      isolateFromMachine(home, model);
    });

    afterEach(async () => {
      await agent?.dispose();
      agent = undefined;
      await cleanUp(home, model);
    });

    it("interrupts the turn and answers the queued prompt", async () => {
      const updates: Update[] = [];
      const client = {
        sessionUpdate: async (notification: Update) => {
          updates.push(notification);
        },
        requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
        readTextFile: async () => ({ content: "" }),
        writeTextFile: async () => ({}),
      } as unknown as AcpClient;
      agent = new ClaudeAcpAgent(client, { log: () => {}, error: () => {} });
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: {
          _meta: { jetbrains: { air: { version: 1, capabilities: ["asyncTasks"] } } },
        },
      } as any);
      const { sessionId } = await agent.newSession({
        cwd: path.join(home, "workspace"),
        mcpServers: [],
      });
      // The background Bash runs without a permission prompt; the home is a throwaway.
      await agent.setSessionMode({ sessionId, modeId: "bypassPermissions" });

      const asyncTaskUpdates = () =>
        updates.map((n) => n.update).filter((u) => u.sessionUpdate.startsWith("async_task_"));
      const spawnedTurns = () =>
        asyncTaskUpdates().filter(
          (u) => u.sessionUpdate === "async_task_spawned" && u.taskType === "turn",
        );

      const first = await agent.prompt({
        sessionId,
        prompt: [{ type: "text", text: "PROMPT_ONE" }],
      });
      expect(first.stopReason).toBe("end_turn");

      // The background command ends and Claude Code starts an autonomous turn,
      // whose model response the server holds mid-stream.
      await scripted.autonomousHeld;
      await vi.waitFor(() => expect(spawnedTurns()).toHaveLength(1), { timeout: 30_000 });
      const asyncTaskId = spawnedTurns()[0].asyncTaskId as string;

      const queued = agent.prompt({
        sessionId,
        prompt: [{ type: "text", text: "QUEUED_PROMPT" }],
      });
      // Settle the case on any outcome, so a failing assertion below leaves no unhandled rejection.
      const queuedOutcome = queued.then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      // Time for the prompt to reach the turn queue; nothing signals that it did.
      await new Promise((resolve) => setTimeout(resolve, 1_000));

      await expect(agent.stopAsyncTask({ sessionId, asyncTaskId })).resolves.toEqual({
        stopped: true,
      });

      const outcome = await Promise.race([
        queuedOutcome,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("queued prompt did not settle")), 60_000),
        ),
      ]);
      expect(outcome).toHaveProperty("value");
      expect((outcome as { value: { stopReason: string } }).value.stopReason).toBe("end_turn");
      const agentText = updates
        .map((n) => n.update)
        .filter((u) => u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text")
        .map((u) => u.content.text as string)
        .join("");
      expect(agentText).toContain("answer-2");

      expect(
        asyncTaskUpdates().filter(
          (u) => u.sessionUpdate === "async_task_state_update" && u.asyncTaskId === asyncTaskId,
        ),
      ).toMatchObject([{ state: "stopped" }]);
      expect(spawnedTurns()).toHaveLength(1);
    }, 120_000);
  },
);
