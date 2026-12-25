# Agent Skill

Gives agents skills they can load when they need them.

**Adds:** `agent-skill`

| Tool | What it does |
|---|---|
| `skill_load` | Load a skill's full instructions. |
| `skill_write` | Replace a skill's SKILL.md. It needs a header with a name and a description. |

- The device that runs a session gets the skills of every workspace above it, and of a workspace called "Skills" in each. The closest one of a name wins.
- Only signed text is used.
- `skill_write` can't work until Core can ask a device to sign. Until then it says so and changes nothing.
