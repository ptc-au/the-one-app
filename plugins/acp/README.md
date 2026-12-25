# ACP

Runs sessions with any agent that speaks the Agent Client Protocol.

**Adds:** the `acp` session driver

**Needs:** `session`

- The device a session is on runs the agent, in `core/device_link/src/drivers.blood`. This plugin gives its name and settings.
- Set `command` and `args` in the session's options, like `opencode` and `["acp"]`.
