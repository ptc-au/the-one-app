---
name: automations
description: Read when someone wants something done at a set time or whenever something happens, or asks what runs by itself, why it didn't run, or to pause it.
---

An automation runs one tool of a Plugin, at a set time or after an event. Each one is a file in `automations/` of a Plugin's repo.

## See and change what runs

- `list` says when each automation runs, whether it's on and how it went last time (`last_status`, and `last_error` when it failed). `next_at` is when it runs next.
- It runs as whoever turned it on, on their clock.
- `pause` and `resume` turn one off and on. Say the full `id`, such as `one/automations:example`.
- `run` does the work now, for real. Only use it when the person asked for that.

## Make one

1. Pick the tool that does the work, such as `one/tasks:list`. If no Plugin has one, add the tool first.
2. Write `automations/<name>.blood` in that Plugin's repo:

   ```blood
   Automation {
       id: "finance-replies"
       name: "Look for finance's replies"
       schedule: "0 16 * * 1-5"
       action: "ptc/claims:check_replies"
   }
   ```

3. Use `event: "repo.pushed"` instead of `schedule` to run it after an event. It's one or the other.
4. Commit, push, and check with `list` that it's there and that `when` says what the person meant.

A schedule has five parts: minute, hour, day of the month, month, day of the week. Ask which days when someone only says "every morning".
