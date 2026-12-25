# Antigravity

Runs sessions with the Antigravity CLI.

**Adds:** the `antigravity` session driver

**Needs:** `session`

- Runs `agy acp`, which speaks the Agent Client Protocol. Sign in first with `agy login`.
- The models and their effort levels come from the CLI.
- `mode` picks one of Antigravity's own modes: `approval-required` is its default mode, `auto-accept-edits` is accept edits, and `auto` and `plan` keep their names. Antigravity has no `full-access` mode, so in that mode, which is the default, the driver says yes to each request.
- The session's instructions are added to the system prompt.
- It allows a request once, never always. Only `full-access` may pick "always", when an agent offers nothing else.
- When Antigravity asks a question with choices, the question is shown as text and its prompt is closed. Answer in your next message.
