export const AIR_NATIVE_SUBAGENT_SESSIONS_CAPABILITY = "nativeSubagentSessions";
export const AIR_ASYNC_TASKS_CAPABILITY = "asyncTasks";
/**
 * A prompt turn ends at its result also while its background subagents run.
 * The subagent updates and requests then go out after the prompt response.
 */
export const AIR_BACKGROUND_SUBAGENTS_CAPABILITY = "backgroundSubagents";
export const AIR_SESSION_FAILURE_CAPABILITY = "sessionFailure";
export const AIR_RECOMMENDED_CONFIG_VALUE_CAPABILITY = "recommendedValue";
export const AIR_CUSTOM_INSTRUCTIONS_CAPABILITY = "customInstructions";
export const AIR_DIFF_PATCH_CAPABILITY = "diffPatch";
/** AIR renders `rawInput` itself and needs no display copy of the input. */
export const AIR_RAW_INPUT_RENDERING_CAPABILITY = "rawInputRendering";
/**
 * The plan of an ExitPlanMode is a file. `rawInput.planFilePath` names the
 * file, and AIR reads the plan from it.
 */
export const AIR_PLAN_FILE_CAPABILITY = "planFile";
/**
 * The session index: a bounded, ordered `session/list` with row metadata, and
 * `_session/rename`, `_session/archive`, `_session/unarchive` and the list
 * subscription. Advertised only to a client that declares it.
 */
export const AIR_SESSION_INDEX_CAPABILITY = "sessionIndex";
/** Metadata lookup of known ids with `_session/batch_get`. Advertised
 *  exactly when {@link AIR_SESSION_INDEX_CAPABILITY} is negotiated. */
export const AIR_SESSION_BATCH_GET_CAPABILITY = "sessionBatchGet";
/** Versioned transcript text from the stored transcript through `_session/batch_get`. */
export const AIR_SESSION_TRANSCRIPT_TEXT_CAPABILITY = "sessionTranscriptText";
/**
 * The agent supports `_session/archive` and `_session/unarchive`. Advertised
 * exactly when {@link AIR_SESSION_INDEX_CAPABILITY} is; the client does not
 * declare it.
 */
export const AIR_SESSION_ARCHIVE_CAPABILITY = "sessionArchive";
/**
 * The agent supports `_session/rename`. Advertised exactly when
 * {@link AIR_SESSION_INDEX_CAPABILITY} is; the client does not declare it.
 */
export const AIR_SESSION_RENAME_CAPABILITY = "sessionRename";
/**
 * The agent supports `_session/list/subscribe`, `_session/list/unsubscribe`
 * and `_session/list/changes`. Advertised exactly when
 * {@link AIR_SESSION_INDEX_CAPABILITY} is; the client does not declare it.
 */
export const AIR_SESSION_LIST_SUBSCRIBE_CAPABILITY = "sessionListSubscribe";
/**
 * Session index rows carry `agentWorktree: true` when the session runs in a
 * linked git worktree that Claude Code made for it. Advertised exactly when
 * {@link AIR_SESSION_INDEX_CAPABILITY} is; the client does not declare it.
 */
export const AIR_SESSION_WORKTREES_CAPABILITY = "sessionWorktrees";
/**
 * `_session/rewind`: removes a user message and everything after it from the
 * context of the same session (see `docs/air-extensions.md#session-rewind`).
 * The client declares it; the agent advertises it only to such a client, and
 * then announces its session cursors with the `rewind` capability.
 */
export const AIR_SESSION_REWIND_CAPABILITY = "sessionRewind";
/**
 * The client wants to know when the history replay of a loaded session is
 * whole. After the last replayed update, the agent sends one
 * `session_info_update` with `_meta.jetbrains.air.loadReplayEnd: true` (see
 * {@link AIR_LOAD_REPLAY_END_KEY}). The client declares it; the agent does not
 * advertise it.
 */
export const AIR_LOAD_REPLAY_END_CAPABILITY = "loadReplayEnd";
/**
 * The agent answers `_session/history_tail`: the history of a stored session
 * after a record cursor, read from the transcript files with no Claude Code
 * process. The agent advertises it. A client that declares it gets the
 * cursor of a load in the load replay end (see {@link AIR_HISTORY_CURSOR_KEY}).
 */
export const AIR_HISTORY_TAIL_CAPABILITY = "historyTail";
/**
 * `_session/history_tail` with no `child` reads no subagent transcript: the
 * client asks for the history of one subagent with `child`. The agent
 * advertises it and answers `child` for every AIR client. A client that does
 * not declare it gets the history of each subagent in the root answer.
 */
export const AIR_LAZY_SUBAGENT_HISTORY_CAPABILITY = "lazySubagentHistory";
/**
 * The agent refuses a second writer of a session: `session/load`,
 * `session/resume` and `session/prompt` fail with `data.reason`
 * `thread_active_writer` when another live Claude Code process holds the
 * session. The agent advertises it; only a client that declares it gets the
 * refusals.
 */
export const AIR_SESSION_WRITER_GUARD_CAPABILITY = "sessionWriterGuard";

