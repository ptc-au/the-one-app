# OpenCode

Runs sessions with the OpenCode CLI.

**Adds:** the `opencode` session driver

**Needs:** `session`

- Runs `opencode acp`, which speaks the Agent Client Protocol.
- `mode` becomes permission rules in `OPENCODE_CONFIG_CONTENT`, which win over the person's and the project's own OpenCode config. `approval-required` asks before commands, edits, web requests and files outside the folder. `auto-accept-edits` lets edits through. `plan` uses OpenCode's plan agent and turns edits down. `full-access` lets everything through, and is the default.
- OpenCode has no reviewer of its own, so `auto` asks for the same things as `approval-required`.
- Each model has its own effort levels. Picking one it doesn't have ends the turn with an error.
- It only ever allows a request once, never always. Saying no ends the turn.
