# MCP Server

Adds the tools of any MCP server to your tool catalog.

**Adds:** `mcp-server`

| Tool | What it does |
|---|---|
| `mcp_server_refresh` | Get the server's list of tools again. |

- Works over HTTPS or stdio. Its list of tools is read again whenever its settings change.
- Each call opens a new connection, so a server that keeps things in memory starts fresh every time.
- Every tool needs the `use` permission. A server's own "read only" label isn't trusted.
