# Codex

Runs sessions with the Codex CLI.

**Adds:** the `codex` session driver

**Needs:** `session`

- Runs `codex app-server`, because `codex exec` can't ask for approval.
- The models and their effort levels come from the CLI.
- `mode` sets the sandbox and when Codex asks. `approval-required` can only read until the person says yes. `auto-accept-edits` can change files in the folder. `full-access` has no sandbox and never asks, and is the default. `plan` is as strict as `approval-required`.
- The person answers every approval, except in `auto`, where Codex's own reviewer does.
- When Codex asks for more access, a yes gives it what it asked for until the turn ends.
