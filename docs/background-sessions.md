# Background sessions

By default the adapter runs Claude Code as its child process. A session's running turn, its cron jobs and its background commands end with the adapter, for example when a gateway in front of it restarts.

With `CLAUDE_AGENT_ACP_BACKGROUND=1`, Claude Code's own background service (`claude --bg`) runs each session, and the adapter attaches to it. The session goes on without the adapter. The next adapter that resumes it continues the live turn, its open permission requests included. `claude agents` lists the same sessions. The mode is off by default and works for ACP v1 and v2.

## How it works

The Agent SDK can only talk to a Claude Code process that it starts, so it cannot attach to a background session. The adapter starts each session with a small plugin, whose hooks and module speak to the adapter over a Unix socket. The socket and the plugin are in `$CLAUDE_CONFIG_DIR/acp-background`, which only the user can read. A session has one adapter at a time: a second one that resumes the session is refused.

- `session/new` starts the session, `session/resume` attaches to it and starts it again if it stopped, `session/close` detaches, and `session/delete` stops and removes it.
- A permission request waits while no adapter is attached. One for an `ask` rule of the user's settings is denied after 19 minutes.
- An MCP server that the client serves over ACP reaches the session through a relay process. A request waits while no adapter is attached. A tool call that an adapter took and did not answer is not sent again.

## Requirements

- Linux or macOS (only Linux is tested), and a Claude Code that supports `claude --bg` and plugin modules.
- The working directory is trusted: Claude Code does not ask in the background. It also refuses the home directory itself as the working directory of a background session.

## Differences

- An image in a prompt is stored as a file, and Claude reads it with a tool call. The history shows the path.
- A prompt has the id that Claude Code gives it. A prompt sent again with the same `idempotencyKey` is recognized only until the adapter restarts.
- A background command is not listed as background work of the session. A subagent is.
- These fail with an error that names the mode: Fast mode, ultracode, a change of provider, turning an MCP server on or off, reconnecting it or signing in to it, reloading plugins, and Remote Control.
- An MCP App page's call with `checkPermissions: true` is decided as Claude's own call. For a tool that only pages have, the adapter asks the user where no rule decides, and settings hooks do not see the call.
- A page's result over Claude Code's size limit for MCP output is a note that names the file it went to.
- `_meta.claudeCode.options` takes only `model`, `agent`, `allowedTools`, `disallowedTools` and `additionalDirectories`. A session with another option is refused.
