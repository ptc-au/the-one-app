# Agent Skill

Gives agents skills they can load when they need them.

**Adds:** `agent-skill`

**Needs:** `session`

| Tool | What it does |
|---|---|
| `skill_load` | Load a skill's full instructions. |
| `skill_write` | Replace a skill's SKILL.md. It needs a header with a name and a description. |

- Skills come from Things, and from `.agents/skills/<name>/SKILL.md` in the session's folder. The folder wins when both have the same name.
- Agents get names and descriptions first, and load the rest when they need it.
