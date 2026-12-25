# Browser

Tabs, sign-in profiles, and safe browser tools for agents.

**Adds:** `browser-profile`

| Tool | What it does |
|---|---|
| `browser_tabs_list` | List this profile's open tabs. |
| `browser_tabs_open` | Open a page in a new tab, signed in as this profile. |
| `browser_tabs_close` | Close a tab. |
| `browser_navigate` | Go to another page in a tab. |
| `browser_snapshot` | Read a page as text. Each element has a ref to use with browser_click and browser_fill. |
| `browser_click` | Click an element. |
| `browser_fill` | Replace the text in a field. |
| `browser_screenshot` | Take a picture of a tab. |
| `browser_console` | Read a tab's latest console messages. |
| `browser_network` | List a tab's latest requests. |

- Agents need the `drive` permission, and only reach the tabs of that one profile. There is no raw CDP.
- None of these tools work until Core can reach a browser. Until then they say so, and `last_error` on a profile says why its settings aren't in use.
- Core seals synced cookies. This plugin never sees them.
