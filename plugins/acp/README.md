# ACP

Runs threads with any agent that speaks the Agent Client Protocol.

**Adds:** the `acp` thread driver

**Needs:** `thread`

- The device a thread is on runs the agent, in `core/device_link/src/drivers.blood`. This plugin gives its name and settings.
- Set `command` and `args` in the thread's options, like `opencode` and `["acp"]`.
