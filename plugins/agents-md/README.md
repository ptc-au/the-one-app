# AGENTS.md

Gives agents the instructions of the place they work in.

**Adds:** `agents-md`

| Tool | What it does |
|---|---|
| `agents_md_read` | Read this place's instructions for agents. |
| `agents_md_write` | Replace this place's instructions for agents. Everything inside this workspace gets them too. |

- The device that runs a session reads these. It gets every `AGENTS.md` from the top workspace down. The closest one comes last.
- Only signed text is used.
- `agents_md_write` can't work until Core can ask a device to sign. Until then it says so and changes nothing.
