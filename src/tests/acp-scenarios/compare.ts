/**
 * Compares the outbound ACP traffic of a client that is not AIR with the
 * traffic that origin/main sent for the same scenario.
 *
 * The rule: a client that is not AIR gets the same information in the same
 * fields as on origin/main. {@link compareWithBaseline} allows only these
 * differences, and returns every other difference as a violation:
 *
 * - A key that exists only for AIR is gone (see {@link AIR_ONLY_META_KEYS}).
 *   A `session_info_update` that carried only such a key is not sent.
 * - A `tool_call_update` leaves out a top-level field whose value did not
 *   change since the previous report of the same tool call. An update with
 *   nothing new is not sent. ACP does not merge `_meta` keys, so every
 *   `_meta` key that origin/main sent must still be there.
 * - An MCP tool call, including one in a permission request, has title
 *   `server: tool` where origin/main used the programmatic name as its title.
 * - A `compaction_update` leaves out a summary whose text is the same as the
 *   `compaction_summary_chunk` text that went out before it.
 * - A subagent message or thought is not sent again in full when the chunks
 *   of the same message that went out before it hold the same text.
 * - A thought goes out as one chunk when its thinking block ends, where
 *   origin/main sent one chunk for each delta: only the signature at the end
 *   of the block tells narration, which is part of the reply, from reasoning
 *   (see {@link withJoinedThoughts}).
 * - An `available_commands_update` also lists the `mcp` and `plugin`
 *   commands of the adapter (see {@link ADAPTER_COMMANDS}), when origin/main
 *   did not list them. The adapter replaces the text of `/mcp` for every
 *   client, and serves `/plugin`, which Claude Code refuses in SDK mode.
 * - The `initialize` response does not advertise
 *   `agentCapabilities.sessionCapabilities.subagents`: the subagents RFD has
 *   only the client capability, and only AIR's draft keeps the agent one.
 * - The `initialize` response also advertises
 *   `agentCapabilities.sessionCapabilities.systemPrompt`, which origin/main
 *   did not: the agent now applies the `systemPrompt` of session requests.
 * - The `initialize` response also advertises `agentCapabilities.auth.status`,
 *   which origin/main did not: the agent now answers `auth/status` and sends
 *   `auth/status_update`.
 * - The `initialize` response also advertises `agentCapabilities.quota`,
 *   which origin/main did not: the agent now answers `quota/status` and sends
 *   `quota/status_update`.
 * - The `initialize` response also advertises
 *   `agentCapabilities.sessionCapabilities.status`, which origin/main did
 *   not: the agent now serves `session/status`.
 * - The `initialize` response also advertises
 *   `agentCapabilities.sessionCapabilities.title`, which origin/main did not:
 *   the agent now serves `session/set_title`.
 * - The `initialize` response also advertises
 *   `agentCapabilities.sessionCapabilities.options`, which origin/main did
 *   not: the agent now serves `session/options` and takes `configOptions` on
 *   session setup requests.
 * - The `initialize` response also advertises `_meta.sessionRead` for
 *   `_session/read`.
 * - The `initialize` response also advertises
 *   `agentCapabilities.mcpCapabilities.acp`, which origin/main did not: the
 *   agent now takes MCP servers that the client serves over the ACP
 *   connection (`"type": "acp"`).
 * - A SandboxNetworkAccess tool call is settled by a `tool_call_update` with
 *   only its final `status` once its permission request is answered. The
 *   callback runs nothing, so origin/main never settled the call (see
 *   {@link withoutSandboxNetworkSettlements}).
 * - A `model` or `effort` select has no `default` row where origin/main
 *   listed one, and shows a listed value where origin/main showed `default`
 *   (see {@link withConcreteConfigValues}). Every client gets the model that
 *   Claude Code's default runs and the effort level in effect.
 * - A `terminal_exit` has a `null` exit code where origin/main sent a code
 *   that the tool result does not say (see `CommandOutput.exitCode`): 1 for a
 *   failure that names no code or an interrupted command, 0 for a
 *   backgrounded command.
 */
import type { Recorded } from "./harness.js";

/** The top-level `_meta` keys that exist only for AIR. */
export const AIR_ONLY_META_KEYS = new Set([
  "jetbrains",
  "goal",
  "promptSuggestions",
  "contextCompaction",
  "kind",
  "permission",
  "_askUserQuestionCustomAnswer",
]);

