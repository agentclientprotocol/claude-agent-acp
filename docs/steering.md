# Session steering (ACP v1)

Steering sends a message into a running turn, so a client can correct Claude
without cancelling the turn. The agent supports it when the `initialize` response
has `_meta.steering.supported: true`. ACP v2 needs no extension: a `session/prompt`
sent during a turn steers it.

## Request

```json
{
  "sessionId": "session-id",
  "prompt": [{ "type": "text", "text": "Keep the example offline" }],
  "_meta": { "steering": { "idleBehavior": "promptRequired" } }
}
```

`idleBehavior` is optional. Any value other than `promptRequired` is refused with
`invalidParams`.

Claude Code takes the message in at the next tool boundary. If no tool call follows,
it answers the message after the current reply. While a permission request or an
elicitation is open, the message waits for the running work to end.

## Outcomes

| Outcome          | Meaning                                                                                                                                  |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `injected`       | The message is in the input queue of Claude Code. Claude may not have read it yet.                                                       |
| `startedNewTurn` | No turn was running, so the agent started one with the message.                                                                          |
| `promptRequired` | No turn was running and the client set `idleBehavior: "promptRequired"`. The message was not used. Comes with `reason: "noRunningTurn"`. |

## Fold notification

`injected` does not say when Claude Code takes the message in, or whether it does.
A client that needs to know sets
`clientCapabilities._meta.steering.foldNotification: true` in `initialize`. The agent
confirms with `_meta.steering.foldNotification: true` in the response. For other
clients nothing changes.

An `injected` response then carries the UUID of the message:

```json
{
  "outcome": "injected",
  "_meta": { "steering": { "uuid": "b8db8e66-4301-460e-8e98-614e26f76d19" } }
}
```

When Claude Code takes the message in, the agent sends one notification:

```json
{
  "jsonrpc": "2.0",
  "method": "_session/steering_folded",
  "params": { "sessionId": "session-id", "uuid": "b8db8e66-4301-460e-8e98-614e26f76d19" }
}
```

- The notification means that the message is in the conversation. It does not mean
  that Claude followed it.
- It can arrive before the `injected` response.
- After `session/cancel`, a message that Claude Code had not taken in is dropped and
  gets no notification. One that it had already taken in can still get it, even after
  the `session/prompt` response.
