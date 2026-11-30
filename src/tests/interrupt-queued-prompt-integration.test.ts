import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  query,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claudeCliPath } from "../claude-cli.js";
import { Pushable } from "../utils.js";
import { cleanUp, isolateFromMachine, scriptedModel } from "./scripted-model.js";

/**
 * What the bundled Claude Code CLI does when `interrupt()` lands during an
 * autonomous turn (one that a background task's notification started) while a
 * user message waits in its queue. The adapter's cancel relies on the receipt
 * listing that message in `still_queued`, on the interrupted turn ending with
 * its own result, and on the CLI then running the queued message by itself.
 *
 * Only the model is scripted: Claude Code talks to a server on 127.0.0.1, in an
 * empty home directory. The case needs no account and costs no API usage.
 */
describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)(
  "interrupt during an autonomous turn with a queued prompt",
  () => {
    let home: string;
    let model: Server;
    let scripted: ReturnType<typeof scriptedModel>;
    const closing: Array<() => Promise<unknown> | void> = [];

    beforeEach(async () => {
      home = await mkdtemp(path.join(tmpdir(), "acp-interrupt-integration-"));
      await mkdir(path.join(home, "workspace"));
      scripted = scriptedModel();
      model = scripted.server;
      await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
      isolateFromMachine(home, model);
    });

    afterEach(async () => {
      for (const close of closing.splice(0).reverse()) await close();
      await cleanUp(home, model);
    });

    const userMessage = (text: string, uuid: string): SDKUserMessage => ({
      type: "user",
      uuid: uuid as SDKUserMessage["uuid"],
      session_id: "",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "text", text }] },
    });

    it("runs the queued prompt next, after the interrupted turn's own result", async () => {
      const input = new Pushable<SDKUserMessage>();
      const q: Query = query({
        prompt: input,
        options: {
          cwd: path.join(home, "workspace"),
          // The bundled CLI that the adapter runs, not one on PATH.
          pathToClaudeCodeExecutable: await claudeCliPath(),
          // The background Bash runs without a permission prompt; the home is a throwaway.
          permissionMode: "bypassPermissions",
          allowDangerouslySkipPermissions: true,
          allowedTools: ["Bash"],
          settingSources: [],
          // The CLI echoes each user message with its uuid, as the adapter's sessions get it.
          extraArgs: { "replay-user-messages": "" },
        },
      });
      closing.push(() => {
        input.end();
        q.close();
      });
      const messages: SDKMessage[] = [];
      void (async () => {
        try {
          for await (const message of q) messages.push(message);
        } catch {
          // The query is closed at the end of the case.
        }
      })();
      const results = () => messages.filter((m) => m.type === "result");

      const U1 = randomUUID();
      const U2 = randomUUID();
      input.push(userMessage("PROMPT_ONE", U1));
      await vi.waitFor(() => expect(results()).toHaveLength(1), { timeout: 60_000 });
      expect(results()[0]).toMatchObject({ subtype: "success", is_error: false });

      // The background command ends and Claude Code starts an autonomous turn,
      // whose model response the server holds mid-stream.
      await scripted.autonomousHeld;
      // Send Now: the prompt waits in the CLI's queue, since the held turn has no tool round to fold it into.
      input.push(userMessage("QUEUED_PROMPT", U2));
      // Time for the CLI to read the message into its queue; nothing signals that it did.
      await new Promise((resolve) => setTimeout(resolve, 1_000));

      // What a Stop on the "Claude is working" row would send.
      const receipt = await q.interrupt();

      // Results: prompt 1, the interrupted autonomous turn, prompt 2.
      await vi.waitFor(() => expect(results().length).toBeGreaterThanOrEqual(3), {
        timeout: 60_000,
      });

      expect(receipt).toBeDefined();
      expect(receipt?.still_queued).toContain(U2);

      const [, interrupted, answered] = results() as Array<
        Extract<SDKMessage, { type: "result" }> & { origin?: { kind?: string } }
      >;
      // `origin` is what lets the adapter route this result to the autonomous turn, not to prompt 2.
      expect(interrupted.origin?.kind).toBe("task-notification");
      expect(interrupted).toMatchObject({
        subtype: "error_during_execution",
        is_error: true,
        terminal_reason: "aborted_streaming",
      });
      // A result names its prompts in `user_message_uuids`; this one must not claim prompt 2.
      expect(JSON.stringify(interrupted)).not.toContain(U2);

      // The CLI asked the model about the queued prompt without another push.
      expect(scripted.requestTexts().some((text) => text.includes("QUEUED_PROMPT"))).toBe(true);
      expect(answered.subtype).toBe("success");
      expect(answered.is_error).toBe(false);
      expect((answered as { result?: string }).result).toBe("answer-2");

      // Nothing enforces this order: the CLI replays the queued prompt after the
      // interrupted turn's result and before the result that answers it.
      const echo = messages.findIndex(
        (m) => m.type === "user" && (m as { uuid?: string }).uuid === U2,
      );
      expect(echo).toBeGreaterThan(messages.indexOf(interrupted));
      expect(echo).toBeLessThan(messages.indexOf(answered));
    }, 120_000);
  },
);