/** The `_meta.claudeCode` keys that exist only for AIR. */
export const AIR_ONLY_CLAUDE_CODE_KEYS = new Set(["title", "subagent", "skill", "skillPath"]);

/** The names of the commands that the adapter adds to `available_commands_update`. */
export const ADAPTER_COMMANDS = new Set(["mcp", "plugin"]);

/** The tool call fields that an update replaces as a whole. */
const REPLACED_FIELDS = [
  "status",
  "title",
  "kind",
  "content",
  "locations",
  "rawInput",
  "rawOutput",
  "name",
];

/** `_meta` keys whose data a client appends. They are never "unchanged". */
const APPENDED_META_KEYS = new Set([
  "terminal_output",
  "terminal_output_delta",
  "terminal_exit",
  "mcp_output_delta",
]);

type Json = Record<string, unknown>;

/** JSON with sorted object keys, so that key order does not matter. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );
}

/** Removes the keys that exist only for AIR, recursively. */
export function withoutAirOnlyKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutAirOnlyKeys);
  if (!value || typeof value !== "object") return value;
  const result: Json = {};
  for (const [key, item] of Object.entries(value as Json)) {
    if (key === "_meta" && item && typeof item === "object" && !Array.isArray(item)) {
      const meta: Json = {};
      for (const [metaKey, metaValue] of Object.entries(item as Json)) {
        if (AIR_ONLY_META_KEYS.has(metaKey)) continue;
        if (metaKey === "claudeCode" && metaValue && typeof metaValue === "object") {
          const claudeCode = Object.fromEntries(
            Object.entries(metaValue as Json).filter(([k]) => !AIR_ONLY_CLAUDE_CODE_KEYS.has(k)),
          );
          if (Object.keys(claudeCode).length > 0) meta[metaKey] = withoutAirOnlyKeys(claudeCode);
          continue;
        }
        meta[metaKey] = withoutAirOnlyKeys(metaValue);
      }
      if (Object.keys(meta).length > 0) result[key] = meta;
      continue;
    }
    result[key] = withoutAirOnlyKeys(item);
  }
  return result;
}

/** The replaced fields and the merged `_meta` keys of a tool call report, as JSON. */
function flatten(update: Json): Map<string, string> {
  const flat = new Map<string, string>();
  for (const field of REPLACED_FIELDS) {
    if (update[field] !== undefined) flat.set(field, canonical(update[field]));
  }
  const meta = (update._meta ?? {}) as Json;
  for (const [key, value] of Object.entries(meta)) {
    if (key === "claudeCode" && value && typeof value === "object") {
      for (const [k, v] of Object.entries(value as Json)) {
        flat.set(`_meta.claudeCode.${k}`, canonical(v));
      }
    } else {
      flat.set(`_meta.${key}`, canonical(value));
    }
  }
  return flat;
}

/** `traffic` without the updates that settle a SandboxNetworkAccess tool call. */
function withoutSandboxNetworkSettlements(traffic: Recorded[]): Recorded[] {
  const sandboxCalls = new Set<unknown>();
  return traffic.filter((record) => {
    const update = updateOf(record);
    if (update?.sessionUpdate === "tool_call" && update.name === "SandboxNetworkAccess") {
      sandboxCalls.add(update.toolCallId);
    }
    const settles =
      update?.sessionUpdate === "tool_call_update" &&
      sandboxCalls.has(update.toolCallId) &&
      Object.keys(update).sort().join() === "sessionUpdate,status,toolCallId" &&
      (update.status === "completed" || update.status === "failed");
    return !settles;
  });
}

/** A copy of `value` without `key`. */
function without(value: Json, key: string): Json {
  const copy = { ...value };
  delete copy[key];
  return copy;
}

function updateOf(record: Recorded): Json | undefined {
  if (record.kind !== "sessionUpdate") return undefined;
  return (record.payload as { update: Json }).update;
}

/** `records` with each run of thought chunks of one message joined into one chunk. */
function withJoinedThoughts(records: Recorded[]): Recorded[] {
  const joined: Recorded[] = [];
  let last: Json | undefined;
  for (const record of structuredClone(records)) {
    const update = updateOf(record);
    if (
      update?.sessionUpdate === "agent_thought_chunk" &&
      last?.sessionUpdate === "agent_thought_chunk" &&
      last.messageId === update.messageId
    ) {
      (last.content as { text: string }).text += (update.content as { text: string }).text;
    } else {
      joined.push(record);
      last = update;
    }
  }
  return joined;
}

