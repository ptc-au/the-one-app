# Session

A conversation with an agent on one of your devices.

**Adds:** `session`

| Tool | What it does |
|---|---|
| `session_send` | Send a message to the agent. If it's busy, the message waits its turn. Doesn't work yet without `signed`. |
| `session_read` | Read the conversation from its signed transcript. Pass the last seq as after to get what's new. |
| `handoff` | Move this session to another device, with its work and its conversation. |

- The device that runs a session runs its agent and signs its transcript. Core passes signed messages, answers and stops to it.
- `session_send` only takes a signed message. An agent can't give a task to another agent yet: Core can't ask a device to sign for a plugin.
- Only a person can move a session, and not while it's running.
- Contract: `SessionDriver` is how a plugin adds an agent. Transform: `session.carry` moves a session's work. It sets `cwd` to the folder on the new device and `carried` to true.
