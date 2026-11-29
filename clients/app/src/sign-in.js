// The launcher's own page while this device isn't in its network, where it signs in, as the network's sign-in page has
// a device in the app do (`deviceInApp` in apps/sign-in/edge/page/page.tsx), in the same words. Its person uses a
// passkey, or Google, in the device's browser, where theirs is (`one/sign-in/browser`); or opens its link on another
// device where they're signed in, or shows its QR code, which a device of theirs scans with its camera to let it in
// (and, where it holds their key, to hand it over too): beside the buttons on a computer, behind "Sign in with a QR
// code" on a phone. The device learns it's in by itself, and the Home Screen takes this page's place then.
import { createComponent as h, createSignal } from "/ui/client/solid.js"
import { Input, leave, QrCode, render, Sheet, SignIn, styles, Text, tokens, View, viewport } from "/ui/client/native/ui.js"
import { ask, cancelOnEscape } from "/client/ask.js"

cancelOnEscape(leave)
const { typed, code, scanned, why, mark, markDark } = await ask("one/sign-in")
/// Why it shows a new code, as the device says it (`NotApproved` in core/client/src/auth.rs).
const said = { denied: "It was denied where you signed in.", expired: "Its code expired before it was approved. Try again.", removed: "This device was removed from your network." }[why]
/// How it signs in: in the browser with its code, or with its link opened elsewhere.
const [how, setHow] = createSignal("browser")
const [copied, setCopied] = createSignal(false)
/// Whether a phone's sheet with its QR code is open.
const [sheet, setSheet] = createSignal(false)
const wide = () => viewport().width >= 720
const look = styles({ code: { alignItems: "center", gap: tokens.grid[3], textAlign: "center" } })
/// Its QR code, and what to do with it.
const qr = () =>
  h(View, {
    style: look.code,
    get children() {
      return [h(QrCode, { link: scanned, label: "A code a phone where you're signed in scans to let this device in" }), h(Text, { children: "Scan with your phone's camera" })]
    },
  })

async function copy() {
  await ask("one/copy", { text: typed })
  setCopied(true)
}

/// What each way shows, as `SignIn` takes it.
function shows() {
  if (how() === "away")
    return {
      heading: "Sign in on another device",
      note: "Open this link where you're signed in. It will show",
      code,
      button: copied() ? "Copied" : "Copy Link",
      onSignIn: copy,
      stop: "Back",
      onStop: () => setHow("browser"),
      children: h(Input, { "aria-label": "Link", readOnly: true, value: typed }),
    }
  return {
    heading: "Sign in",
    note: "Check this code where you sign in",
    code,
    problem: said,
    button: "Sign in",
    onSignIn: () => ask("one/sign-in/browser"),
    stop: "Use Another Device",
    onStop: () => setHow("away"),
    aside: scanned && wide() ? qr() : undefined,
    more: scanned && !wide() ? "Sign in with a QR code" : undefined,
    onMore: () => setSheet(true),
    children: h(Sheet, { heading: "Sign in with a QR code", get open() { return sheet() }, onClose: () => setSheet(false), get children() { return sheet() ? qr() : undefined } }),
  }
}

const prop = (name) => ({ get: () => shows()[name], enumerable: true })
render(() => h(SignIn, Object.defineProperties({ mark, markDark }, Object.fromEntries(["heading", "note", "code", "problem", "status", "quiet", "button", "onSignIn", "stop", "onStop", "aside", "more", "onMore", "children"].map((name) => [name, prop(name)])))))
