# MCP Apps

An MCP server can give a tool a page that the client shows with the tool's result ([MCP Apps, SEP-1865](https://github.com/modelcontextprotocol/ext-apps)). Claude Code holds the connection to the session's MCP servers, so a client cannot get the page itself. The adapter passes the three requests that a page needs through Claude Code, on ACP v1 and v2.

Check `_meta.mcpApps` in the initialize response. Each request names an open session.

| Method                       | Parameters                                 | Result                                                                                                                                                                                                                     |
| ---------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `_session/mcp/tools`         | `sessionId`                                | `servers`: each server that has a tool with a page, with its tools. `_meta` of a tool holds its MCP Apps members, such as `ui.resourceUri` and `ui.visibility`. The answer waits up to 5 s for servers that still connect. |
| `_session/mcp/read_resource` | `sessionId`, `server`, `uri`               | The server's `resources/read` result. Only a `ui://` resource can be read.                                                                                                                                                 |
| `_session/mcp/call_tool`     | `sessionId`, `server`, `tool`, `arguments` | The server's `tools/call` result, for the page. Claude does not see the call or its result.                                                                                                                                |

A tool call report names its tool as `mcp__<server>__<tool>`, where each character of the server's name other than a letter, a digit, `_` and `-` is `_`.

The client has these duties:

- The page is untrusted third-party HTML. Show it in a sandbox, and apply the `ui.csp` that its resource declares.
- Let a page call only the tools of its own server, and none whose `ui.visibility` leaves out `app`. The adapter does not check this, because it does not know which page asks.
- A page's call asks for no permission. Ask the user first if the client needs that.
