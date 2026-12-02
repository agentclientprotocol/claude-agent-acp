# Read a stored session

An ACP v1 or v2 client can poll `_session/read` while a terminal continues a Claude conversation. The adapter reads the transcript and its recorded subagents from disk. Claude Code and MCP servers stay in the writer process. The read sends ordinary `session/update` notifications and ends with a response.

Check `_meta.sessionRead.supported` in the initialize response. On v1 declare `clientCapabilities.session.cursors: {}` to receive read cursors. V2 supports them automatically.

1. Send `{"sessionId":"…","replayFrom":{"type":"start"}}`. Collect the replay and its root `cursor_update` with `capabilities.read`. On success, save the response's `cursorId` alongside the transcript. A session with no anchor returns `{}`. Poll it from the start until a cursor is available.
2. Send `{"sessionId":"…","replayFrom":{"type":"cursor","cursorId":"…"}}`. Append the updates and save the returned ID only after success. The cursor survives a reader restart with the same protocol, client capabilities, working directory and adapter version. An unchanged session returns the same ID. V2 sends the root `replay_complete` followed by a `session_info_update` with the current title. Apply the title even if the cursor stays the same. A null title clears the previous one. On v1, a change to an already replayed title invalidates the cursor.
3. If the read fails with `-32602` and `data.reason: "invalid_cursor"`, read from the start and replace the saved transcript on success. A rewind, compaction, or change to an already rendered tool call or subagent state can invalidate the prefix. On cancellation or a retryable read error, discard the staged updates and keep the last successful cursor.

Omitting `replayFrom` or setting it to `null` requests a full replay and returns `{}`. A v1 client without cursor support gets the same result from `start`. The optional absolute `cwd` overrides the working directory recorded in the root transcript for replay.

A missing transcript returns `-32002`. A session already open, opening, closing or being read on the same connection returns `-32600` with reason `session_already_open`. An unreadable history file returns `-32603` with reason `history_read_failed`. A read can also return a retryable error if the writer changes the history between the root and child scans.

## Polling cost and scope

A reader with a cached cursor for a root transcript checks the root file identity, size and timestamps, the rewind file, and the stored title when needed. When they match, it skips rendering history. This also covers sessions using Bash, PowerShell, Read, Write, Edit, Glob or Grep. Other tools can depend on child transcripts or workspace files, so their sessions take the full replay path. A reader restart, a pending rewind, or a change to the transcript or its title file also triggers full validation. A new or changed cursor is checked against a second render before delivery. Recorded children share the root request and can append independently. The unit of delivery is the whole suffix, including updates from recorded children. Clients can virtualize that history for display.

The title is the custom title from the transcript tail or `custom-title.json`, as in Claude’s session index. Otherwise it is the last `custom-title` record, or else the last `ai-title` record, of the whole captured transcript. The index reads only the first and last 64 KB of the file, so a large tool result would otherwise hide an unchanged title. The quiet check assumes the local filesystem updates file identity or timestamps on rewrites. The cursor describes the rendered transcript. For current session activity, AIR clients can use the [session index](air-extensions.md#session-index). For clients also talking to older adapters, a successful cursor request that returns `{}` means a full replay. Replace the saved view and clear the cursor.

A client switching from a live load to polling closes the session on its own connection and starts a fresh read.
