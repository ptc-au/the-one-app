# Widget

A small live view for your home screen, menu bar or phone.

**Adds:** `widget`

| Tool | What it does |
|---|---|
| `widget_render` | Draw a widget at one size. If its code fails, this gives the full error. |
| `widget_edit` | Replace a widget's code. It must draw at every size before it's saved. |
| `widget_update` | Get a widget's code from its git source, after checking who signed it. It must draw at every size before it's saved. |

- The code exports `render(size)` and `onAction(id)`.
- Sizes: `small`, `medium`, `large`, `bar`. Places: `home`, `menu-bar`, `widgetkit`.
- On a screen, a widget whose code fails shows its title and a short reason.
- A drawing that a device can't show is stopped before it gets there.
- `widget_update` can't work until Core can get code from git. Until then it says so and changes nothing.