/** Changes only a baseline tool call's title, not its name or raw input. */
function withMcpToolTitle(record: Recorded): Recorded {
  if (record.kind !== "sessionUpdate" && record.kind !== "requestPermission") return record;
  const payload = record.payload as Json;
  const key = record.kind === "requestPermission" ? "toolCall" : "update";
  const call = payload[key] as Json | undefined;
  if (!call?.toolCallId || typeof call.title !== "string") return record;
  const meta = call._meta as { claudeCode?: { toolName?: string } } | undefined;
  if (call.title !== (call.name ?? meta?.claudeCode?.toolName)) return record;
  const [prefix, server, ...rest] = call.title.split("__");
  const tool = rest.join("__");
  if (prefix !== "mcp" || !server || !tool) return record;
  return { ...record, payload: { ...payload, [key]: { ...call, title: `${server}: ${tool}` } } };
}

/** The key and the text of a subagent message or thought chunk. */
function subagentChunk(update: Json | undefined): { key: string; text: string } | undefined {
  if (
    update?.sessionUpdate !== "agent_message_chunk" &&
    update?.sessionUpdate !== "agent_thought_chunk"
  ) {
    return undefined;
  }
  const parent = ((update._meta as Json | undefined)?.claudeCode as Json | undefined)
    ?.parentToolUseId;
  const text = (update.content as Json | undefined)?.text;
  if (typeof parent !== "string" || typeof update.messageId !== "string") return undefined;
  if (typeof text !== "string") return undefined;
  return { key: `${update.sessionUpdate} ${parent} ${update.messageId}`, text };
}

function commandNames(update: Json): Set<unknown> {
  return new Set(((update.availableCommands ?? []) as Json[]).map((command) => command.name));
}

/** A copy of `got` without the adapter commands that `want` does not list. */
function withoutAdapterCommands(want: Json, got: Json): Json {
  const listed = commandNames(want);
  const commands = (got.availableCommands ?? []) as Json[];
  return {
    ...got,
    availableCommands: commands.filter(
      (command) => listed.has(command.name) || !ADAPTER_COMMANDS.has(command.name as string),
    ),
  };
}

const CONCRETE_CONFIG_IDS = new Set(["model", "effort"]);

/** The `configOptions` arrays of `value`, at any depth. */
function configOptionLists(value: unknown): Json[][] {
  if (Array.isArray(value)) return value.flatMap(configOptionLists);
  if (!value || typeof value !== "object") return [];
  return Object.entries(value as Json).flatMap(([key, entry]) =>
    key === "configOptions" && Array.isArray(entry)
      ? [entry as Json[], ...configOptionLists(entry)]
      : configOptionLists(entry),
  );
}

/**
 * `wanted` with its `model` and `effort` selects as `actual` shows them, when
 * the only difference is that origin/main listed a `default` row: the row is
 * gone, and a `default` current value is the listed value that `actual` shows.
 */
function withConcreteConfigValues(wanted: Recorded, actual: Recorded): Recorded {
  const shown = new Map<unknown, Json>();
  for (const list of configOptionLists(actual.payload)) {
    for (const option of list) if (!shown.has(option.id)) shown.set(option.id, option);
  }
  const concrete = (option: Json): Json => {
    const entries = option.options as Json[] | undefined;
    const got = shown.get(option.id);
    if (
      !CONCRETE_CONFIG_IDS.has(option.id as string) ||
      option.type !== "select" ||
      !Array.isArray(entries) ||
      !entries.some((entry) => entry.value === "default") ||
      !got
    ) {
      return option;
    }
    const listed = entries.filter((entry) => entry.value !== "default");
    const current =
      option.currentValue === "default" && listed.some((entry) => entry.value === got.currentValue)
        ? got.currentValue
        : option.currentValue;
    return { ...option, currentValue: current, options: listed };
  };
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value as Json).map(([key, entry]) =>
        key === "configOptions" && Array.isArray(entry)
          ? [key, (entry as Json[]).map(concrete)]
          : [key, walk(entry)],
      ),
    );
  };
  return { ...wanted, payload: walk(wanted.payload) } as Recorded;
}

