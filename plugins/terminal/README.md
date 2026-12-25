# Terminal

A shell on one of your devices.

**Adds:** `terminal`

| Tool | What it does |
|---|---|
| `terminal_spawn` | Start the shell. If it's already running, this returns the running one. |
| `terminal_write` | Type into the shell. End with \r to press Enter. |
| `terminal_read` | Read new output, and the screen as it is now. Pass the last `next` as `after`. |
| `terminal_resize` | Change how many columns and rows the shell has. |
| `terminal_close` | Stop the shell and everything running in it. |

- `terminal_spawn` only starts a new shell when the old one has stopped or its device doesn't know it any more. If it can't tell, it gives the error.
- None of these tools work until Core can reach a device's shells. Until then they say so.
- There is one permission, `use`. A shell's screen can show secrets, so there is no read-only role.
