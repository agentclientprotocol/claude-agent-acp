# MCP Apps

An MCP server can give a tool a page that the client shows with the tool's result ([MCP Apps, SEP-1865](https://github.com/modelcontextprotocol/ext-apps)). Claude Code holds the connection to the session's MCP servers, so a client cannot get the page itself. The adapter passes what a page needs through Claude Code, on ACP v1 and v2.

The names and shapes are those of [#1718](https://github.com/agentclientprotocol/claude-agent-acp/pull/1718), which describes them in full, and of [codex-acp #813](https://github.com/agentclientprotocol/codex-acp/pull/813).

## Capability

The client declares `mcpApps: { "version": 1 }` in the `_meta` of its capabilities. The adapter answers in the `_meta` of its own (`agentCapabilities` in v1, `capabilities` in v2), with the names of its methods.

## The page of a tool call

A client that declared the capability gets a `tool_call_update` with `_meta.mcpApp` after the result of a tool that has a page: `{ version, server, tool, resourceUri, toolResult }`. `toolResult` is the MCP `CallToolResult` for the page, and is left out when it is longer than 1,000,000 characters. A subagent's calls and a replayed history carry no `_meta.mcpApp`, and nor does a call whose name fits the tools of two servers.

## Methods

Each request names an open session. `server` is the server's name, or the form of it that Claude Code puts in a tool's name (`mcp__<server>__<tool>`).

| Method                        | Parameters                                                       | Result                                                                                                                                                  |
| ----------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `_session/mcp/resources/read` | `sessionId`, `server`, `uri`                                     | The server's `resources/read` result. Only a `ui://` resource can be read.                                                                              |
| `_session/mcp/tools/call`     | `sessionId`, `server`, `name`, `arguments?`, `checkPermissions?` | The server's `tools/call` result, for the page. Claude does not see the call or its result.                                                             |
| `_session/mcp/tools/list`     | `sessionId`, `server`                                            | `tools`: the `name`, `description`, `annotations` and `ui` (such as `visibility`) of each. The answer waits up to 5 s for a server that still connects. |

**Without `checkPermissions: true`, a page's call runs with no permission check**, also where the user's rules deny the tool. With it, Claude Code decides the call as Claude's own, and asks through `session/request_permission` where it would ask. A Claude Code that cannot check refuses the call. If one of the user's own PostToolUse hooks runs for the tool, Claude Code leaves `structuredContent`, `_meta` and `isError` out of a checked result.

The client has these duties:

- The page is untrusted third-party HTML. Show it in a sandbox, and apply the `ui.csp` that its resource declares.
- Let a page call only the tools of its own server, and none whose `ui.visibility` leaves out `app`. The adapter does not check this, because it does not know which page asks.