/**
 * `wanted` with the unknown exit code of `actual`, when origin/main sent a code
 * in the `terminal_exit` of the same tool call.
 */
function withUnknownExitCode(wanted: Recorded, actual: Recorded | undefined): Recorded {
  const want = updateOf(wanted);
  const got = actual ? updateOf(actual) : undefined;
  const wantExit = (want?._meta as Json | undefined)?.terminal_exit as Json | undefined;
  const gotExit = (got?._meta as Json | undefined)?.terminal_exit as Json | undefined;
  if (
    !want ||
    !wantExit ||
    !gotExit ||
    got?.toolCallId !== want.toolCallId ||
    typeof wantExit.exit_code !== "number" ||
    gotExit.exit_code !== null
  ) {
    return wanted;
  }
  const update = {
    ...want,
    _meta: { ...(want._meta as Json), terminal_exit: { ...wantExit, exit_code: null } },
  };
  return { ...wanted, payload: { ...(wanted.payload as Json), update } } as Recorded;
}

function isAppended(key: string): boolean {
  return APPENDED_META_KEYS.has(key.slice("_meta.".length));
}

/** Whether a client must get the key on every report, because ACP does not merge it. */
function isMeta(key: string): boolean {
  return key.startsWith("_meta.");
}

/** `record` without the session capabilities `keys`, when it is an `initialize` response. */
function withoutSessionCapabilities(record: Recorded, keys: readonly string[]): Recorded {
  if (record.kind !== "initialize") return record;
  const payload = record.payload as Json;
  const agent = payload.agentCapabilities as Json | undefined;
  const session = agent?.sessionCapabilities as Json | undefined;
  if (!session || !keys.some((key) => key in session)) return record;
  const remaining = keys.reduce((rest, key) => without(rest, key), session);
  return {
    ...record,
    payload: { ...payload, agentCapabilities: { ...agent, sessionCapabilities: remaining } },
  } as Recorded;
}

/** `record` without `agentCapabilities.<group>.<key>`, when it is an `initialize` response. */
function withoutAgentCapability(record: Recorded, group: string, key: string): Recorded {
  if (record.kind !== "initialize") return record;
  const payload = record.payload as Json;
  const agent = payload.agentCapabilities as Json | undefined;
  const capabilities = agent?.[group] as Json | undefined;
  if (!capabilities || !(key in capabilities)) return record;
  return {
    ...record,
    payload: { ...payload, agentCapabilities: { ...agent, [group]: without(capabilities, key) } },
  } as Recorded;
}

/** `record` without `agentCapabilities.<key>`, when it is an `initialize` response. */
function withoutTopLevelAgentCapability(record: Recorded, key: string): Recorded {
  if (record.kind !== "initialize") return record;
  const payload = record.payload as Json;
  const agent = payload.agentCapabilities as Json | undefined;
  if (!agent || !(key in agent)) return record;
  return {
    ...record,
    payload: { ...payload, agentCapabilities: without(agent, key) },
  } as Recorded;
}

/** Drops the new `_session/read` capability from an `initialize` response. */
function withoutSessionReadCapability(record: Recorded): Recorded {
  if (record.kind !== "initialize") return record;
  const payload = record.payload as Json;
  const meta = payload._meta as Json | undefined;
  if (!meta || !("sessionRead" in meta)) return record;
  return { ...record, payload: { ...payload, _meta: without(meta, "sessionRead") } };
}

/**
 * Returns the differences between the baseline and the current traffic that
 * the compatibility rule does not allow. An empty list means compatible.
 */
