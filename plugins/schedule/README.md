# Schedule

Sends a signed prompt to an agent at a set time.

**It can't work yet.** Core can't ask a device to sign for a plugin, and neither Core nor a device takes a signed `ScheduledPrompt`. Until they do, `schedule_task` and `schedule_set` say so and change nothing.

**Adds:** `schedule`

**Needs:** `session`

| Tool | What it does |
|---|---|
| `schedule_task` | Send a prompt to an agent later, once or again and again. Doesn't work yet. |
| `schedule_get` | Show what a schedule sends, when it runs next, and how the last run went. |
| `schedule_set` | Change a schedule. It has to be signed again. Doesn't work yet. |
| `schedule_pause` | Pause or resume a schedule. Doesn't work yet: there are none to pause. |
| `schedule_run_now` | Send the prompt now. The next planned run doesn't change. Doesn't work yet. |

- The owner signs the words, the agent, the device and the time together. Any change has to be signed again. Nothing is made until it's signed.
- It starts a new session each time, unless you give it one. If the prompt can't be sent, that session is deleted again and `last_error` says why.
- One that comes back from the archive carries on, unless it was paused or its time has passed.
