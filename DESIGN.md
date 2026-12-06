---
name: "the One App Design System"
description: "Neutral, fast, OS-feeling interface following shadcn principles and Raycast's visual model across desktop, mobile and web."
tokens_source: "core/ui/src/tokens.ts"

colors:
  light:
    background: "oklch(0.977 0.003 286.35)"
    surface: "oklch(0.991 0.001 286.38)"
    label: "oklch(0.224 0.008 285.76)"
    secondary-label: "oklch(0.224 0.008 285.76 / 70%)"
    destructive: "oklch(0.51 0.204 25.56)"
    warning: "oklch(0.60 0.164 57.12)"
    accent-blue: "oklch(0.51 0.199 261.84)"
    accent-green: "oklch(0.60 0.17 149)"
  dark:
    background: "oklch(0 0 0)"
    card: "oklch(0.185 0 0)"
    sheet: "oklch(0.225 0 0)"
    elevated: "oklch(0.26 0 0)"
    label: "oklch(1 0 0)"
    secondary-label: "oklch(1 0 0 / 60%)"
    destructive: "oklch(0.745 0.191 23.4)"
    warning: "oklch(0.782 0.171 67.22)"

typography:
  sans: "Allo (roundness 100)"
  mono: "system-ui monospace"
  min-touch-input-size: "16px"

icons:
  ui: "Phosphor"
  app-icon-shape: "square opaque artwork clipped to continuous-corner squircle by platform"

accessibility:
  text-contrast-min: "4.5:1 (WCAG AA)"
  control-contrast-min: "3:1 (WCAG AA)"
---

# Design

Visual design system and owner-decided UI principles for the One App. Exact token values live in `core/ui/src/tokens.ts` (linted by `core/ui/lint-tokens.js` and `core/ui/lint-app.js`); screens themselves are defined by their code, not described here.

## Principles

- **Follow Jakob's Law.** People spend most of their time in iOS, Android, macOS, Windows, Google and GitHub, so ours works and names things the way those already do.
- **Content first.** Build hierarchy from type size and weight, not boxes, outlines or shadows. One component per job; one way to do each thing.
- **Fine is silent.** Never show green "Connected" dots or status badges when everything is working. Colour is reserved for app icons, categorical tags (`tone`), and warn/danger ("this needs you"), never for "tap this".
- **Problems show in place.** Show one problem box (symbol, title, one sentence, the action that fixes it). Trace IDs belong in CLI/MCP, never on a user's screen.
- **Empty states.** One grey line centred in its space (like iOS `ContentUnavailableView`), with a button only for an obvious first step.
- **Short text.** One idea per sentence, fewest words that still say it. List real items instead of counts ("on You and Work", not "2 pages"). Version numbers show only in the App Store (and a device's About page).
- **The product's name.** Always spelled **the One App** with a lowercase "the", even at the start of a sentence or title ("the PTC App").

## Colour, Dark Mode & Glass

- **Visual model:** shadcn's design language and component names with Raycast's neutral palette, shadows, inner rim light, and density, with no platform tint.
- **True black dark mode:** Page background is OLED black (`oklch(0 0 0)`), flat. Raised surfaces step through untinted neutral greys (`#1C1C1E` cards, `#2C2C2E` on sheets, `oklch(0.225 0 0)` sheets/alerts, `oklch(0.185 0 0)` floating panels edged with a subtle top rim of light).
- **Contrast (WCAG AA):** Every word clears 4.5:1 against what's behind it, and every control mark (checkbox/radio rings, icons) clears 3:1, in both light and dark. Text on an accent fill is black in dark mode.
- **Glass & low-end GPUs:** Glass is tinted like macOS Control Center so secondary text holds 4.5:1 even over a white window behind it. On weak GPUs (`reducedTransparency`), glass falls back to that opaque tint with no blur.
- **Tokens only:** Static styles name semantic roles from `core/ui/src/tokens.ts`, never raw colours, lengths, radii, shadows or fonts. The only escape hatch is `illustration(why, ...)` for outside artwork.

## Typography

- **Typeface:** Allo at roundness 100 everywhere, falling back to the device font for unsupported scripts, and system monospace for code.
- **Type scale:** Use the named styles in `core/ui/src/tokens.ts`. Weights sit slightly lighter in dark mode; large titles track tighter; changing/aligned figures are tabular. Never animate font weight.
- **Touch inputs:** Never zoom on tap or pinch in app chrome; touch input text is at least 16px.

## Iconography & App Icons

- **UI icons:** Phosphor icons; red count badges only for items needing attention.
- **App icons:** Every app ships a square, opaque icon; the platform clips it to a continuous-corner squircle.
  - Our own apps follow Raycast's icon style: multi-stop gradient, two- or three-tone glyph with subtle shadow and top highlight, nothing important in the corners.
  - Third-party apps and brands (Gmail, Google apps, Chrome, WhatsApp, Messenger, Apple apps) keep their official logo unmodified on a square tile like their iPhone icon.

## Components & Interaction

- **Buttons:** At most one `default` (primary) button per view, then `secondary`, `outline`, `ghost`; red only for `destructive`.
- **No footer pills or ⌘K action panels.** Most users are not keyboard-first. Put a screen's main action at the end of its top bar, secondary actions in a `⋯` menu beside it, and row actions in a row's `⋯` menu (also opened by right-click or long press).
- **Rows & metadata:** Put secondary text under the title, wrapping up to two lines before truncating; place beside the title only when there is clear room.
- **Toasts:** Single-line pill, expanding to a rounded card up to three lines (then Details). Errors stay longer and pause while hovered or touched.
- **Destructive actions:** Always confirm in an alert naming what will be removed. Disabled/unavailable actions stay visible and explain why in place.
- **Admin visibility:** Admin controls appear only to network owners; everyone else never sees them.
- **Device status copy:** Never use dots or the word "Offline". Show "Online", "Seen 2 minutes ago" (long form on screens; "seen 2 min ago" in CLI/MCP), or "This device".
- **Long-running & connection states:** Show one state at a time in place (`Steps` on startup, `Status` spinner while working, thin top banner for `Reconnecting…` or `Waking up the server…`, problem box with Try Again on failure).

## Layout, Platform & Motion

- **Container queries, not viewport widths:** Components size to their container; lists cap at a readable width and open details beside them when space allows.
- **Platform conventions:** Native scrolling, keyboard, back gestures, share sheets, and menus matching each OS (macOS pop-up menus, iOS pop-up buttons, Android dropdowns). Desktop apps open as separate frameless windows with unified toolbars (`52pt` on macOS, traffic lights inline, no title band); phones use the right-edge home rail and floating bottom actions over lists when helpful.
- **MCP Apps compatibility:** Every app screen works within MCP Apps constraints so it renders identically in our clients and external assistants.
- **Motion:** Real, interruptible springs that preserve velocity and settle within ~0.4 s. Reduced motion replaces slides/zooms with a short cross-fade, never an abrupt jump.
