# ACP adapter for the Claude Agent SDK

[![npm](https://img.shields.io/npm/v/%40agentclientprotocol%2Fclaude-agent-acp)](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp)

Use [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview#branding-guidelines) from [ACP-compatible](https://agentclientprotocol.com) clients!

This tool implements an ACP agent by using the official [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview), supporting:

- Context @-mentions
- Images
- Tool calls (with permission requests)
- Compact file changes through the negotiated [AIR diff patch extension](docs/air-extensions.md#diff-patch)
- Following
- Edit review
- TODO lists
- Nested subagent transcripts
- Interactive (and background) terminals
- Custom [Slash commands](https://docs.anthropic.com/en/docs/claude-code/slash-commands)
- Client MCP servers, including the ones that the client serves over the ACP connection ([MCP-over-ACP](https://agentclientprotocol.com/rfds/mcp-over-acp), `"type": "acp"`). Where an organization's managed settings (`disableSideloadFlags`) keep them out, a session starts without them and says so in a notice
- An Ultracode session config option, which turns on Claude Code's dynamic workflows for every task. It appears when dynamic workflows are enabled and the model supports ultracode (any model with `xhigh` effort)
- `/mcp` in the chat: the MCP server status as a list. The adapter runs `/mcp reconnect`, `/mcp enable`, and `/mcp disable` through the SDK control API, because Claude Code refuses them in SDK mode. A reconnect of an ACP server that needs authentication starts MCP OAuth through URL elicitation
- `/plugin` (aliases `/plugins`, `/marketplace`) in the chat: the adapter runs `claude plugin …` for install, uninstall, enable, disable, update, and list, and `marketplace add|list|remove|update`, because Claude Code refuses `/plugin` in SDK mode, then reloads the session's plugins. It is not available in remote (`sdk-url`) sessions
- Prompt suggestions: the prompt that Claude Code predicts the user sends next, as ACP's unstable `prompt_suggestions_update`, for a client that advertises `session.promptSuggestions`
- Editing a user message in place: [`session/rewind`](docs/session-rewind.md), ACP's unstable session rewind, for an ACP v2 client that advertises `session.rewind`
- Session-scoped long-running goals for AIR through the [goal extension](docs/air-extensions.md#goal) under `_meta.jetbrains.air.goal`
- Structured errors, recovery, and warnings through the opt-in [session failure extension](docs/air-extensions.md#session-failure)
- Concrete model and effort defaults through the opt-in [recommended config value extension](docs/air-extensions.md#recommended-config-values)
- Tool permission presentation, editable choices, and durable effects through the [permission extension](docs/air-extensions.md#permission-presentation)
- One fact per field in every tool call report, as the [ACP tool call contract](docs/air-extensions.md#tool-call-contract) defines
- All AIR extensions, capabilities, and `_meta` keys: [AIR extensions](docs/air-extensions.md)

Learn more about the [Agent Client Protocol](https://agentclientprotocol.com/).

To try changes that have landed on `main` but are not released yet, install from the
`preview` channel — every push to `main` publishes one. See
[`docs/RELEASES.md`](docs/RELEASES.md#preview-releases).

```sh
npm install @agentclientprotocol/claude-agent-acp@preview
```

### Reuse an installed Claude Code with npm

With Node.js 22 or newer and a compatible Claude Code, you can skip the SDK's
Claude Code download. Check `minimumClaudeCodeVersion` in the adapter's
[`package.json`](package.json), then run this in a dedicated directory.

```sh
npm install --omit=optional @agentclientprotocol/claude-agent-acp
```

Run `node_modules/.bin/claude-agent-acp` with `CLAUDE_CODE_EXECUTABLE` set to
the path of your Claude Code executable. To switch back to the SDK's copy,
run `npm install --include=optional` there and unset `CLAUDE_CODE_EXECUTABLE`.

### Standalone executables

Each release attaches archives for Linux (glibc and musl), macOS and Windows, on
x64 and arm64, to its [GitHub release](https://github.com/agentclientprotocol/claude-agent-acp/releases).
They need no Node.js install. Each holds two files: `claude-agent-acp`, and the
Claude CLI (`claude`) it runs. Keep them in the same directory; a symlink to
`claude-agent-acp` elsewhere works. To use a Claude CLI you already have
instead, set `CLAUDE_CODE_EXECUTABLE`. On Alpine, install `libgcc` and
`libstdc++` first.

A CLI named with `CLAUDE_CODE_EXECUTABLE` must be Claude Code 2.1.327 or newer:
the adapter sends a session's MCP servers and settings to Claude Code over
stdin. With an older one, a session that has either does not start.

On Windows, point `CLAUDE_CODE_EXECUTABLE` at `claude.exe` or at the
`claude.cmd` that npm generates for a native Claude Code install. If you use a
custom batch file, set the variable to the path of the executable it launches.

To build one for your machine (needs [Bun](https://bun.sh)) and check it:

```sh
npm run build:binary
npm run smoke:binary            # add `-- --full` to drive a real session; needs a Claude login
```

### ACP v2 (Preview)

The adapter also serves [ACP v2](https://agentclientprotocol.com/protocol/v2/overview), which is in
Preview: a client that asks for protocol version 2 or later in `initialize` gets v2, and every other
client gets v1. v2 is not frozen yet, and this surface changes with it.

`CLAUDE_AGENT_ACP_PROTOCOL` limits the adapter to one version. With `v1`, a client that asks
for v2 is negotiated down to v1. With `v2`, the adapter rejects the `initialize` of a v1 client.
`auto`, the default, serves both.

On v2 the adapter serves the session baseline (`session/new`, `session/list`, `session/resume`
with replay, which `replay_complete` ends, `session/close`, `session/prompt`, `session/cancel`), `session/delete`,
`session/fork`, `session/status`, `session/options` (with initial `configOptions` on `session/new`,
`session/resume` and `session/fork`), `session/set_title`, [`session/rewind`](docs/session-rewind.md), additional directories, config options (the mode is one), plans, notices,
compaction, display terminals for commands, permission requests, elicitation, providers, auth, and
[subagents](docs/subagent-sessions.md). Steering is v1 only for now.

On v2, the `command` of a stdio MCP server must be an absolute path, such as `/usr/local/bin/npx`.
`session/new`, `session/resume` and `session/fork` fail with `-32602` for a relative one, such as
`npx`. A v1 client can still send one.

`session/prompt` takes an `idempotencyKey`: a prompt that a client sends again with the same key
is inserted once, and the retry gets the first `messageId`. The key is known for as long as Claude
Code stores the message, also after a restart. A prompt that Claude Code does not store, such as a
local command, keeps its key until `session/close` or the end of the connection.

The adapter reports token usage as the
[token usage RFD](https://agentclientprotocol.com/rfds/token-usage) describes: a `token_usage`
update per model call, and the total of the session with its subagents as `cumulativeUsage` on the
`usage_update` of a turn's end. A v1 client gets `token_usage` only when it declares
`clientCapabilities.session.tokenUsage`, and `usage` on the `session/prompt` response otherwise. The
calls of a subagent are reported when its run ends, on its own session, or on the root session for a
client without subagent sessions. Claude Code's internal calls, such as compactions and title
generation, count only in `cumulativeUsage`.

The end of a subagent's run also carries what the subagent used, in
`_meta.claudeCode.subagentUsage`: its `agentId`, the `toolUseId` of the call that ran it, and a
`models` list with the token counts per model, the advisor's included. It is on the `subagent_update`
that reports the end (and on v2 on the child's `state_update` too), on `subagent_state_update` for
AIR, and on a `tool_call_update` of the Agent or Task call for a client without subagent sessions.
As in `token_usage`, `inputTokens` includes the cached tokens. The counts run on when a SendMessage
resumes the subagent, so a later report replaces the earlier one, and they start when the session is
loaded. `cumulativeUsage` and `_meta.quota.model_usage` already count these tokens: do not add them
on top.

A client can [read and follow a stored session](docs/session-read.md) through `_session/read` while a terminal continues writing it.

The adapter announces two kinds of session cursor (`cursor_update`), both for `session/fork`, which
fails with `-32602` for any other `cursorId`:

- Before each user message that follows another entry of the conversation, live and in a replay.
  A fork with its `cursorId` copies the history before that message. On v2, for a client that
  declared `session.rewind`, the cursor also carries `rewind`:
  [`session/rewind`](docs/session-rewind.md) with its `cursorId` removes that message and
  everything after it from the session.
- At the end of the conversation, when a turn ends (on v2 before the `idle` state) and at the end
  of a replay. It is anchored `after` the last entity that the client holds. A fork with its
  `cursorId` copies the history up to that end, also after the session went on. The adapter
  announces none after work that stored nothing, such as a slash command (the last such cursor
  still names the end), after a compaction until the next reply, while the client holds no entity
  of the session, and in a `_session/read`.

A v1 client gets
cursors only when it declares `clientCapabilities.session.cursors`. A v1 replay (`session/load`)
anchors each cursor `before` its replayed user message. A live v1 prompt is not reported to the
client that sent it, so its cursor is anchored `after` the last agent message, thought, tool call or
compaction before it, with the same `cursorId` that a later replay issues. A session that was
resumed without a replay has no such entity, so its live prompts get no cursor until it replays.
When a v1 turn reports no entity (it was cancelled or failed before any output, or it was a slash
command), the next prompt's cursor has the same `after <entity>` anchor as the previous prompt's
cursor, with a different `cursorId`: the client uses the latest.

v2 is served by the v2 agent in `src/v2/`, which runs straight on Claude
Code instead of translating to v1. A v2 client that declares JetBrains AIR
(`_meta.jetbrains.air`) also gets the AIR extensions that ACP v2 does not cover.

### Trusted folders

The adapter starts Claude Code without its workspace trust dialog, as `claude -p` does. A session
applies the settings files of its `cwd` (`.claude/settings.json`, `.claude/settings.local.json`) and
runs the commands that they name, such as hooks and an `apiKeyHelper`. A client that has a trust
step of its own should send session requests only for a folder that the user trusts.

That includes `session/options`, which starts Claude Code in the folder to read its options. For
that start the adapter turns off hooks, MCP servers and the helper commands that the folder's
settings files name (`apiKeyHelper`, `customHeadersHelper`, `proxyAuthHelper`,
`awsCredentialExport`, `awsAuthRefresh`, `gcpAuthRefresh`, `otelHeadersHelper`). The rest of those
files applies, so this is a precaution and not a trust boundary.

## Contribution Policy

This project does not require a Contributor License Agreement (CLA). Instead, contributions are accepted under the following terms:

> By contributing to this project, you agree that your contributions will be licensed under the [Apache License, Version 2.0](https://www.apache.org/licenses/LICENSE-2.0). You affirm that you have the legal right to submit your work, that you are not including code you do not have rights to, and that you understand contributions are made without requiring a Contributor License Agreement (CLA).
