import * as v2 from "@agentclientprotocol/sdk/experimental/v2";
import { v1AgentApp, type ClaudeAcpAgent } from "./v1/acp-agent.js";
import type { Logger } from "./logger.js";
import { nodeToWebReadable, nodeToWebWritable } from "./utils.js";
import { captureTokenFileDescriptors } from "./token-file-descriptors.js";
import { v2AgentApp, type AgentHandle } from "./v2/agent.js";

/**
 * The ACP versions that the adapter serves: `v1` or `v2` alone, or both with
 * `auto`, where the client's `initialize` picks the version.
 */
export type AcpProtocols = "auto" | "v1" | "v2";

/**
 * Reads `CLAUDE_AGENT_ACP_PROTOCOL`: unset, empty, or `auto` serves both
 * versions, and `v1` or `v2` serves that version alone. Throws on any other
 * value, so that a typo such as `CLAUDE_AGENT_ACP_PROTOCOL=1` fails at startup
 * instead of silently serving both.
 */
export function acpProtocolsFromEnv(value: string | undefined): AcpProtocols {
  if (value === undefined || value === "") return "auto";
  if (value === "auto" || value === "v1" || value === "v2") return value;
  throw new Error(
    `CLAUDE_AGENT_ACP_PROTOCOL must be "auto", "v1", or "v2", not ${JSON.stringify(value)}`,
  );
}

/** Serves ACP on stdio through {@link acpProtocolRouter}. */
export function serveAcp(
  logger: Logger | undefined,
  options: { protocols: AcpProtocols },
): { closed: Promise<void>; dispose(): Promise<void> } {
  captureTokenFileDescriptors(process.env, logger);
  const output = nodeToWebWritable(process.stdout);
  const input = nodeToWebReadable(process.stdin);
  // The router opens the connection of the negotiated version only when it
  // reads `initialize`, so a client that leaves before then leaves no agent.
  // A client that repeats `initialize` with the other version gets a second
  // agent, which serves the connection from then on. The router allows a
  // repeat only before any other request, so the first agent has no session
  // to dispose.
  let agent: AgentHandle | undefined;
  const onAgent = (created: AgentHandle) => {
    agent = created;
  };
  const { closed } = acpProtocolRouter(logger, onAgent, options.protocols, {
    onV2Agent: onAgent,
  }).connect(v2.ndJsonStream(output, input));
  return {
    closed,
    dispose: async () => {
      await agent?.dispose();
    },
  };
}

/**
 * Routes a connection to the protocol version that the client negotiates in
 * `initialize`. With `auto`, a client that requests version 2 or later gets
 * ACP v2, and every other client gets ACP v1. With `v1`, a v2
 * client is negotiated down to v1. With `v2`, the router rejects the
 * `initialize` of a v1 client as an unsupported protocol version. `onAgent`
 * receives the agent of a v1 connection (`ClaudeAcpAgent`) once the router
 * has opened it, and `onV2Agent` the agent of a v2 connection, which the
 * v2 core (`src/v2/`) serves.
 */
export function acpProtocolRouter(
  logger: Logger | undefined,
  onAgent: (agent: ClaudeAcpAgent) => void,
  protocols: AcpProtocols = "auto",
  { onV2Agent = () => {} }: { onV2Agent?: (agent: AgentHandle) => void } = {},
): v2.AgentProtocolRouter {
  const router = v2.agentProtocolRouter();
  if (protocols !== "v2") router.withV1(v1AgentApp(logger, onAgent));
  if (protocols !== "v1") {
    router.withV2(v2AgentApp(logger, onV2Agent));
  }
  return router;
}
