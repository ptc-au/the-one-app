# Browser

Tabs, sign-in profiles, and safe browser tools for agents.

**Adds:** `browser-profile`

| Tool | What it does |
|---|---|
| `tabs_list` | List this profile's open tabs. |
| `tabs_open` | Open a page in a new tab, signed in as this profile. |
| `tabs_close` | Close a tab. |
| `navigate` | Go to another page in a tab. |
| `snapshot` | Read a page as text. Each element has a ref to use with click and fill. |
| `click` | Click an element. |
| `fill` | Replace the text in a field. |
| `screenshot` | Take a picture of a tab. |
| `console` | Read a tab's latest console messages. |
| `network` | List a tab's latest requests. |

- Agents need the `drive` permission, and only reach the tabs of that one profile. There is no raw CDP.
- A link opens in the closest profile: the one in this workspace, or the nearest one above it.
- Core seals synced cookies. This plugin never sees them.
