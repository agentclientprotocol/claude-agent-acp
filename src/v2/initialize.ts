/**
 * What the ACP v2 `initialize` response advertises: the session capabilities,
 * and the v2 form of the auth methods, which the shared auth modules build in
 * v1 terms (`auth-methods.ts`).
 */
import type { AuthMethod } from "@agentclientprotocol/sdk/unstable";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { SYSTEM_PROMPT_CAPABILITY } from "../client-system-prompt.js";
import { SESSION_OPTIONS_CAPABILITY } from "../initial-config-options.js";
import { SESSION_ARCHIVE_CAPABILITY } from "../session-archive.js";
import { SESSION_STATUS_CAPABILITY } from "../session-status.js";

/**
 * The session capabilities that the v2 core serves.
 *
 * - The session baseline: `session/new`, `list`, `resume` (with replay),
 *   `close`, `prompt`, `cancel`, and `update`.
 * - `session/delete`, `session/fork` (which returns a session the client can
 *   prompt at once), and `additionalDirectories`.
 * - The prompt content and MCP transports that the v1 `initialize` lists too:
 *   images, embedded context, HTTP servers, and servers that the client
 *   serves over the ACP connection (`acp`). v2 has no SSE transport.
 * - `systemPrompt`, in `append` and `override` mode.
 * - `session/status` (unstable), with the foreground state of an open session.
 * - `session/archive` and `session/unarchive` (unstable), for every client but
 *   AIR (`sessionCapabilities`).
 * - `session/options`, and `configOptions` on `session/new`,
 *   `session/resume` and `session/fork`.
 */
export const V2_SESSION_CAPABILITIES: v2.SessionCapabilities = {
  prompt: { image: {}, embeddedContext: {} },
  mcp: { stdio: {}, http: {}, acp: {} },
  delete: {},
  fork: {},
  additionalDirectories: {},
  systemPrompt: SYSTEM_PROMPT_CAPABILITY,
  status: SESSION_STATUS_CAPABILITY,
  options: SESSION_OPTIONS_CAPABILITY,
  // `session/set_title`.
  title: {},
};

/** What a client is offered: AIR archives through its own extension. */
export function sessionCapabilities(airClient: boolean): v2.SessionCapabilities {
  return airClient
    ? V2_SESSION_CAPABILITIES
    : { ...V2_SESSION_CAPABILITIES, archive: SESSION_ARCHIVE_CAPABILITY };
}

/** v2 names the id of a method `methodId`, requires `type`, and lists `env` as name and value pairs. */
export function v2AuthMethod(method: AuthMethod): v2.AuthMethod {
  if ("type" in method && method.type === "terminal") {
    const { id, env, ...terminal } = method;
    return {
      ...terminal,
      methodId: id,
      ...(env ? { env: Object.entries(env).map(([name, value]) => ({ name, value })) } : {}),
    };
  }
  const { id, ...agent } = method;
  return { ...agent, methodId: id, type: "agent" };
}
