# Working on the Apple Plugin (`one/apple`)

Apple Calendar, Apple Reminders, Apple Contacts and iMessage for the One App, through helpers on a Mac.

| File | What it is |
| --- | --- |
| `plugin.blood` | The helpers: what each one is called, what macOS has to allow, and its methods |
| `devices/mac.blood.example` | What a Mac has to share for the helpers to work |
| `widgets/*.blood` | The widgets |
| `widgets/*/worker.blood` | The content of each widget |
| `.agents/skills/apple/SKILL.md` | How an Agent uses the helpers |

- Everything here is in Blood. Read <https://blood-lang.org/llms.txt> before you write any.
- A path in a config file starts at the root of this repo.
- There is one helper for each thing that macOS asks about, so a person can allow the calendar without the messages. Never put two in one, and never give another one Full Disk Access.
- A widget calls a helper with `ctx.call("one-apple-calendar", "events", ..)`.
- This Plugin has no `home.blood`. Each Group puts the widgets on its own Home.
