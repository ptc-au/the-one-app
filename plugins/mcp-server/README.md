# MCP Server

Adds the tools of any MCP server to your tool catalog.

**Adds:** `mcp-server`

| Tool | What it does |
|---|---|
| `mcp_server_refresh` | Get the server's list of tools again. |

- Works over HTTPS. Its list of tools is read again whenever its settings change. When that fails, `last_error` in its config says why.
- **stdio doesn't work yet.** Core can't start programs on a device.
- A tool name can have letters, digits, `_` and `-`, up to 64. Anything else becomes `_`, and a name that's taken gets a number. `renamed` in its config has the server's own names.
- Up to 500 tools are read, from at most 20 pages. `more` is true when there were more.
- `auth` sends the secret as `Bearer` in `Authorization`, or bare in any other header. If the secret already has its scheme in it, set `prefix` to `""`.
- Each call opens a new connection, so a server that keeps things in memory starts fresh every time.
- Every tool needs the `use` permission. A server's own "read only" label isn't trusted.
