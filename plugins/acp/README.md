# ACP

Runs sessions with any agent that speaks the Agent Client Protocol.

**Adds:** the `acp` session driver

**Needs:** `session`

- Runs any agent that speaks the Agent Client Protocol over stdio. Set `command` and `args` in the session's options, like `opencode` and `["acp"]`.
- `mode` is `full-access`, the default, where the driver says yes to each request, `auto-accept-edits`, where it says yes to edits only, or `approval-required`, where the person answers.
- When an agent asks a question with choices, the question is shown as text and its prompt is closed. Answer in your next message.
- It allows a request once, never always. Only `full-access` may pick "always", when an agent offers nothing else.