export function compareWithBaseline(baseline: Recorded[], traffic: Recorded[]): string[] {
  const expected = withJoinedThoughts(baseline)
    .map((record) =>
      withoutSessionCapabilities(withoutAirOnlyKeys(record) as Recorded, ["subagents"]),
    )
    .map(withMcpToolTitle)
    .filter((record) => {
      const update = updateOf(record);
      return !(update?.sessionUpdate === "session_info_update" && Object.keys(update).length === 1);
    });
  const current = withoutSandboxNetworkSettlements(
    traffic
      .map(withoutSessionReadCapability)
      .map((record) =>
        withoutTopLevelAgentCapability(
          withoutAgentCapability(
            withoutAgentCapability(
              withoutSessionCapabilities(record, ["systemPrompt", "status", "title", "options"]),
              "auth",
              "status",
            ),
            "mcpCapabilities",
            "acp",
          ),
          "quota",
        ),
      ),
  );
  const violations: string[] = [];
  const state = new Map<string, Map<string, string>>();
  const summaryChunks = new Map<string, string>();
  const subagentText = new Map<string, string>();
  let next = 0;

  const remember = (update: Json | undefined) => {
    if (!update) return;
    const chunk = subagentChunk(update);
    if (chunk && subagentText.get(chunk.key) !== chunk.text) {
      subagentText.set(chunk.key, (subagentText.get(chunk.key) ?? "") + chunk.text);
    }
    if (update.sessionUpdate === "tool_call") {
      state.set(update.toolCallId as string, flatten(update));
    } else if (update.sessionUpdate === "tool_call_update") {
      const held = state.get(update.toolCallId as string) ?? new Map<string, string>();
      state.set(update.toolCallId as string, held);
      for (const [key, value] of flatten(update)) if (!isAppended(key)) held.set(key, value);
    } else if (update.sessionUpdate === "compaction_summary_chunk") {
      const id = update.compactionId as string;
      const text = ((update.content as Json | undefined)?.text as string | undefined) ?? "";
      summaryChunks.set(id, (summaryChunks.get(id) ?? "") + text);
    }
  };

  /** Whether `actual` carries the information of `wanted` under the rule. */
  const matches = (wanted: Recorded, actual: Recorded | undefined): boolean => {
    if (!actual || actual.kind !== wanted.kind) return false;
    if (canonical(actual) === canonical(wanted)) return true;
    if (canonical(actual) === canonical(withConcreteConfigValues(wanted, actual))) return true;
    const want = updateOf(wanted);
    const got = updateOf(actual);
    if (!want || !got || want.sessionUpdate !== got.sessionUpdate) return false;
    if (
      canonical(without(wanted.payload as Json, "update")) !==
      canonical(without(actual.payload as Json, "update"))
    ) {
      return false;
    }
    if (want.sessionUpdate === "tool_call_update" && want.toolCallId === got.toolCallId) {
      const held = state.get(want.toolCallId as string) ?? new Map<string, string>();
      const w = flatten(want);
      const g = flatten(got);
      for (const [key, value] of g) if (w.get(key) !== value) return false;
      for (const [key, value] of w) {
        if (g.has(key)) continue;
        if (isMeta(key) || held.get(key) !== value) return false;
      }
      const other = (u: Json) =>
        canonical(
          Object.fromEntries(
            Object.entries(u)
              .filter(([k]) => k !== "_meta" && !REPLACED_FIELDS.includes(k))
              .sort(([a], [b]) => a.localeCompare(b)),
          ),
        );
      return other(want) === other(got);
    }
    if (want.sessionUpdate === "available_commands_update") {
      return canonical(want) === canonical(withoutAdapterCommands(want, got));
    }
    if (want.sessionUpdate === "compaction_update" && want.summary && !got.summary) {
      const text = (want.summary as { text?: string }[]).map((part) => part.text ?? "").join("");
      return (
        summaryChunks.get(want.compactionId as string) === text &&
        canonical(without(want, "summary")) === canonical(got)
      );
    }
    return false;
  };

  /** Whether a baseline update repeats only what the client holds. */
  const redundant = (wanted: Recorded): boolean => {
    const want = updateOf(wanted);
    const chunk = subagentChunk(want);
    if (chunk) return subagentText.get(chunk.key) === chunk.text;
    if (want?.sessionUpdate !== "tool_call_update") return false;
    const held = state.get(want.toolCallId as string);
    if (!held) return false;
    for (const [key, value] of flatten(want)) {
      if (isMeta(key) || held.get(key) !== value) return false;
    }
    return true;
  };

  for (const recorded of expected) {
    const wanted = withUnknownExitCode(recorded, current[next]);
    if (matches(wanted, current[next])) {
      remember(updateOf(wanted));
      next++;
      continue;
    }
    if (redundant(wanted)) {
      remember(updateOf(wanted));
      continue;
    }
    violations.push(
      `origin/main sent ${canonical(wanted)}, but the adapter sent ${canonical(current[next] ?? null)}`,
    );
    remember(updateOf(wanted));
  }
  for (const extra of current.slice(next)) {
    violations.push(`origin/main did not send ${canonical(extra)}`);
  }
  return violations;
}
