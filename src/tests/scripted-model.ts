import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { vi } from "vitest";

/** Points Claude Code at `model` (listening on 127.0.0.1) in the empty home `home`. */
export function isolateFromMachine(home: string, model: Server): void {
  // No account, model endpoint, user settings or project config of the machine.
  // CLAUDE_CODE_DISABLE_BACKGROUND_TASKS stays unset: the case needs a background Bash.
  vi.stubEnv("HOME", home);
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(home, ".claude"));
  vi.stubEnv("ANTHROPIC_BASE_URL", `http://127.0.0.1:${(model.address() as AddressInfo).port}`);
  vi.stubEnv("ANTHROPIC_API_KEY", randomUUID());
  vi.stubEnv("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
    vi.stubEnv(name, "http://127.0.0.1:9");
  }
  vi.stubEnv("NO_PROXY", "127.0.0.1,localhost");
}

/** Undoes `isolateFromMachine` and removes what the case created. */
export async function cleanUp(home: string, model: Server): Promise<void> {
  model.closeAllConnections();
  model.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true, maxRetries: 10 });
}

/**
 * A model that Claude Code talks to in place of the Anthropic API. `PROMPT_ONE`
 * gets a background `Bash` call, then "started". The request that carries the
 * task notification is held: the server sends `message_start` and a text delta
 * and keeps the stream open. A request whose last user message has
 * `QUEUED_PROMPT` gets "answer-2". Every other request gets "ok".
 */
export function scriptedModel() {
  const autonomousHeld = Promise.withResolvers<void>();
  const texts: string[] = [];
  const held: ServerResponse[] = [];
  let heldOnce = false;
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const json = (value: unknown) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(value));
    };
    if (request.url?.includes("count_tokens")) return json({ input_tokens: 100 });
    if (request.url?.split("?")[0] !== "/v1/messages") return json({});
    const users = (body.messages ?? []).filter((m: { role: string }) => m.role === "user");
    const last = JSON.stringify(users.at(-1)?.content ?? "");
    texts.push(last);
    const lastIsToolResult = last.includes('"tool_result"');

    type Block =
      | { type: "text"; text: string }
      | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };
    let blocks: Block[] = [{ type: "text", text: "ok" }];
    let hold = false;
    if (last.includes("QUEUED_PROMPT")) {
      blocks = [{ type: "text", text: "answer-2" }];
    } else if (last.includes("PROMPT_ONE")) {
      blocks = [
        {
          type: "tool_use",
          id: "toolu_bg",
          name: "Bash",
          input: { command: "sleep 1; echo bg-done", run_in_background: true, description: "bg" },
        },
      ];
    } else if (lastIsToolResult && last.includes("toolu_bg")) {
      blocks = [{ type: "text", text: "started" }];
    } else if (last.includes("<task-notification>") && !heldOnce) {
      // The autonomous turn's request; only the first one is held, any later one gets "ok".
      heldOnce = true;
      hold = true;
    }

    const stopReason = blocks[0].type === "tool_use" ? "tool_use" : "end_turn";
    const message = {
      type: "message",
      id: `msg_${randomUUID()}`,
      model: body.model,
      role: "assistant",
      stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 20 },
      content: blocks,
      stop_reason: stopReason,
    };
    if (!body.stream) return json(message);
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, fields: Record<string, unknown> = {}) =>
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    send("message_start", { message: { ...message, content: [], stop_reason: null } });
    if (hold) {
      send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "working" } });
      held.push(response);
      autonomousHeld.resolve();
      return;
    }
    blocks.forEach((block, index) => {
      send("content_block_start", {
        index,
        content_block: block.type === "tool_use" ? { ...block, input: {} } : { ...block, text: "" },
      });
      send("content_block_delta", {
        index,
        delta:
          block.type === "tool_use"
            ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
            : { type: "text_delta", text: block.text },
      });
      send("content_block_stop", { index });
    });
    send("message_delta", {
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 20 },
    });
    send("message_stop");
    response.end();
  });
  return {
    server,
    autonomousHeld: autonomousHeld.promise,
    requestTexts: () => [...texts],
  };
}
