# Schedule

Sends a signed prompt to an agent at a set time.

**Adds:** `schedule`

**Needs:** `session`

| Tool | What it does |
|---|---|
| `schedule_task` | Send a prompt to an agent later, once or again and again. |
| `schedule_get` | Show what a schedule sends, when it runs next, and how the last run went. |
| `schedule_set` | Change a schedule. It has to be signed again. |
| `schedule_pause` | Pause or resume a schedule. |
| `schedule_run_now` | Send the prompt now. The next planned run doesn't change. |

- The owner signs the words, the agent, the device and the time together. Any change has to be signed again.
- It starts a new session each time, unless you give it one.
