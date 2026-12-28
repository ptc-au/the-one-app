# Working on the Automations Plugin (`one/automations`)

Automations is an app of the One App. It shows what runs by itself in a Group, and pauses, resumes and runs it.

| File | What it is |
| --- | --- |
| `apps/automations/worker.blood` | The tools |
| `apps/automations/screen.blood` | The screen |
| `automations/example.blood` | An automation that's off, to copy from |
| `.agents/skills/automations/SKILL.md` | How an Agent uses and makes automations |

- Everything is in Blood. Read <https://blood-lang.org/llms.txt> before you write any.
- A path in a config file starts at the root of this repo.
- This app keeps nothing itself. Core has the connection `automations` with `list`, `pause`, `resume` and `run`, and `Automation` in `worker.blood` is what `list` gives.
- This Plugin has no `home.blood`. Each Group puts the app on its own Home.
