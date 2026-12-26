# Server Service

Runs your own code on the server, with pages, tools and saved progress.

**Adds:** `server-service`

| Tool | What it does |
|---|---|
| `service_call` | Call one function of a service. |
| `service_edit` | Replace a service's code. It stops following its git source. |
| `service_update` | Get a service's code from its git source, after checking who signed it. |
| `service_logs` | Read a service's latest log lines, oldest first. 50 unless you ask for more, up to 200. |
| `service_runs` | List runs that are waiting, or that finished after waiting. |

- The code is one module. It can export `tools()` to list its tools, one function per tool, and `fetch(request)` for its pages.
- A run that has to wait is saved as `PSB1` bytes and carries on after a restart. It has to say when with `at`, because nothing else can wake it yet. `fetch` can't wait. The latest 200 ended runs are kept.
- `service_edit` stops the service following its git source. `service_update` starts it again.
- `service_update` can't work until Core can get code from git. Until then it says so and changes nothing.
- With `runtime = "blood"` in its config, `code` is Blood instead, and runs as a program of its own. Only an owner of the network can write that. `ui_code` gives a service of either kind a screen in Blood. See `core/blood_runtime/README.md`.
