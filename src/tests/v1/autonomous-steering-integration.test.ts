import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpClient } from "../../acp-client.js";
import { ClaudeAcpAgent } from "../../v1/acp-agent.js";
import { cleanUp, isolateFromMachine, scriptedModel } from "../scripted-model.js";

/**
 * A steer sent while Claude Code runs a turn of its own (one that a background
 * task's notification started), with the user's next prompt behind it.
 *
 * Only the model is scripted: the real adapter runs the bundled Claude Code CLI
 * against a server on 127.0.0.1, in an empty home directory.
 */
describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)("steering an autonomous turn", () => {
  let home: string;
  let model: Server;
  let scripted: ReturnType<typeof scriptedModel>;
  let agent: ClaudeAcpAgent | undefined;

  beforeEach(async () => {
    home = await realpath(await mkdtemp(path.join(tmpdir(), "acp-autonomous-steer-")));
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

  it.each([
    ["a message", "hello", /^ok$/],
    // Claude Code sends a local command's output before the command's echo.
    ["a local command", "/context", /Context Usage/],
  ])(
    "answers %s once, then the queued prompt",
    async (_name, steer, answer) => {
      const texts: string[] = [];
      const client = {
        sessionUpdate: async ({ update }: any) => {
          if (update.sessionUpdate === "agent_message_chunk") texts.push(update.content.text);
        },
      } as unknown as AcpClient;
      agent = new ClaudeAcpAgent(client, { log: () => {}, error: () => {} });
      await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
      const { sessionId } = await agent.newSession({
        cwd: path.join(home, "workspace"),
        mcpServers: [],
      });
      // The background Bash runs without a permission prompt; the home is a throwaway.
      await agent.setSessionMode({ sessionId, modeId: "bypassPermissions" });
      const send = (text: string) => ({ sessionId, prompt: [{ type: "text" as const, text }] });

      await agent.prompt(send("PROMPT_ONE"));
      // The server holds the autonomous turn's response mid-stream.
      await scripted.autonomousHeld;
      await vi.waitFor(() => expect(texts).toContain("working"), { timeout: 30_000 });
      const before = texts.length;

      await expect(agent.steer(send(steer), { interrupt: true })).resolves.toEqual({
        outcome: "injected",
      });
      const response = await agent.prompt(send("QUEUED_PROMPT"));

      expect(response.stopReason).toBe("end_turn");
      const after = texts.slice(before);
      expect(after.filter((text) => answer.test(text))).toHaveLength(1);
      expect(after.at(-1)).toBe("answer-2");
    },
    120_000,
  );
});
