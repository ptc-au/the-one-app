# Server Service

Runs your own code on the server, with pages, tools and saved progress.

**Adds:** `server-service`

| Tool | What it does |
|---|---|
| `service_call` | Call one function of a service. |
| `service_edit` | Replace a service's code. It stops following its git source. |
| `service_update` | Get a service's code from its git source, after checking who signed it. |
| `service_logs` | Read a service's latest log lines, oldest first. |
| `service_runs` | List runs that are waiting, or that finished after waiting. |

- The code is one module. It exports `tools()` to list its tools, one function per tool, and `fetch(request)` for its pages.
- A run that has to wait is saved as `PSB1` bytes and carries on after a restart.
- `service_edit` stops the service following its git source. `service_update` starts it again.
