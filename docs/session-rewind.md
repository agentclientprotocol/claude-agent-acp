# Session rewind

`session/rewind` removes a user message and everything after it from a session, as the unstable ACP [session rewind RFD](https://agentclientprotocol.com/rfds/session-rewind) defines.
The session keeps its id. A client uses it to let the user edit an earlier message: it rewinds to the cursor before the message, then sends the new prompt.

AIR clients can still call the older [`_session/rewind`](air-extensions.md#session-rewind) extension on ACP v1, which refuses where this method stops work.

## Capability

- The client opts in with `session.rewind` in its capabilities: `clientCapabilities.session.rewind` on ACP v1, together with `session.cursors`, and `capabilities.session.rewind` on ACP v2.
- The agent has no capability of its own. For a client that opted in, it adds `rewind` to the `capabilities` of each cursor that the method accepts: the cursor before a user message (`before:<uuid>`), live and in a replay. A replayed cursor whose resume point is before the newest compaction gets `fork` alone, and so does the cursor at the end of the conversation.
- Every other client gets no `rewind` on its cursors, and the method is not found (`-32601`).

The first user message has no cursor, since Claude Code has no entry before it to resume at. A client offers no edit for it.

## Request

```json
{ "sessionId": "0f7c…", "cursorId": "before:<uuid of the user message>" }
```

The response is `{}`. The cut is then live and persisted: a replay and a fork see the rewound history.
The agent does these steps in order before it answers:

1. It cancels the session's work, as `session/cancel` does. On v1 a running prompt ends with the `cancelled` stop reason. On v2 the session goes `idle` with `stopReason: "cancelled"`.
2. It replaces the session's query with one that resumes the stored conversation at the entry before the cursor's message (`resumeSessionAt`). Claude Code cuts a conversation only when it resumes it. The new query has the model, mode, effort, agent and Fast mode as the user left them.
3. The old query ends, and with it every background command and subagent of the session, also one that the remaining history started. Claude Code cannot keep them running across the cut. The agent reports their end, see [Background work](#background-work).
4. It sends `session_rewound` with the `cursorId`. The client removes every entity after the cursor's position. For a v1 cursor that is anchored `after` an entity, that includes the client's own copy of the prompt that followed and of every later one.

Also:

- A prompt sent while the rewind runs waits for it, and runs on the rewound conversation. A config option change sent meanwhile lands on the new query.
- Claude Code deletes nothing: the removed entries stay in the transcript as an orphan branch, and the agent records the cut in `rewind.json` beside the session's `subagents/` directory. The cut holds across a restart of the adapter. [`_session/rewind`](air-extensions.md#session-rewind) describes how each read and resume of the session applies that file.
- File changes are not reverted. The files stay as the removed turns left them.
- The agent does not pass `resumeDropsTurn`, which `_session/rewind` uses to make Claude Code refuse a cut that removes entries the client never saw. `session/rewind` removes everything after the cursor.

## Background work

The end of the old query ends the session's background work. The agent reports it before `session_rewound`.
On v2 the agent closes the old Claude Code process once the new query started. It waits for the exit of that process, for at most 10 seconds, before it sends `session_rewound` and responds. On v1 it closes the old process before it starts the new query, and does not wait for the exit.

- The display terminal of a command that went to the background exits.
- On v1, a [subagent session](subagent-sessions.md) that still ran is `idle` with no stop reason.
- On v2, a subagent that still worked is `idle` with the `cancelled` stop reason, and a background tool call is `cancelled`.

## Cursors after a rewind

- The cursor of the rewind and every cursor that the session announced after it are gone. A request that names one fails with `-32602`.
- The client drops the cursors that are anchored to a removed entity when it applies `session_rewound`. On v1, a turn that reported nothing leaves the cursor of the next turn anchored `after` an entity that stays. The agent clears such a cursor with a `cursor_update` whose `capabilities` is `null`, right after `session_rewound`.
- On v1, the cursor of the next prompt is anchored `after` the entity that the client held before the removed message. If the agent holds no such record, for example after the session was resumed without a replay, the next prompt gets no cursor.
- A compaction after a cursor was announced moves the cursor's resume point out of what Claude Code can resume. The client still holds the cursor with `rewind`, and a rewind to it fails with `-32602`.

## Errors

| Code     | When                                                                                                                                                                                                                                                 |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-32601` | The client did not declare `session.rewind`, or on v1 did not declare `session.cursors` with it.                                                                                                                                                     |
| `-32602` | The `cursorId` is not a rewind position of the session: an unknown id, an id that is no cursor, the cursor at the end of the conversation, one that an earlier rewind removed, or one before the newest compaction. Also a subagent's child session. |
| `-32002` | The agent does not hold the session.                                                                                                                                                                                                                 |
| `-32603` | The cut did not happen, and a retry can succeed. See below.                                                                                                                                                                                          |

The agent resolves the cursor after it cancelled the session's work.
So a request that fails with `-32602` for its cursor has cancelled that work, as a `session/cancel` would have. The query was not replaced.

`-32603` means one of:

- Claude Code started a cycle on its own while the rewind ran, such as after a background task ended. Try again.
- The new query could not start at the cursor. On v2 the session keeps its query, and its background work goes on. On v1 the old query is closed by then, so the background work ended, and the agent resumes the conversation as it was. If that resume fails too, the session ends and the client loads it again. When it fails because the account needs a sign-in, the request fails with `authRequired` and the session stays: the next prompt after the sign-in resumes it.
- `rewind.json` could not be written. The query was not replaced.
- The rewind did not happen, but `rewind.json` could not be put back as it was. The next load of the session applies the cut.
