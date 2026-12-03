import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpClient } from "../../acp-client.js";
import { ClaudeAcpAgent } from "../../v1/acp-agent.js";
import { cleanUp, isolateFromMachine, scriptedModel } from "../scripted-model.js";

/**
 * The session state report ("Session state report" in
 * `docs/air-extensions.md`) of a session that runs a command in the
 * background, with the `Stop` hook input and the task list of the Claude Code
 * binary.
 *
 * Only the model is scripted: the real adapter runs the bundled Claude Code CLI
 * against a server on 127.0.0.1, in an empty home directory.
 */
describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)(
  "the session state report with the Claude Code binary",
  () => {
    let home: string;
    let model: Server;
    let scripted: ReturnType<typeof scriptedModel>;
    let agent: ClaudeAcpAgent | undefined;

    beforeEach(async () => {
      home = await realpath(await mkdtemp(path.join(tmpdir(), "acp-session-state-")));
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

    it("lists a background command at idle until the command ends", async () => {
      const reports: unknown[] = [];
      const client = {
        sessionUpdate: async (notification: { update: Record<string, any> }) => {
          const report = notification.update._meta?.jetbrains?.air?.sessionState;
          if (report !== undefined) reports.push(report);
        },
        requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
        readTextFile: async () => ({ content: "" }),
        writeTextFile: async () => ({}),
      } as unknown as AcpClient;
      agent = new ClaudeAcpAgent(client, { log: () => {}, error: () => {} });
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: {
          _meta: { jetbrains: { air: { version: 1, capabilities: ["sessionState"] } } },
        },
      } as any);
      const { sessionId } = await agent.newSession({
        cwd: path.join(home, "workspace"),
        mcpServers: [],
      });
      // The background Bash runs without a permission prompt; the home is a throwaway.
      await agent.setSessionMode({ sessionId, modeId: "bypassPermissions" });
      const reported = (expected: unknown[]) =>
        vi.waitFor(() => expect(reports).toEqual(expected), { timeout: 30_000 });

      // The model starts `sleep 1; echo bg-done` in the background and ends its turn.
      const first = await agent.prompt({
        sessionId,
        prompt: [{ type: "text", text: "PROMPT_ONE" }],
      });
      expect(first.stopReason).toBe("end_turn");
      // Claude Code reports `running` before the response of the prompt.
      expect(reports[0]).toEqual({ state: "running" });
      const listed = [
        { state: "running" },
        { state: "idle", background: [{ type: "shell", title: "bg" }] },
      ];
      await reported(listed);

      // The command ends, and Claude Code starts a model cycle for its
      // notification. The model holds that cycle's response.
      await scripted.autonomousHeld;
      await reported([...listed, { state: "running" }]);

      // The interrupt ends the cycle with no `Stop` hook.
      await agent.cancel({ sessionId });
      await reported([...listed, { state: "running" }, { state: "idle" }]);

      // The cycle of the next prompt ends with a `Stop` hook, and no work is pending.
      const second = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "NEXT" }] });
      expect(second.stopReason).toBe("end_turn");
      await reported([
        ...listed,
        { state: "running" },
        { state: "idle" },
        { state: "running" },
        { state: "idle", background: [] },
      ]);
    }, 120_000);
  },
);
