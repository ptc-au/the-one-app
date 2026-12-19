// The launcher's own page while this device isn't in its network, where it signs in, as the network's sign-in page has
// a device in the app do (`deviceInApp` in apps/sign-in/edge/page/page.tsx), in the same words. Its person uses a
// passkey, or Google, in the device's browser, where theirs is (`one/sign-in/browser`); or opens its link on another
// device where they're signed in, or shows its QR code, which a device of theirs scans with its camera to let it in
// (and, where it holds their key, to hand it over too), in a sheet behind "Sign in with a QR code". The device learns
// it's in by itself, and the Home Screen takes this page's place then. Like each of the client's own pages, it's drawn
// with the UI library's components alone: it isn't built, so it has no `styles()` of its own, which only a build makes.
import { createComponent as h, createSignal } from "/ui/client/solid.js"
import { Input, leave, QrCode, render, Sheet, SignIn } from "/ui/client/native/ui.js"
import { ask, cancelOnEscape } from "/client/ask.js"

cancelOnEscape(leave)
const { typed, code, scanned, why, mark, markDark } = await ask("one/sign-in")
/// Why it shows a new code, as the device says it (`NotApproved` in core/client/src/auth.rs).
const said = { denied: "It was denied where you signed in.", expired: "Its code expired before it was approved. Try again.", removed: "This device was removed from your network." }[why]
/// How it signs in: in the browser with its code, or with its link opened elsewhere.
const [how, setHow] = createSignal("browser")
const [copied, setCopied] = createSignal(false)
/// Whether the sheet with its QR code is open.
const [sheet, setSheet] = createSignal(false)

async function copy() {
  await ask("one/copy", { text: typed })
  setCopied(true)
}

/// What each way shows, as `SignIn` takes it, but for what it asks (`children`), which is made once, as the page is drawn.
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
    more: scanned ? "Sign in with a QR code" : undefined,
    onMore: () => setSheet(true),
  }
}

const prop = (name) => ({ get: () => shows()[name], enumerable: true })
render(() => {
  // Its link, to copy, and its QR code, in a sheet: each made once, where `shows`, read again for each part, would make
  // another every time.
  const link = h(Input, { "aria-label": "Link", readOnly: true, value: typed })
  const qr = h(Sheet, {
    heading: "Sign in with a QR code",
    get open() {
      return sheet()
    },
    onClose: () => setSheet(false),
    get children() {
      return sheet() ? h(QrCode, { link: scanned, label: "A code a phone where you're signed in scans to let this device in", children: "Scan with your phone's camera" }) : undefined
    },
  })
  const asks = {
    mark,
    markDark,
    get children() {
      return how() === "away" ? link : qr
    },
  }
  return h(SignIn, Object.defineProperties(asks, Object.fromEntries(["heading", "note", "code", "problem", "status", "quiet", "button", "onSignIn", "stop", "onStop", "more", "onMore"].map((name) => [name, prop(name)]))))
})
