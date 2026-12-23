# Claude Code

Runs sessions with the Claude Code CLI.

**Adds:** the `claude-code` session driver

**Needs:** `session`

- Runs `claude -p` over stream-json. Approvals go through stdin.
- The models and effort levels come from the CLI.
