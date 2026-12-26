# Thread

A conversation with an agent on one of your devices.

**Adds:** `thread`

| Tool | What it does |
|---|---|
| `thread_send` | Send a message to the agent. If it's busy, the message waits its turn. Doesn't work yet without `signed`. |
| `thread_read` | Read the conversation from its signed transcript. Pass the last seq as after to get what's new. |
| `thread_handoff` | Move this thread to another device, with its work and its conversation. |

- The device that runs a thread runs its agent and signs its transcript. Core passes signed messages, answers and stops to it.
- `thread_send` only takes a signed message. An agent can't give a task to another agent yet: Core can't ask a device to sign for a plugin.
- Only a person can move a thread, and not while it's running.
- Contract: `ThreadDriver` is how a plugin adds an agent. Transform: `thread.carry` moves a thread's work. It sets `cwd` to the folder on the new device and `carried` to true.
