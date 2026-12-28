# Working on the Google Plugin (`one/google`)

Gmail and Google Calendar for the One App. Each person uses their own account.

| File | What it is |
| --- | --- |
| `plugin.blood` | The hosts that the tools may reach, and the scopes that people allow |
| `.env.schema` | Where the account and the OAuth client are. Never put a secret itself in this repo |
| `apps/*.blood` | Links to Google's own pages |
| `widgets/*.blood` | The widgets |
| `widgets/*/worker.blood` | The content of each widget, and the tools for Agents |
| `.agents/skills/google/SKILL.md` | How an Agent uses them |

- Everything is in Blood. Read <https://blood-lang.org/llms.txt> before you write any.
- A path in a config file starts at the root of this repo.
- `ctx.secret("GOOGLE_OAUTH")` gives a stand-in for the person's access token, and Core puts in the real one. So the code never has it.
- Ask for the smallest scope that works. A new one means that everyone has to connect again, so take it out of `plugin.blood` when no tool uses it.
- This Plugin has no `home.blood`. Each Group puts the apps and widgets on its own Home.
