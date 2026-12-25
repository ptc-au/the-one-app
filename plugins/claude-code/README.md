# Claude Code

Runs sessions with the Claude Code CLI.

**Adds:** the `claude-code` session driver

**Needs:** `session`

- Runs `claude -p` over stream-json, with partial messages on, so text and thinking arrive as they're written.
- Starts with an `initialize` request. It adds the session's instructions to the system prompt, and its answer lists the models and their effort levels.
- Each `can_use_tool` request becomes an approval, and the answer goes back on stdin.
- `mode` sets Claude Code's permission mode: `approval-required` is `manual`, `auto-accept-edits` is `acceptEdits`, `full-access` is `bypassPermissions`, and `auto` and `plan` keep their names. `full-access` is the default.
