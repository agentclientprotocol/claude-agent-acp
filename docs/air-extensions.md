# AIR extensions in claude-agent-acp

Status: Experimental

This document is the wire contract of the JetBrains AIR extensions that `claude-agent-acp` implements.
It describes only this adapter.

## Contents

- [Purpose and scope](#purpose-and-scope)
- [Compatibility rule](#compatibility-rule)
- [Negotiation](#negotiation)
- [AIR metadata keys](#air-metadata-keys)
- [JetBrains shared keys](#jetbrains-shared-keys)
- [Zed conventions](#zed-conventions)
- [Tool call contract](#tool-call-contract)
- [Claude tools and ACP fields](#claude-tools-and-acp-fields)
- [Diff patch](#diff-patch)
- [Plan file](#plan-file)
- [Session hooks](#session-hooks)
- [Permission presentation](#permission-presentation)
- [Goal](#goal)
- [Predicted follow-up prompt](#predicted-follow-up-prompt)
- [Recommended config values](#recommended-config-values)
- [Model reasoning efforts](#model-reasoning-efforts)
- [Model list](#model-list)
- [Known models](#known-models)
- [Async tasks](#async-tasks)
- [Agent file-change report](#agent-file-change-report)
- [Session failure](#session-failure)
- [Native subagent sessions](#native-subagent-sessions)
- [Session index](#session-index)
- [Background subagents](#background-subagents)
- [Context compaction](#context-compaction)
- [Question custom answers](#question-custom-answers)
- [Load replay end](#load-replay-end)
- [History tail](#history-tail)
- [Session writers](#session-writers)
- [Session fork point](#session-fork-point)
- [Session rewind](#session-rewind)
- [Presentation hints](#presentation-hints)
- [Removed keys](#removed-keys)

## Purpose and scope

AIR is the ACP client that JetBrains builds.
AIR needs some data that standard ACP does not define.
This adapter sends that data as opt-in extensions under the `_meta.jetbrains.air` namespace.

`jetbrains` owns the non-standard contract.
`air` names the client whose rendering rules the contract follows.
The two levels keep other JetBrains ACP clients from reading this metadata by accident.

Each extension is experimental.
Each extension is shaped so that it can become a first-class ACP API later.

## Compatibility rule

An AIR client declares `initialize.clientCapabilities._meta.jetbrains.air` (see [Client declaration](#client-declaration)).
Every extension in this document applies only to an AIR client.

A client that does not declare `_meta.jetbrains.air` is not AIR. Zed is such a client.
It gets the same information in the same fields as from the upstream adapter:

- the standard ACP fields with the upstream values, and the [Zed conventions](#zed-conventions);
- the upstream `_meta` keys: `claudeCode.toolName`, `claudeCode.parentToolUseId`, the full `claudeCode.toolResponse`, `claudeCode.promptQueueing`, and the `_claude/*` keys;
- the keys of other teams: `steering`, `quota`, `authStatus`, and `gateway`.

It gets no key that exists only for AIR.
It gets no `_meta.jetbrains.air` key at all, and none of the removed upstream copies of an AIR key (see [Removed keys](#removed-keys)).

The adapter leaves out only repeated data for such a client:

- A `tool_call_update` leaves out a top-level field whose value did not change since the previous report of the same tool call.
  An update with nothing new is not sent.
- A `tool_call_update` keeps every `_meta` key, also an unchanged one.
  ACP defines the merge only for the top-level tool call fields, not for `_meta` keys.
  So a client that reads each update alone still gets `claudeCode.toolName` and `claudeCode.parentToolUseId`.
- Streamed subagent text is not sent again in full when the complete message arrives, for a client that gets the complete message.
- A compaction summary is not sent again in full when the chunks that went out before it hold the same text.

Every client gets `session/list` in pages of at most 1000 sessions.
A page with more sessions after it has a `nextCursor`, as ACP defines.
A client that does not follow `nextCursor` sees only the newest 1000 sessions of the directory.
An unknown cursor gives an `invalidParams` error.

`src/tests/v1/acp-scenarios.test.ts` compares the traffic of a plain client and of Zed with recordings of origin/main.

## Negotiation

### Client declaration

AIR declares its capabilities in the `initialize` request:

```json
{
  "clientCapabilities": {
    "_meta": {
      "jetbrains": {
        "air": {
          "version": 1,
          "capabilities": ["diffPatch", "rawInputRendering", "sessionFailure"]
        }
      }
    }
  }
}
```

The adapter accepts a capability only when all of these are true:

- `version` is a finite integer and is at least `1`.
- `capabilities` is an array.
- The array contains the exact capability name.

A malformed declaration enables no capability.

### Agent declaration

The `initialize` response of an AIR client carries the agent side of the extension:

```json
{
  "_meta": {
    "jetbrains": {
      "air": {
        "version": 1,
        "capabilities": [
          "sessionFailure",
          "agentFileChangeReport",
          "nativeSubagentSessions",
          "asyncTasks",
          "recommendedValue",
          "diffPatch",
          "planFile",
          "backgroundSubagents",
          "historyTail",
          "lazySubagentHistory",
          "sessionWriterGuard",
          "modelList",
          "knownModels"
        ],
        "goal": {
          "version": 1,
          "controlMethod": "_session/goal",
          "actions": ["set", "clear"]
        }
      }
    },
    "steering": { "supported": true }
  }
}
```

The agent list does not depend on the capabilities that AIR declares, except `sessionIndex` and `sessionTranscriptText`: the agent lists `sessionIndex`, together with `sessionBatchGet`, `sessionArchive`, `sessionRename`, `sessionListSubscribe` and `sessionWorktrees`, only for a client that declared `sessionIndex`. It also lists `sessionTranscriptText` when that client declared it.
An extension is active only when the client declared its capability. The client does not declare `sessionBatchGet`, `sessionArchive`, `sessionRename`, `sessionListSubscribe` and `sessionWorktrees`.
The response to a client that is not AIR has no `_meta.jetbrains` key.

### ACP v2

A busy `session/prompt` steers the current turn on ACP v2.
It waits while a root or child permission request or elicitation is open.
The adapter does not advertise `claudeCode.promptQueueing` on v2.
On ACP v1, an ordinary `session/prompt` queues behind the current turn.
The separate `_session/steering` request steers that turn.

The v2 core (`src/v2/`) serves an AIR client only the extensions that ACP v2 does not cover.
Its `initialize` response lists `agentFileChangeReport`, `recommendedValue`, `modelList` and `knownModels`
and, for a client that declared `sessionIndex`, the session index capabilities.
It also serves the [session index](#session-index).
It also serves the [permission presentation](#permission-presentation), the [question custom answers](#question-custom-answers), the [predicted follow-up prompt](#predicted-follow-up-prompt), and [load replay end](#load-replay-end).
The [agent file-change report](#agent-file-change-report) goes out at the end of the turn that serves the prompt, before the turn's idle `state_update`, because a v2 `session/prompt` is answered when Claude Code takes the prompt in.
ACP v2 covers subagents, background work, plans, patches, compaction, the system prompt, and turn failures itself, so the v2 core serves no `nativeSubagentSessions`, `backgroundSubagents`, `asyncTasks`, `planFile`, `diffPatch`, `contextCompaction`, `customInstructions`, or `sessionFailure`.
It does not serve the [tool call contract](#tool-call-contract) yet.

### Capabilities

| Capability                                                                                              | Advertised          | What the adapter does when the client declares it                                                                             | Section                                                     |
| ------------------------------------------------------------------------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `diffPatch`                                                                                             | yes                 | Sends an exact Git patch in the diff block of an Edit or a Write.                                                             | [Diff patch](#diff-patch)                                   |
| `sessionFailure`                                                                                        | yes                 | Sends warnings and errors as typed transcript records.                                                                        | [Session failure](#session-failure)                         |
| `recommendedValue`                                                                                      | yes                 | Replaces the `default` model and effort rows with concrete values and a recommendation.                                       | [Recommended config values](#recommended-config-values)     |
| `asyncTasks`                                                                                            | yes                 | Publishes background work that is not a subagent as async tasks.                                                              | [Async tasks](#async-tasks)                                 |
| `agentFileChangeReport`                                                                                 | yes                 | Accepts a report request on `session/prompt` and sends the changed file list.                                                 | [Agent file-change report](#agent-file-change-report)       |
| `nativeSubagentSessions`                                                                                | yes                 | Reports an Agent or Task subagent as a native ACP child session.                                                              | [Native subagent sessions](#native-subagent-sessions)       |
| `planFile`                                                                                              | yes                 | Sends the path of the plan file in place of the plan text of an ExitPlanMode.                                                 | [Plan file](#plan-file)                                     |
| `backgroundSubagents`                                                                                   | yes                 | Ends a prompt turn at its result while background subagents still run.                                                        | [Background subagents](#background-subagents)               |
| `modelList`                                                                                             | yes                 | Nothing on its own: the agent lists it to tell that it reads the model list of a listing.                                     | [Model list](#model-list)                                   |
| `knownModels`                                                                                           | yes                 | Nothing on its own: the agent lists it to tell that it serves `_providers/models` without a session.                          | [Known models](#known-models)                               |
| `sessionIndex`                                                                                          | on request          | Pages, orders and annotates `session/list`; adds rename, archive and a list subscription.                                     | [Session index](#session-index)                             |
| `sessionBatchGet`                                                                                       | with `sessionIndex` | Supports `_session/batch_get` for metadata of known session IDs.                                                              | [Batch get](#batch-get)                                     |
| `sessionTranscriptText`                                                                                 | on request          | Adds saved transcript revisions and text to `_session/batch_get`; requires `sessionIndex`.                                    | [Transcript text](#transcript-text)                         |
| `sessionArchive`                                                                                        | with `sessionIndex` | Nothing on its own: the agent lists it to tell that it supports `_session/archive` and `_session/unarchive`.                  | [Archive](#archive)                                         |
| `sessionRename`                                                                                         | with `sessionIndex` | Nothing on its own: the agent lists it to tell that it supports `_session/rename`.                                            | [Rename](#rename)                                           |
| `sessionListSubscribe`                                                                                  | with `sessionIndex` | Nothing on its own: the agent lists it to tell that it supports `_session/list/subscribe`.                                    | [List subscription](#list-subscription)                     |
| `sessionWorktrees`                                                                                      | with `sessionIndex` | Nothing on its own: the agent lists it to tell that rows carry `agentWorktree` for a worktree Claude Code made.               | [List response](#list-response)                             |
| `sessionRewind`                                                                                         | on request          | Accepts `_session/rewind`, and announces its session cursors with the `rewind` capability.                                    | [Session rewind](#session-rewind)                           |
| `historyTail`                                                                                           | yes                 | Adds the cursor of the replayed history to the load replay end. The agent serves `_session/history_tail` to every AIR client. | [History tail](#history-tail)                               |
| `lazySubagentHistory`                                                                                   | yes                 | A `_session/history_tail` read reads no subagent transcript. The client asks for each subagent with `child`.                  | [Subagent history on request](#subagent-history-on-request) |
| `sessionWriterGuard`                                                                                    | yes                 | Refuses `session/load`, `session/resume` and `session/prompt` of a session that another live process holds.                   | [Session writers](#session-writers)                         |
| `loadReplayEnd`                                                                                         | no                  | Sends one `session_info_update` after the whole history replay of a loaded session.                                           | [Load replay end](#load-replay-end)                         |
| `rawInputRendering`                                                                                     | no                  | Sends no display copy of readable input in `content`. The client renders `rawInput`.                                          | [Tool call contract](#tool-call-contract)                   |
| The adapter ignores `planContentDelta`.                                                                 |
| Claude does not stream a plan, so the adapter never sends `contentDelta` (see [Plan file](#plan-file)). |

The goal extension has no client capability.
The agent advertises the `goal` object, and the client uses the control method when it wants to.

## AIR metadata keys

Every payload goes into `_meta.jetbrains.air`, next to `version: 1`.
The adapter merges a payload into an existing `_meta` and keeps the other namespaces.
The adapter sends these keys only to an AIR client. "AIR" in the Gate column means an AIR client without a further capability.

| Key                            | Message and field path                                                                | Shape                                                                  | Gate                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `capabilities`                 | `initialize` response `_meta.jetbrains.air`                                           | string array                                                           | AIR                                                                                    |
| `goal`                         | `initialize` response `_meta.jetbrains.air`                                           | `{version: 1, controlMethod, actions}`                                 | AIR                                                                                    |
| `goal`                         | `session_info_update._meta.jetbrains.air`                                             | goal snapshot or `null`                                                | AIR                                                                                    |
| `diffPatch`                    | tool call and permission request `content[]` of type `diff`, `_meta.jetbrains.air`    | `{version: 1, format: "git_patch", text}`                              | `diffPatch`                                                                            |
| `permission`                   | `session/request_permission` request `_meta.jetbrains.air`                            | `{version: 1, title, description?, defaultToNo?}`                      | AIR                                                                                    |
| `recommendedValue`             | `model` and effort config options, `_meta.jetbrains.air`                              | option value string                                                    | `recommendedValue`                                                                     |
| `reasoningEfforts`             | entry of the `model` config option, `_meta.jetbrains.air`                             | `{values: string[], recommended: string}`                              | AIR                                                                                    |
| `asyncTasks`                   | Bash `tool_call_update._meta.jetbrains.air`                                           | `{backgrounded: true}`                                                 | `asyncTasks`                                                                           |
| `agentFileChangeReportRequest` | `session/prompt` request `_meta.jetbrains.air` (client to agent)                      | `{version: 1, requestId}`                                              | `agentFileChangeReport`                                                                |
| `agentFileChangeReport`        | `session_info_update._meta.jetbrains.air`                                             | report object                                                          | `agentFileChangeReport`                                                                |
| `sessionFailure`               | `session_info_update._meta.jetbrains.air` or `PromptResponse._meta.jetbrains.air`     | failure record                                                         | `sessionFailure`                                                                       |
| `commandTitle`                 | Bash and PowerShell tool call `_meta.jetbrains.air`                                   | the `description` input string                                         | AIR                                                                                    |
| `subagent`                     | Agent and Task tool call `_meta.jetbrains.air`                                        | `true`                                                                 | AIR                                                                                    |
| `skill`                        | Skill tool call `_meta.jetbrains.air`                                                 | `{name, path?}`                                                        | AIR                                                                                    |
| `mcp`                          | MCP tool call `_meta.jetbrains.air`                                                   | `{server, tool}`                                                       | AIR                                                                                    |
| `contextCompaction`            | compaction tool call or `compaction_update`, `_meta.jetbrains.air`                    | `{version: 1, trigger?, preTokens?, postTokens?, durationMs?, error?}` | AIR                                                                                    |
| `customAnswer`                 | elicitation schema property `_meta.jetbrains.air`                                     | `{questionId, isCustomAnswer: true}`                                   | AIR, when the client supports form elicitation                                         |
| `customAnswerFields`           | elicitation request `_meta.jetbrains.air`                                             | companion field keys                                                   | AIR, when the client supports form elicitation                                         |
| `kind`                         | session mode `_meta.jetbrains.air` and mode config option value `_meta.jetbrains.air` | `standard`, `plan`, `auto_review`, or `full_access`                    | AIR                                                                                    |
| `kind`                         | available command `_meta.jetbrains.air` of a skill                                    | `skill`                                                                | AIR, when the skill's `SKILL.md` is found; not for a built-in command or an MCP prompt |
| `skillPath`                    | available command `_meta.jetbrains.air` of a skill                                    | absolute path of the skill's `SKILL.md`                                | AIR, together with `kind: "skill"`                                                     |
| `loadReplayEnd`                | `session_info_update._meta.jetbrains.air`                                             | `true`                                                                 | `loadReplayEnd`                                                                        |
| `historyCursor`                | `session_info_update._meta.jetbrains.air` of the load replay end                      | history cursor                                                         | `historyTail` and `loadReplayEnd`                                                      |
| `fork`                         | `session/fork` request `_meta.jetbrains.air` (client to agent)                        | `{version: 1, messageId, messageFingerprint?, messageOccurrence?}`     | none                                                                                   |
| `modelList`                    | `providers/set` request `_meta.jetbrains.air` (client to agent)                       | `{revision}`                                                           | none: the client sends it only to an agent that lists `modelList`                      |

## JetBrains shared keys

These keys are JetBrains conventions outside the AIR namespace.
Other JetBrains ACP clients and adapters use them too.
The adapter keeps them where they are.

| Key                     | Where                                                                                                                                     | Meaning                                                                            |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `terminal_output_delta` | client `initialize` `clientCapabilities._meta.terminal_output_delta: true`; tool call `_meta.terminal_output_delta = {terminal_id, data}` | The client appends the command output. The flag also enables the terminal channel. |
| `is_mcp_tool_call`      | `tool_call._meta.is_mcp_tool_call: true`, AIR only                                                                                        | The tool call is an MCP tool call (`mcp__*`).                                      |
| `steering`              | `initialize` response `_meta.steering = {supported: true}`                                                                                | The agent accepts `_session/steering` for a running turn.                          |
| `quota`                 | `PromptResponse._meta.quota`                                                                                                              | Token usage of the turn, also split by model.                                      |
| `authStatus`            | `initialize` response `agentCapabilities._meta.authStatus`                                                                                | The agent pushes `_auth/status_update`. The object carries no payload.             |
| `promptSuggestions`     | `session_info_update._meta.promptSuggestions = {suggestions: [{text}]}`, AIR only                                                         | The prompt the agent predicts for the next turn. An empty list clears it.          |

## Auth source display

The connection-scoped `_auth/status_update` reports agent-owned authentication, not client-owned `providers/set` routing. The adapter also reports that login through the ACP `auth/status` method and `auth/status_update` notification (advertised as `auth.status`). Under `--hide-claude-auth`, a subscription the integration cannot use is `unauthenticated`, with no active account; the legacy notification still describes the stored login. Enterprise subscriptions, API keys, and setup tokens remain usable.

For a reported account, `_meta.claudeCode` carries `kind`, `detail` and `plan`. The account's `description` carries the `detail` too, e.g. `label: "Anthropic API key"` with `description: "ANTHROPIC_API_KEY"`. Each notification is sent when its own payload changed. `auth/status` answers with the identity last reported and starts a new read, whose change arrives as a notification. When the active key source is `apiKeyHelper`, the adapter reads the effective helper command through SDK `resolveSettings` / the session's `SettingsManager`, including programmatic settings overrides.

A command containing the whole word `central` and the word sequence `proxy start` is displayed as:

```json
{ "authStatus": { "kind": "gateway", "label": "JetBrains Air Gateway" } }
```

Matching is case-insensitive and accepts multiple whitespace characters between `proxy` and `start`. The command's flags, URL, host and route are not checked. This is a weak display heuristic, not proof of configuration provenance, account ownership or entitlement. Inactive helpers and external cloud backends retain their existing classification. No helper command, key, headers, private route or inferred account is included in this payload.

Other active helpers use `label: "Anthropic API key"` and `detail: "API key helper"`; unknown key-source identifiers are not exposed as display text. CLI and SDK reads share this presentation, retain stale-probe protection, and suppress unchanged notifications.

For Max subscriptions, the existing `claude auth status --json` probe's optional `planTier` distinguishes `max_20x` (displayed as `Claude Ultra`) from `max_5x` (`Claude Max`). Missing, unrecognized, or malformed tiers fall back to the subscription's usual label. Other subscriptions and auth sources keep their existing classification. The raw `account.plan` and ACP `_meta.claudeCode.plan` remain unchanged. SDK account reads lack the tier, and can name the plan by its label (`Claude Ultra` where the CLI reads `max`), so for the same account and plan they keep the known label and `account.plan`; a fresh CLI read replaces both, including when the tier is absent. This is display metadata, not an entitlement check, and requires no additional probe or direct credential-file reads.

## Zed conventions

The adapter keeps these Zed and upstream conventions unchanged for every client.
An AIR client that declares `terminal_output_delta` gets appends instead of `terminal_output`.

- A client that declares `clientCapabilities._meta.terminal_output: true` gets the terminal channel.
  A command tool call then has `content: [{type: "terminal", terminalId}]` and `_meta.terminal_info = {terminal_id}`.
  The output goes in `_meta.terminal_output = {terminal_id, data}`.
  The end sends `_meta.terminal_exit = {terminal_id, exit_code, signal: null}`.
  A command that ends without a result (a cancel stopped its subagent, say) gets the exit on the report that closes its tool call, with no exit code (`null`; AIR gets `1`).
- A client that declares neither `terminal_output` nor `terminal_output_delta` gets no terminal.
  The command output is a `console` code block in `content`.
- A client that declares `clientCapabilities._meta["terminal-auth"]: true` gets `_meta["terminal-auth"] = {command, args, label}` on the terminal login methods.
- The upstream `_meta.claudeCode.*` keys stay as they are.
  Examples are `claudeCode.toolName`, `claudeCode.parentToolUseId`, `claudeCode.toolResponse`, `claudeCode.nonExecutionKind`, and `claudeCode.options` on `session/new`.
  A client that is not AIR gets the full PostToolUse `toolResponse`. AIR gets only its `status` and `isAsync` markers.

The terminal id is the tool use id.
Claude reports a command once, when it ends, so the output travels in one update.
`rawOutput.formatted_output` and `rawOutput.exit_code` are not sent.

## Tool call contract

An AIR client gets the standard ACP tool call shape, and each fact goes in exactly one field.
A client that is not AIR gets the upstream fields (see [Compatibility rule](#compatibility-rule)).
The table [Claude tools and ACP fields](#claude-tools-and-acp-fields) names the differences.

| Fact                                                                                    | The only field that carries it                                                          |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Tool parameters                                                                         | `rawInput`, once they are complete, and again only when they change                     |
| File text of an Edit or a Write                                                         | the diff in `content`, a patch when `diffPatch` is negotiated, never also in `rawInput` |
| Result to show (read text, search hits, subagent report, fetch answer, MCP text result) | `content`                                                                               |
| Result without a display form (ExitPlanMode rejection reason)                           | `rawOutput`                                                                             |
| Command output                                                                          | the terminal channel, or a code block in `content` without one                          |
| Status, title, kind, locations                                                          | the field itself, only when it changes                                                  |

Rules:

- An update carries only the fields that changed since the last report of that tool call.
- For an AIR client, the adapter also leaves out the unchanged `_meta` keys of a `tool_call_update`.
  It compares the keys of `claudeCode`, the keys of `jetbrains.air`, `is_mcp_tool_call`, and `terminal_info`.
  It never leaves out `terminal_output`, `terminal_output_delta`, `terminal_exit`, or `mcp_output_delta`, because the client appends their data.
  An AIR client merges these `_meta` keys into the tool call.
  A client that is not AIR gets the full `_meta` on each update.
- `rawInput` goes out only when the input is complete. A partial input can refine the title, the kind, and the locations.
- Input is never copied into `title` or `_meta`, with two exceptions.
  The `title` of a command, a read, a search, or a fetch names the command, the path, the query, or the URL.
  Zed shows the title as that label.
  `_meta.jetbrains.air.commandTitle` carries the description of a shell command for AIR.
- Some input is text that the user reads: a plan to approve, a subagent prompt, a question, a command description, a fetch prompt.
  A client that declares `rawInputRendering` gets no copy of it in `content`.
  Every other client gets one display copy of that input in `content`, so Zed keeps its rendering.
  A command with a terminal never gets a display copy.
- The raw `tool_result` goes to `rawOutput` only when no other field carries the result.
- `title` is a short label. It is not the output.
- A progress beat of a tool call that the client does not know goes to the parent tool call.
  Its `_meta.claudeCode.toolName` then names the parent tool, or is absent when the adapter does not know that tool.
- Streamed message text is not sent again in full when the complete message arrives. This applies to subagents too.
- A compaction summary is not sent again in full at the end when the chunks that went out before it hold the same text.

### Adapter structure

- A `ToolReporter` per Claude tool reads the SDK data once and produces tool facts.
- One `AcpToolCallRenderer` turns the facts into ACP fields.
  It reads the client choices from one `ClientCapabilities` object.
- A `ToolCallFieldTracker` drops the fields that an earlier report of the same tool call already sent, for every client.
- The `jetbrains.air` capabilities are AIR capabilities.
  The adapter does not treat them as a generic client feature.
- `ClientCapabilities.air.client` is true for an AIR client. Each AIR-only choice of the renderer reads it.

## Claude tools and ACP fields

The table shows the fields that differ between AIR and a client that is not AIR.
A field that the table does not name is the same for every client.

For every tool, a client that is not AIR also gets these upstream fields:

- The first `tool_call` of a streamed tool use carries `rawInput: {}`. Each partial refinement carries the partial input as `rawInput`.
- `rawOutput` repeats the raw `tool_result` unless the terminal channel carried it. AIR gets `rawOutput` only when no other field carries the result.
- The PostToolUse hook sends an update with the full `claudeCode.toolResponse` for every tool.
- A permission denial carries `claudeCode.toolResponse = {decisionReasonType, decisionReason, message}`.
- A permission request repeats the whole tool call (see [Tool call of the request](#tool-call-of-the-request)).
- Each `plan` of the Task* tools goes out, also when it repeats the previous plan.
- The streamed text of a subagent goes out on the root session.
  AIR gets it only with native subagent sessions, the `subagent-transcript` capability, or the `forwardSubagentText` option.

| Claude tool                                                    | Shape for every client                                                                                                        | AIR                                                                                                                                                                                            | A client that is not AIR                                                                         |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `Bash`, `PowerShell`                                           | `kind: execute`, `title` is the command. Terminal channel or a `console` code block, see [Zed conventions](#zed-conventions). | `_meta.jetbrains.air.commandTitle` holds the description. With `rawInputRendering`, no copy of the description in `content`. With `asyncTasks`, `_meta.jetbrains.air.asyncTasks.backgrounded`. | The final update repeats `content: [{type: "terminal"}]`.                                        |
| `Read`                                                         | `kind: read`, `title: "Read <path>"` with the line range, `locations` with the line. The file text goes to `content`.         | none                                                                                                                                                                                           | none                                                                                             |
| `Write`                                                        | `kind: edit`, `title: "Write <path>"`, a `diff` block with the new content. The PostToolUse hook sends the final diff.        | `rawInput` has no `content`. With `diffPatch`, a creation patch in the tool call for a missing file, and an exact patch after the write.                                                       | `rawInput` keeps `content`.                                                                      |
| `Edit`                                                         | `kind: edit`, `title: "Edit <path>"`, a `diff` block of the snippet. The PostToolUse hook sends the final diff.               | `rawInput` has no `old_string` or `new_string`. With `diffPatch`, an exact preview patch in the permission request and an exact patch after the edit.                                          | `rawInput` keeps `old_string` and `new_string`.                                                  |
| `NotebookEdit`                                                 | The result text goes to `content`, unless AIR shows the cell source.                                                          | `kind: edit`, a title such as `Edit cell <id> in <path>`, the cell source in `rawInput` and, without `rawInputRendering`, once in `content`.                                                   | `title: "NotebookEdit"`, `kind: other`, no content before the result.                            |
| `Glob`, `Grep`                                                 | `kind: search`, a title that names the pattern. `Grep` uses the equivalent grep command line. The result goes to `content`.   | none                                                                                                                                                                                           | none                                                                                             |
| `WebFetch`                                                     | `kind: fetch`, `title: "Fetch <url>"`. The answer goes to `content`.                                                          | With `rawInputRendering`, no copy of the prompt in `content`.                                                                                                                                  | none                                                                                             |
| `WebSearch`                                                    | `kind: fetch`, `title: "Search \"<query>\""`. The hits go to `content`.                                                       | none                                                                                                                                                                                           | none                                                                                             |
| `Agent`, `Task`                                                | `kind: think`, `title` is the description. The report goes to `content` without the model-directed trailer.                   | `_meta.jetbrains.air.subagent: true`. With `rawInputRendering`, no copy of the prompt in `content`. With native subagent sessions, the subagent is a child session.                            | none                                                                                             |
| `ExitPlanMode`                                                 | `kind: switch_mode`, `title: "Approve Plan"`, `title: "Exited Plan Mode"` after the approval.                                 | `rawInput.planFilePath` in place of the plan text with `planFile`. The rejection reason goes to `rawOutput` only. With `rawInputRendering`, no copy of the plan in `content`.                  | The rejection reason goes to `content` and to `rawOutput`, and the approval text to `rawOutput`. |
| `AskUserQuestion`                                              | `kind: other`. The questions go to ACP form elicitation.                                                                      | `title: "Asking for your input"`. With `rawInputRendering`, no copy of the questions in `content`. See [Question custom answers](#question-custom-answers).                                    | The title of a single question is the question.                                                  |
| `Skill`                                                        | `kind: other`, `title: "Load skill: <name>"`.                                                                                 | `_meta.jetbrains.air.skill`.                                                                                                                                                                   | none                                                                                             |
| `TodoWrite`, `TaskCreate`, `TaskUpdate`, `TaskList`, `TaskGet` | The stream reports them as a standard `plan` with entries. Only a permission request shows them as a tool call.               | A plan that repeats the previous plan is not sent.                                                                                                                                             | Every plan goes out.                                                                             |
| `ReportFindings`                                               | `kind: think`, `title: "Report <n> findings"`.                                                                                | With `rawInputRendering`, no copy of the findings in `content`.                                                                                                                                | none                                                                                             |
| MCP tools (`mcp__*`) and other tools                           | `kind: other`, `title` is `server: tool` for a complete MCP name, otherwise the tool name. Result text goes to `content`.     | `_meta.is_mcp_tool_call` for MCP, and `_meta.jetbrains.air.mcp = {server, tool}`.                                                                                                              | none                                                                                             |
| Context compaction                                             | `compaction_update` when the client declares `session.compaction`. Otherwise a synthetic tool call.                           | Both forms carry `_meta.jetbrains.air.contextCompaction`.                                                                                                                                      | See [Context compaction](#context-compaction).                                                   |
| Background work that is not a subagent                         | none                                                                                                                          | With `asyncTasks`, async task updates.                                                                                                                                                         | none                                                                                             |

The standard `name` stays `mcp__<server>__<tool>`. AIR also gets those parts in `_meta.jetbrains.air.mcp` on `tool_call` and on a `tool_call_update` that changes it.
`server` is the part up to the next `__`. `tool` is the whole rest and can contain `__`, as in Claude Code.
A name that does not split (`mcp__x`) gets no `mcp` key, and `_meta.is_mcp_tool_call` still marks it.

## Diff patch

The diff patch extension lets the adapter send one compact Git patch instead of file text snapshots.
It applies to an ACP `diff` content block.

### Activation

The adapter uses patch mode only when the client declares `diffPatch`.
The agent advertises `diffPatch` to an AIR client.
Without the client declaration, the adapter sends the standard `oldText` and `newText` values.

### Diff content

Patch mode puts the payload at `_meta.jetbrains.air.diffPatch`:

```json
{
  "type": "diff",
  "path": "/workspace/src/App.ts",
  "oldText": null,
  "newText": "",
  "_meta": {
    "jetbrains": {
      "air": {
        "version": 1,
        "diffPatch": {
          "version": 1,
          "format": "git_patch",
          "text": "diff --git a/workspace/src/App.ts b/workspace/src/App.ts\n--- a/workspace/src/App.ts\n+++ b/workspace/src/App.ts\n@@ -1 +1 @@\n-old\n+new\n"
        }
      }
    }
  }
}
```

| Field     | Type    | Meaning                                          |
| --------- | ------- | ------------------------------------------------ |
| `version` | integer | Must equal `1`.                                  |
| `format`  | string  | Must equal `git_patch`.                          |
| `text`    | string  | One unified Git patch for the file of the block. |

The patch rules:

- The patch contains file headers and at least one `@@` hunk. The headers follow `git diff`.
- The path loses its leading slash and gets the `a/` and `b/` prefixes.
- A Windows path uses forward slashes.
- The adapter quotes a path as Git does with the default `core.quotePath`.
  A double quote, a backslash, a control byte, or a non-ASCII byte makes Git quote the path.
- A `---` or `+++` line ends with a tab when the path contains a space.
- An added file has a `new file mode 100644` line and uses `/dev/null` as the old file header.
- No Claude file tool deletes a file, so the adapter never sends a deleted file.
- A file without a final newline ends with the `\ No newline at end of file` marker.
- A patch never contains a CR byte. A file with a CR gets the standard diff.

In patch mode, `oldText: null` and `newText: ""` are placeholders that satisfy the ACP schema.
They are not file snapshots or changed fragments.
The receiver must use `diffPatch.text` as the change payload.
The receiver derives line counts and changed fragments from the patch.

### Fallback

When the adapter cannot build an exact patch, it sends the standard ACP diff.
That diff contains meaningful `oldText` and `newText` values and has no `diffPatch`.

A block that carries `diffPatch` has no usable text fields.
A receiver that rejects the patch must show the change as unavailable.
It must not render the placeholders as an empty file.
Unknown fields do not make a valid payload invalid.

### Claude behavior

Before an `Edit` or `Write` approval, the adapter reads the target file and applies the tool input in memory.
The preview uses the tool input as it is.
Claude can remove the trailing whitespace of a line before it writes, so the preview can differ in that whitespace.
The PostToolUse hook then sends the patch of the written file.
An `Edit` with an empty `new_string` also removes the line break after `old_string`, and the preview does the same.
This applies when `old_string` does not end with a line break and the file holds `old_string` and a line break.

This keeps a 12,000-line file out of the approval payload when the change is small.
The adapter sends no preview patch in these cases, and the tool call keeps its standard diff:

- The file is larger than 1 MiB, is binary, is not valid UTF-8, or contains a CR.
- The new text is larger than 1 MiB, or contains a NUL or a CR.
- The `Edit` file is missing for a non-empty `old_string`.
- The `old_string` does not match exactly once, and `replace_all` is not set.
- The change leaves the file unchanged.

An `Edit` input holds a snippet, not the file.
The tool call therefore shows the standard diff of the snippet until a preview or the final patch replaces it.
A live `Write` tool call shows the path and no diff, because its input does not tell whether the file exists.
The adapter reads the file only for the approval preview, so a session without approvals reads no file before the Write.
The approval shows the patch, the standard diff of a text that cannot have an exact patch,
or a notice that the Write overwrites a file that the adapter cannot show.
The PostToolUse hook then sends the patch of the written file.
The `Write` tool call keeps the file text out of `rawInput`, because a patch holds it.
A `Write` of a loaded session history shows the standard diff without old text, because it has no preview and no hook.
The adapter does not read the file on disk for it: the disk shows a later state than the history.
When the adapter cannot read the current text, the tool call shows a notice that the `Write` overwrites an existing file.
The notice holds no file text, so `rawInput` keeps `content`.

After the tool runs, the adapter diffs the SDK `originalFile` against the file on disk.
It does not use the SDK `structuredPatch` hunks for a patch.
Claude converts leading tabs and CRLF line endings in those hunks, so they do not match the file.
If the written file is too large, binary, or contains a CR or a byte order mark, the adapter sends the standard diff.
A created file gets a creation patch.

## Plan file

AIR shows a plan in one of two modes:

- Streamed text: the agent sends the plan text, and with `planContentDelta` it appends the text in `_meta.jetbrains.air.contentDelta`.
- Plan file: the agent sends the path of a file that holds the plan. The plan card of AIR opens the file.

This adapter uses the plan file mode by default.
Claude writes the plan to a file under `plansDirectory` with Write and Edit while it drafts the plan.
The default `plansDirectory` is `~/.claude/plans/`.
The file is the single source of the plan, so AIR reads the plan from the file and not from a copy.
Claude does not stream a plan, so the adapter never uses the streamed text mode.

### Activation

The agent advertises `planFile` to an AIR client in the `initialize` response (see [Agent declaration](#agent-declaration)).
AIR reads `rawInput.planFilePath` only from an agent that advertised `planFile`.
The adapter sends the path only when the client declares `planFile` too:

```json
{
  "clientCapabilities": {
    "_meta": {
      "jetbrains": { "air": { "version": 1, "capabilities": ["planFile"] } }
    }
  }
}
```

### Claude source

The model calls ExitPlanMode with no plan.
The CLI adds two keys to the complete input: `plan` holds the text of the plan file, and `planFilePath` holds its absolute path.
The CLI adds them only when the plan file exists.

| Stage                                    | What the adapter gets                                    |
| ---------------------------------------- | -------------------------------------------------------- |
| Streamed tool input                      | The input of the model: no `plan` and no `planFilePath`. |
| Complete assistant message               | `plan` and `planFilePath`.                               |
| `canUseTool`                             | `plan` and `planFilePath`.                               |
| Structured tool result, PostToolUse hook | `plan` and `filePath` in the `tool_response`.            |

The adapter keeps the plan text for its own use.
The clear-context choice continues the turn with the plan text.

### ExitPlanMode reports

For a `planFile` client, each ExitPlanMode report that carries `rawInput` has the path and no plan text:

```json
{ "rawInput": { "planFilePath": "/Users/me/.claude/plans/tidy-plan.md" } }
```

| Report             | Fields                                                                                                    |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| `tool_call`        | `title: "Approve Plan"`, `kind: switch_mode`, no `rawInput` while the input streams, and empty `content`. |
| Refinement         | `rawInput.planFilePath` when the complete message arrives.                                                |
| Permission request | `toolCall.rawInput.planFilePath`, and the `Ready to code?` permission title.                              |
| Result             | `status`, `title: "Exited Plan Mode"`, the rejection reason in `rawOutput`, and `rawInput.planFilePath`.  |

The path is absolute, and it names a regular file.
The field tracker drops a `rawInput` that repeats the value that the client holds.
The result sends the path of the structured result when the input named no file.
While the adapter does not know the path, a report carries no `planFilePath` key.
The adapter never sends a blank path, because AIR reads a present non-file value as a retraction.
Without `rawInputRendering`, a `planFile` client gets no copy of the plan in `content` either.

### Approved plan identity

For an AIR client with plan operations, the approved plan ID is `plan-mode:<tool-call ID>`.
Claude uses the SDK tool-call ID of ExitPlanMode.
Each review keeps its own plan. Repeated updates of that review keep the same plan ID.
AIR joins the plan to its review by ID, even when the text includes user edits.
This link needs no extra metadata.
The live result, history replay, and clear-context approval use the same identity.
The identity does not depend on `planFile`: it also applies when the request carries inline plan text.
Other clients keep the `plan-mode` ID.

### Fallback

The plan text goes out as before in these cases:

- The client does not declare `planFile`.
- The input names no plan file. An older CLI sends the plan only inline.
- The plan file does not exist.

`rawInput` then is the SDK input with `plan`, and the input `planFilePath` when it is present.
AIR then shows the in-memory `plan` text.
A client that is not AIR always gets the whole SDK input, like upstream.

## Session hooks

The adapter accepts session hooks from any client, without a capability.
AIR puts the hooks into `_meta.claudeCode.options.settings.hooks` of `session/new` and `session/load`:

```json
{ "claudeCode": { "options": { "settings": { "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "..." }] }] } } } }
```

- The settings go to the flag settings tier of that session only. Other sessions and the settings files do not change.
- Claude Code runs the hooks of every settings tier, so the user, project and IDE hooks of one event all run. `src/tests/v1/session-hooks.test.ts` checks this with the Claude Code binary.
- `CLAUDE_MODEL_CONFIG` stays in effect (see [Model configuration](model-configuration.md#precedence)).
- A `session/load` with different settings recreates the query, so it applies the new hooks.
- Claude asks for no hook trust step.

## Permission presentation

The adapter uses standard ACP permission requests and responses.
The optional `_meta.jetbrains.air.permission` record adds compact presentation text for an AIR client.
`RequestPermissionRequest.toolCall`, `options`, `RequestPermissionResponse.outcome`, and the `kind` of each option stay authoritative.
The record needs no further capability. A client that is not AIR gets no record.

### Request lifecycle

When the Claude Agent SDK calls `canUseTool`, the adapter:

1. stops at once if the tool-call signal is already aborted;
2. makes sure that the ACP `tool_call` was sent;
3. validates the SDK `suggestions: PermissionUpdate[]` and takes a snapshot of them;
4. builds the presentation and the ordered option list for the tool;
5. sends `session/request_permission` with the cancellation signal of the tool call;
6. checks that the selected option was offered in that exact request;
7. maps the selection to a Claude SDK `PermissionResult`.

The `tool_call` always goes out before the permission request.
If that announcement fails, the adapter removes its duplicate marker, so the streamed tool-use path can send it again.

### Request

```json
{
  "sessionId": "session-1",
  "toolCall": {
    "toolCallId": "toolu_1",
    "title": "npm test",
    "rawInput": { "command": "npm test", "description": "Run the tests" }
  },
  "options": [
    { "optionId": "allow-once", "name": "Yes", "kind": "allow_once" },
    { "optionId": "reject", "name": "No", "kind": "reject_once" }
  ],
  "_meta": {
    "jetbrains": {
      "air": {
        "version": 1,
        "permission": {
          "version": 1,
          "title": "npm test",
          "description": "Reason: Needed to verify the change."
        }
      }
    }
  }
}
```

| Field         | Required | Type             | Meaning                                                                                                                                    |
| ------------- | -------: | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `version`     |      yes | integer `1`      | The schema version of the record.                                                                                                          |
| `title`       |      yes | non-empty string | The approval heading.                                                                                                                      |
| `description` |       no | string           | The SDK `decisionReason` with the prefix `Reason: `. It is a temporary diagnostic.                                                         |
| `defaultToNo` |       no | `true`           | A stray keystroke must not approve the request. The reject options come first. A client that pre-selects an option must focus the decline. |

The permission title is normally the same as `toolCall.title`. One operation has one heading on the tool card and in the approval.
`ExitPlanMode` is the exception. Its permission title is `Ready to code?`.
The adapter does not copy the SDK `description` subtitle into the record.

### Tool call of the request

For AIR, the request `toolCall` carries `toolCallId`, `title`, and `rawInput`.
The client already has the rest of the tool call, because the adapter sends the `tool_call` first.

- `title` is the standard tool call title. A Sandbox Network request uses the host. A Computer Use request uses the display name.
- `rawInput` is the SDK input. An Edit or a Write leaves out the file text, because the diff holds it.
  An ExitPlanMode for a `planFile` client carries the plan file path and not the plan text (see [Plan file](#plan-file)).
- `content` is present only with an exact preview patch for a `diffPatch` client.
- `locations` is present only when a valid `blockedPath` is not a location of the tool call yet.
- `_meta.claudeCode.mcpServer` names the MCP server of an `mcp__*` tool.
  It is the server name as authored in the config. `_meta.jetbrains.air.mcp.server` on the tool call is the normalized name (characters outside `[a-zA-Z0-9_-]` replaced by `_`), so the two can differ.

A client that is not AIR gets the upstream request `toolCall`: `toolCallId`, `name`, `status: pending`, the whole `rawInput`, `title`, `kind`, `content`, and `locations`.
Its `_meta.claudeCode` carries `toolName`, and `parentToolUseId` for a subagent tool call, next to `mcpServer`.
A Sandbox Network or Computer Use request without content shows its input as a JSON code block.

Compact text removes control characters, collapses whitespace where it is safe, and enforces length limits.
The adapter omits an invalid optional text. It does not truncate it into misleading UI.
A shell title (`Bash`, `PowerShell`) keeps the full command, with its whitespace and line breaks, and has no length limit.

### Options

The options are fixed. The client cannot edit them.
When a durable suggestion holds a command prefix, a path, a host, or another rule, the option name contains that value.
An example is `Yes, and don't ask again for npm test commands`.
The selected option applies the exact snapshot of the Claude SDK `PermissionUpdate`.
A selected reject is not the same as `{ "outcome": "cancelled" }`. Cancellation stops the tool use.

| Option id                      | Meaning                                                         |
| ------------------------------ | --------------------------------------------------------------- |
| `allow-once`                   | Allow this call without a change to the permission state.       |
| `allow-with-updates`           | Allow and apply the durable effect that the name shows.         |
| `allow-skill-exact`            | Allow the exact Skill invocation in local settings.             |
| `allow-skill-prefix`           | Allow the parameterized Skill prefix in local settings.         |
| `exit-plan-auto`               | Exit plan mode and set the session mode to `auto`.              |
| `exit-plan-bypass`             | Exit plan mode and set the session mode to `bypassPermissions`. |
| `exit-plan-accept-edits`       | Exit plan mode and set the session mode to `acceptEdits`.       |
| `exit-plan-default`            | Exit plan mode and set the session mode to `default`.           |
| `exit-plan-clear-auto`         | Clear the context, continue the plan, and use `auto`.           |
| `exit-plan-clear-bypass`       | Clear the context, continue the plan, and bypass permissions.   |
| `exit-plan-clear-accept-edits` | Clear the context, continue the plan, and accept edits.         |
| `reject`                       | Deny the call. Feedback to Claude is optional.                  |

The adapter groups the options as `allow_once`, then `allow_always`, then the reject kinds.
Options of the same kind keep their builder order.
The client must return the selected option id unchanged.

### Durable SDK suggestions

Before a suggestion can become a durable choice, the adapter validates the complete array and clones it.
The validation recognizes:

- `addRules`, `replaceRules`, and `removeRules`;
- `setMode` for known Claude permission modes;
- `addDirectories` and `removeDirectories`;
- known destinations and rule behaviors;
- bounded array sizes and bounded non-empty strings.

The adapter omits unknown update types, invalid values, oversized bundles, data that cannot be cloned, and empty arrays.
The snapshot keeps the shown label equal to the effect that the adapter applies after a late response.
The adapter offers a suggestion only when the tool builder can describe the whole effect.
It never labels one part of a mixed bundle and applies the rest silently.
When `matchedAskRule` is present, the adapter offers no persistent choice. A configured `ask` rule must keep asking.

### Choices per tool

| Tool family               | Choices and effects                                                                                                          |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Bash, PowerShell          | One-time allow; an exact representable SDK bundle with its complete effect in the label; reject.                             |
| Read, Glob, Grep          | One-time allow; a matching session-scoped read grant; reject.                                                                |
| Edit, Write, NotebookEdit | One-time allow; a matching session edit grant, including `.claude` handling; reject.                                         |
| WebFetch                  | One-time allow; a generated `domain:<hostname>` local rule; reject.                                                          |
| Skill                     | One-time allow; exact skill and optional `prefix:*` local rules; reject.                                                     |
| EnterPlanMode             | Enter plan mode once, or reject and continue.                                                                                |
| ExitPlanMode              | One keep-context elevated mode, one clear-context mode (with `showClearContextOnPlanAccept` on), manual approval, or reject. |
| SandboxNetworkAccess      | One-time allow; the exact SDK host rule when representable; reject.                                                          |
| Computer Use MCP          | One-time allow; an exact representable SDK allow suggestion; reject.                                                         |
| MCP                       | One-time allow; an exact representable SDK allow suggestion for that tool; reject.                                           |
| WebSearch, Agent, Task    | One-time allow; a generated whole-tool local rule; reject.                                                                   |
| ReviewArtifact, Workflow  | The generic fallback until the SDK exposes the renderer state.                                                               |
| Monitor, unknown tools    | The generic fallback.                                                                                                        |

Generated WebFetch, Skill, and non-MCP fallback effects use `localSettings`.
The adapter offers a filesystem grant only when the SDK bundle is session-scoped and covers the current path.
A shell label can describe command rules, read paths, additional directories, or a representable combination.
`AskUserQuestion` is not a permission dialog. See [Question custom answers](#question-custom-answers).

### Permission modes

The session offers the Claude modes of the current model with the Claude Code labels:
`Manual`, `Accept edits`, `Plan`, `Auto` when available, and `Bypass permissions` when available.
The mode ids are the Claude SDK ids: `default`, `acceptEdits`, `plan`, `auto`, and `bypassPermissions`.
`Manual` keeps the SDK id `default`. `manual` is only a settings alias.
The adapter accepts the internal `dontAsk` mode from settings but does not offer it.

A host removes `Bypass permissions` with `_meta.claudeCode.options.allowDangerouslySkipPermissions: false` on `session/new` and on `session/load`.
A `bypassPermissions` settings default then falls back to `default`.

`ExitPlanMode` offers one elevated keep-context choice by priority: `auto`, then `bypassPermissions`, then `acceptEdits`.
When Claude Code's `showClearContextOnPlanAccept` setting is on, a non-empty plan also gets one clear-context choice with the same priority.
The setting is off by default, as in Claude Code.
The adapter reads it as Claude Code does: managed settings first, then the `settings` option of the session, then the user, project, and local settings files.
After that choice, the adapter stops the old private Claude query and hides that internal rejection.
It starts a new private query under the same ACP session.
It continues the turn with `Implement the following plan:` and the complete plan.
The mode, model, agent, effort, Fast mode, ultracode, and turn usage stay the same.
The SDK cannot apply `allowedPrompts` again, so those hints do not survive the handoff.

The adapter does not allow a callback only because the session mode is `bypassPermissions`.
Claude Code applies bypass before it calls `canUseTool`.
A request that still arrives is bypass-immune, safety-sensitive, interactive, or forced by an explicit ask rule.

### Cancellation and failures

The adapter forwards the SDK `AbortSignal` of the tool call to the client.
It also races the request against the same signal, so a client that ignores cancellation cannot block the tool call.
These cases stop the tool use with `Tool use aborted`:

- the signal was already aborted;
- the signal aborts while the request is open;
- the client returns a cancelled outcome;
- the client rejects after cancellation.

A normal selected reject returns `behavior: "deny"`, `decisionClassification: "user_reject"`, and the default refusal message.

### Client requirements

A client that implements version 1:

- renders the standard tool call content and locations as the action subject;
- treats `title` and `description` of the record as optional hints;
- keeps option ids unchanged;
- ignores unknown `_meta` fields and future feature names;
- settles the request when its cancellation signal fires.

The client must not infer scope, lifetime, or effect from `kind` or the button text.
The adapter owns the Claude `PermissionUpdate` and applies it only after it validates the response.

### Current limits

The SDK does not expose enough renderer state for every Claude Code dialog. Version 1 does not implement:

- Bash output-redirection rewriting;
- classifier-specific prompt state;
- ExitPlanMode Ultraplan actions;
- Computer Use macOS TCC or application allowlist dialogs;
- structured permission lifetime or storage metadata for clients.

When a durable effect cannot be shown honestly, the adapter offers only one-time allow and reject.

## Goal

The goal extension exposes a long-running, session-scoped objective.
It is shaped like a possible future first-class ACP API.
The payload has no provider-specific fields.

The goal extension applies only to an AIR client.

### Capability

The `initialize` response to AIR advertises the goal support:

```json
{ "version": 1, "controlMethod": "_session/goal", "actions": ["set", "clear"] }
```

`actions` is the subset of `set`, `pause`, `resume`, and `clear` that the adapter supports.
A client must not assume support for an action that is not advertised.

### Control request

The client sends `_session/goal` with `sessionId` and `action`.
`set` also requires a non-blank `objective`.
Any other action fails with `invalidParams`.

When a goal turn runs, the adapter injects the matching `/goal` command at steering priority `now`.
The command then cannot wait behind the Stop-hook workflow.
On an idle session, the adapter uses the ordinary prompt lifecycle.
Cancelling a turn does not clear the goal. A client uses the control method to replace or remove it.

### Session state

The adapter publishes the current snapshot in `session_info_update._meta.jetbrains.air.goal`.
Clearing a goal publishes `goal: null`.

```json
{
  "objective": "Ship the change",
  "status": "active",
  "iterations": 3,
  "lastReason": "Tests still need work",
  "createdAt": 1710000000123,
  "controlMethod": "_session/goal"
}
```

The statuses are `active`, `paused`, `blocked`, `limited`, and `complete`.
Timestamps are Unix milliseconds.

### Lifecycle

A goal belongs to the ACP session, not to one `session/prompt` request.
Goal activity and prompt activity are independent:

- `status: active` means that the objective can drive more work. It does not mean that a prompt runs now.
- A prompt completes when its backend turn reaches a quiet boundary, also when the goal stays active.
- A later autonomous cycle can publish more session updates outside that completed prompt.
- While a turn runs, a client uses steering or prompt queueing when advertised.
  While the session is quiet, a client can send an ordinary `session/prompt`.

This separation keeps a goal from holding the prompt slot of the session.
A client can show "working now" apart from "objective still active".

### Claude mapping

The Claude `/goal` command installs a Stop hook for the session.
The runtime sends internal `active_goal` messages when that hook updates or clears its state.
The adapter maps them into the neutral snapshot:
`condition`, `iterations`, `set_at`, and `last_reason` become `objective`, `iterations`, `createdAt`, and `lastReason`.
The adapter does not expose provider bookkeeping such as `tokens_at_start`.

Some Claude runtime versions start the goal without the first `active_goal` message.
The adapter therefore publishes a minimal active snapshot when it submits `/goal <condition>`.
It publishes `goal: null` for `/goal clear`.
While that command is pending, the adapter ignores late updates for the previous goal.
A matching runtime `active_goal` stays authoritative and adds the iteration, reason, and timestamp.
A failed command restores the previous state.

## Predicted follow-up prompt

After a turn, the Claude Code CLI can predict the prompt the user is likely to send next.
The adapter asks for it with the SDK option `promptSuggestions: true` and forwards the one prediction of the turn.
It asks only in a session of AIR or of a client that advertises `session.promptSuggestions`, on v1 and v2: a prediction costs a request per turn, and no other client would get it.

AIR reads the prediction from a `_meta` key outside the AIR namespace, which the adapter used before ACP had an update for it:

```json
{
  "sessionUpdate": "session_info_update",
  "_meta": { "promptSuggestions": { "suggestions": [{ "text": "Run the tests" }] } }
}
```

The key names no vendor.
The adapter sends it only to an AIR client; see the [compatibility rule](#compatibility-rule).

Any client that advertises `session.promptSuggestions` gets the same prediction as ACP's unstable `prompt_suggestions_update`, on v1 and v2:

```json
{
  "sessionUpdate": "prompt_suggestions_update",
  "suggestions": [{ "prompt": [{ "type": "text", "text": "Run the tests" }] }]
}
```

An AIR client that advertises the capability gets both.

AIR shows the first non-blank `suggestions[].text` as gray text in an empty composer.
Tab fills the composer with it and sends nothing.

`suggestions: []` clears the prediction the client holds. The adapter clears it:

- when the next `session/prompt` arrives, because that turn's prediction is spent;
- on a `conversation_reset`, because the prediction was drawn from the transcript the reset dropped.

A prediction the next prompt outran — the user sent it before the adapter read the prediction off the SDK stream — is dropped instead of published.

`prompt_suggestions_update` follows two more rules of ACP, which the `_meta` form does not:

- a prediction that arrives while Claude works, such as on a prompt that was queued before the turn's result, is dropped;
- on v2, the list is withdrawn when foreground work starts without a prompt, such as a cycle that Claude Code starts after a background task ends.

The CLI predicts nothing on the first turn of a session, after an API error, in plan mode, and at the account's usage limit, so many turns end with no prediction.
A client must treat a turn without one as normal.
A caller can turn the whole feature off with `_meta.claudeCode.options.promptSuggestions: false` on `session/new`; a user can turn it off in Claude Code settings or with `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false`.

## Recommended config values

The `recommendedValue` extension lets a client show concrete model and effort choices without an ambiguous `default` row.
Permission modes and the other config options are outside this extension.

### Activation

The adapter enables the extension only when the client declares `recommendedValue`.
Otherwise it keeps the `default` rows, the current values, and the metadata exactly as before.

### Config option metadata

For each selector that the extension changes, the adapter writes the recommendation at `_meta.jetbrains.air.recommendedValue`:

```json
{
  "id": "model",
  "type": "select",
  "currentValue": "sonnet",
  "options": [
    { "value": "opus", "name": "Claude Opus" },
    { "value": "sonnet", "name": "Claude Sonnet" },
    { "value": "haiku", "name": "Claude Haiku" }
  ],
  "_meta": { "jetbrains": { "air": { "version": 1, "recommendedValue": "sonnet" } } }
}
```

`recommendedValue` always names one of the option values of that selector.
It is independent of `currentValue`. An explicit user choice stays current.

### Model

The SDK `default` model entry can carry a `resolvedModel` that names the model that Claude recommends.
The adapter matches that id exactly to a named model. It accepts the `-1m` and `[1m]` suffix spellings as equal.
It then removes the `default` row and sends the named value as `recommendedValue`.
When the session still uses the SDK default, the same value is the `currentValue`.

If the adapter cannot map the recommendation to a named model, it keeps the `default` row and omits `recommendedValue`.
The client then never gets a value that it cannot select.

Short SDK labels that match their model family get the concrete version from the model metadata.
For example, `Sonnet` becomes `Sonnet 5`, and `Claude Haiku` becomes `Claude Haiku 4.5`.
The adapter omits a context suffix such as `(1M context)` from the label, because the description keeps it.
Custom labels stay unchanged.
If two entries would get the same label, the adapter keeps the original labels.
This label change applies to every client.

### Effort

When the current model supports effort, the adapter removes the `default` effort row and recommends `medium`.
An explicit or settings effort stays the `currentValue`.
An absent or `default` current effort shows as `medium`.

The adapter applies the shown effort to the SDK at session creation and at a model switch.
The selection then matches the effort that Claude uses.
An explicit SDK `options.effort` and a picker choice stay pinned across model switches while the new model supports them.
Otherwise each switch reads the settings of the new model again and then falls back to the recommendation.
A switch to a model without effort support clears the override.
A client without the capability still lets the SDK choose the effort.

If the effort sync fails after the model switched, the adapter reports the new model.
It never shows the unapplied effort as current.
It keeps the last applied value when the new model offers it.
Otherwise it omits the effort selector until a later switch succeeds.
If a model offers no `medium` effort, the adapter uses the first effort that the SDK offers.

### SDK upgrade check

The test suite pins the SDK version whose Opus label was verified.
Before an SDK update, run the live contract test in an authenticated environment:

```sh
RUN_INTEGRATION_TESTS=true npx vitest run src/tests/model-presentation.test.ts
```

Review the changes to the Opus entries and labels before you update the version guard.
The live test only initializes the SDK. It sends no model prompt.

## Model reasoning efforts

The `reasoningEfforts` key lets a client show the effort levels of a model before the client selects that model.
The effort option shows only the levels of the current model.

### Activation

The adapter sends the key to every AIR client.
The key has no capability, because it only adds data.
A client that is not AIR gets no `reasoningEfforts`.
The key does not depend on `recommendedValue`.

### Entry metadata

Each entry of the `model` option gets the levels of its model at `_meta.jetbrains.air.reasoningEfforts`:

```json
{
  "value": "claude-opus-5-5",
  "name": "Opus 5.5",
  "_meta": {
    "jetbrains": {
      "air": {
        "version": 1,
        "reasoningEfforts": {
          "values": ["low", "medium", "high", "xhigh", "max"],
          "recommended": "medium"
        }
      }
    }
  }
}
```

`values` are the `supportedEffortLevels` of the SDK `ModelInfo` of the entry, in the SDK order.
The effort option lists the same levels in the same order.
`values` never contain the `default` row of the effort option.

`recommended` is `medium` when the model offers it, else the first level.
The SDK names no recommended effort, so the adapter uses the rule of the effort option.
For the current model, `recommended` is the `recommendedValue` of the effort option.

The adapter finds the `ModelInfo` of an entry by its value.
The `default` entry gets the levels of the listed model that its `resolvedModel` names.
When no listed model has that `resolvedModel`, the `default` entry gets no `reasoningEfforts`.
A running model that the picker does not list gets its own entry, with the same lookup.
A model without effort support, or with no levels, gets no `reasoningEfforts`.

The entries carry the metadata in each answer that carries config options, on ACP v1 and v2.
These are `session/new`, `session/load` on v1, `session/resume`, `session/fork`, `session/set_config_option`, and `config_option_update`.
The `model` option of a subagent's session has no `reasoningEfforts`.

## Model list

AIR keeps a model list for each API key source, and lets the agent offer every model of it, also the models that Claude Code does not know.
The `providers/set` request carries no models. The models come from the listing that the adapter already reads for a gateway (see `docs/model-configuration.md`):

1. AIR sends `providers/set` with the proxy URL and headers, plus the [revision](#revision) of the model list.
2. The adapter sends `GET {baseUrl}/v1/models` to AIR's LLM proxy.
   The proxy renders the model list into this listing: it adds `x_air` fields and the `X-Air-Model-List-Revision` header (see [Listing entries](#listing-entries)).
   "The listing" below means this response.
3. The adapter matches each entry to a Claude Code model (see [Targets](#targets)).
4. The [body flags](#body-flags) select the entries and give their order, and each entry becomes a model row (see [Rows](#rows)).
5. The sessions offer these rows in their `model` config option (`models` on ACP v1).
   That option is "the picker" below.
   It is in the responses of `session/new`, `session/load`, `session/resume` and `session/fork`, and in `config_option_update`.

The agent lists `modelList` in its `initialize` response to an AIR client, on ACP v1 and v2.
The client does not declare it.
The capability only tells AIR to send the revision.
The adapter applies a listing with `x_air` for every client, also one that is not AIR and sends no revision.

### Revision

AIR sends the revision of the model list in `providers/set`:

```json
{ "_meta": { "jetbrains": { "air": { "modelList": { "revision": 4 } } } } }
```

The revision only starts a new listing.
A malformed `modelList` does not reject the request.
A `providers/set` of the same route with another revision lists the gateway again.
With the same revision, the adapter uses the listing that it has.
Without a revision, a list edit in AIR with the same route does not make the adapter list again.

The listing has the header `X-Air-Model-List-Revision`.
When the header is lower than the revision, the adapter lists once more after 500 ms and uses that result.

### Sessions after a new model list

Claude Code reads the env of the route once, when its process starts, but it takes the picker through `applyFlagSettings`.
So a running session can take a new model list in its query when the env of the route stays the same: the protocol, the base URL, the headers, and what the listing adds to the env, such as the Bedrock region prefix.
The adapter refreshes the sessions in place when a `providers/set` keeps that env and gives another revision, or another model list.
After a failed probe of Claude Code, the same `providers/set` probes again.
When that probe succeeds, the sessions take the probed list in place.
When it fails again, they restart.
A refresh in place goes as follows:

- Each running session gets the picker of the new model list through `applyFlagSettings`.
- The session then sends a `config_option_update` with the new model rows.
- A session keeps its model when the new list has it.
  Otherwise, the session switches to the first row that the [body flags](#body-flags) give.
- The change does not land in a turn.
  On ACP v1, it waits for the active turns, as a restart for another route does.
  A session in a cycle that Claude Code started on its own takes the model list when the cycle ends: `providers/set` does not wait for it, and only the prompts of that session wait.
  On ACP v2, a prompt that comes during the refresh waits for it.

These sessions restart under the new route instead:

- On ACP v2, a session in a turn: it restarts with the new model list at its turn boundary, and `providers/set` does not wait for it.
- On ACP v2, a session whose restart or model list refresh still runs: it restarts after that one.
- On ACP v2, a session whose setup (`session/new`, `session/resume`, `session/fork`) has not answered yet: it restarts once its setup response went out.
- A session whose refresh fails, and the adapter logs a warning.
  Claude Code can refuse the new settings or the model switch.
  The new route can also have no compatible model: that session then fails to start again, as below.

Any other `providers/set`, a `providers/disable`, and a logout restart the sessions.
The same `providers/set` again, with the same revision and a model list that did not change, also restarts them.
A restart resumes each session under the same id.
The session keeps the model that the client chose when the new route offers it, and falls back as a new session starts otherwise.
A session without a prompt yet has no stored conversation, so it starts afresh under the same id.
A session that cannot start again under the new route fails as described in `docs/model-configuration.md`.

### Listing entries

The body of the listing adds `x_air`, and each entry keeps the fields of the upstream record and adds `x_air`:

```json
{
  "data": [
    {
      "id": "anthropic/claude-opus-5.5",
      "type": "model",
      "display_name": "Opus 5.5",
      "x_air": { "v": 1, "key": "opus", "behavesAs": "claude-opus-5-5" }
    },
    {
      "id": "openai/gpt-6",
      "type": "model",
      "display_name": "GPT-6",
      "x_air": { "v": 1, "key": "gpt-6" }
    }
  ],
  "has_more": false,
  "first_id": "anthropic/claude-opus-5.5",
  "last_id": "openai/gpt-6",
  "x_air": { "v": 1, "onlyCompatible": true, "keepOrder": false }
}
```

The `x_air` of the body is valid when `v` is `1`.
The `x_air` of an entry is valid when `v` is `1` and `key` is a non-empty string.
`behavesAs` is optional. It is the "Behaves as" value of the user, and Claude Code may not know it.
A value that is not a non-empty string counts as absent.
The adapter ignores `rank`, and keeps the array order.
The body has two flags, `onlyCompatible` and `keepOrder` (see [Body flags](#body-flags)).

The adapter ignores the other fields of `x_air`.
The adapter leaves out an entry without a valid `x_air`.
The model list applies when the body has a valid `x_air`, also when no entry has one.
Else the listing gives the models of a gateway without a model list (see `docs/model-configuration.md`).
So a listing without `x_air`, or with another version such as `2`, has no model list, whatever the revision.
A model list without a valid entry offers no model (see [Rows](#rows)).
Of the upstream fields of an entry, the adapter reads only `id` and `display_name`.
The adapter reads a model list only from an `anthropic` listing.

Each `key` and each `id` occurs once.
When a `key` or an `id` occurs again, the adapter keeps the first entry and logs a warning.

### Targets

After the listing, the adapter probes Claude Code with the listed `id` and the `behavesAs` of each entry.
The probe is the probe of `_providers/models` (see [Known models](#known-models)).
The own match of an entry is the `knownId` of its listed `id`.
An entry whose listed `id` Claude Code does not know has no own match.
A `behavesAs` that Claude Code knows becomes the `knownId` of its candidate.
So `opus` and `anthropic/claude-opus-5.5` both become `claude-opus-5-5`, in the picker row and in the target.
When Claude Code does not know a `behavesAs`, the adapter logs a warning and drops the value.
When the probe fails, the adapter logs an error, no entry has an own match, and each `behavesAs` stays as listed.
The next `providers/set` probes again, also with the same revision.

The target of an entry is the first Claude Code row of these ids:

1. The `behavesAs` of the entry.
2. The own match of the entry.

The row of an id is the first row other than `default` whose `resolvedModel` is the id, else whose value is the id, else the probe row of the id.
When no row has the `behavesAs`, the adapter logs a warning and uses the own match.
An entry without a row for either id has no target.

### Body flags

The adapter reads a flag as `true` only when its value is `true`.
A missing flag, `null`, or another value is `false`.

The flags select the entries of the session and give their order:

|                    | `onlyCompatible: true`                                             | `onlyCompatible: false`         |
| ------------------ | ------------------------------------------------------------------ | ------------------------------- |
| `keepOrder: false` | Only the entries with a target, in the picker order of Claude Code | Every entry, in the array order |
| `keepOrder: true`  | Only the entries with a target, in the array order                 | Every entry, in the array order |

The picker order of Claude Code is the order of the targets in the rows of Claude Code.
It is also the order of `knownModels`.
A target with only a probe row comes after the rows of Claude Code.
The sort is stable, so the entries of one target keep the array order.

### Rows

`src/model-list.ts` makes the model rows of a session from the model list:

1. The [body flags](#body-flags) select the entries and give the order of the rows.
2. A new session starts on the first row.
   When no row is left, the session has no compatible model, as for a gateway without a model list.
   A model list without entries is different: whatever its flags, the session offers no model option and stays on the model that Claude Code runs, so the gateway refuses its requests.
3. The value of a row is the listed `id`.
   The session gives the value to Claude Code, so each row sends the listed `id` upstream.
4. The name of a row is `display_name`, else the `id`.
5. A row takes the settings of its target, such as its effort levels, and its description when the target is the listed `id`.
6. An entry without a target gets the settings of an unknown model: no capabilities and an empty description.

The session offers no other row.
The `default` row, the alias rows such as `opus`, and the `[1m]` rows of Claude Code do not stay, because their value would send the model id of Claude Code.

The session settings get a `modelPicker` with one row for each entry, in the listed order.
A picker row has `display_name` as `label`.
Its `behavesAs` is the `behavesAs` of the entry, else the own match, so Claude Code handles the listed `id` as that model.
An own match that is the listed `id` gives no `behavesAs`.
The settings have no `availableModels` and no `replaceBuiltInOptions`.
So Claude Code keeps its own rows, and the adapter finds the target of an entry in them.
Claude Code refuses a model outside an `availableModels` allowlist.
So when the user or the project has an allowlist, the listed ids join it.
The adapter merges these keys with the configured settings: the rows of the model list come first.

## Known models

`_providers/models` tells AIR which models Claude Code knows, and which of AIR's own model IDs are the same model.
The adapter has no list of its own: each answer comes from Claude Code.
The agent lists `knownModels` in its `initialize` response to an AIR client, on ACP v1 and v2.
The client does not declare it.

### Request

`params` is an object with an optional `candidateModels`, an array of strings, for example
`{ "candidateModels": ["anthropic/claude-opus-5.5", "anthropic/claude-opus-4.8", "gpt-6"] }`.
Any other shape gives `invalid_params`. Other fields are ignored.
The request needs no session and no sign-in, and changes no provider or session.

### Answer

```json
{
  "knownModels": [
    { "id": "claude-opus-5-5", "name": "Opus 5.5" },
    { "id": "claude-sonnet-5-5", "name": "Sonnet 5.5" },
    { "id": "anthropic/claude-opus-4.8", "name": "Opus 4.8" }
  ],
  "knownCandidates": [
    { "id": "anthropic/claude-opus-5.5", "knownId": "claude-opus-5-5" },
    { "id": "anthropic/claude-opus-4.8", "knownId": "anthropic/claude-opus-4.8" }
  ]
}
```

- `knownModels` lists each model once: first the models Claude Code offers by default, under its own IDs,
  then each other model that a candidate names, under the first candidate that names it.
  It is not Claude Code's whole catalog: a model that no candidate names is missing.
- `name` is Claude Code's name of the model. A model that Claude Code offers by default takes the versioned name
  that the session `model` option gives its rows, such as "Opus 5.5" for `opus`.
- `knownCandidates` lists each known candidate once, in the request order. `knownId` is always an `id` of `knownModels`.
- Two IDs are the same model when Claude Code gives them the same name. `anthropic/claude-opus-5.5`,
  `us.anthropic.claude-opus-5-5-v1:0` and `claude-opus-5-5` are all "Opus 5.5", so all three have the `knownId` `claude-opus-5-5`.
  An alias that Claude Code offers to the account, such as `opus`, has the `knownId` of the model it runs.
- A candidate is missing from `knownCandidates` when Claude Code does not know it (`gpt-6`, `claude-opus-99`),
  has retired it (`claude-3-5-haiku`), or does not take it as a model name (`default`, `sonnet[1m]`).
- Claude Code never rewrites an ID. So the `id` of a model that Claude Code does not offer by default depends
  on the order of the candidates: send them in a stable order to get stable IDs.

### What the answer depends on

The answer is that of Claude Code started with no settings files, under the agent's environment and signed-in account.
The provider set through `providers/set` and the user's settings, including `availableModels`, do not change it:
under OpenRouter, `knownModels` still lists `claude-opus-5-5`.

The first request starts Claude Code at most twice. A later one starts it only for candidates that no earlier request sent,
and a candidate that names a model Claude Code offers by default, such as `opus`, needs no start.
Each start waits up to 30 s. A login, a logout, or a change of identity in `auth/status` clears what the adapter
has learned, so the answer can change after it. A failed start of Claude Code keeps nothing, so the next request starts it again.

### Errors

A Claude Code that does not start gives the same error as a session start: its own message with `startupFailureReason`
in the error data, or, for a `CLAUDE_CODE_EXECUTABLE` older than 2.1.328, `internal_error` with the version to
update to and the failure text in `data.details`. Any other failure gives `internal_error`.

## Async tasks

Claude can run work in the background, for example a backgrounded Bash command or a workflow.
The adapter publishes that work as async tasks when the client declares `asyncTasks`.
Without the capability, the adapter sends no async task update.
A subagent task (`local_agent`) is not an async task. Native subagent sessions report it.
A task that a `Monitor` tool call started is not an async task either.
Monitor streams its output to the model only, so the client gets nothing for it.
The SDK reports such a task as `local_bash`, so the adapter finds it by the tool of its tool call.
The `Monitor` tool call stays in the transcript.
The adapter also ignores a `local_monitor` task.
A task that a subagent tool call started goes to the subagent session.
Its spawn, progress and state updates go there also after the subagent finished.

### Updates

- `async_task_spawned` has `asyncTaskId`, `name`, `taskType`, `description`, `showInTranscript`, `canStop: true`, and optional `outputFilePath` and `toolCallId`.
  `taskType` is `shell`, `workflow`, `monitor`, `task`, or the SDK value.
  `showInTranscript` is `false` when the SDK asks to skip the transcript.
- `async_task_progress` carries only the changed fields: `description`, `summary`, `lastToolName`, `usage`, `outputFilePath`, and `toolCallId`.
- `async_task_state_update` carries `state` (`running`, `paused`, `completed`, `failed`, or `stopped`) and an optional `summary`.
- The Bash `tool_call_update` of a backgrounded command carries `_meta.jetbrains.air.asyncTasks.backgrounded: true`.
  The card then shows backgrounded work instead of finished work.
  Only structured data sets the marker: the `backgroundTaskId` of the tool result, a known background task of the tool call, or a `run_in_background` input.

### Task id and output path

An async task comes only from structured data.
The sources are `tool_use_result.backgroundTaskId` and the SDK `task_started`, `task_updated`, and `task_notification`.
The text of a tool result never creates a task, because a foreground command can print any text.
The output path comes from `output_file` of the SDK events when they have it.
Otherwise the adapter reads the text of the tool result of the task's own tool call.
It takes only an absolute path that ends with `tasks/<task id>.output`, followed by a period, whitespace or the end of the text.
The path starts after the nearest `": "` before that end on the same line, so it can hold spaces.
A path never holds the end of another path.
A POSIX, a Windows drive, and a UNC path count. A path across a line does not.
The tool result can come before or after the SDK names the task.
A subagent tool result has no `tool_use_result`, so this text is the only path source there.

### Tool call of a task

The adapter sends `async_task_spawned` only after it knows the tool call that started the task.
The SDK gives that id as `tool_use_id` of `task_started`, `task_progress`, or `task_notification`.
The structured Bash result of a backgrounded command also gives it.
Until the id arrives, the adapter holds the task. It sends no update of a held task.
The progress and state updates of a held task follow its spawn, in their order.
A held task gets its spawn without `toolCallId` when it ends first, or when the prompt result ends the turn.
An id that arrives after such a spawn goes out as `toolCallId` in `async_task_progress`.
The adapter never guesses the tool call from the command text.

### Liveness

The SDK background task list is authoritative for liveness.
When an announced task leaves that list, the adapter reports `stopped`.
A later terminal event can correct that state to `completed` or `failed`.
At shutdown, the adapter finishes each open task as `failed` or `stopped`.

### Autonomous turn

Claude Code can start a turn of its own after the prompt ended, for example to answer the notification of a finished background task.
ACP v1 has no session state, so the adapter publishes such a turn as an async task.
The task has the id `autonomous-turn-<uuid>`, the name `Claude is working`, `taskType: "turn"`, and `showInTranscript: false`.
Its description is the summary of the last task notification, when there is one.
The task starts at the SDK `running` state while no prompt is active or queued.
When the state stays `running`, as it does while background agents run, it starts at the first root output with no prompt open.
It ends `completed` at the result of the turn or at the SDK `idle` state, and `failed` at an error result.
A coalesced placeholder result (`num_turns: 0`) does not end it.
A prompt that the turn takes in ends the task, because that prompt owns the turn now.
A stop request interrupts the turn instead of stopping an SDK task.
A prompt that waits for its turn survives the stop and runs next.
It returns `{ "stopped": false }` only while a prompt waits and either Claude Code already took it into the turn or the CLI sends no message lifecycle frames.

### Stop request

The client sends `_session/async_task/stop`:

```json
{ "sessionId": "session-1", "asyncTaskId": "task-1" }
```

The adapter calls the SDK `stopTask`, publishes `stopped`, and returns `{ "stopped": true }`.
It also adds one `Task stopped by user: <name>.` line to the transcript.
It returns `{ "stopped": false }` for an unknown, finished, or already stopping task.

## Agent file-change report

Standard ACP describes a change from one tool call. It has no complete file list for one prompt turn.
The version 1 `agentFileChangeReport` extension adds that list.

### Request

The client declares `agentFileChangeReport` and adds this object to `session/prompt`:

```json
{
  "_meta": {
    "jetbrains": {
      "air": {
        "agentFileChangeReportRequest": { "version": 1, "requestId": "a-unique-request-id" }
      }
    }
  }
}
```

The request object must have exactly the keys `version` and `requestId`, and `version` must be `1`.
The request id has 1 to 128 characters: ASCII letters, digits, `.`, `_`, `:`, and `-`.
The adapter ignores a malformed request and a repeated request id.

### Report

The adapter sends one `session_info_update` before the `PromptResponse`.
On ACP v2 it comes before the idle `state_update` of the turn that serves the prompt (see [ACP v2](#acp-v2)):

```json
{
  "sessionUpdate": "session_info_update",
  "_meta": {
    "jetbrains": {
      "air": {
        "version": 1,
        "agentFileChangeReport": {
          "version": 1,
          "requestId": "a-unique-request-id",
          "status": "reported",
          "paths": ["/workspace/src/App.ts"],
          "declaredComplete": false,
          "truncated": false
        }
      }
    }
  }
}
```

- Each path is an absolute canonical path in the working directory or in an additional workspace directory.
- The adapter drops paths outside these roots, the roots themselves, and paths with control characters. It then sets `truncated: true`.
- The report has no file content, diff, line count, or path order guarantee.
- The adapter sends at most 1,024 paths. Each path has at most 4,096 characters.
- The serialized report has at most 256 KiB.

### Claude source

With the capability, the adapter enables SDK file checkpointing for the session.
At the end of the turn, it asks the SDK for a dry-run rewind of the turn checkpoint.
The files that the rewind would restore are the report.
Checkpoints cover the Claude file tools. They do not cover Bash and most subagents.
The adapter therefore always sends `declaredComplete: false`.

### Unavailable report

The adapter sends `status: "unavailable"` with a `reason`:

| Reason          | Cause                                                     |
| --------------- | --------------------------------------------------------- |
| `cancelled`     | The prompt was cancelled.                                 |
| `timeout`       | The checkpoint preview did not answer within 2 seconds.   |
| `invalidOutput` | The checkpoint preview cannot rewind or has no file list. |
| `providerError` | The turn failed, or the checkpoint preview failed.        |

A report failure does not change the prompt outcome.
The client must match the request id.
It must ignore a duplicate, stale, malformed, or unavailable report.
Rollback is outside this extension.

## Session failure

The `sessionFailure` extension sends warnings and errors as durable transcript entries.
The client shows them in order beside user, agent, and tool messages.
They are not assistant text and not temporary banners.

### Activation

The extension is active when the client declares `sessionFailure`.
Without it, the existing JSON-RPC errors and transcript text stay unchanged.

### Record

```json
{
  "_meta": {
    "jetbrains": {
      "air": {
        "version": 1,
        "sessionFailure": {
          "id": "prompt-uuid:error",
          "revision": 1,
          "category": "limit",
          "severity": "error",
          "title": "You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit",
          "actions": []
        }
      }
    }
  }
}
```

| Field      | Required | Type                 | Meaning                                            |
| ---------- | -------: | -------------------- | -------------------------------------------------- |
| `id`       |      yes | non-empty string     | Stable identity of one incident.                   |
| `revision` |      yes | positive integer     | Increasing version of that incident.               |
| `category` |      yes | category             | Broad visual group.                                |
| `severity` |      yes | `warning` or `error` | Inline warning or error presentation.              |
| `title`    |      yes | string               | The complete user-facing text.                     |
| `details`  |       no | string               | Long text that does not fit in `title`.            |
| `reason`   |       no | string               | A machine-readable refinement of the failure kind. |
| `actions`  |      yes | ordered string array | Recovery actions that the adapter recommends.      |

The record has no `phase`, `source`, `safeMessage`, `retryable`, `retryAfterMs`, `turnId`, retry counter, or provider code.
Retry progress goes in `title` when Claude supplies it.
The transcript order and the time come from the ACP event that carries the record.

### Identity and revisions

`id` identifies one occurrence, not an error type.

- The first record of an incident creates one transcript entry at the current stream position.
- The same `id` with a higher `revision` updates that entry in place without moving it.
- The client ignores the same or a lower revision.
- A later, independent occurrence gets a new `id`, also when its category and text are equal.
- Consecutive updates of the same notice can reuse one id with a higher revision.
- The client never deduplicates different ids by title or category.

A live turn failure uses `<turnId>:error`.
A session-scoped incident uses `<sessionId>:session-error:<epoch>:<n>`.
A notice uses `<sessionId>:notice:<epoch>:<n>`. An equal consecutive notice reuses its id.
A replayed usage-limit failure uses the stored user-message UUID as the turn id, so it keeps its live id.
Malformed history without a user message before it uses `<sessionId>:history-error:<messageUuid>`.

A resolved record stays in the transcript history.
Recovery removes only the internal active state of the adapter.
It does not publish a clear record, and it does not delete or rewrite the entry.

### Delivery

- A turn-terminal failure goes on the `PromptResponse._meta` with `stopReason: end_turn`.
- A session-scoped, replayed, warning, or background incident goes in a `session_info_update`.
- A warning does not end a turn.
- An error record does not create ACP lifecycle state. The prompt response or the transport stays authoritative.

### Categories and actions

| Claude condition                                                    | Category     | Severity | Actions                |
| ------------------------------------------------------------------- | ------------ | -------- | ---------------------- |
| `verification_required`, `cloud_credential_error`                   | `service`    | error    | `retry`                |
| `billing_error`, `account_on_hold`, a usage or spend limit          | `limit`      | error    | none                   |
| `rate_limit`                                                        | `limit`      | error    | `retry`                |
| `max_output_tokens`, a turn limit                                   | `limit`      | error    | `new_session`          |
| a configured session budget                                         | `limit`      | error    | `new_session`          |
| `invalid_request`, `model_not_found`                                | `request`    | error    | none                   |
| `overloaded`                                                        | `service`    | error    | `retry`                |
| `server_error`, an unknown provider error                           | `service`    | error    | `retry`                |
| an adapter internal error                                           | `service`    | error    | `retry`, `new_session` |
| transport loss, worker shutdown                                     | `connection` | error    | `new_session`          |
| an API retry (`api_retry`), `connection` when no HTTP response came | as above     | warning  | none                   |
| a model fallback notice                                             | `unknown`    | warning  | none                   |

`authentication_failed`, `oauth_org_not_allowed`, and the synthetic login message get no session failure. The prompt ends with the ACP `authRequired` error.

An unknown SDK error kind becomes `service`. It never becomes a success.
The category drives only the icon and a generic accessibility label.
It does not decide the text or the client behavior.

`warning` means that the operation can still succeed. It does not end the turn.
An SDK `api_retry` reuses the id of the active turn failure. Its title is `Retrying Claude, attempt <n> of <max>.` or `Reconnecting to Claude, attempt <n> of <max>.`
The adapter skips an `api_retry` for a sign-in failure, because the sign-in error follows.
A later terminal failure updates that record with a higher revision.
`error` means that the operation cannot continue without a user action or another request.

The actions of version 1 are `retry`, `login`, and `new_session`.
The adapter orders the actions.
The client filters the actions that it cannot run safely and ignores unknown or duplicate values.
The client must not infer actions from the category.

The model fallback notice also has a standard ACP form.
The client can declare `clientCapabilities.session.notices` from the ACP Session Notices RFD.
Then the adapter sends the notice as an ACP `notice` update and sends no AIR advisory record.
This rule applies also when the client declares `sessionFailure`.

### Title and details

`title` is the complete normal text: what happened, the retry progress when present, and a short next step.
The adapter copies the title from the user-facing text that Claude already sent:

- the top-level assistant error text, including the synthetic usage-limit message;
- otherwise the terminal SDK result or error text;
- the exact model-fallback notice for a warning.

The adapter writes its own text only when Claude sent none, for example when the query iterator throws.
Raw exceptions, stack traces, transport URLs, tokens, headers, environment values, and private paths are never a title.
`details` is only for a required explanation that is too large for `title`.
It is not a place for status text, retry counters, provider payloads, or diagnostics.

### Recovery

Recovery is internal adapter state and is not sent:

- a restored quota failure stays active until a real model answer;
- transport loss and worker shutdown stay active until the runtime is replaced;
- another turn failure stops being active at a later confirmed attempt;
- a generic success does not clear a notice.

Recovery never removes the transcript record.
A new incident does not prove that an older incident recovered.

### History replay

`session/load` scans the top-level assistant history for the SDK synthetic usage-limit messages.
It matches only `<synthetic>` messages that start with the stable SDK prefixes. It does not match model prose.
Each match is replayed as a typed record at its original position.
The latest match stays active until a later real model answer proves recovery.
For a client with the capability, replay suppresses the duplicate assistant text and uses the stored Claude text as `title`.
A client without the capability gets the original transcript and no typed record.

## Native subagent sessions

The adapter implements ACP's [subagents](https://agentclientprotocol.com/protocol/v1/subagents).
This section covers only the AIR bridge.

- The canonical client field is `clientCapabilities.subagents: {}`.
- Released ACP SDKs can strip that draft field.
  AIR can instead declare `nativeSubagentSessions` in `_meta.jetbrains.air.capabilities`.
- Either signal enables native subagent sessions, and AIR gets this earlier draft of the RFD whichever it declares.
- The agent advertises `nativeSubagentSessions` and `agentCapabilities.sessionCapabilities.subagents` to AIR.
- A client that is not AIR and declares `clientCapabilities.subagents` gets the revised RFD instead (`subagent_update`, `session_message`), see the README.
- With native sessions, the adapter sends `subagent_spawned` and `subagent_state_update`.
  The child output goes to the child session. The Agent or Task tool call is not the subagent card.
- A child that ends its turn while a background task that it launched still runs, such as its background Bash, gets no `subagent_state_update` for that end.
  Claude Code runs the child again when that task ends, and the run goes to the same child session, not to a new generation.
  The child gets its `subagent_state_update` when it completes with no live background task of its own, fails or is stopped, or when the parent turn is cancelled or the stream ends.
- `subagent_spawned` can carry an optional `prompt`: the exact prompt of the child session.
  The source is the `task_started` prompt, else the Agent or Task input `prompt`.
  A resumed generation gets the SendMessage `message` text.
  The field is absent when the adapter has no prompt. The adapter does not truncate it.
- A forked skill (`context: fork`, such as `/code-review`) is a child session too, without an Agent or Task call.
  The parent of one that Claude runs with the Skill tool is the session that made the Skill call, which stays a tool call.
  The parent of one that the user types is the root session.
  Claude Code sends the output of a typed one only when the command ends: its `subagent_state_update` follows that output.
- Without either signal, Agent and Task stay ordinary tool calls. AIR gets `_meta.jetbrains.air.subagent: true` on them.
  Child interactions stay on the root session.
- A client that uses the older `_meta["subagent-transcript"]` capability or the `forwardSubagentText` session option keeps the flat child transcript.

## Session index

The session index makes `session/list` a bounded, ordered page with row metadata, and adds rename, archive and a list subscription.

### Activation

AIR declares `sessionIndex` in `_meta.jetbrains.air.capabilities`.
The agent advertises `sessionIndex` only to a client that declared it, on ACP v1 and v2.
Exactly when it advertises `sessionIndex`, the agent also advertises `sessionBatchGet` (it supports `_session/batch_get`), `sessionArchive` (it supports `_session/archive` and `_session/unarchive`), `sessionRename` (it supports `_session/rename`), `sessionListSubscribe` (it supports `_session/list/subscribe` and `_session/list/unsubscribe`) and `sessionWorktrees` (rows carry `agentWorktree`, see [List response](#list-response)).
The client does not declare these capabilities; declaring them without `sessionIndex` enables nothing.
Everything in this section applies only to such a client, except where [Delete and close](#delete-and-close) says otherwise.
A client without the capability gets the `session/list` of before: the SDK `listSessions` call, pages of 1000 by file mtime, `offset:N` cursors, and no row `_meta`.
It gets no new notification, and the adapter starts no watcher for it.
The new methods answer it with `-32601`.

### List request

```json
{
  "cwd": "/Users/me/repo",
  "cursor": null,
  "_meta": {
    "jetbrains": {
      "air": {
        "version": 1,
        "list": { "limit": 50, "includeWorktrees": false, "archived": "unarchived" }
      }
    }
  }
}
```

- `limit` is an integer of at least 1; omitted or `null` is 50. The adapter clamps it to 200 and never returns more. Another value (a string, a fraction, 0 or less) is `-32602`.
- `includeWorktrees` is a boolean, `false` when omitted or `null`. Another value is `-32602`.
  Without it, the page holds the sessions that the SDK `listSessions` lists for `cwd`: the transcripts of its project directory (`cwd` with symlinks resolved, encoded as the CLI names the directory).
  As in the SDK, a transcript there whose cwd (its last `relocated` cwd, else its first `cwd`) is another path that encodes to the same name (`/ws/app.v2` and `/ws/app-v2`, `/a/b` and `/a-b`) is left out only while that path still exists and resolves to another path; once it is gone, the session is listed under `cwd`.
  With `true`, the page also holds the sessions of the same subdirectory of `cwd` in every other existing worktree of its repository, as the Codex TUI expands a cwd: for `/repo/packages/a`, `/wt1/packages/a` if that directory exists. For a cwd at a worktree root, that is the worktree roots.
- `archived` and `includeWorktrees` treat `null` as omitted.
- `archived` is one of three strings: `"unarchived"` lists the unarchived sessions only, `"archived"` the archived sessions only, and `"all"` both together, in one order.
  Omitted or `null` is `"unarchived"`. Any other value, including a boolean, is `-32602`.
  The filter applies before pagination.
- Without `cwd` the page holds the sessions of all projects.

### List response

- Rows are ordered by the last user activity descending, then by session id: `lastPromptAt`, else `updatedAt` for a row without it.
  A session the agent kept working on after the last prompt does not move up, as in Codex Desktop and the AIR session tree.
  With `archived: "all"`, archived and unarchived rows merge on the same key.
- Every row has `updatedAt`: the time of the last message of any kind, capped at the transcript mtime.
  A rename, an archive, or another metadata record moves neither `updatedAt` nor the order.
- The cursor is opaque. It holds the position (the order key and session id of the last row) and the `cwd`, `includeWorktrees` and `archived` it was issued for; another value of any of them rejects it with `-32602`. `limit` may change from page to page.
- A deleted session is never listed, whatever `archived` says.
- A page with `nextCursor` is never empty, and a page never repeats a row of the pages before it.
- With `includeWorktrees`, the worktrees come from `<git-common-dir>/worktrees/*/gitdir`, without running git; a worktree whose directory no longer exists is left out.
  A path longer than the CLI's 200-character directory name limit matches directories by name prefix, so such a directory counts only when one of its transcripts belongs to the path (its last `relocated` cwd, else its first `cwd`), as the SDK checks.
  A row's `cwd` is the session's own directory, so it can be a worktree path.
- A row's `title` is the session's agent name, as AIR's native Claude provider ranks it: the top-level `agentName` of the last record that has one in the transcript's 64 KB tail, else in its 64 KB head.
  Without one, it is the title the SDK reports for the session (`summary` of `getSessionInfo`): its custom title (tail, the CLI's `custom-title.json` sidecar, head) or AI title, else the last prompt, a summary or the first prompt.
  When the SDK reads another copy of the session than the listed transcript, the same title is taken from the listed transcript's 64 KB head and tail.
  The `[archived] ` prefix of an archived session is not part of the title (see [Archive](#archive)).
- Sidechain and subagent transcripts, transcripts without a message, and transcripts without a title are not listed.
- A session copied to several project directories of the scope is listed once, as the SDK lists it: from its most recently modified transcript that is listed.
- A transcript continued in another session (a `continued-in` record) whose successor has history is not listed, as in the SDK list.
- On macOS a project directory whose name differs from the cwd's encoding in case only is the cwd's directory, as the file system resolves it for the SDK.
- A row's `cwd` comes from the transcript (the last `relocated` record, else the first `cwd`, else the last `cwd` or one of its parents) when it encodes to the project directory name.
  Otherwise it is the requested path of that directory, else the `cwd` of another session in the same directory, read further if the page does not hold one.
- `updatedAt` needs the last message and the order key the last prompt: when the 64 KB tail window lacks either, the window grows up to 4 MB to find it, reading only the new bytes each step. A last message longer than that gives the last `timestamp` of the file's last 64 KB, so title records appended after it move nothing.
  The directory name is never decoded.

Each row carries `_meta.jetbrains.air` with flat row fields of the RFDs. `archived` is always there (see [Archive](#archive)); every other field is omitted when unknown:

```json
{
  "archived": false,
  "lastPromptAt": "2026-10-06T09:57:40.000Z",
  "model": "claude-opus-5-5",
  "forkedFrom": "8f0c1d2e-0000-4000-8000-000000000000",
  "agentWorktree": true,
  "state": "idle",
  "lastTurnEndedAt": "2026-10-06T09:58:10.000Z",
  "cost": { "amount": 1.23, "currency": "USD" }
}
```

- `lastPromptAt` is the time of the last real user prompt in the transcript tail: prompt text (the predicate of the SDK title extractor) or an image or a document, but not a tool result, a meta or compact summary record, a slash command or an interrupt. When a long answer or tool output follows the last prompt, the tail window grows (256 KB, 1 MB, 4 MB) to find it; it is omitted only when the last 4 MB hold no prompt.
- `model` is the model of the last assistant message in the tail; messages the CLI makes up (`<synthetic>`) do not count.
- `forkedFrom` is the parent session id that the SDK `forkSession` and the CLI fork write on every copied record (`forkedFrom.sessionId`). Sessions started any other way have none.
- `agentWorktree` is `true` when the session runs in a linked git worktree that Claude Code made for it (`claude --worktree`, or the worktree tools), and omitted otherwise, never `false`. The transcript rule is the one of AIR's native Claude provider; the adapter adds the git check of the row's `cwd`:
  - the transcript holds `worktree-state` records, `{"type":"worktree-state","worktreeSession":{originalCwd, worktreePath, worktreeName, worktreeBranch, originalBranch, originalHeadCommit, sessionId, hookBased?, enteredExisting?}}`, which the CLI writes when the session enters or leaves a worktree;
  - the last line that parses as a `worktree-state` record decides, whatever it holds: the session is marked only when its `worktreeSession` is an object without `enteredExisting: true` (`enteredExisting` means a worktree that existed before, so not made for the session). Any other `worktreeSession` (`null`, which the CLI writes when the session leaves the worktree, a missing key, or a value that is no object) means not marked, and an older record does not count then. Only lines that are not JSON, such as the cut first line of a window, are skipped;
  - the row's `cwd` must lie in a linked worktree: the adapter reads the git files, without running git. It takes the nearest `.git` above `cwd`, follows a `.git` file to its git dir, reads `commondir`, and requires the git dir to be `<git-common-dir>/worktrees/<name>`. This is checked on every `session/list` and on every row a subscription reads, not cached. The main checkout, a submodule and a directory outside a repository never get the field, and neither does a worktree the user made (it has no record). The adapter does not use `environment.isWorktree` or `git worktree list`;
  - `hookBased` is not read: a worktree a `WorktreeCreate` hook made is marked only when its directory is a linked git worktree as above, so a hook that makes a plain directory or a checkout of another VCS gives no field. The repository is the nearest one to `cwd`: a session in a repository nested in a linked worktree is not marked, and one in a linked worktree of a nested repository is;
  - the record is read from the 64 KB tail, else from the 64 KB head, and from the wider tail when the window grows to find the last prompt (see `lastPromptAt`). `claude --worktree` writes it at the start of the session, and the CLI writes it again with the other session metadata at the end of the transcript (on exit and as the transcript grows), so one of these windows almost always holds the latest one. A session that entered or left a worktree in the middle of a long transcript, with no metadata written since, keeps its old value until the CLI writes the metadata again;
  - a session that made a worktree mid-session (EnterWorktree) is marked too: the CLI moves its transcript to the worktree (a `relocated` record), so the row's `cwd` is the worktree path, not the directory the session started in. The row's `cwd` is always the session's own directory, so the worktree path;
  - a subscription does not send a row again when only git metadata changes, such as a manual `git worktree remove` or `git worktree move`: the field is checked again only when the transcript changes, or when the rescan finds that the worktrees of the scope changed and resolves the rows again. `session/list` checks it on every read.
- `state` is `running`, `idle`, `requires_action`, or `error`, never `unknown`. `error` means the session is not running and its last turn ended with an error; a user cancel or interrupt is no error, and a new turn clears it:
  - a session this connection runs: the SDK `session_state_changed` state on v1, or the adapter foreground state that `state_update` reports on v2; `error` instead of `idle` when its last turn failed (an error result, `is_error` or an `error_*` subtype, that was not a cancel). A session whose query failed here (not a cancel) is reported as any other session, but `error` until its transcript shows a prompt or a turn end after the failure, unless a busy or waiting interactive CLI holds it;
  - a session no live Claude Code process holds: `idle`, or `error` when its last turn ended with an API error (an assistant record with `isApiErrorMessage: true`, also when the CLI's turn-end records follow it, with no prompt after it);
  - a session that an interactive CLI holds (not an `sdk-*` entrypoint) whose registry status is newer than the transcript: `busy` and `shell` are `running`, `waiting` is `requires_action`, `idle` is `idle`, or `error` after such an API error;
  - any other held session whose last turn ended with an open background task: `running`, also after 10 minutes, until the registry status is `idle`. Claude Code wakes the session again when the task ends, so the session gets one `idle` at the last turn end, not one for each task. A background shell command (`toolUseResult.backgroundTaskId`) or an async sub-agent (`isAsync` with an `agentId`) opens a task. Its `<task-notification>` with a `<status>`, as a user record or a `queue-operation` `remove`, or the result of a `TaskStop` call closes it. A notification without a `<status>`, such as the check-in of a quiet shell or a `Monitor` event, keeps it open. Sidechain records open no task. The tail gives the tasks on top of those of an earlier scan when the file only grew within the tail; else the whole transcript is read, and only for such a held session. A background task that a sub-agent starts is not seen: it is only in the transcript of the sub-agent;
  - any other held session: `idle` after a finished turn (an assistant `end_turn`, a user interrupt, or the CLI turn-end records), `error` after a turn that ended with an API error, `running` for an unfinished turn written in the last 10 minutes, and no state otherwise.
- The live processes come from `<config>/sessions/<pid>.json`, with the liveness rules of Claude Desktop: `kill(pid, 0)` (or `EPERM`), a matching `procStart`, no foreign `pidDomain`, and records older than 24 hours only with a matching `procStart`.
  The adapter never reads the `.key` files there and never changes the directory.
- `lastTurnEndedAt` is when the last turn ended.
- `cost` is the `total_cost_usd` that the SDK gave in the last result of a session this connection runs, when it is greater than 0. Any other session has no `cost`: the adapter neither reads nor estimates one from a transcript.

### Rename

`_session/rename { "sessionId": "…", "title": "…" }` returns `{}`.

ACP's `session/set_title` renames the same way for every client, on v1 and v2, without requiring `sessionIndex`, and returns `{ "title": "…" }`: the title as `session/list` shows it to the client. An AIR v1 client and a v2 `sessionIndex` client get it without the archive prefix; other clients get the stored title with its prefix.

- Rename is allowed during a running turn or a pending permission request on both protocols.
- A blank title is `-32602`. The adapter collapses whitespace and keeps the first 200 characters, trimmed, as the CLI does. An `[archived] ` prefix of the requested title is dropped: a rename never changes the archive state.
- The title is stored as the title records of [Archive](#archive): a `custom-title` and an `agent-name` record. An archived session keeps its `[archived] ` prefix (and the title is cut to 200 characters with it), so a rename does not unarchive it.
- A session that runs here on a CLI without the `rename_session` control request is refused with `-32600`: its CLI holds the title and would write it back.
- A session this connection runs is renamed through its CLI (`rename_session` control request), which writes the records and the sidecar of its own transcript.
  A title generation in flight finishes first, and no generated title replaces the new one, also after a reload.
  The adapter then sends `session_info_update { title }` with the title as stored, without the archive prefix.
  Copies of the session in other project directories get the records and sidecar from the adapter.
- Any other session gets the records in every transcript of the session and the CLI's `custom-title.json` sidecar next to each (mode 0600, written atomically).
- As with the CLI's `/rename`, the records are written whether or not another Claude Code process has the session open. A transcript whose last line is incomplete gets a newline before the records.

### Archive

`_session/archive { "sessionId": "…" }` and `_session/unarchive { "sessionId": "…" }` return `{}`.
Both are idempotent and work for a session that is not loaded.
Archiving a running session cancels its turn and closes the session. The response does not wait for Claude Code to acknowledge the interrupt.

The archive state lives in the session title, in the format of AIR's own Claude integration, so AIR's native Claude path and this adapter read and write the same state:

- A session is archived when its name, with whitespace collapsed, starts with `[archived] `. As in AIR's native Claude provider, the name is the agent name (see [List response](#list-response)), else the custom title the SDK reports for it (`customTitle`); the agent name wins when both are there.
  So an `agent-name` record with the prefix archives a session whose custom title has none, and one without the prefix unarchives a session whose custom title has it. No other title is read for the archive state.
- Archive appends the title records of `[archived] ` plus the current title without the prefix; unarchive appends those of the title without the prefix. The title is cut to the CLI's limit, its first 200 characters, trimmed; a session without a title is `Session ` plus the first 8 characters of its id.
- The title records are two lines, appended together to every transcript of the session:

  ```json
  {"type":"custom-title","customTitle":"[archived] Fix the parser","sessionId":"…"}
  {"type":"agent-name","agentName":"[archived] Fix the parser","sessionId":"…"}
  ```

  A transcript already in the requested state gets nothing. A `custom-title.json` sidecar that the adapter finds is rewritten with the same title (also one left in the other state next to a transcript already in the requested state); the adapter creates none. The CLI of a session that runs here writes the sidecar of its own transcript, as for a rename.
  The current title is the title of each transcript (see [List response](#list-response)), with the prefix only when the transcript is archived. For a session that runs here, it is the title last stored through its CLI while the last custom title of its transcript is that title; otherwise the transcript's.
  Every `[archived] ` prefix of the current title is removed before one is added, so unarchive also unarchives a title stored with the prefix twice.
  A new session archived before it has a title gets `[archived] Session …`, and keeps `Session …` as its name once unarchived: no title is generated for a named session.

- The list shows the title without the prefix, and so does the `session_info_update { title }` of a loaded session for an AIR client. Another client, and the `claude --resume` picker, show the title as stored, with the prefix.

- Archive of a session loaded on this connection stops it, as Codex's `thread/archive` unloads its thread:
  1. it cancels the running turn, as `session/cancel` does, and sends the CLI the interrupt;
  2. it retitles the session through its CLI (`rename_session`), as for [Rename](#rename): the CLI keeps the title in memory and writes it again, so only its own write cannot be overtaken. A title generation in flight finishes first, and no generated title replaces the archived one. The CLI writes the custom title before it answers and the agent name only later, so when the CLI's transcript has another agent name, the adapter appends the `agent-name` record of the new title to it at once. Its copies in other project directories get the records from the adapter as a best effort;
  3. it closes the session as `session/close` does: the cancelled prompt ends with `cancelled`, and the session is no longer loaded. A later `session/prompt` fails as for a closed session; to work in it again, the client unarchives it and loads it.
  4. it archives each transcript that the closed CLI left unarchived once more, with the title records.

  If the retitle fails, the archive fails and the session stays loaded, with its turn cancelled.
  A new session archived before the CLI wrote its transcript may have none once it is closed: it is then unknown (`-32002`) and not listed.

- Unarchive neither loads nor resumes the session and is allowed during a turn or pending permission request on both protocols. A loaded session keeps running and is retitled through its CLI, as for archive.
- Archive and unarchive of a session that is not loaded here write the title records, also when another Claude Code process has the session open, as for [Rename](#rename). That process keeps running. AIR's native Claude path stops the session's processes before it archives.
- Closing, loading or resuming a session does not change its archive state.
- After either, a session that was loaded on this connection gets `session_info_update` with `_meta.jetbrains.air.archived` set to the new state; no standard field changes. An archive sends it once the session is closed, as the last update of the session.
- Neither changes `updatedAt` or the list order: the title records are metadata.
- A session without a transcript (unknown, deleted, or removed by the CLI cleanup) is `-32002`. Unarchive never brings back a deleted session.
  Only a new session that runs on this connection and has not finished a turn yet may have no transcript: it can be archived before the CLI writes one, and the CLI writes the title with it.
  A loaded session whose query ended, that finished a turn, or that was loaded, resumed or forked from history needs its transcript.
- Rename, archive, unarchive and delete of one session run one at a time. They do not hold up prompt delivery, resume, fork or configuration requests.

In all of the session index methods and in `session/delete`, a session id matches exactly: a transcript is the file named by the id as given.
Loading an archived session does not unarchive it.
The CLI cleanup still deletes old transcripts (`cleanupPeriodDays`), archived or not.

### Batch get

`_session/batch_get` refreshes metadata for known session IDs, such as pinned
sessions and folder members outside the recent list page. Check for
`sessionBatchGet` in `initialize.result._meta.jetbrains.air.capabilities` before
calling it.

The params object must contain `sessionIds`: an array of distinct,
non-blank strings. IDs match exactly, without trimming or case normalization.
An optional `_meta` object carries extensions. Malformed params, duplicates or extra fields return `Invalid params` (`-32602`).
The agent sets no limit on the number of IDs; the client chooses the batch size
for the latency it accepts. Archived sessions and sessions in other projects
or worktrees are eligible.

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "method": "_session/batch_get",
  "params": { "sessionIds": ["oldA", "oldB", "oldC"] }
}
```

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "result": {
    "sessions": [
      {
        "sessionId": "oldA",
        "cwd": "/project",
        "title": "Fix the build",
        "updatedAt": "2026-01-01T00:00:00.000Z",
        "_meta": { "jetbrains": { "air": { "version": 1, "archived": false } } }
      }
    ]
  }
}
```

The example IDs are placeholders for stored Claude session UUIDs. `sessions`
contains the same full rows as `session/list` without a project filter, including
archived sessions and `_meta.jetbrains.air`. Copies use the same
newest-readable-copy selection as the list. Returned sessions preserve their
relative request order. Non-UUID IDs and IDs without a listable transcript are
omitted: absent, empty, unreadable or malformed transcripts, sidechains, sessions
whose continuation has history, and transcripts whose cwd cannot be recovered.
A sidecar alone does not supply a row.

`{ "sessionIds": [] }` returns `{ "sessions": [] }` without reading the store.
A store-wide failure, such as an unreadable projects root, rejects the request.
Individual results reflect the store as each ID is read.

Lookup normally addresses only the requested transcript filenames in each project
and reads their metadata. A transcript without a cwd can use a sibling's cwd,
as the list does. This fallback enumerates and stats sibling transcripts only
in the directories of rows still missing a cwd, then reads at most 64 siblings
per directory, newest mtime first. A failed recovery is cached for 60 seconds
unless the directory mtime changes. Other project histories are not enumerated.
The agent looks up 100 IDs at a time; the client may request any number of IDs.
Merge returned rows with the recent page by `sessionId`. A batch read does not
expand an existing list subscription's scope; refresh retained IDs outside that
scope explicitly.

#### Transcript text

Declare `sessionTranscriptText` together with `sessionIndex` (see [Session index](#session-index)).
The agent then advertises `sessionTranscriptText` too; on its own the capability
enables nothing. The request and response are the same on ACP v1 and v2.

Set `_meta.jetbrains.air.include` to `transcriptRevision` or
`transcriptTextSnapshot`, with exactly one session ID and the absolute `cwd`
from its listed row:

```json
{
  "sessionIds": ["oldA"],
  "_meta": { "jetbrains": { "air": { "include": "transcriptTextSnapshot", "cwd": "/project" } } }
}
```

Each returned row adds `_meta.jetbrains.air.transcriptTextSnapshot`.
`transcriptRevision` returns only an opaque `revision`; `transcriptTextSnapshot`
also returns `messages` and `truncated`:

```json
{
  "revision": "…",
  "messages": [{ "role": "user", "text": "Find this prior prompt" }],
  "truncated": false
}
```

The snapshot reads saved text without opening the session. Messages follow
conversation order, with roles `user`, `assistant` and `compact_summary`;
parts of one assistant message are joined into one entry. User messages follow
replay's visibility rules: messages from other agents, sessions or channels
(`is_meta` with origin `peer`, `channel`, `observer`, `observer-activity`,
`slack-ping` or `voice-call`) are hidden. The snapshot also leaves out subagent messages
(`parent_tool_use_id` set), synthetic assistant messages (model `<synthetic>`),
local command tags and output (a slash command shows as `/name args`) and injected `system-reminder` / `task-notification` tags
in user text, and non-text blocks (tool calls, tool results, thinking).

Search excludes messages discarded by the session's rewind point, using the
same selection rule as replay, resume and fork. The point belongs to the first
non-empty transcript file found across projects. The text still comes from the
copy selected for `cwd`. Copies with different contents can therefore return
different histories; this does not isolate rewind points per copy.
The same revision means the same `messages`. The revision changes when the
selected transcript, the applied rewind point's message UUIDs or the adapter's
text projection version change,
including before another prompt or resume.

- A missing session or a session without a transcript copy for `cwd` is omitted
  (`sessions: []`). Ordinary batch and list requests return metadata only.
- A change to the transcript copy or the applied rewind point's message UUIDs
  during a snapshot read returns
  `-32603` with `data.reason: "transcriptChanged"`: the client can retry immediately.
  Both paths stay fixed for that request; a later
  request selects them again. A damaged or unreadable `rewind.json` also returns
  `-32603`, with a message asking to repair the file or its permissions.
- A transcript over 64 MiB returns `messages: []` with `truncated: true`.
  Messages are capped at about 4 MiB of JSON, ending before the first message
  that exceeds the cap. Skipped malformed JSON records also set `truncated: true`.
  If history before a compaction cannot be linked to the active branch, only the
  messages after the last compaction are returned, with `truncated: true`.
  An empty snapshot with `truncated: false` is a complete read with no searchable text.
- Zero or multiple IDs, a missing, non-string or relative `cwd`, or another
  `include` value returns `-32602`. Using either selector without declaring
  `sessionTranscriptText` returns `-32602` with
  "Declare sessionTranscriptText in initialize first"; without `sessionIndex`,
  the method itself is unavailable (`-32601`).

### List subscription

`_session/list/subscribe { "cwd": "…" }` returns `{ "subscriptionId": "…" }`.
From then on the agent sends `_session/list/changes` notifications for the sessions of that `cwd`:

```json
{
  "subscriptionId": "5b0c…",
  "sessions": [
    {
      "sessionId": "…",
      "cwd": "/Users/me/repo",
      "title": "…",
      "updatedAt": "…",
      "_meta": { "jetbrains": { "air": { "version": 1, "archived": false, "state": "running" } } }
    }
  ],
  "removed": ["…"]
}
```

- `cwd` is required and must be an absolute path; a missing, non-string or relative `cwd` is `-32602`. Other parameters are ignored.
- The scope is the sessions of `cwd` and of the same subdirectory in every existing linked worktree of its repository, as a list with `includeWorktrees: true` resolves it, in any archive state. Sidechain and subagent transcripts are left out, as in the list.
- There is no page or recent-session limit: changes to older pinned or folder sessions within that scope are reported even outside the page AIR loaded. Pinned IDs outside the subscribed project and worktrees are not tracked; `_session/batch_get` does not add them to the subscription. AIR must subscribe to their project scope or refresh them explicitly.
- `sessions` holds the full current row of each session in scope that appeared, or whose `title`, `lastPromptAt`, `state`, `lastTurnEndedAt`, `cost`, `model`, `forkedFrom`, `agentWorktree` or `archived` changed since the last row sent for it on this subscription. A row is exactly the row of `session/list`, `_meta.jetbrains.air` included.
- After subscribe, the first change of each session sends its row in full, even when only `updatedAt` changed. From then on, a change of `updatedAt` alone sends nothing; the new `updatedAt` comes with the next change.
- `removed` holds the ids of sessions that left the scope: deleted (the transcript is gone), or moved to a path outside it. It may name a session the client does not list (one it never listed, one the list hides, such as a session continued in another one when that one changes); the client ignores such an id.
- Archive and unarchive are row changes (`archived`): their title records are a transcript change. The agent applies no archive filter: the client filters.
- A session is sent at most once a second per subscription. All changes of one pass go in one notification per subscription.
- Changes are tracked from the moment subscribe returns: the client subscribes first, then reads the first page with `session/list`. A row the page also holds may be sent.
- A transcript change is sent 150 ms after the last change of a burst, at most 1 s after the first; the state of a session that this connection runs is sent at once.
- Delivery is best effort: there is no resync and no sequence number. A rescan every 10 s, and one 1 s after the adapter starts watching a project directory, sends any difference it finds as a normal change. The client should still read the list now and then.

`_session/list/unsubscribe { "subscriptionId": "…" }` returns `{}`.
It is idempotent, and an unknown id also returns `{}`.

- A subscription lives until unsubscribe or until the connection closes; it has no time limit.
- A connection has at most 128 subscriptions. The 129th subscribe is `-32602` with `data.reason: "too_many_subscriptions"`.
- A second subscription of the same `cwd` is independent: it has its own id, its own unsubscribe and its own notifications.
- The adapter watches, without recursion, the project directories of the scope, the projects directory (for a new project directory), `<config>/sessions`, and the nearest existing parent of any of these that does not exist yet. All subscriptions of one `cwd` share that watching, which ends with the last of them.
- Subscribe reads no session row. The first subscription of a `cwd` opens the watchers, stats every transcript of the scope, and reads the registry before it returns.
- A transcript event names the file: only that transcript is read. A registry event names the record: only the sessions whose record changed get their `state` recomputed (their row is read on their first event). A session continued in a changed one is read again too.
- The rescan reads a transcript only when its stat changed or its last read failed. A session that a live process holds and that no event read gets its row, for its aging `state`, from what `session/list` already read; a worktree that came or went re-resolves only the sessions read before, by an event or by `session/list`.
- `session/list` starts or renews nothing.

### Delete and close

`session/delete`:

- a `sessionIndex` client: deletes every transcript of the session (empty ones too) and every `<sessionId>/` directory, also one left without a transcript by an earlier failed delete. Anything left behind fails the request. A session that runs here is closed first. As with the CLI, the session is deleted also when another Claude Code process has it open. An unknown session is `-32002` on v1. On v2 the delete succeeds, as ACP v2 requires.
- an AIR client without `sessionIndex` on v1: archives the session instead of deleting it (the title records of [Archive](#archive)), because AIR uses delete for "Done" and can reopen the session. A session that runs here is closed first. The list hides archived sessions from such a client too: those whose custom title, as the SDK list reports it, is archived. A session without a transcript has nothing to archive, so the delete succeeds, as ACP asks of a session that does not exist.
  A `sessionIndex` client sees such a session as archived (`archived: true`), as AIR's native Claude path does.
- any other client, including v2 clients without `sessionIndex`: the SDK delete. A session without a transcript (unknown, deleted before, or
  never prompted) succeeds, as ACP asks.

`session/close` of a session that is not loaded returns `{}` for every client.

`session/load`, `session/resume`, `session/prompt`, rename, archive, unarchive and delete all work on a session that another live Claude Code process has open, for every client, as the Claude CLI does. Archive stops only a session that runs on this connection.

### Errors

| Case                         | Error                               |
| ---------------------------- | ----------------------------------- |
| Unknown session              | `-32002` with `data: { sessionId }` |
| Invalid parameters or cursor | `-32602`                            |

### Relation to the RFDs

The session index is the `_meta` form of two ACP RFDs: "Session list extensions: limit, order, row metadata and change hints" and "Session Archive and Unarchive" (#2161).
Names and semantics follow them; the transport differs, and so do the `archived` list filter and the archive of a running session (see [Relation to ACP RFD #2161](#relation-to-acp-rfd-2161)):

| Extension                                                                                         | RFD                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| capability `sessionIndex` (`_meta.jetbrains.air`)                                                 | `sessionCapabilities.list.limit`                                                                                                                                                                                |
| capability `sessionArchive` (`_meta.jetbrains.air`)                                               | `sessionCapabilities.archive` (#2161)                                                                                                                                                                           |
| capability `sessionRename` (`_meta.jetbrains.air`)                                                | `sessionCapabilities.title` (#1987)                                                                                                                                                                             |
| capability `sessionBatchGet`, `_session/batch_get`                                                | none                                                                                                                                                                                                            |
| `_meta.jetbrains.air.list.limit`                                                                  | `session/list` `limit`                                                                                                                                                                                          |
| `_meta.jetbrains.air.list.includeWorktrees`                                                       | `session/list` `includeWorktrees`                                                                                                                                                                               |
| `_meta.jetbrains.air.list.archived` (`"unarchived"`, `"archived"`, `"all"`)                       | `session/list` `archived` (#2161), a boolean there                                                                                                                                                              |
| row `_meta.jetbrains.air.lastPromptAt`, `model`, `forkedFrom`, `state`, `lastTurnEndedAt`, `cost` | `SessionInfo` fields of the same names; the RFD `state` has no `error`                                                                                                                                          |
| row `_meta.jetbrains.air.archived`                                                                | `SessionInfo.archived` (#2161)                                                                                                                                                                                  |
| `session_info_update` `_meta.jetbrains.air.archived`                                              | `SessionInfoUpdate.archived` (#2161)                                                                                                                                                                            |
| capability `sessionWorktrees`, row `_meta.jetbrains.air.agentWorktree`                            | none yet: proposed in the session list extensions RFD (agentclientprotocol/agent-client-protocol#2323) as `SessionInfo.agentWorktree`, with the capability named `agentWorktrees` there, not `sessionWorktrees` |
| capability `sessionListSubscribe`, `_session/list/subscribe`, `_session/list/unsubscribe`         | none                                                                                                                                                                                                            |
| `_session/list/changes { subscriptionId, sessions, removed }`                                     | none                                                                                                                                                                                                            |
| `_session/archive`, `_session/unarchive`                                                          | `session/archive`, `session/unarchive` (#2161)                                                                                                                                                                  |
| `_session/rename`                                                                                 | `session/set_title` (#1987)                                                                                                                                                                                     |

### Relation to ACP RFD #2161

The archive follows the semantics of the ACP "Session Archive and Unarchive" RFD (#2161): the archive state of every row, the state report in `session_info_update`, idempotency, `-32002` for unknown and deleted sessions, and an unchanged `updatedAt`.
It differs in transport, until the RFD lands in the SDK, in the list filter, and in execution:

- archive stops a session that runs on this connection, as `session/close` does, where #2161 leaves execution alone. The "Session list extensions" RFD proposes this change to #2161;

- the list parameter has three values, not two: `"unarchived"` is the RFD's `false` (and the default of both), `"all"` its `true`, and `"archived"`, the archived sessions only, has no RFD counterpart;
- the methods are `_session/archive` and `_session/unarchive`, not `session/archive` and `session/unarchive`;
- the capability is `sessionArchive` in `_meta.jetbrains.air.capabilities`, advertised together with `sessionIndex`, not `sessionCapabilities.archive`;
- the list parameter is `_meta.jetbrains.air.list.archived`, and the state is `_meta.jetbrains.air.archived` on rows and in `session_info_update`, not the `archived` fields;
- an AIR v1 client without `sessionIndex` still archives with `session/delete` (see [Delete and close](#delete-and-close)), which the RFD asks clients not to do.

## Background subagents

A prompt turn can start a background Agent or Task subagent.
A SendMessage tool call can also resume a subagent that ended.
Claude Code sends the result of the turn when the main agent stops, also while such a subagent still runs.

### Hold without the capability

A client that does not declare `backgroundSubagents` gets the hold of issues #864 and #866, unless it gets the RFD form of [subagent sessions](subagent-sessions.md).
The adapter keeps the `session/prompt` request open while a subagent that the turn started or resumed runs.
The subagent output, its permission requests and the followup summary of the model then go out inside the turn.
The turn ends at the followup result, at an `idle` with no live subagent, at `session/cancel`, or when the next prompt starts.
The hold protects a client that stops listening at the prompt response.

### Behavior with the capability

AIR declares `backgroundSubagents` in `initialize.clientCapabilities._meta.jetbrains.air.capabilities`.
The capability applies to ACP v1 only, and the agent does not advertise it to ACP v2.
ACP v2 has no hold: the v2 agent answers `session/prompt` when Claude Code takes the prompt in, lists a background subagent in its parent session's `background` while it works, and reports each subagent's work in the state of its child session (see [ACP v2](#acp-v2)).

- The turn ends at its result with the stop reason of the result, usually `end_turn`.
- The subagent updates, permission requests and elicitations go out after the prompt response.
- The routing does not change: the native child session, else the root session with the parent tool call in `_meta.claudeCode.parentToolUseId`.
- The followup cycle after a subagent ends is an autonomous cycle. Its updates go out of a turn. Its result does not end a turn.
- A steer with no turn in flight starts a new turn, or returns `promptRequired` when the client asks for it.
- `session/cancel` with no turn works as before: the adapter interrupts the SDK query and reports each native subagent session as cancelled.
- The tool call of a running subagent does not fail the incomplete tool call check of the turn.
- The [agent file-change report](#agent-file-change-report) of the turn does not include an edit that a subagent makes after the result.
- An open permission request of a subagent counts as an open request for the next turn and for the steer priority.

### Plan approval out of a turn

The followup cycle can call ExitPlanMode. AIR then gets the permission request out of a turn.
The request has no clear-context option, because the fresh query must continue an ACP turn.
"No, keep planning" stops only the followup cycle. There is no turn to end.

A prompt turn owns the request when the turn is active, or when Claude Code asks before the echo of its prompt.
Then the request has the clear-context option, when `showClearContextOnPlanAccept` is on.
A turn that took over a followup cycle also owns the request of that cycle, and the accepted plan continues in that turn.

## Context compaction

The adapter implements the ACP session compaction RFD for a client that declares `clientCapabilities.session.compaction`.
It then sends `compaction_update` and `compaction_summary_chunk`.
Every other client gets a synthetic tool call:
`toolCallId` is the compaction id, `title: "Compact conversation"`, `kind: think`.

For AIR, both forms carry `_meta.jetbrains.air.contextCompaction`:

```json
{
  "version": 1,
  "trigger": "automatic",
  "preTokens": 180000,
  "postTokens": 42000,
  "durationMs": 5300
}
```

| Field        | Meaning                                                                                                  |
| ------------ | -------------------------------------------------------------------------------------------------------- |
| `version`    | Must equal `1`.                                                                                          |
| `trigger`    | `manual`, `automatic`, or `idle`: the adapter compacted an idle session before its prompt cache expired. |
| `preTokens`  | The context size before the compaction.                                                                  |
| `postTokens` | The context size after the compaction.                                                                   |
| `durationMs` | The duration of the compaction.                                                                          |
| `error`      | The error of a failed compaction. Only the tool call form carries it.                                    |

The standard `toolCallId` or `compactionId` and the `status` own the identity and the phase.
The `compaction_update` form puts the error in the standard `error` field.
The tool call form also puts the error in `content` once, as `Compaction failed: <error>`.

A client that is not AIR gets the upstream fields and no `contextCompaction` key.
The tool call form carries `_meta.claudeCode.toolName: "compact"`, and the facts in `rawOutput` at the end.
The `compaction_update` form carries no `_meta`.

## Question custom answers

`AskUserQuestion` goes to the client as an ACP form elicitation.
Without form elicitation support, the adapter disables the tool when it creates the Claude session.

Each question gets a select field and a companion text field named `Other`.
For AIR, the companion field carries `_meta.jetbrains.air.customAnswer`:

```json
{ "questionId": "<select field key>", "isCustomAnswer": true }
```

`questionId` names the select field of the same question.
A client can render the companion as the free-text choice of that question.

For AIR, the companion field also carries the same value under the root key `_meta._askUserQuestionCustomAnswer`.
Released AIR versions read only that key.
A client that is not AIR gets neither key.

For AIR on both protocol versions, the request also lists the companion field keys in `_meta.jetbrains.air.customAnswerFields`:

```json
{ "jetbrains": { "air": { "version": 1, "customAnswerFields": ["question_0_custom"] } } }
```

The Kotlin ACP SDK property models do not retain `_meta`.
The TypeScript v2 schema supports property metadata.
AIR reads the request list to show the companion with its question.
The field keys and the response content stay the same in both versions.
A client that is not AIR gets no `customAnswerFields` key.

## Load replay end

ACP v1 has no signal that the history replay of `session/load` is over, other than the response.
The adapter replays the transcript while the Claude Code CLI starts, so the history can arrive long before the response.
ACP v2 has the `replay_complete` update for this, which the adapter sends to every v2 client.

The client declares `loadReplayEnd` in its capabilities. The agent does not advertise it.
After the history replay of the loaded session, the agent then sends one more update for that session:

```json
{
  "sessionId": "<loaded session>",
  "update": {
    "sessionUpdate": "session_info_update",
    "_meta": { "jetbrains": { "air": { "version": 1, "loadReplayEnd": true } } }
  }
}
```

- The update has no `title` and no `updatedAt`. A `null` there would clear the value.
- It comes after every replayed update, the subagent history that the replay sends to the child sessions included, and before the `session/load` response.
- It comes also for an empty history.
- It comes for `session/load` of a new or an already live session, and for the ACP v2 `session/resume` with `replayFrom: {type: "start"}`. On v2 it comes right after the session's `replay_complete`, which marks the same point.
- It does not come when the replay stops or fails. The replay stops when the CLI start fails during the replay.
- It does not come for a live update, and it does not come to a client without the capability.
- The `session/load` can still fail after it, for example when the CLI start fails after the replay. The event means that the recorded history arrived whole. The client decides what to do with the failed load.
- For a client that also declares `historyTail`, it carries `historyCursor`, the cursor of the replayed history (see [History tail](#history-tail)). A load that left out a history that it could not read sends the event without `historyCursor`. Such a history is that of a subagent, or the history before the last compaction.

## History tail

AIR shows sessions that another client writes, such as Claude Code in a terminal.
A `session/load` of such a session starts a second Claude Code process and replays the whole history again.
`_session/history_tail` gives the history of a stored session from its transcript files, after a cursor. It starts no Claude Code process and no session.

The agent advertises `historyTail` to every AIR client and serves the method on ACP v1.

Request:

```json
{ "sessionId": "…", "cwd": "/Users/me/repo", "cursor": { "v": 2, "…": "…" }, "limit": 2000 }
```

- `sessionId` is required. A session with no transcript in any project is `-32002`. A lookup that finds no transcript after an I/O error, such as a project folder that cannot be read, fails with the read error below.
- `cwd` is required and must be an absolute path. The tool calls of the history render against it, as in a load.
- `cursor` is optional. No cursor reads the whole history. The client sends back a cursor of an earlier answer or of a load replay end as it is.
- `limit` is optional and must be a positive integer. An answer holds about `limit` updates: it ends at the end of a transcript record. Without `limit`, the agent uses 2000.
- `child` is optional: a child session of a subagent, as `subagent_spawned` names it (`<sessionId>:replay-subagent:<launch tool use id>`). The answer then holds the history of that subagent only (see [Subagent history on request](#subagent-history-on-request)). Another value is `-32602`. A client without native subagent sessions gets `-32602` too.
- `_meta` is read as in `session/load`, for `claudeCode.options.forwardSubagentText`.

Answer:

```json
{
  "status": "ok",
  "updates": [{ "sessionId": "…", "update": { "…": "…" } }],
  "cursor": { "…": "…" },
  "turnOpen": false
}
```

- `ok`: `updates` holds the `session/update` notifications that the replay of a `session/load` sends after the cursor, with the same converter and the same `_meta` filter, in the order of the load. So the history of a child session comes at its launch, the last frames of a child come before the state that ends it, and the spawn of a child comes before its frames. The subagent states of the end of the replay come last.
- The last answer sends a subagent state only when it changed since the cursor. The cursor holds a hash of 8 characters for each state in `t`. A cursor without `t` gets each state. An answer that gives a new update of a child sends the state of that child again, and the state of each child above it, each in the session of its parent: the client opens a child again at a new frame.
- With `more: true`, more updates follow: the client asks again with the new `cursor`. Only the last answer has the subagent states, `turnOpen` and `held`.
- `held` tells that another live process holds the session (see [Session writers](#session-writers)): `{ "entrypoint": "cli", "status": "busy" }`. Both fields come from the live registry of Claude Code and can be absent. No `held` field means that no other process holds the session. A session that this agent process runs is never `held`.
- `turnOpen` tells whether the last turn of the root session is still open. The rules are those of the session index: an assistant record with `end_turn`, an API error, a user interrupt, and a `turn_duration` or `stop_hook_summary` record end a turn. Another user or assistant record of the main thread opens it. A Stop hook can continue a turn. A blocking hook, such as a goal check that is not met, writes a meta user record that starts with `Stop hook feedback:`. A hook with additional context writes a `hook_additional_context` attachment with `hookEvent` `Stop`. When such a record comes between the last assistant record and the `stop_hook_summary`, the turn stays open. Otherwise the summary ends the turn. The agent reads the transcript back from its end until such a record, so a big tool result or many progress records after it do not hide it.
- `unchanged`: no transcript file of the session changed since the read of the whole history that gave the cursor, or the files changed but the answer has no update and leaves each position, the turn state and the sent states as they were. The answer has a `cursor`, no updates, and `held` as in `ok`. The agent reads the live registry for each `unchanged` answer, because the cursor does not cover the registry.
- `rewritten`: the cursor names a record that the history no longer holds in its session, or it is not a cursor of this version. This happens after a rewind or an edit of a record. It also happens after a compaction of a subagent, because the SDK gives the history of a subagent after its last compaction only. A child whose transcript went away gives it too. The answer has no updates and no cursor. The client reads again with no cursor and replaces the transcript.
- A failed read of a file that the replay needs fails the whole tail with `-32603` and `data` `{"reason": "history_read_failed", "retryable": true, "sessionId": "…", "paths": ["…"]}`.
  Such a file is the root transcript, a subagent transcript, a subagent metadata file or the `subagents` folder. The history before the last compaction of the root transcript counts too, also when it does not reach the last message.
  The SDK gives an empty history for a transcript that it cannot read, so the agent also counts as failed an empty history of a transcript that has a user or assistant record with a `uuid`.
  A file that does not exist, such as the transcript of a subagent that wrote nothing yet, is no failure. A symbolic link is no failure either: the SDK reads none, also in a load.
  The root transcript is different. A session with no root transcript is `-32002`, and a root transcript that goes away during the read is a failure.
  The agent checks that it can read each changed subagent transcript before the replay. So an unreadable transcript fails the tail without a replay.
  The error has no updates and no cursor. The client keeps its cursor and asks again later. The agent keeps no replay of a failed read, and drops the replay that it kept from an earlier read of the session.
  A load does not fail: it leaves out the history of such a subagent and logs the failure. A metadata file that it cannot read leaves out only its subagent.
- The tail sends no `session/update` and no load replay end.

The cursor names, for each session of the replay, the transcript record of the last update that the client has.
A record keeps its place when the transcript grows, so the cursor of a load that read a growing transcript stays valid.
The results of parallel tool calls are kept: the transcript reader of the Claude Agent SDK chooses the records, not a walk of `parentUuid` links.

The agent keeps the replay of each read, so a page does not replay the whole history again.
The pages of one read come from the same replay, also when the transcript changes between two pages.
The last page then has the signature of the old files, so the next tail with its cursor reads the change.
A read whose files have the signature of the kept replay uses that replay too, such as a second read with no cursor.
A read whose files changed but whose records did not uses that replay too: the key of a replay holds the `uuid` of each root record, the parse generation of the root transcript (a transcript that is written again whole gets a new one), the size, the time and the identity of each subagent transcript, and the subagent metadata.
A busy session changes the time of its files on each tail, for example with the progress records of a running subagent, and then needs no new replay.
The agent keeps one replay for each session, four at most, and drops a replay that no read uses for 5 minutes.
A page cursor of a dropped read still works: the agent replays the history again and continues at the records of the cursor.
Without `lazySubagentHistory`, the first page waits for the replay of the whole history, the subagents included.

The agent keeps the parsed records of the root transcript, so the replay of a grown transcript parses only the lines after the last full line that it read.
A last line with no line feed is in the replay only when it parses. The next read reads it again.
The agent parses the whole file again when the file is another file (another inode), is shorter, or has other bytes in the first or the last 4 KB of the part that it read.
It keeps four transcripts and 128 MB of transcript lines at most.
The agent keeps the parsed records of each subagent transcript too, and parses one again only when its size, time or identity changed. It keeps 128 MB of these records at most, all sessions together, measured as their JSON length, and drops those of a session that no read uses for 5 minutes. A parse that does not fit drops the records of the sessions that no read used for 1 minute, never those of a session that a client follows. When it still does not fit, its records stay unkept. Two reads at one time share each parse.
The agent drops the kept replays and the kept transcript of a session at `session/close` of that session, and all of them when the connection closes.
Each replay still converts the whole history again: the converter of a load has state across the records, such as the open tool calls.
An `unchanged` answer reads the size and the time of the files only.

### Subagent history on request

The agent advertises `lazySubagentHistory` to every AIR client.
For a client that declares it and has native subagent sessions, a read with no `child` reads no subagent transcript:

- The answer holds the root updates. Each subagent still has its `subagent_spawned` row, in the session that launched it, and its `subagent_state_update` at the end. Both equal those of a read with the history of each subagent.
- The updates of a child session come from a `child` read. The `config_option_update` with the model of a subagent is one of them.
- The cursor names the root session only. A session of the cursor that the read does not have, such as a subagent of the cursor of a load replay end, is left out of the next cursor.
- The signature of the cursor covers the root transcript and its `rewind.json` only. A growth of a subagent transcript leaves the root `unchanged`.

A read with `child` replays the transcript of that one subagent, with the converter and the `_meta` filter of a load:

- The updates of the child session equal those that a read with the history of each subagent gives it.
- A subagent that the child launched gets its `subagent_spawned` row and its state in the child session. Its own history comes from its own `child` read.
- The cursor, `unchanged`, `rewritten`, `more` and `held` work as for the root. The signature covers the transcript of that subagent only, so the client can follow a running subagent with its own cursor.
- `turnOpen` is always `false`. The state of the subagent in the root answer tells whether it runs.
- A subagent that has no metadata or no transcript yet answers `ok` with no updates.

A client that does not declare `lazySubagentHistory` gets the history of each subagent in the root answer, as before.
A `session/load` replays the history of each subagent for every client.

The agent reads a subagent transcript in the folder of the session transcript.
When the name of that folder is not the folder name of the recorded `cwd` (a moved or linked project), the SDK would search every project and run `git worktree list` for each subagent.
The agent then gives the SDK a directory with the folder name, and the SDK reads the file there.

## Session writers

Each Claude Code process writes a record in its live registry, `<config>/sessions/<pid>.json`, with the id of its session.
Two processes that write one transcript damage it. So the agent tells and guards the writers of a session by this registry.

A record is live when all of these are true:

- The file name is `<pid>.json`, and the record has this `pid` and a `sessionId`.
- The record has no `pidDomain`, or the pid domain of this machine.
- The process is alive: `kill(pid, 0)` succeeds or fails with `EPERM`.
- The recorded `procStart` equals the start time of the process from `ps`. A reused pid then does not count.
- A record older than 24 hours counts only when its `procStart` matches.

The registry has no parent pid. So the agent tells its own Claude Code process by the session: a session that this agent process runs has the record of its own process.
A session runs here while its query is open. A session whose query closed keeps its record in the agent, but its process ended. While the agent starts or replaces the query of a session, the session still runs here. This covers a load, a resume, a rewind with its recovery, a provider switch, a plan restart, and the respawn after a sign-out. Then a tail has no `held`, and the writer check of a load, a resume or a prompt waits until the start or the replacement ends. A tail also has no `held` in the first 10 seconds after a sign-out closed the query. In that time, the writer check takes the live records of the session at the close as the process of this agent that ends: it waits until that process ends, at most for the rest of the 10 seconds. A record of any other process refuses at once.

- **Held**: a live record has the session, and this agent process does not run it. `_session/history_tail` then has `held`.
- The agent advertises `sessionWriterGuard`. A client that declares it gets these refusals:
  - `session/load` and `session/resume` of a session that this agent process does not run, when one live record has the session;
  - `session/load`, `session/resume` and `session/prompt` of a session that this agent process runs, when more than one live record has the session. A refused prompt also closes the Claude Code process of the agent: the other process is the newer act of the user.
- A client that does not declare `sessionWriterGuard` loads and prompts a held session as before.

The refusal has the form that the Codex adapter uses for the same case:

```json
{
  "code": -32600,
  "message": "This Claude session is in use by another Claude Code process. Close it there, or continue the session there.",
  "data": {
    "reason": "thread_active_writer",
    "sessionId": "…",
    "held": { "entrypoint": "cli", "status": "busy" },
    "details": "session … already has an active writer"
  }
}
```

Known gaps:

- A Claude Code version that writes no registry record is never held.
- A turn that runs when the other process starts goes on to its end. The next prompt gets the refusal.
- After an IDE crash, the Claude Code process of that IDE can live on. Its session is held until the process ends.

## Session writers

Each Claude Code process writes a record in its live registry, `<config>/sessions/<pid>.json`, with the id of its session.
Two processes that write one transcript damage it. So the agent tells and guards the writers of a session by this registry.

A record is live when all of these are true:

- The file name is `<pid>.json`, and the record has this `pid` and a `sessionId`.
- The record has no `pidDomain`, or the pid domain of this machine.
- The process is alive: `kill(pid, 0)` succeeds or fails with `EPERM`.
- The recorded `procStart` equals the start time of the process: field 22 of `/proc/<pid>/stat` on Linux, and `ps -o lstart=` on macOS. A reused pid then does not count.
- A record older than 24 hours counts only when its `procStart` matches.

The registry has no parent pid. So the agent records the pid of each Claude Code process that it spawns, with the start time of the process. The SDK gives the pid to the `onProcessSpawned` option of the query when it spawns the process, before the process writes its record. This covers each query of a session and each `session/options` probe. A wrapper executable (`CLAUDE_CODE_EXECUTABLE`) or a launcher can start Claude Code under another pid, so the agent also records the pid of the `initialize` response. The agent forgets these pids when the spawned process exits (`onProcessExit`). A writer check skips each record of a process of this agent: the query that runs, a query that a replacement starts, and a closed query whose process did not exit yet. Every other record counts. A record with the pid of a process of this agent but another `procStart` is of a new process with a reused pid, and it counts. A writer check does not wait for a close. It waits while the agent starts the query of the session: a load, a resume, or a replacement of the query. The agent also runs the loads and resumes of one session one after another, so a second load finds the session of the first and starts no second process. The `held` of a refusal names the newest record that is not of a process of this agent.

- **Held**: a live record has the session, and the record is not of a process of this agent.
- The agent advertises `sessionWriterGuard`. A client that declares it gets a refusal of `session/load`, `session/resume`, `session/prompt` and an idle steer of a held session. A refused prompt also closes the Claude Code process of the agent: the other process is the newer act of the user.
- A client that does not declare `sessionWriterGuard` loads and prompts a held session as before.

The refusal has the form that the Codex adapter uses for the same case:

```json
{
  "code": -32600,
  "message": "This Claude session is in use by another Claude Code process. Close it there, or continue the session there.",
  "data": {
    "reason": "thread_active_writer",
    "sessionId": "…",
    "held": { "entrypoint": "cli", "status": "busy" },
    "details": "session … already has an active writer"
  }
}
```

`held` comes from the record of the other process. `entrypoint` is the `CLAUDE_CODE_ENTRYPOINT` of that process, such as `cli` for a terminal, `sdk-ts` or `sdk-py` for a process that an SDK starts, or `sdk-cli` for a run without a terminal, such as `claude -p` or an SDK process that got `cli` from its environment. The agent passes the value on as it is.

Known gaps:

- A Claude Code version that writes no registry record is never held.
- A turn that runs when the other process starts goes on to its end. The next prompt gets the refusal.
- After an IDE crash, the Claude Code process of that IDE can live on. Its session is held until the process ends.
- With a wrapper executable or a launcher, the agent knows the pid of Claude Code only when Claude Code answers `initialize`. Claude Code can write its record a moment before that. A writer check of the session in that moment counts the record as another writer. A check of a load, a resume or a replacement waits for the start, so only a probe has this gap.
- A process that a client's `spawnClaudeCodeProcess` starts is a process of this agent only when the returned process has a `pid`. Without it, the record of that process counts as another writer.

## Session fork point

AIR can fork a session at one agent message.
It adds this object to the `session/fork` request:

```json
{
  "_meta": {
    "jetbrains": {
      "air": {
        "fork": {
          "version": 1,
          "messageId": "msg-12",
          "messageFingerprint": "sha256:<64 hex>",
          "messageOccurrence": 1
        }
      }
    }
  }
}
```

- The adapter reads the object only when `version` is `1` and `messageId` is not blank.
  Otherwise it ignores the object and forks the whole session.
- An id with a `:segment:<n>` suffix also matches the message without the suffix.
- The adapter looks for the id in the live session, then in the active history, then in all stored branches.
- `messageFingerprint` is optional. It is `sha256:` and the SHA-256 hex digest of the message text.
  The adapter uses it when no message has the id, together with `messageOccurrence`.
- `messageOccurrence` is a positive integer. It counts equal messages on the branch of the target message.
  When only one stored message has the fingerprint, the adapter uses that message.
- When no message matches, the request fails with `invalidParams`.
- The fork keeps the history up to that message.
- With or without this object, the forked session runs once the response arrives, so the client can prompt it without `session/load` or `session/resume`.
  A later load replays its history into it, and a later resume returns it. A load or resume with other settings (`cwd`, MCP servers, additional directories, or the session options in `_meta`) restarts it, as for any loaded session.

## Session rewind

AIR edits a user message by removing that message and everything after it from the provider's context, in the same session: same session id, no fork.
`_session/rewind` asks the agent for that, at a session cursor:

```json
{ "sessionId": "0f7c…", "cursorId": "before:<uuid of the user message>" }
```

The response is `{ "rewound": true }`, which means that the cut is live and persisted, or `{ "rewound": false, "reason": "<reason>" }` when the conversation was left as it was.
The client keeps its own history then.

- ACP v1 only. The agent advertises `sessionRewind` to a client that declares it, and then announces each `cursor_update` with the capabilities `{ "fork": {}, "rewind": {} }`, except a cursor whose resume point is before the newest compaction (`beforeCompaction`) and every cursor of a session whose context was cleared (`clearedContext`): those get `{ "fork": {} }`. Every other client gets `{ "fork": {} }` on all cursors, and the method is not found (`-32601`) for it. ACP v2 does not list `sessionRewind` and has no `_session/rewind`; it only honours a cut that v1 made.
- `cursorId` is one that the session announced with `rewind`: the cursor before a user message of its history. The first user message has no cursor, since Claude Code has no entry before it to resume at, so a client offers no edit for it.
- The adapter resumes the stored conversation of the session at the entry before the cursor's message (`resumeSessionAt`). The agent replaces its query with that resume and restores the model, mode, effort, agent and Fast mode as the user left them. Claude Code deletes nothing: the dropped entries stay in the transcript as an orphan branch, and the agent records the cut in `rewind.json` beside the session's `subagents/` directory before it replaces the query, and puts the file back as it was when the cut does not happen (`busy`, `backgroundWork` or `providerRefused` after the file was written). When putting it back fails, the request fails with an internal error instead of `rewound: false`: the rewind did not happen and its point could not be removed, so the next load of the session applies the cut. A failed cut then still resumes the conversation first, so the session can be prompted. A crash between the two leaves the point on disk: the next resume of the session applies the cut, and the client's next load replays the cut history.
- A live prompt is not reported to the client that sent it, so its cursor is anchored `after` the last entity the client holds. After a rewind it is the entity the client held before the removed message; if the agent holds no such record, the next prompt gets no cursor. When a turn reports no entity (it was cancelled or failed before any output, or it was a slash command), the next prompt's cursor has the same `after <entity>` anchor as the previous prompt's cursor, with a different `cursorId`: the client uses the latest.
- The cut also removes the cursors at and after it: the session no longer announces them, and a request that names one fails as an unknown cursor.
- The cut holds until the next prompt stores a branch from it. Until then, the agent applies `rewind.json` wherever it reads or resumes the session: a `session/load` (v1) or `session/resume` with a replay (v2) replays the history before the cut, with its cursors only; `_session/history_tail` gives the history before the cut, and a new or changed `rewind.json` makes the next tail read the history again; a restart of the query, a later load or resume, and a v2 resume continue at the cut; `session/fork` copies the history before it, also without a `cursorId`, and rejects a `cursorId` or `jetbrains.air.fork` message from the removed part with `-32602`. The first resume after that prompt removes the file. `session/options` neither reads nor writes it. When the cut cannot be prepared (the stored history or `rewind.json` cannot be read, or `rewind.json` is not a valid record), the load, resume, replay or fork fails with an internal error instead of using the whole conversation, and the client can retry; the point stays on disk.
- The cut holds until the next prompt stores a branch from it. Until then, the agent applies `rewind.json` wherever it reads or resumes the session: a `session/load` (v1) or `session/resume` with a replay (v2) replays the history before the cut, with its cursors only; `_session/history_tail` gives the history before the cut, and a new or changed `rewind.json` makes the next tail read the history again; a restart of the query, a later load or resume, and a v2 resume continue at the cut; `session/fork` copies the history before it, also without a `cursorId`, and rejects a `cursorId` or `jetbrains.air.fork` message from the removed part with `-32602`. The first resume after that prompt removes the file. `session/options` neither reads nor writes it. When the cut cannot be prepared (the stored history or `rewind.json` cannot be read, or `rewind.json` is not a valid record), the load, resume, replay or fork fails with an internal error instead of using the whole conversation; the point stays on disk. Repair a damaged `rewind.json` or its permissions before retrying.
- A rewind keeps the task list and the published session failures of the session. Its token totals start again, as they do after any restart of the query.
- No file change is reverted. The files stay as the removed turns left them.
- A prompt sent while the rewind runs waits for it, and runs on the rewound conversation.

| `reason`           | When                                                                                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `busy`             | Claude is working, a prompt is queued, Claude Code runs a cycle on its own, or a `/remote-control` command is in flight. AIR stops the turn before it sends the request.                    |
| `backgroundWork`   | A background task or subagent runs. Closing the query would end it.                                                                                                                         |
| `beforeCompaction` | The message is before the newest compaction of the conversation: Claude Code resumes from that compaction on and finds no entry before it.                                                  |
| `clearedContext`   | The session's context was cleared when a plan was accepted: the conversation went on in another Claude Code session.                                                                        |
| `providerRefused`  | Claude Code refused the cut, or the query could not restart with it. The agent resumed the conversation as it was, once, and the session can be prompted.                                   |
| `persistFailed`    | `rewind.json` could not be written. The conversation and the rewind point are unchanged: the query was not replaced. The transcript can gain the `last-prompt` line that any resume writes. |

When the removed message is the last user message, Claude Code also checks the removed range and refuses a cut that would remove what the client never saw, such as a message the session absorbed mid-turn.
The refusal is deterministic, so the agent never retries it.
If the recovery resume fails too, the request fails with an internal error, the session ends, and the client loads it again. When it fails because the account needs a sign-in, the request fails with `authRequired` and the session stays: the next prompt after the sign-in resumes it.

The request fails with `-32602` for:

- a `cursorId` that the session's history does not hold: an unknown id, an id that is no cursor, the first message, a message before the newest compaction when the history before it cannot be read (the fallback in `src/resumed-session.ts`), or one that an earlier rewind removed;
- a session id that names a subagent's child session.

A `sessionId` that is not held by the agent fails with `-32002`.

## Presentation hints

Each session mode and each value of the mode config option carries `_meta.jetbrains.air.kind`:

| Mode id             | Label              | `kind`        |
| ------------------- | ------------------ | ------------- |
| `default`           | Manual             | `standard`    |
| `acceptEdits`       | Accept edits       | `standard`    |
| `plan`              | Plan               | `plan`        |
| `auto`              | Auto               | `auto_review` |
| `bypassPermissions` | Bypass permissions | `full_access` |

The adapter sends the key only to an AIR client.

## Removed keys

These keys moved into the AIR namespace. The adapter sends the new key only to AIR, and the old key to no client.

| Old key                                                   | New key                                 |
| --------------------------------------------------------- | --------------------------------------- |
| `initialize._meta.goal`, `session_info_update._meta.goal` | `_meta.jetbrains.air.goal`, same shape  |
| mode `_meta.kind`, config option value `_meta.kind`       | `_meta.jetbrains.air.kind`              |
| tool call `_meta.contextCompaction`                       | `_meta.jetbrains.air.contextCompaction` |

The adapter does not send `_meta.claudeCode.title`, `claudeCode.subagent`, `claudeCode.skill`, or `claudeCode.skillPath` to any client.
AIR reads `_meta.jetbrains.air.commandTitle`, `subagent`, and `skill` instead.
The adapter also no longer sends the diff statistics `_meta.jetbrains.air.diffStats`.