/** The `_meta.jetbrains.air` keys that the ACP tool call contract defines. */
export const AIR_COMMAND_TITLE_KEY = "commandTitle";
export const AIR_SUBAGENT_KEY = "subagent";
export const AIR_SKILL_KEY = "skill";
export const AIR_MCP_KEY = "mcp";
export const AIR_CONTEXT_COMPACTION_KEY = "contextCompaction";
export const AIR_GOAL_KEY = "goal";
export const AIR_KIND_KEY = "kind";
/** The absolute path of the `SKILL.md` of a skill command in `available_commands_update`. */
export const AIR_SKILL_PATH_KEY = "skillPath";
export const AIR_PERMISSION_KEY = "permission";
export const AIR_CUSTOM_ANSWER_KEY = "customAnswer";
/**
 * The `_meta.jetbrains.air` key of a `model` option entry: the effort levels
 * of the model and the recommended one, `{values, recommended}`. Every AIR
 * client gets it, without a capability: the key only adds data.
 */
export const AIR_REASONING_EFFORTS_KEY = "reasoningEfforts";
/** The companion field keys in an ACP form elicitation request. */
export const AIR_CUSTOM_ANSWER_FIELDS_KEY = "customAnswerFields";
/** The `_meta.jetbrains.air` key of the update that ends a whole history replay. */
export const AIR_LOAD_REPLAY_END_KEY = "loadReplayEnd";
/** The `_meta.jetbrains.air` key of the load replay end that holds the cursor of the replayed history. */
export const AIR_HISTORY_CURSOR_KEY = "historyCursor";
/**
 * The root `_meta` spelling of {@link AIR_CUSTOM_ANSWER_KEY} that released
 * AIR versions read. Remove it when the ACP registry no longer serves AIR
 * versions that read only this spelling.
 */
export const LEGACY_AIR_CUSTOM_ANSWER_KEY = "_askUserQuestionCustomAnswer";

const JETBRAINS_META_KEY = "jetbrains";
const AIR_META_KEY = "air";
const AIR_EXTENSION_VERSION_KEY = "version";
const AIR_EXTENSION_CAPABILITIES_KEY = "capabilities";
const AIR_EXTENSION_VERSION = 1;

/** The capability list this side advertises, as its own `_meta` object. */
export function airCapabilityMeta(...capabilities: string[]) {
  return withAirMeta(undefined, AIR_EXTENSION_CAPABILITIES_KEY, capabilities);
}

/**
 * Merges one AIR extension payload into an existing `_meta`.
 *
 * Every other namespace is preserved: an update can carry both agent-native
 * `claudeCode` metadata and an AIR payload, and two AIR payloads can share the
 * same `air` object. Pass `undefined` to build a fresh `_meta`.
 */
export function withAirMeta(
  meta: Record<string, unknown> | null | undefined,
  capability: string,
  payload: unknown,
): Record<string, unknown> {
  const jetbrains = asRecord(meta?.[JETBRAINS_META_KEY]);
  const air = asRecord(jetbrains[AIR_META_KEY]);
  return {
    ...meta,
    [JETBRAINS_META_KEY]: {
      ...jetbrains,
      [AIR_META_KEY]: {
        ...air,
        [AIR_EXTENSION_VERSION_KEY]: AIR_EXTENSION_VERSION,
        [capability]: payload,
      },
    },
  };
}

/**
 * Whether the client is JetBrains AIR: it declared `_meta.jetbrains.air` in
 * its capabilities.
 *
 * Only AIR gets the AIR extensions of `docs/air-extensions.md`. Every other
 * client, Zed too, gets the fields and the upstream `_meta` keys of the
 * upstream adapter, and no key that exists only for AIR.
 */
export function isAirClient(capabilities: unknown): boolean {
  return airExtensionMeta(asRecord(capabilities)._meta) !== undefined;
}

/**
 * The `_meta` of an AIR client with one more AIR payload, or undefined for
 * every other client: a client that is not AIR gets no AIR key.
 */
export function airOnlyMeta(
  airClient: boolean,
  capability: string,
  payload: unknown,
  meta?: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  return airClient ? withAirMeta(meta, capability, payload) : (meta ?? undefined);
}

/** The `air` object inside a `_meta`, or undefined when the peer sent no AIR extension. */
export function airExtensionMeta(meta: unknown): Record<string, unknown> | undefined {
  const air = asRecord(asRecord(meta)[JETBRAINS_META_KEY])[AIR_META_KEY];
  return air && typeof air === "object" && !Array.isArray(air)
    ? (air as Record<string, unknown>)
    : undefined;
}

/**
 * Whether the peer advertised `capability`.
 *
 * Takes `unknown` because every caller is reading wire data: an ACP
 * `ClientCapabilities`, or a bag whose `_meta` was never validated.
 */
export function clientSupportsAirCapability(capabilities: unknown, capability: string): boolean {
  const air = airExtensionMeta(asRecord(capabilities)._meta);
  const version = air?.[AIR_EXTENSION_VERSION_KEY];
  const advertised = air?.[AIR_EXTENSION_CAPABILITIES_KEY];
  return (
    typeof version === "number" &&
    Number.isFinite(version) &&
    Number.isInteger(version) &&
    version >= AIR_EXTENSION_VERSION &&
    Array.isArray(advertised) &&
    advertised.includes(capability)
  );
}

/** Read custom instructions from `session/new` metadata. */
export function airCustomInstructions(meta: unknown): string | undefined {
  const air = airExtensionMeta(meta);
  const instructions = air?.[AIR_CUSTOM_INSTRUCTIONS_CAPABILITY];
  return typeof instructions === "string" ? instructions : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
