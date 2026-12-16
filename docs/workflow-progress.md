# Workflow progress on ACP v2

On a Workflow tool call, read the optional `_meta.claudeCode.workflow` after applying the
usual v2 metadata patch. Each value replaces the previous snapshot. An omitted key in a
progress patch leaves the stored metadata unchanged. Clients can still display the same
title, Markdown and status without using this extension.

```json
{
  "runId": "wf1",
  "description": "Count: three",
  "usage": { "tokens": 29282, "toolCalls": 1, "durationMs": 2806 },
  "phases": [{ "index": 1, "title": "Count" }],
  "agents": [{ "label": "three", "state": "start", "phaseIndex": 1, "attempt": 1 }]
}
```

The enclosing tool call identifies the card. `runId` is the SDK task ID. The description,
summary and usage are optional. Match each agent's optional `phaseIndex` to a phase's
`index`. Keep agents without a matching phase. Both arrays can be empty when no details
are available. A report without a phase list retains the last reported list.

The adapter preserves the SDK state string (for example, `start` or `done`). An agent
may include `attempt`, `tokens`, `toolCalls`, `durationMs`, `lastToolName` and
`lastToolSummary`. The snapshot omits prompt and result previews. These labels and
summaries are session data. Display them as untrusted text.
