# ACP

Runs sessions with any agent that speaks the Agent Client Protocol.

**Adds:** the `acp` session driver

**Needs:** `session`

- Runs any agent that speaks the Agent Client Protocol over stdio. Set `command` and `args` in the session's options, like `opencode` and `["acp"]`.
- It only ever allows a request once, never always.
