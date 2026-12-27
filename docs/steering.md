# Session steering (ACP v1)

Check `_meta.steering.supported` on the initialize response. Send
`_session/steering` with a session ID and prompt blocks. This example keeps idle input with the client.

```json
{
  "sessionId": "session-id",
  "prompt": [{ "type": "text", "text": "Keep the example offline" }],
  "_meta": { "steering": { "idleBehavior": "promptRequired" } }
}
```

An `injected` outcome means the adapter queued the message for a running turn.
When idle, the example returns `promptRequired` with `reason: "noRunningTurn"`,
leaving the input with the client. Without that option the idle fallback starts
a prompt and returns `startedNewTurn`. Neither idle outcome carries a UUID.

## Optional fold notification

To learn when Claude Code picks up an injected message, set
`clientCapabilities._meta.steering.foldNotification` to `true` during initialization.
Check for `_meta.steering.foldNotification: true` in the response. Without this
negotiation the response and notifications stay unchanged.

An injected steer then returns the UUID used by Claude Code.

```json
{
  "outcome": "injected",
  "_meta": { "steering": { "uuid": "b8db8e66-4301-460e-8e98-614e26f76d19" } }
}
```

The adapter sends one notification on the first matching SDK echo or result
that names the message.

```json
{
  "jsonrpc": "2.0",
  "method": "_session/steering_folded",
  "params": { "sessionId": "session-id", "uuid": "b8db8e66-4301-460e-8e98-614e26f76d19" }
}
```

Match by session and UUID. The notification can arrive before the response.
A cancelled turn can end without a notification. A missing notification leaves
delivery unconfirmed. A notification confirms pickup only, without judging
whether the answer follows the input. Internal goal changes have no receipt.
