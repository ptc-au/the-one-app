# Session

A conversation with an agent on one of your devices.

**Adds:** `session`

| Tool | What it does |
|---|---|
| `session_send` | Send a message to the agent. If it's busy, the message waits its turn. |
| `session_read` | Read the conversation from its signed transcript. Pass the last seq as after to get what's new. |
| `session_approve` | Allow or deny something the agent asked to do. Only a person can use this. |
| `session_interrupt` | Stop what the agent is doing now. |
| `delegate_task` | Give a task to another agent in its own session. Its answer comes back here as a message. |
| `handoff` | Move this session to another device, with its work and its conversation. |

- One job, `session.pump`, talks to the driver and saves after every step, so a turn outlives a restart.
- Only a person can approve a request, and they sign exactly what they were shown.
- The transcript is signed by the device that runs the session.
- After a handoff or a change of driver, the new agent gets the conversation so far.
- Hooks: `session.turn.before` can stop a turn. Transforms: `session.prepare`, `session.context` and `session.carry`.
