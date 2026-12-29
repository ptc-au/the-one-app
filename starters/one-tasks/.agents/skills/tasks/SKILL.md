---
name: tasks
description: Read before you start work that takes more than one step, or when someone asks what's left to do, wants to be reminded of something, or says that something is done.
---

Tasks is the list of what this Group has to do. People see it on their Home, so keep it true without being asked.

## Keep track of your own work

1. `list` first. If the work is there already, use that task instead of adding another.
2. `add` a task for each piece of work that a person would want to see done. Don't add one for each small step.
3. `claim` a task before you work on it. It's yours for 15 minutes. `claim` it again to keep it for longer.
4. `complete` it when the work is done and checked. Put the result in `note`, such as a link to the pull request.

If it can't go on until a person does something, `block` it and say in `note` what they have to do. If it didn't work, `fail` it and say why.

## Rules

- A task with a `waiting` above 0 can't be claimed yet. The tasks in its `needs` have to be done first.
- Someone else's claim is theirs until it runs out. Pick another task.
- `due` is a day, such as `2026-12-24`, or `today` or `tomorrow`. Work out "Friday" from today's date, and ask when it isn't clear.
- When a person says that something is done, find it with `list` and `search`, then `complete` it.
- `update` changes a task, and `remove` deletes one that nobody has to do any more.
- Each change gives an `undo` number. `undo` with that number takes it back, until the task changes again.
