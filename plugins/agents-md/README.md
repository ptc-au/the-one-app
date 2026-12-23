# AGENTS.md

Gives agents the instructions of the place they work in.

**Adds:** `agents-md`

**Needs:** `session`

| Tool | What it does |
|---|---|
| `agents_md_read` | Read this place's instructions for agents. |
| `agents_md_write` | Replace this place's instructions for agents. Everything inside this workspace gets them too. |

- A session gets every `AGENTS.md` from the top workspace down. The closest one comes last.
- Only signed text is used.
