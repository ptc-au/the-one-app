// What the device keeps for itself that the window keeps clear of or follows: Colour Mode, the safe area and the keyboard, and the Home button's place.
import { listen, setTheme } from "./host.js"
import { launcher } from "./apps.js"
import { post } from "./bridge.js"
import { baseKey, open, phone } from "./client.js"
import { byId } from "./util.js"

/// Light or dark, as Colour Mode has it on this device, or as the device is.
const scheme = matchMedia("(prefers-color-scheme: dark)")
export const chosen = () => /** @type {"light" | "dark" | null} */ (localStorage.getItem("theme"))
export const theme = () => chosen() ?? (scheme.matches ? "dark" : "light")
export function dress() {
  document.documentElement.style.colorScheme = chosen() ?? ""
  setTheme(chosen())
  for (const name of ["light", "dark"]) document.documentElement.classList.toggle(name, theme() === name)
  for (const view of open.values()) post(view, { method: "ui/notifications/host-context-changed", params: { theme: theme() } })
}
scheme.addEventListener("change", dress)
/// Colour Mode is the device's: each window's page is told as it's chosen in any of them, and told what was chosen as it opens.
/** @param {unknown} theme */
export function heardTheme(theme) {
  if (theme === undefined || theme === chosen()) return
  if (theme === "light" || theme === "dark") localStorage.setItem("theme", theme)
  else localStorage.removeItem("theme")
  dress()
}
listen("theme", ({ payload }) => heardTheme(payload))
// Where the window goes from here, a sign-in page, isn't told Colour Mode: the bars follow the device there, as it does.
addEventListener("pagehide", () => setTheme(null))
/// How far in from each edge of the window what the device keeps for itself reaches (an iPhone's status bar, home
/// indicator and notch), which only this page is told: Android's window is already clear of its own.
const safeArea = Object.assign(document.createElement("div"), { id: "safe-area" })
document.body.append(safeArea)
/// What of that an app's frame reaches, as MCP Apps tell an app (`safeAreaInsets`): its screen keeps clear of it,
/// and what scrolls in it passes under it.
/** @param {HTMLIFrameElement} frame */
export function insets(frame) {
  const safe = getComputedStyle(safeArea)
  // Where it's laid out, not where a move has it now: an app that loads as it slides in is told where it ends up.
  const at = { top: frame.offsetTop, right: frame.offsetLeft + frame.offsetWidth, bottom: frame.offsetTop + frame.offsetHeight, left: frame.offsetLeft }
  const reach = (/** @type {string} */ edge, /** @type {number} */ from) => Math.max(0, Math.round(parseFloat(safe.getPropertyValue(`padding-${edge}`)) - from))
  return { top: reach("top", at.top), right: reach("right", innerWidth - at.right), bottom: reach("bottom", innerHeight - at.bottom), left: reach("left", at.left) }
}
/// Each app is told again as the window turns or its frame moves.
export function placed() {
  for (const view of open.values())
    post(view, { method: "ui/notifications/host-context-changed", params: { safeAreaInsets: insets(view.frame), ...titleRow(view) } })
}
addEventListener("resize", placed)
// The banner moves every frame down as it comes in.
byId("banner").addEventListener("animationend", placed)

/// An iPhone's keyboard covers the window rather than making it smaller, as Android's does: while it's up, the
/// window's apps end above it, so a sheet sits on it and what's typed in can be scrolled to. Pinched in, the window
/// is as it was.
function keyboard() {
  const { height = innerHeight, scale = 1 } = visualViewport ?? {}
  document.body.style.height = scale === 1 && height < innerHeight ? `${height}px` : ""
  placed()
}
visualViewport?.addEventListener("resize", keyboard)
/// On a wider screen in a browser, where a pull of the line is the only other way home, an app's window has a Home
/// button at the start of its title row (index.html's #home, which rail.js shows over it), as Andre asked on 23 Nov.
/// A phone has none: it has its gestures.
const wide = matchMedia("(min-width: 48rem)")
/** Whether `view` has the Home button. @param {import("./host.js").View} view */
export const homes = (view) => !phone && Boolean(launcher) && wide.matches && view.key !== baseKey()
/// Where the title row is over an app's page, which its top bar is: after the Home button where `view` has one
/// (`homes`), where the page's own may start and how far from its end, and otherwise nothing (`null`).
/** @param {import("./host.js").View} [view] */
export function titleRow(view) {
  const home = byId("home")
  return { titleBar: view && homes(view) ? { start: Math.round(home.offsetLeft + home.offsetWidth + 8), end: Math.round(home.offsetLeft) } : null }
}
