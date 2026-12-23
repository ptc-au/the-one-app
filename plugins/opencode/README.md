# OpenCode

Runs sessions with the OpenCode CLI.

**Adds:** the `opencode` session driver

**Needs:** `session`

- Runs `opencode run --format json`.
- It can't ask for approval. OpenCode's own settings decide what's allowed. To approve each step, use `acp` with `opencode acp`.
