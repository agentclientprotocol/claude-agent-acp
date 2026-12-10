# Read a stored session

An ACP v1 or v2 client can poll `_session/read` while a terminal continues a Claude conversation. The adapter reads the transcript and its recorded subagents from disk. Claude Code and MCP servers stay in the writer process. The read sends ordinary `session/update` notifications and ends with a response.

Check `_meta.sessionRead.supported` in the initialize response. On v1 declare `clientCapabilities.session.cursors: {}` to receive read cursors. V2 supports them automatically.

1. Send `{"sessionId":"…","replayFrom":{"type":"start"}}`. Collect the replay and its root `cursor_update` with `capabilities.read`. On success, save the response's `cursorId` alongside the transcript. A session with no anchor returns `{}`. Poll it from the start until a cursor is available.
2. Send `{"sessionId":"…","replayFrom":{"type":"cursor","cursorId":"…"}}`. Append the updates and save the returned ID only after success. The cursor survives a reader restart with the same protocol, client capabilities, working directory and adapter version. An unchanged session returns the same ID. V2 sends the root `replay_complete` followed by a `session_info_update` with the current title. Apply the title even if the cursor stays the same. A null title clears the previous one. In a default read on v1, a change to an already replayed title invalidates the cursor; a [status read](#status-read) sends the title as v2 does.
3. If the read fails with `-32602` and `data.reason: "invalid_cursor"`, read from the start and replace the saved transcript on success. A rewind, compaction, or change to an already rendered tool call or subagent state can invalidate the prefix. On cancellation or a retryable read error, discard the staged updates and keep the last successful cursor.

Omitting `replayFrom` or setting it to `null` requests a full replay and returns `{}`. A v1 client without cursor support gets the same result from `start`. The optional absolute `cwd` overrides the working directory recorded in the root transcript for replay.

A missing transcript returns `-32002`. A session already open, opening, closing or being read on the same connection returns `-32600` with reason `session_already_open`. An unreadable history file returns `-32603` with reason `history_read_failed`. A damaged or unreadable `rewind.json` instead returns `-32603` without error data (`reason` or `retryable`), with instructions to repair the file or its permissions before retrying. A read can also return a retryable error if the writer changes the history in each of four renders of one read.

## Polling cost and scope

A reader with a cached cursor for a root transcript checks the root file identity, size and timestamps, the rewind file, and the stored title when needed. When they match, it skips rendering history. Most tools, MCP tools included, render from their stored input and result, so their sessions keep this quiet path. Agent and Task calls render from the subagent transcripts, and ExitPlanMode from whether its plan file still exists, so a default read of a session with one of them takes the full replay path. A [status read](#status-read) checks the subagent files instead. For a Skill call, an AIR client gets a link to its `SKILL.md`, so for such a client the reader also checks that file in the working directory and the home folder. A reader restart, a pending rewind, or a change to the transcript or its title file also triggers full validation. A new or changed cursor is checked before delivery. When the read inputs did not change after the render, the render is delivered. When the root only grew past the bytes that the render read, and those bytes are unchanged, the render is delivered too, and the next read renders the rest. Otherwise a second render must equal the first. When it does not, the read checks the second render in the same way, up to four renders. Recorded children share the root request and can append independently. The unit of delivery is the whole suffix, including updates from recorded children. Clients can virtualize that history for display.

The title is the custom title from the transcript tail or `custom-title.json`, as in Claude’s session index. Otherwise it is the last `custom-title` record, or else the last `ai-title` record, of the whole captured transcript. The index reads only the first and last 64 KB of the file, so a large tool result would otherwise hide an unchanged title. The quiet check assumes the local filesystem updates file identity or timestamps on rewrites. The cursor describes the rendered transcript. For current session activity, AIR clients can use the [session index](air-extensions.md#session-index). For clients also talking to older adapters, a successful cursor request that returns `{}` means a full replay. Replace the saved view and clear the cursor.

A client switching from a live load to polling closes the session on its own connection and starts a fresh read.

## Read subagents lazily

By default each read renders the root and the whole transcript of every subagent. A client with native subagent sessions can read the root with only the status of each subagent, and read the stream of one subagent when it needs it. The initialize response then has `_meta.sessionRead.subagents: {}` for the child read and `_meta.sessionRead.filters.subagents: {}` for the status read. V1 clients get them with the RFD form (`clientCapabilities.subagents`) or AIR's native subagent sessions. V2 clients always get them.

### Filters

The optional `filters` object of a read says what the read sends. Its only key is `subagents`: `"full"`, the default, or `"status"`. A read without `filters`, or with `filters.subagents: "full"`, is the default read and shares its cursor. The keys that an adapter supports are the keys of `_meta.sessionRead.filters` in its initialize response. A read with another key, or with another value of `subagents`, returns `-32602` with `data.reason: "unsupported_filter"` and the refused keys in `data.filters`, so that a client never gets more than it asked for. A cursor belongs to the filters of the read that returned it: a read with other filters refuses it as `invalid_cursor`. A read refuses a cursor of another session, of a read with other filters, or of a root read in a child read and the other way around, before it renders the history, so the refusal is fast also on a large session.

### Status read

Send `filters.subagents: "status"` with a root read:

```json
{ "sessionId": "…", "replayFrom": { "type": "start" }, "filters": { "subagents": "status" } }
```

The read renders the root history as a default read does, with the announcement of each child on its parent's stream: `subagent_spawned` for AIR clients on v1, `subagent_update` with `running` on the RFD form and on v2. It sends none of the end states that a default read sends after the history (`subagent_state_update` on v1 AIR, `subagent_update` with an end otherwise). The status update below holds the current state of each child. A child's stream gets at most the prompt of its launch, the lifecycle updates of its own children and, on v2, its `replay_complete`. No message or tool call of a child's own history is sent.

The read parses no child transcript. Of each child it reads the metadata file and the end of the transcript: the last 64 KB, or twice as many bytes each time while they do not hold a whole record with the model and the end of the last turn, up to 4 MB. A child whose metadata names a working directory, such as a worktree child, also has its transcript read up to the first line with a `cwd`. The transcript of a child that launched children is searched as bytes for the lines that name an Agent or Task launch: the launch calls, their results and the task notifications. Only those lines are parsed. The adapter keeps the places of those lines for each file, so a later read searches only the bytes appended since, also when they hold a new launch. A replaced or shortened file is searched again from the start, and so is a file whose found lines no longer start and end where they did. A file is also searched again from the start, once, when the metadata names a launch that the search did not find. Other rewrites in place, which keep every line in its place, are not noticed: Claude Code only appends to these transcripts. A v1 connection without native subagent sessions ignores `filters.subagents` and sends a default read.

After the replay and its cursor update, and before the title, each status read sends one update with the current status of every announced child. It is outside the cursor: it comes on every poll, also when the cursor stays the same, and replaces the previous one. The title follows it outside the cursor on v1 too, as on v2 in step 2 above: a null title clears the previous one.

On v2 the update is the custom variant `_subagent_status`, with the entries in `subagents`:

```json
{
  "sessionId": "<root>",
  "update": {
    "sessionUpdate": "_subagent_status",
    "subagents": [
      { "sessionId": "a1b2c3d4e5f6a7b8c", "state": { "state": "running" }, "size": 48211 }
    ]
  }
}
```

V1 has no custom update variants, so on v1 the update is a `session_info_update` with the same entries in `_meta.sessionRead.subagents`:

```json
{
  "sessionId": "<root>",
  "update": {
    "sessionUpdate": "session_info_update",
    "_meta": {
      "sessionRead": {
        "subagents": [
          {
            "sessionId": "a1b2c3d4e5f6a7b8c",
            "state": { "state": "running" },
            "background": true,
            "agentType": "general-purpose",
            "model": "claude-haiku-5",
            "updatedAt": "2026-12-01T10:15:02.120Z",
            "size": 48211
          },
          {
            "sessionId": "c3d4e5f6a7b8c9d0e",
            "parentSessionId": "a1b2c3d4e5f6a7b8c",
            "state": { "state": "idle", "stopReason": "end_turn" },
            "agentType": "Explore",
            "size": 9120
          }
        ]
      }
    }
  }
}
```

- `sessionId` is the child session id of the lifecycle updates: the agent id, or `<root>:replay-subagent:<launch id>` for AIR clients on v1. `parentSessionId` is absent for a child of the root.
- `state` uses the vocabulary of the lifecycle updates. On v1 AIR clients it is a string: `running`, `idle`, `completed`, `failed`, `cancelled` or `disconnected`. Otherwise it is a `subagent_update` state: `{"state":"running"}`, `{"state":"idle"}`, or `{"state":"idle","stopReason":"end_turn" | "cancelled" | "error"}`. The end comes from the last task notification of the child, then from a stop by the user, then from the result of a foreground launch. A background launch's result is no end. A launch whose parent cannot be restored, or a launch with neither a metadata file nor an end, is `disconnected` on v1 AIR clients. Without an end, a child is `idle` when the last user or assistant record of its transcript ends the turn, else `running`. An answer ends the turn with any stop reason except `tool_use` and `pause_turn`, such as `end_turn`, `max_tokens` or `refusal`. So do a record that no model wrote (model `<synthetic>`, such as an API error) and the successful result of a `SubagentHandback` call. `model` is the model of the last record that a model wrote. On the RFD form and v2 a full read reports such a child `idle` too. Past 4 MB without a whole record, a child is `running` with no `model` or `updatedAt`.
- `background`, `agentType` and `cwd` come from the metadata file. `model`, `updatedAt` (the `timestamp` of the last record) and `size` (bytes) come from the transcript. A child without a transcript yet has no `size`.

A child that continues after its end, such as one resumed by `SendMessage`, keeps its end in `state`, and its `size` and `updatedAt` grow. Compare `size` with the previous status to see new work. Because the cursor covers no end state and no title, a child that ends, a stop by the user and a title change keep the cursor valid. The next cursor read returns only new records and the current status. A cached status cursor also covers sessions with Agent and Task calls: it checks the metadata of every child and the file version of each child transcript. When only the transcripts of children that launched no children changed, the read does not render the history again: it reads the ends of those transcripts and sends the same cursor with the new status. The same holds for the transcript of a child that launched children while the lines that name its launches do not change: the launch calls, their results and the task notifications. When they change, the read renders the history again, because the launches are on that child's stream. A child transcript that is not a regular file, such as a symbolic link, gives no cached cursor.

Limits:

- A permission or input request of a child is not in any file, so the status cannot show that a child waits for the user.
- `running` cannot tell a child whose writer process died from one that still works.
- A status read places a nested child under the parent that its metadata file names in `parentAgentId`. Older Claude Code versions do not write that field, so a status read does not announce a nested child with such metadata, while a default read can show it.
- A status read finds a nested launch anywhere in its parent's transcript. A default read shows only the launches in the parent's active history, which starts after its last compaction. So a nested launch before that compaction is announced only by a status read, and its child read returns nothing.
- A status read sees a nested launch only through its metadata file. A launch without one, such as a launch that the permission classifier denied, is not announced to v1 AIR clients, which get it in a default read. The RFD form and v2 do not count it in the missing-history notice.
- The status read does not replay a child's `SubagentHandback` report on the parent stream. A foreground child's reply to its parent comes from its launch result.

### Child read

Send the root session and one child session id that the client got:

```json
{
  "sessionId": "<root>",
  "subagentSessionId": "a1b2c3d4e5f6a7b8c",
  "replayFrom": { "type": "start" }
}
```

The response and the updates are those of a root read, restricted to the child's stream: every update has the child's session id, including the `cursor_update` and, on v2, the `replay_complete`. They are the updates of that stream in a default read. A child read sends no title. The child id can be the agent id, the agent id with a `:generation:<n>` suffix of a live child, or AIR's `<root>:replay-subagent:<launch id>`. All ids of one child share its stream and cursor.

The cursor belongs to that child: its scope includes the stream, so a root cursor, or another child's, returns `invalid_cursor`. A root cursor is refused before the render, another child's only after it, because the read must find the child's stream first. A rewritten child transcript, such as after a compaction, invalidates it too. The read renders only the transcripts of the child and its ancestors, and of the children it launched. A child that sends or gets a `SendMessage` renders every transcript, because the messages link both streams. A cached child cursor checks the child's transcript, the subagent metadata and the root's rewind file. It skips the render when they are unchanged, unless the child made an Agent, Task, ExitPlanMode, SendMessage or Skill call.

A child that was just launched and has no transcript yet has no records on its stream: its read returns no cursor until the first record is written. Poll it from the start until then. Cached cursors of child reads and of root reads share one limit of 32 per connection; the oldest is dropped first, and its next read renders again.

An unknown child returns `-32002` with `data.reason: "subagent_not_found"`. Read the root again for the current children. A child read on a v1 connection without native subagent sessions returns `-32602` with `data.reason: "subagent_read_unsupported"`. A child read with `filters.subagents: "status"` returns `-32602` with `data.reason: "subagent_read_with_status"`.
