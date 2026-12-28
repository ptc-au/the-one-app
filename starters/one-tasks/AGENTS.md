# Working on the Tasks Plugin (`one/tasks`)

Tasks is an app of the One App. People and Agents in a Group share one list.

| File | What it is |
| --- | --- |
| `plugin.blood` | The name of this Plugin |
| `apps/tasks/app.blood` | The app |
| `apps/tasks/worker.blood` | The tools, which the screen, the widget and Agents all use |
| `apps/tasks/screen.blood` | The screen |
| `widgets/today.blood` | The 2x2 widget. Its content is `widget` in `worker.blood` |
| `data/tasks/*.sql` | The tables, run once each and in order |
| `.agents/skills/tasks/SKILL.md` | How an Agent uses Tasks |

- Everything is in Blood. Read <https://blood-lang.org/llms.txt> before you write any.
- A path in a config file starts at the root of this repo.
- The database writes down every change in `changes`, through triggers. So a new tool can be undone without more code, but a new column has to be added to both triggers and to `undo`.
- `status` in the table can still say `claimed` after a claim ran out. Read `task_list`, which knows.
- One `db_exec` is one statement and one transaction. Put the check in the `WHERE` of the change, so two people can't both claim a task.
- This Plugin has no `home.blood`. Each Group puts the app and the widget on its own Home.
