// The sign-in page. It asks for the passkey, and what that lets happen depends on how the page was opened (`Flow`):
// with an invitation, someone joins; from an assistant's request to be let in, the assistant is, once they Allow it
// on a consent page as Google's and GitHub's are. Opened with a new
// device's code, as that device's link has it, its person signs in if they aren't yet, and is shown the code to
// compare with the device's before they let it in or stop it (`Stage`). Opened from the app's Sign In & Security, someone
// makes another passkey. Whichever it was, this browser is signed in after, and is one of that person's devices,
// whose Home Screen it goes on to when there's nothing else to answer. In the app's own window, the page shows the
// device's code, its button goes on to the passkey there (one the app may use, its network's, as `/.well-known`
// says), and Use Another Device gives the link and the code to open where they're signed in, for a passkey the app
// can't reach. Opened from the code a signed-in device showed (`#phone=`), it signs this browser in, with no passkey,
// and says why when the code was used or has ended. Signing in, it shows a QR code of its own, beside the buttons on a
// sheet behind "Scan from my phone", which a device where its person is signed in scans and lets
// in (Let In, in Devices): it says once it's scanned, and signs in once it's let in, or says Not Me. Every passkey is asked for its PRF output, which unlocks its person's key (`passkey.ts`): a device
// approved with one that can holds the key as it comes in, and a device that's in but doesn't hold it opens this page
// to Unlock with Passkey. Where the network trusts an email domain, "Set up with your account" is for someone new: Google
// proves they're of it and sends them back here (`Flow` `setup`), straight on to make their passkey, which signs them in.
// Google never signs anyone in by itself.
import { createEffect, createSignal, Show } from "solid-js"
import { Button, CodeTabs, Field, Icon, Image, Input, QrCode, render, Sheet, SignIn, styles, Text, tokens, View, type CodeProblem } from "ui"
import { createAuthClient } from "better-auth/client"
import { deviceAuthorizationClient } from "better-auth/client/plugins"
import { passkeyClient } from "@better-auth/passkey/client"
import { check, code, forDevice, forPasskey, forServers, isXWing, native, NO_PRF, opened as openedKey, output, PRF, prfKey, unwrap, wrap } from "./passkey.ts"

/// The network's mark: its own logo, for a light page and a dark one, or the One App's (`icon` in `../worker.ts`).
const mark = "/Logo.png"
const markDark = "/Logo-dark.png"
/// The network's name, as its manifest says it (`../worker.ts`): the app its notes send someone back to, and the tab's,
/// which a password manager may name what it saves here by.
const [app, setApp] = createSignal("the One App")
/// The network as people call it for short, "PTC" for "the PTC App": its name without the article and the word App.
const short = () => app().replace(/^the /i, "").replace(/ App$/, "")
fetch("/manifest.webmanifest")
  .then((response) => response.json())
  .then(({ name }) => {
    document.title = name
    setApp(name)
  })

const look = styles({
  /// The consent page an assistant is let in on, as Google's and GitHub's are: its logo joined to ours.
  logos: { flexDirection: "row", alignItems: "center", gap: tokens.grid[3] },
  logo: { width: tokens.grid[12], height: tokens.grid[12] },
  /// An app's initial, where it has no logo of its own.
  tile: { width: tokens.grid[12], height: tokens.grid[12], alignItems: "center", justifyContent: "center", borderRadius: tokens.radius.large, backgroundColor: tokens.colour.quinaryLabel },
  initial: { font: tokens.type.title },
  joins: { color: tokens.colour.secondaryLabel, font: tokens.type.headline },
  grey: { color: tokens.colour.secondaryLabel },
  /// Who it would act as, and where.
  account: { alignSelf: "stretch", color: tokens.colour.secondaryLabel, textAlign: "center" },
  /// What it will be able to do, in a plain box.
  can: { alignSelf: "stretch", gap: tokens.grid[2.5], padding: tokens.grid[4], borderWidth: tokens.length.hairline, borderColor: tokens.colour.quinaryLabel, borderRadius: tokens.radius.medium },
  heading: { font: tokens.type.headline },
  row: { flexDirection: "row", gap: tokens.grid[2.5], alignItems: "flex-start" },
  tick: { color: tokens.colour.secondaryLabel, paddingTop: tokens.grid[0.5] },
  grows: { flexShrink: 1 },
  warning: { flexDirection: "row", gap: tokens.grid[2.5], alignItems: "flex-start" },
  // A warning's symbol is orange, its words the label's: orange words fall short of 4.5:1 on light surfaces.
  warns: { color: tokens.colour.orange, paddingTop: tokens.grid[0.5] },
  note: { color: tokens.colour.secondaryLabel, font: tokens.type.small, textAlign: "center" },
  /// Use Another Device, in the app's own window: the link to open where they're signed in, short enough to type, and
  /// the code it will show there, as big as the one a device shows.
  elsewhere: { alignSelf: "stretch", gap: tokens.grid[2], alignItems: "center" },
  link: { alignSelf: "stretch", paddingBlock: tokens.grid[3], paddingInline: tokens.grid[4], borderWidth: tokens.length.hairline, borderColor: tokens.colour.quinaryLabel, borderRadius: tokens.radius.medium, fontFamily: tokens.font.mono, textAlign: "center" },
  shown: { font: tokens.type.largeTitle, fontFamily: tokens.font.mono },
  /// A QR code and what to do with it, beside the buttons on a computer and in a sheet on a phone.
  code: { alignItems: "center", gap: tokens.grid[3], textAlign: "center" },
  said: { gap: tokens.grid[1], alignItems: "center" },
  small: { color: tokens.colour.secondaryLabel, font: tokens.type.small },
  refused: { flexDirection: "row", gap: tokens.grid[2], alignItems: "flex-start", color: tokens.colour.red, textAlign: "start" },
  /// Done, as Google's and GitHub's device pages show it: a check mark where the network's mark was.
  done: { width: tokens.grid[20], height: tokens.grid[20], alignItems: "center", justifyContent: "center", borderRadius: tokens.radius.full, backgroundColor: tokens.colour.green, color: tokens.colour.onAccent },
})

const auth = createAuthClient({ basePath: "/sign-in/auth", plugins: [passkeyClient(), deviceAuthorizationClient()] })
const opened = new URLSearchParams(location.hash.slice(1))
const params = new URLSearchParams(location.search)
/// Where someone goes once they're signed in: the page of this network's that sent them here to sign in first
/// (`callbackURL`, as Better Auth names it), or their Home Screen.
const home = /^\/(?!\/)/.test(params.get("callbackURL") ?? "") ? params.get("callbackURL")! : "/"
/// Whether the network lets Google prove who someone is (`/social-providers` in `edge/auth.ts`), and whether it trusts an
/// email domain, which is what lets anyone set up with no invitation.
const [google, setGoogle] = createSignal(false)
const [trusts, setTrusts] = createSignal(false)
fetch("/sign-in/auth/social-providers")
  .then((response) => response.json())
  .then(({ providers, domains }) => (setGoogle(providers.includes("google")), setTrusts(domains.length > 0)))
  .catch((error) => report("sign_in.page.providers", error))
/// Why someone is here again: Google didn't say who they are, as Better Auth sends them back, or the web client
/// was signed in but its servers didn't know it as anyone's (`clients/web/host.js`).
const refused = params.get("error_description") ?? params.get("error") ?? undefined

/// How the page was opened, which picks what it does: someone joining with an invitation, someone who has joined
/// making another passkey (the app's Sign In & Security), an assistant's request to be let in, which Better Auth carries signed
/// in the query and goes back as it came, a new device's code in a browser, or in the app's own window, a device of
/// theirs asking for their key (the Vault's Unlock with Passkey), or a passkey made ready to unlock it, and
/// someone back from Google, who set up, and otherwise signing in.
type Flow =
  | { flow: "join"; invite: string }
  | { flow: "addPasskey"; another: string; replaces?: string; unlock?: string }
  | { flow: "assistant"; request: string; client: string }
  | { flow: "device"; code: string }
  | { flow: "deviceInApp"; code: string }
  | { flow: "unlock"; device?: string; scope?: string }
  | { flow: "phone"; token: string }
  | { flow: "setup" }
  | { flow: "signIn" }

// What it's opened for is read once, as it loads: a browser that opens another link to it in the same tab, which
// differs only after `#`, loads it again, as Safari does with a link from the app.
addEventListener("hashchange", () => location.reload())

const flow: Flow = params.has("client_id")
  ? { flow: "assistant", request: location.search.slice(1), client: params.get("client_id")! }
  : opened.has("invite")
    ? { flow: "join", invite: opened.get("invite")! }
    : opened.has("passkey")
      ? { flow: "addPasskey", another: opened.get("passkey")!, replaces: opened.get("replaces") || undefined, unlock: opened.has("unlock") ? opened.get("unlock")! : undefined }
      : opened.has("unlock")
      ? { flow: "unlock", device: opened.get("unlock") || undefined, scope: opened.get("scope") || undefined }
      : opened.has("phone")
      ? { flow: "phone", token: opened.get("phone")! }
      : params.has("user_code")
        ? { flow: params.has("app") ? "deviceInApp" : "device", code: params.get("user_code")! }
        : params.has("setup")
          ? { flow: "setup" }
          : { flow: "signIn" }

/// Why the app shows a new code, in the words the device says it in (`NotApproved` in `core/client/src/lib.rs`).
const why = flow.flow === "deviceInApp" ? { denied: "It was denied where you signed in.", expired: "Its code expired before it was approved. Try again.", removed: "This device was removed from your network." }[params.get("why") ?? ""] : undefined
/// A code as it's shown, in two halves: WDJB-MJHT.
const shown = "code" in flow ? flow.code.replace(/(.{4})(?=.)/g, "$1-") : undefined

/// Where answering an assistant or a device is, one stage at a time, which only `setStage` moves. A device's: whether
/// this person is signed in here, which they do first if not; its code claimed for them, which only they can then
/// answer, as what it's for is learned; comparing codes, and saying it matches or stopping it, which the button
/// pressed shows under way; and how that ended. An assistant's: learning who's asking, and then asking whether to
/// Allow it. Either may fail, and Try Again starts it again.
type Stage =
  | { stage: "checking" }
  | { stage: "needsSignIn" }
  | { stage: "claiming" }
  | { stage: "comparing"; name: string; device: string; xWing: string | null }
  | { stage: "approved"; name: string; unlocked: boolean }
  | { stage: "denied"; name: string }
  | { stage: "ready"; app: App }
  | { stage: "confirm" }
  | { stage: "invited"; email: string | null }
  | { stage: "setUp"; link: string; passkeys: number }
  | { stage: "created"; by?: string; on?: string[] }
  | { stage: "unlocking"; doing: string }
  | { stage: "unlocked"; handed: [whose: string, names: string[]][] }
  | { stage: "failed"; why: string; ended?: boolean; next?: string }

const [stage, setStage] = createSignal<Stage>({ stage: "checking" })
/// How the app's own window lets its device in: by a passkey with the device's code, or with the link and the code to
/// open elsewhere (Use Another Device).
const [how, setHow] = createSignal<"passkey" | "away">("passkey")
/// Whether the link was copied, where there's no share sheet.
const [copied, setCopied] = createSignal(false)
/// The name someone joining goes by, as they type it.
const [called, setCalled] = createSignal("")

/// An assistant asking to be let in, as its own metadata names it (its Client ID Metadata Document or its
/// registration), with who'd let it in if they're signed in here already.
interface App {
  name: string
  logo?: string
  /// Where it says it's from, when that isn't where it sends you back.
  from?: string
  to?: string
  /// What this person goes by.
  person?: string
}

/// The site an app says it's from, if it sends you back to a different one on the web: its metadata doesn't add up.
/// One sent back to `localhost` or an app's own link is a program on this device.
function elsewhere(from: string | undefined, redirect: string | null) {
  try {
    const [said, back] = [new URL(from!).hostname, new URL(redirect!)]
    if (back.protocol !== "https:") return {}
    const to = back.hostname
    const same = said === to || to.endsWith(`.${said}`) || said.endsWith(`.${to}`)
    return same ? {} : { from: said, to }
  } catch {
    return {}
  }
}

/// What this page asks Better Auth besides the passkey.
async function ask<T = unknown>(path: string, body: object): Promise<T> {
  const response = await fetch(`/sign-in/auth${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  const data = await response.json()
  if (!response.ok) throw new Error(data.message ?? "That didn't work. Try again.")
  return data
}

/// What a device's code that isn't waiting any more says, as the edge has it (`/device/state` in `edge/auth.ts`).
const ended = {
  expired: "This code expired. Start again on the device.",
  // Its device asks for another each time its code ends, which the edge says (`next`).
  renewed: "This code expired, and the device is showing a new one.",
  approved: "Already approved.",
  denied: "This device was stopped. Start again on it.",
  unknown: "No device is showing that code. Start again on the device.",
}

/// Starts answering what the page was opened for, or does so again after it failed: an invitation is checked, which
/// may be only for one Google account, someone back from Google is given a way to make a passkey, an assistant is named, and a device's code is claimed once this person is
/// signed in here.
async function begin() {
  setStage({ stage: "checking" })
  try {
    if (flow.flow === "assistant") {
      const [client, { data }] = await Promise.all([
        ask<{ client_name?: string; client_uri?: string; logo_uri?: string }>("/oauth2/public-client-prelogin", { client_id: flow.client, oauth_query: flow.request }),
        auth.getSession(),
      ])
      // An app named by its metadata document's address is from that address's site, which Better Auth checked.
      const site = client.client_uri ?? (flow.client.startsWith("https://") ? flow.client : undefined)
      const user = data?.user as { name: string; called?: string | null } | undefined
      return setStage({
        stage: "ready",
        app: {
          name: client.client_name || (site ? new URL(site).hostname : "An app"),
          // From here, where the network passes it on (`logo` in `edge/worker.ts`): a page draws only pictures of its own.
          logo: client.logo_uri?.startsWith("https://") ? `/sign-in/logo?${new URLSearchParams({ client_id: flow.client, oauth_query: flow.request })}` : undefined,
          ...elsewhere(site, params.get("redirect_uri")),
          person: user && (user.called || user.name),
        },
      })
    }
    // A code a computer showed for this phone signs it in, once, and goes on where the code says (Get the App's, to the
    // download page): its page is this one, which shows why it didn't.
    if (flow.flow === "phone") {
      await ask("/one-time-token/sign-in", { token: flow.token })
      return location.replace(home)
    }
    if (flow.flow === "setup") {
      const { link, passkeys } = await ask<{ link: string; passkeys: number }>("/passkey/setup", {})
      return setStage({ stage: "setUp", link, passkeys })
    }
    if (flow.flow === "join") {
      const response = await fetch(`/sign-in/auth/invite/state?invite=${encodeURIComponent(flow.invite)}`)
      const state = await response.json()
      if (!response.ok) throw new Error(state.message ?? "That didn't work. Try again.")
      return setStage({ stage: "invited", email: state.email })
    }
    if (flow.flow === "device") {
      // A code that ended says so, rather than asking them to sign in for nothing, and offers the one its device shows now.
      // Asked before it's claimed, which forgets an expired code and with it whose it was.
      const { state, next } = await (await fetch(`/sign-in/auth/device/state?user_code=${encodeURIComponent(flow.code)}`)).json()
      if (state !== "waiting") return setStage({ stage: "failed", why: next ? ended.renewed : (ended[state as keyof typeof ended] ?? ended.unknown), ended: true, next: next ?? undefined })
      const { data } = await auth.getSession()
      return data ? claim() : setStage({ stage: "needsSignIn" })
    }
  } catch (error) {
    setStage({ stage: "failed", why: (error as Error).message })
  }
}

/// Claims the device's code for whoever is signed in here, which only they can then answer, and learns what it is.
async function claim() {
  setStage({ stage: "claiming" })
  const { data, error } = await auth.device({ query: { user_code: (flow as { code: string }).code } })
  if (error?.status === 429) return setStage({ stage: "failed", why: "That's too many tries. Try again later." })
  // Better Auth's server answers an expired code `expired_token`, which its client's types leave out.
  if ((error?.error as string | undefined) === "expired_token") return setStage({ stage: "failed", why: ended.expired, ended: true })
  if (error) return setStage({ stage: "failed", why: ended.unknown, ended: true })
  // Someone else opened this link first, and it's theirs to answer.
  if (!data.client_id) return setStage({ stage: "failed", why: "Someone else is approving this device.", ended: true })
  if (data.status !== "pending") return setStage({ stage: "failed", why: ended.approved, ended: true })
  // What the device calls itself, which this network's hook adds (`edge/auth.ts`).
  const { name, x_wing } = data as { name?: string; x_wing?: string | null }
  setStage({ stage: "comparing", name: name ?? "A device", device: data.client_id, xWing: x_wing ?? null })
}

/// The code of the key the passkey answered on this page derives, which a device that allows it shows too.
let shownCode: string | undefined

/// The passkey answered on this page, by its credential ID, with its PRF output if it gave one.
let used: { credential: string; prf?: Uint8Array; at: number } | undefined

/// What WebAuthn said as a passkey was made or used, as Better Auth hands it back.
type Answered = { webauthn?: { response: { id: string }; clientExtensionResults?: AuthenticationExtensionsClientOutputs } }

/// Keeps the passkey just answered, and says with it which key its PRF output derives, or that it gave none (`null`),
/// which a device that holds its person's key encrypts the key to (`edge/auth.ts`), and the passkey it replaces, if it
/// was made to.
async function answered(result: Answered, prf: Uint8Array | undefined | null) {
  used = { credential: result.webauthn!.response.id, prf: prf ?? undefined, at: Date.now() }
  const key = prf && (await prfKey(prf))
  const encrypted = key ? await rewrapped(prf!, key) : undefined
  if (prf !== undefined) await ask("/passkey/prf-key", { credential: used.credential, key, encrypted, replaces: flow.flow === "addPasskey" ? flow.replaces : undefined })
  shownCode = key ? await code(key) : undefined
}

/// The person's key encrypted to the X-Wing key `key` the passkey just used derives, where what's kept with it was
/// encrypted to the X25519 key its PRF output derived before X-Wing, which the edge keeps in its place.
async function rewrapped(prf: Uint8Array, key: string) {
  const { owner, key: encrypted, prf_key } = await ask<{ owner: string; key: string | null; prf_key: string | null }>("/passkey/encrypted-key", { credential: used!.credential })
  if (!encrypted || prf_key === key || prf_key?.length !== 64) return undefined
  const opened = await openedKey(prf, owner, used!.credential, encrypted)
  try {
    return await forPasskey(opened, owner, used!.credential, key)
  } finally {
    opened.fill(0)
  }
}

/// Has Google say who they are, which brings them back here to make their passkey (`setup`), with their invitation and the
/// name they typed, if they did. Google only proves it: nobody is signed in by it.
async function withGoogle() {
  const back = new URL(location.href)
  back.searchParams.delete("error")
  back.searchParams.delete("error_description")
  const { error } = await auth.signIn.social({
    provider: "google",
    callbackURL: "/sign-in/?setup",
    errorCallbackURL: back.href,
    ...(flow.flow === "join" && { additionalData: { invite: flow.invite, called: called().trim() } }),
  })
  if (error) throw new Error(error.message ?? "Google didn't answer. Try again.")
  // Google's page is opening.
  await new Promise(() => {})
}

/// Whether this browser's session was made in the last few minutes, as the edge asks of whoever approves something.
async function signedInJustNow() {
  const { data } = await auth.getSession()
  return !!data && Date.now() - new Date(data.session.createdAt).getTime() < 4 * 60_000
}

/// Signs in with a passkey, asked for its PRF output, which whoever was signed in here before no longer is.
async function withPasskey() {
  await auth.signOut()
  const result = await auth.signIn.passkey({ returnWebAuthnResponse: true, extensions: PRF })
  const { error } = result
  if ((error as { code?: string } | null)?.code === "PASSKEY_NOT_FOUND") {
    // The browser offered a passkey this network doesn't have: one since removed, or one an earlier network at this
    // address made. WebAuthn's Signal API has the password manager remove it, so it isn't offered again.
    const { webauthn } = result as Answered
    if (webauthn && PublicKeyCredential.signalUnknownCredential) PublicKeyCredential.signalUnknownCredential({ rpId: location.hostname, credentialId: webauthn.response.id })
    throw new Error("This passkey is no longer valid for this network. Try again and choose another one, or ask to be invited again if you have no other.")
  }
  if (error) throw await plainly("use", error)
  await answered(result as Answered, output((result as Answered).webauthn?.clientExtensionResults) ?? null)
}

/// A passkey just made: its PRF output if making it gave one. One that has PRF but gave none as it was made (most
/// providers but iCloud Keychain and Google Password Manager) gives it once it's used, so someone adding a passkey to
/// unlock with uses it once more here, with a tap of its own: a browser asks for a passkey only right after one, and
/// Safari refuses it otherwise. Someone joining has no key yet, and gives it the next time they sign in.
async function made(result: Answered, again: boolean) {
  const results = result.webauthn?.clientExtensionResults
  const prf = output(results)
  if (prf || !results?.prf?.enabled) return answered(result, prf ?? null)
  used = { credential: result.webauthn!.response.id, at: Date.now() }
  if (again) setStage({ stage: "confirm" })
}

/**
 * Shows the passkey just made, and where it's let unlock the key: by the device whose Add Passkey made it, itself,
 * where that device holds the key (`from`, `edge/auth.ts`), so there's no code to check; or on a device that holds it,
 * whose person taps Allow beside the code this page shows too.
 */
async function created() {
  type Mine = { devices: { id: string; name: string }[]; passkeys: { credential: string; from: string | null }[] }
  type Holders = { devices: { device: string; name: string }[] }
  const found = await Promise.all([tool<Mine>("sign-in_devices", {}), tool<Holders>("encryption_key", {})]).catch((error) => (report("sign_in.page.devices", error), undefined))
  // Where it can't tell which devices hold the key, it says to allow it on one that does, with the code.
  if (!found) return setStage({ stage: "created" })
  const [{ devices: mine, passkeys }, { devices }] = found
  // Each device by the name its person sees in Sign In & Security.
  const named = devices.map((holder) => ({ ...holder, name: mine.find((device) => device.id === holder.device)?.name ?? holder.name }))
  const from = passkeys.find((passkey) => passkey.credential === used?.credential)?.from
  setStage({ stage: "created", by: named.find((device) => device.device === from)?.name, on: named.map((device) => device.name) })
}

/// Tells the network's telemetry what went wrong here (GreptimeDB's `record`). A report that can't be made has no other way to be told.
const report = (name: string, error: unknown, attributes: Record<string, string> = {}) =>
  tool("greptimedb_record", { records: [{ name, attributes, error: error instanceof Error ? error.message : String(error) }] }).catch(() => {})

/// Names as a sentence says them: "A", "A and B", "A, B and C".
const listed = (names: string[]) => (names.length < 3 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`)

/// What a browser said when a passkey wasn't made or used, in the page's words, with what to do. Its own words go to
/// the network's telemetry, as they help whoever looks into it and nobody here: Safari's NotAllowedError says only that "the user
/// agent or the platform" didn't allow it. What this network's sign-in says (`edge/auth.ts`) is said as it is.
async function plainly(as: "make" | "use", error: { code?: string; message?: string }) {
  const browser = !error.code || /^(ERROR_|AUTH_CANCELLED|UNKNOWN_ERROR)/.test(error.code)
  if (!browser) return new Error(error.message ?? "That didn't work. Try again.")
  const record = { name: "sign_in.page.passkey", attributes: { as, code: error.code ?? "" }, error: error.message ?? "" }
  console.error("passkey", record)
  await report(record.name, record.error, record.attributes)
  return new Error(as === "make" ? "Not saved. Create a passkey to try again." : "No passkey was used. Try again.")
}

/// Calls a tool of the network's as whoever is signed in here, as the web client does (`clients/web/host.js`), for
/// them or for a group or the network they own (`subject`).
async function tool<T>(name: string, inputs: object, subject?: string): Promise<T> {
  const params = { name, arguments: inputs, ...(subject && { _meta: { subject } }) }
  const response = await fetch("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }) })
  const { result, error } = await response.json()
  const said = result?.content?.[0]?.text
  if (error || result?.isError) throw new Error(error?.message ?? said ?? "That didn't work. Try again.")
  return JSON.parse(said)
}

/// What the encryption app says of someone's key (`encryption_key`): what tells it from another, once there's one, the
/// devices asking for it, a group's or the network's sealed to the person's own, and which servers should hold the
/// keys of what's encrypted for them and don't.
interface Held {
  check: string | null
  asking: { device: string; name: string; x_wing: string | null }[]
  wrapped: string | null
  access: { artifact: string; epoch: number; servers: Server[]; missing: Server[]; extra: Server[] }[]
}
/// A server, with the X-Wing key it published, which its keys are encrypted to: one that hasn't is handed them by
/// another server once it has (`encryption_check`).
type Server = { key: string; name: string | null; x_wing: string | null }

/// Someone's whose a key is, as a person reads it.
const whose = (scope: string) => (scope === "network" ? "the network's" : `${scope.split("/").pop()}'s`)

/**
 * The person's own key, which the passkey just answered here opens, with whose it is. Where they have none yet, it's
 * made here, sealed to this passkey, which is how anyone's key is first made. Where they have one this passkey can't
 * open, it says how to allow it.
 */
async function ownKey(): Promise<{ owner: string; who: string; key: Uint8Array<ArrayBuffer>; made: boolean }> {
  if (!used?.prf) throw new Error(NO_PRF)
  // `owner` is who the key was made for, by the username they had then, which what's sealed with it names; `who` is
  // who they are now.
  const { owner, who = owner, key } = await ask<{ owner: string; who?: string; key: string | null }>("/passkey/encrypted-key", { credential: used.credential })
  if (key) return { owner, who, key: await openedKey(used.prf, owner, used.credential, key), made: false }
  if ((await tool<Held>("encryption_key", {})).check) throw new Error("This passkey can't unlock your key yet. Allow it in Sign In & Security on a device that holds your key, then try again.")
  const made = crypto.getRandomValues(new Uint8Array(32))
  const { passkeys } = await tool<{ passkeys: { id: string; credential: string; prf_key: string | null }[] }>("sign-in_devices", {})
  const passkey = passkeys.find((passkey) => passkey.credential === used!.credential)
  if (!passkey?.prf_key) throw new Error(NO_PRF)
  await tool("encryption_store", { check: await check(made) }, owner)
  const keys = JSON.stringify({ [passkey.credential]: { prf_key: passkey.prf_key, key: await forPasskey(made, owner, passkey.credential, passkey.prf_key) } })
  await tool("sign-in_encrypt_for_passkeys", { passkey: passkey.id, keys })
  return { owner, who, key: made, made: true }
}

/// What the encryption app says of whose each scope's key is, for the scopes the person's own key opens: theirs, and
/// the network's and the groups' they own that are sealed to theirs, all asked at once. One they can't read, or whose
/// key isn't sealed to theirs, isn't.
async function sealedTo(who: string): Promise<[string, Held][]> {
  const { groups } = await tool<{ groups: { group: string; owners: string[] }[] }>("permissions_groups", {})
  const scopes = ["network", ...groups.filter((group) => group.owners.includes(who)).map((group) => group.group)]
  const held = await Promise.all(scopes.map((scope) => tool<Held>("encryption_key", {}, scope).catch(() => null) /* a scope they've no key for is refused */))
  return scopes.flatMap((scope, at) => (held[at]?.wrapped ? [[scope, held[at]!] as [string, Held]] : []))
}

/// The machines a scope's keys go to: the device the link names, where it's asking for its person's own key, and the
/// servers that should hold the keys of what's encrypted for the scope and don't. By what each is called.
const going = (held: Held, device?: string) => [
  ...(device ? held.asking.filter((asked) => asked.device === device).map((asked) => asked.name) : []),
  ...held.access.flatMap((artifact) => artifact.missing.filter((server) => server.x_wing).map((server) => server.name ?? server.key.slice(0, 8))),
]

/**
 * Hands a scope's keys over in one `encryption_store`: to the device the link names, if it's one of its person's
 * asking for their own key, as the Vault asks before it opens the link; and to the servers that act for the scope and
 * are waiting for them, taking them from any that hold them and no longer act for it. A group's or the network's key
 * is sealed to its owner's own, and made here the first time. The machines it went to.
 */
async function handOver(key: Uint8Array<ArrayBuffer>, owner: string, scope: string, held: Held, device?: string) {
  const store: { check?: string; wrapped?: object; device?: object; artifacts?: object[] } = {}
  let opened = key
  if (scope !== owner && !held.check) {
    // Nobody has made it yet: it's made here, sealed to its owner's own key, which opens it from then on, as theirs
    // was first made sealed to their passkey.
    opened = crypto.getRandomValues(new Uint8Array(32))
    Object.assign(store, { check: await check(opened), wrapped: await wrap(opened, key, owner, scope) })
  } else if (scope !== owner) {
    if (!held.wrapped) throw new Error(`Your key doesn't open ${whose(scope)} key yet.`)
    opened = await unwrap(key, owner, scope, held.wrapped)
    if ((await check(opened)) !== held.check) throw new Error(`What's kept as ${whose(scope)} key isn't it, so nothing was handed over.`)
    // One sealed with X25519, as before X-Wing, is sealed again with X-Wing in its place.
    if (!isXWing(Uint8Array.from(atob(held.wrapped), (char) => char.charCodeAt(0)))) store.wrapped = await wrap(opened, key, owner, scope)
  }
  try {
    if (device) {
      const asked = held.asking.find((asked) => asked.device === device)
      if (!asked) throw new Error("That device isn't asking for your key. Choose Unlock with Passkey on it again.")
      if (!asked.x_wing) throw new Error(`${asked.name}'s app is too old to hold your key. Update it, then choose Unlock with Passkey on it again.`)
      store.device = { key: device, name: asked.name, ...(await forDevice(key, owner, device, asked.x_wing)) }
    }
    // Only servers that published an X-Wing key are handed keys: what's encrypted is encrypted with X-Wing.
    store.artifacts = await Promise.all(
      held.access.flatMap(({ artifact, epoch, servers, missing, extra }) => {
        if (!missing.some((server) => server.x_wing) && !extra.length) return []
        const should = [...servers, ...missing].filter((server) => server.x_wing && !extra.some((other) => other.key === server.key))
        return should.length ? [forServers(opened, artifact, epoch, should as { key: string; x_wing: string }[])] : []
      }),
    )
    if (store.check || store.wrapped || store.device || store.artifacts.length) await tool("encryption_store", store, scope)
    return going(held, device)
  } finally {
    if (opened !== key) opened.fill(0)
  }
}

/**
 * Unlock with Passkey: the passkey just answered opens its person's key, or makes it, and hands it to the device the
 * link names, if it does, and to the servers waiting for the keys it opens: the person's own, and the network's and
 * their groups' sealed to it, or only the group's or network's the link names (`scope`), as older apps link it. Each
 * scope's is asked for and handed over at once, and a server that's asleep takes its keys once it's back.
 */
async function unlock(device: string | undefined, scope: string | undefined) {
  setStage({ stage: "unlocking", doing: "Unlocking your key…" })
  const { owner, who, key, made } = await ownKey()
  try {
    const own = device || !scope || scope === owner ? tool<Held>("encryption_key", {}, owner).then((held) => [[owner, held] as [string, Held]]) : []
    const others = scope && scope !== owner ? tool<Held>("encryption_key", {}, scope).then((held) => [[scope, held] as [string, Held]]) : scope || made ? [] : sealedTo(who)
    const scopes = (await Promise.all([own, others])).flat()
    const names = [...new Set(scopes.flatMap(([each, held]) => going(held, each === owner ? device : undefined)))]
    if (names.length) setStage({ stage: "unlocking", doing: `Handing your key to ${listed(names)}…` })
    const handed = await Promise.all(scopes.map(([each, held]) => handOver(key, owner, each, held, each === owner ? device : undefined)))
    setStage({ stage: "unlocked", handed: scopes.map(([each], at) => [each === owner ? "your" : whose(each), [...new Set(handed[at])]] as [string, string[]]).filter(([, names]) => names.length) })
  } finally {
    key.fill(0)
  }
}

/// A passkey that can unlock: made from here, where the one just used can't, as Sign In & Security's Add Passkey does.
async function another() {
  const { link } = await ask<{ link: string }>("/passkey/another", { credential: used?.credential })
  location.replace(link)
}

/// Once a passkey is made: for someone setting up their first (onboarding's Set Up Your Passkey, `unlock` in its link,
/// the device that asked), their key is made with it and handed to that device and their servers, as Unlock with
/// Passkey does; otherwise, where it's let unlock the key.
async function afterAdding() {
  if (flow.flow !== "addPasskey" || flow.unlock === undefined) return created()
  await unlock(flow.unlock || undefined, undefined).catch((error: Error) => void setStage({ stage: "failed", why: error.message }))
}

/// Makes the passkey of someone Google just proved (`setup`), by the link the edge gave them, and signs them in with it.
async function makeYours() {
  const { link } = stage() as { link: string }
  const result = await auth.passkey.addPasskey({ context: link, createSession: true, extensions: PRF, returnWebAuthnResponse: true })
  const { error } = result
  if ((error as { code?: string } | null)?.code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED") throw new Error("This device has a passkey of yours already. Sign in with it.")
  if (error) throw await plainly("make", error)
  await made(result as Answered, false)
  location.replace("/")
}

/// The passkey question, and what answering it lets in. Someone joining makes their passkey, and is signed in
/// with it. Whoever was signed in here before no longer is.
async function signIn() {
  if (flow.flow === "addPasskey") {
    await auth.signOut()
    const result = await auth.passkey.addPasskey({ context: flow.another, createSession: true, extensions: PRF, returnWebAuthnResponse: true })
    const { error } = result
    // Better Auth's own words for a device that holds a passkey of theirs already, which is all the browser says.
    if ((error as { code?: string } | null)?.code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED") throw new Error("This device has a passkey of yours already. Open the link on another one.")
    if (error) throw await plainly("make", error)
    await made(result as Answered, true)
    if (stage().stage !== "confirm") await afterAdding()
    return
  }
  if (flow.flow === "join") {
    if (!called().trim()) throw new Error("Say your name first.")
    await auth.signOut()
    // Their username is made of the name they typed, as their passkey is made.
    const result = await auth.passkey.addPasskey({ context: `${flow.invite}:${called().trim()}`, createSession: true, extensions: PRF, returnWebAuthnResponse: true })
    if (result.error) throw await plainly("make", result.error)
    await made(result as Answered, false)
  } else if (flow.flow === "assistant" && (await signedInJustNow())) {
    // Signed in just now: Allow needs nothing more.
  } else await withPasskey()
  // What stops it is a stage of its own, which for a passkey that can't unlock offers to make one that can.
  if (flow.flow === "unlock") return unlock(flow.device, flow.scope).catch((error: Error) => setStage({ stage: "failed", why: error.message }))
  if (flow.flow === "assistant") {
    // They allowed it and signed in, so the assistant is sent back with what it came for.
    const { url } = await ask<{ url: string }>("/oauth2/consent", { accept: true, oauth_query: flow.request })
    return location.replace(url)
  }
  // Signed in, someone is shown their Home Screen: this browser has the app too, the web client.
  if (flow.flow !== "device") return location.replace(flow.flow === "signIn" ? home : "/")
  await claim()
}

/// Cancel on the consent page: the assistant is sent back told no (`access_denied`), whether or not anyone's signed in.
async function cancel() {
  const { url } = await ask<{ url: string }>("/oauth2/consent", { accept: false, oauth_query: (flow as { request: string }).request })
  location.replace(url)
}

/// This person's answer to the device whose code they compared. Saying it matches asks for their passkey, if it
/// wasn't just answered here, so the device holds their key as it comes in when the passkey unlocks it.
async function respond(yes: boolean) {
  const { name, device, xWing } = stage() as { name: string; device: string; xWing: string | null }
  if (!yes) {
    await ask("/device/deny", { userCode: (flow as { code: string }).code })
    return setStage({ stage: "denied", name })
  }
  // The edge approves only for someone who signed in in the last five minutes (`edge/auth.ts`).
  const fresh = used && Date.now() - used.at < 4 * 60_000
  if (!fresh && !(await signedInJustNow())) await withPasskey()
  await ask("/device/approve", { userCode: (flow as { code: string }).code })
  setStage({ stage: "approved", name, unlocked: await handedTo(device, name, xWing) })
}

/// Whether a phone's app signs in on this page, with its own passkeys (`native`), which it does until they couldn't.
const [here, setHere] = createSignal(native)

/// Signs the phone's app this page is in in with a passkey from its own sheet, and lets it in, as its person would where
/// they compare its code, which here, on the device itself, there's no need to: with their key too, where the passkey
/// unlocks it. Where the sheet couldn't, they sign in in the browser, or with a QR code.
async function signInHere() {
  try {
    await withPasskey()
  } catch (error) {
    setHere(false)
    throw error
  }
  await claim()
  const now = stage()
  if (now.stage === "failed") throw new Error(now.why)
  if (now.stage === "comparing") await respond(true)
}

/// Lets a device just approved hold its person's key too, where the passkey just answered unlocks it and the device
/// published an X-Wing key with its code, which an app too old to read X-Wing didn't. Whether it does.
async function handedTo(device: string, name: string, xWing: string | null) {
  if (!used?.prf || !xWing) return false
  const { owner, key } = await ask<{ owner: string; key: string | null }>("/passkey/encrypted-key", { credential: used.credential })
  if (!key) return false
  const opened = await openedKey(used.prf, owner, used.credential, key)
  try {
    await tool("encryption_store", { device: { key: device, name, ...(await forDevice(opened, owner, device, xWing)) } }, owner)
  } finally {
    opened.fill(0)
  }
  return true
}

/// The link the device gives, as it's opened anywhere else, and as it's shown, which is short enough to type.
const link = new URL(location.href)
link.searchParams.delete("app")
link.searchParams.delete("why")
const typed = `${link.host}${link.pathname}${link.search}`
/// Whether this device has a share sheet to hand the link to.
const shares = "share" in navigator

/// Hands the link to the device's share sheet, or copies it where there's none. Closing the sheet isn't a problem.
async function share() {
  if (!shares) return navigator.clipboard.writeText(link.href).then(() => setCopied(true))
  await navigator.share({ url: link.href }).catch((error: Error) => {
    if (error.name !== "AbortError") throw error
  })
}

/// What a stage shows, as `SignIn` takes it, whether it asks for a name, and the assistant it asks about.
type Shows = Parameters<typeof SignIn>[0] & { asksName?: boolean; only?: string; app?: App; elsewhere?: boolean }

/// What each stage shows: its heading, the spinner's line while something's under way, the code, the warning, the
/// problem, the button and what it does, and the one line left once it's answered.
function shows(): Shows {
  const now = stage()
  const failed = now.stage === "failed" ? now.why : undefined
  switch (flow.flow) {
    case "deviceInApp":
      if (how() === "away") return { heading: "Sign in on another device", button: shares ? "Share Link" : copied() ? "Copied" : "Copy Link", onSignIn: share, stop: "Back", onStop: () => setHow("passkey"), elsewhere: true }
      if (here()) return { heading: "Sign in", problem: why, button: withPasskeyButton, onSignIn: signInHere, stop: scanButton, onStop: () => setSheet(true), more: "Use Another Device", onMore: () => setHow("away") }
      return { heading: "Sign in", note: "Check this code where you sign in", code: shown, problem: why, button: native ? "Sign In in Browser" : withPasskeyButton, onSignIn: () => location.assign(link.href), stop: scanButton, onStop: () => setSheet(true), more: "Use Another Device", onMore: () => setHow("away") }
    case "device":
      switch (now.stage) {
        case "checking":
          return { heading: "Approve a device", status: "Checking you're signed in…" }
        case "needsSignIn":
          return { heading: "Sign in", problem: refused, button: withPasskeyButton, onSignIn: signIn }
        case "claiming":
          return { heading: "Approve a device", status: "Finding the device…" }
        case "comparing":
          return {
            heading: `Approve ${now.name}?`,
            note: "It should be showing",
            code: shown,
            warning: "It will act as you. If the code differs, or you didn't ask for this, stop.",
            button: "It matches",
            onSignIn: () => respond(true),
            stop: "Stop",
            onStop: () => respond(false),
          }
        // Done, as Google's and GitHub's device pages are: nothing left to answer here.
        case "approved":
          return { mark: <DoneMark />, heading: `${now.name} is signed in`, done: now.unlocked ? "It holds your key too. You can close this page and go back to it." : "You can close this page and go back to it." }
        case "denied":
          return { heading: `${now.name} wasn't approved`, done: "You can close this page." }
        // A code that has ended is started again only on its device, which shows another: this offers it, or says there's none to try here.
        default: {
          const heading = "Approve a device"
          if (now.stage !== "failed" || !now.ended) return { heading, problem: failed, button: "Try Again", onSignIn: begin }
          const next = now.next
          return next ? { heading, problem: failed, button: "Approve the New Code", onSignIn: () => location.assign(new URL(`?${new URLSearchParams({ ...Object.fromEntries(params), user_code: next })}`, location.href).href) } : { heading, problem: failed }
        }
      }
    case "phone":
      return now.stage === "failed" ? { heading: "Sign in", problem: failed } : { heading: "Sign in", status: "Signing you in…" }
    case "assistant":
      switch (now.stage) {
        case "ready": {
          const { app } = now
          return {
            mark: <Logos app={app} />,
            heading: `${app.name} wants to use your network`,
            app,
            button: "Allow",
            onSignIn: signIn,
            stop: "Cancel",
            onStop: cancel,
            beside: true,
          }
        }
        case "failed":
          return { heading: "Sign in", problem: `Couldn't tell who's asking: ${failed}`, button: "Try Again", onSignIn: begin }
        default:
          return { heading: "Sign in", status: "Checking who's asking…" }
      }
    case "unlock":
      switch (now.stage) {
        // Each machine named once, a device that's also its person's server being one machine, with what it opens.
        case "unlocking":
          return { heading: "Unlock with Passkey", status: now.doing }
        case "unlocked": {
          const said = now.handed.map(([whose, names]) => `${listed(names)} can open ${whose} Vault now.`)
          return { heading: "Unlock with Passkey", done: `${said.length ? said.join(" ") : "Nothing was waiting for your key."} You can close this page.` }
        }
        case "failed":
          return failed === NO_PRF
            ? { heading: "Unlock with Passkey", problem: "This passkey can't unlock your key. Replace it with one that can, saved in iCloud Keychain or Google Password Manager. It stays until the new one works.", button: "Replace Your Passkey", onSignIn: another, stop: "Try Another Passkey", onStop: signIn }
            : { heading: "Unlock with Passkey", problem: failed, button: "Try Again", onSignIn: signIn }
        default:
          return { heading: "Unlock with Passkey", note: flow.device ? "Use a passkey of yours to let the device hold your key." : flow.scope ? `Use your passkey to hand ${whose(flow.scope)} key to the servers waiting for it.` : "Use your passkey to hand your keys to the servers waiting for them.", button: "Continue", onSignIn: signIn }
      }
    case "addPasskey": {
      // Made to replace one that can't unlock, which goes once a device that holds their key allows this one.
      const heading = flow.unlock !== undefined ? "Set Up Your Passkey" : flow.replaces ? "Replace Your Passkey" : "Add a passkey"
      switch (now.stage) {
        // Setting up the first: its key is made and handed over, as Unlock with Passkey does.
        case "unlocking":
          return { heading, status: now.doing }
        case "unlocked":
          return { mark: <DoneMark />, heading: "You're All Set", done: `Your passkey signs you in and opens your Vault. Go back to ${app()}.` }
        case "failed":
          return { heading, problem: now.why, button: "Try Again", onSignIn: afterAdding }
        // One more tap, for its PRF output, which a browser gives only right after one.
        case "confirm":
          return { heading, note: "Use your new passkey once, so it can unlock your key on a new device.", button: "Use Passkey", onSignIn: () => withPasskey().then(afterAdding) }
        case "created":
          if (!shownCode) return { heading, done: "Your passkey is created, and you can sign in with it, but it can't unlock your key on a new device. Passkeys saved in iCloud Keychain or Google Password Manager can." }
          if (now.by) return { heading, done: `Your passkey is created. Go back to ${app()} on ${now.by}: it lets your passkey unlock your key.` }
          // The code is for comparing with the one a device that holds the key shows beside Allow: with no such device there's nothing to compare it with.
          if (now.on && !now.on.length) return { heading, done: "Your passkey is created, and you can sign in with it. No device holds your key yet, so there's nothing to allow." }
          return {
            heading,
            note: `Your passkey is created. To let it unlock your key, open ${app()} on ${now.on ? listed(now.on) : "a device that holds your key"} and tap Allow, but only if it shows this same code.${flow.replaces ? " Your old passkey is removed then." : ""}`,
            code: shownCode,
          }
        default:
          return { heading, button: "Create a passkey", onSignIn: signIn }
      }
    }
    case "join":
      if (now.stage === "failed") return { heading: "Join", problem: now.why, button: "Try Again", onSignIn: begin }
      if (now.stage !== "invited") return { heading: "Join", status: "Checking your invitation…" }
      // Only Google can say whose email it is, and then they make their passkey.
      if (now.email) return { heading: "Join", only: now.email, problem: refused, button: "Continue with Google", onSignIn: withGoogle, asksName: true }
      return { heading: "Join", problem: refused, button: "Create a passkey", onSignIn: signIn, asksName: true }
    case "setup":
      if (now.stage === "failed") return { heading: "Set up", problem: now.why, button: "Start Again", onSignIn: () => location.replace("/sign-in/") }
      if (now.stage !== "setUp") return { heading: "Set up", status: "Checking your account…" }
      // Someone with a passkey already uses it, or makes one on this device.
      if (now.passkeys) return { heading: "Welcome back", problem: refused, button: withPasskeyButton, onSignIn: signIn, stop: "Make a passkey on this device", onStop: makeYours }
      return { heading: "Make your passkey", problem: refused, button: "Create a passkey", onSignIn: makeYours }
    case "signIn":
      return {
        heading: "Sign in",
        problem: refused,
        button: withPasskeyButton,
        onSignIn: signIn,
        stop: scanButton,
        onStop: () => setSheet(true),
        setup: google() && trusts() ? `Set up with your ${short()} account` : undefined,
        onSetup: withGoogle,
      }
  }
}

/// The check mark a device page shows once it's done.
function DoneMark() {
  return (
    <View style={look.done}>
      <Icon name="check" />
    </View>
  )
}

/// The two ways to sign in: a passkey, and a QR code a phone scans.
const withPasskeyButton = <><Icon name="key" along />Sign in with passkey</>
const scanButton = <><Icon name="qr-code" along />Scan from my phone</>

/// The app's logo, or its initial on a plain tile when it has none or it doesn't load, joined to the network's mark.
function Logos(props: { app: App }) {
  return (
    <View style={look.logos}>
      <Show
        when={props.app.logo}
        fallback={
          <View style={look.tile}>
            <Text style={look.initial}>{[...props.app.name][0].toUpperCase()}</Text>
          </View>
        }
      >
        {(logo) => <Image src={logo()} alt="" style={look.logo} />}
      </Show>
      <Text style={look.joins} aria-hidden="true">···</Text>
      <Image src={mark} srcDark={markDark} alt="" style={look.logo} />
    </View>
  )
}

/// Who the app would act as, what it will be able to do, as its token allows, a warning only when its metadata
/// doesn't add up, and where it's taken out again.
/// It reaches `/mcp`, every app's tools, as this person, and with `offline_access` it's given a refresh token.
function Consent(props: { app: App }) {
  const stays = params.get("scope")?.split(" ").includes("offline_access")
  return (
    <>
      <Text style={look.account}>{[props.app.person && `as ${props.app.person}`, location.host].filter(Boolean).join(" · ")}</Text>
      <View style={look.can} role="group">
        <Text style={look.heading} role="heading">{props.app.name} will be able to</Text>
        <Can>Use your apps' tools as you, like email, calendar and files</Can>
        <Can>Reach only what you can, nothing more</Can>
        {stays && <Can>Stay connected until you remove it</Can>}
      </View>
      <Show when={props.app.to}>
        <View style={look.warning}>
          <View style={look.warns}>
            <Icon name="warning-circle" />
          </View>
          <Text style={look.grows}>{props.app.name} says it's from {props.app.from} but sends you back to {props.app.to}. Allow only if you trust {props.app.to}.</Text>
        </View>
      </Show>
      <Text style={look.note}>Allow only apps you trust. You can remove {props.app.name} anytime in Devices.</Text>
    </>
  )
}

/// One thing an app will be able to do, with a check mark before it.
function Can(props: { children: string }) {
  return (
    <View style={look.row}>
      <View style={look.tick}>
        <Icon name="check" />
      </View>
      <Text style={look.grows}>{props.children}</Text>
    </View>
  )
}

/// The link a signed-in device's camera opens to let in the device showing `code`: Devices, with Let In.
const letIn = (code: string) => `${location.origin}/settings/sign-in/devices?let_in=${code}`

/// This browser's own code, which a device where its person is signed in scans to let it in, as a device asks for
/// one (RFC 8628's device authorization, `scope` `browser`): where it is, and whatever device scanned it, as it
/// learns every two seconds (`/browser/token`). Let in, it's signed in, and goes where signing in would have.
type Shown = { link: string; scannedBy?: string } | { refused: string } | undefined
const [ownCode, setOwnCode] = createSignal<Shown>()
let asking: ReturnType<typeof setTimeout> | undefined
async function showOwnCode() {
  clearTimeout(asking)
  setOwnCode(undefined)
  const client = `browser-${[...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`
  const response = await fetch("/sign-in/auth/device/code", { method: "POST", body: new URLSearchParams({ client_id: client, scope: "browser" }) })
  if (!response.ok) return setOwnCode({ refused: response.status === 429 ? "Too many codes from here. Try again in a minute." : "Couldn't make a code. Try again." })
  const { device_code, user_code } = await response.json()
  setOwnCode({ link: letIn(user_code) })
  const learn = async () => {
    const said = await ask<{ state: string; scanned_by?: string | null; by?: string | null }>("/browser/token", { device_code }).catch(() => ({ state: "waiting" }) as { state: string; scanned_by?: string | null; by?: string | null })
    if (said.state === "approved") return location.replace(flow.flow === "signIn" ? home : "/")
    if (said.state === "denied") return setOwnCode({ refused: `Not let in. ${said.by ?? "The device that scanned it"} said it wasn't them.` })
    if (said.state === "expired") return showOwnCode()
    setOwnCode({ link: letIn(user_code), scannedBy: said.scanned_by ?? undefined })
    asking = setTimeout(learn, 2000)
  }
  asking = setTimeout(learn, 2000)
}

/// A device's code, shown: its QR code for a phone's camera, and what to do with it.
function OwnCode(props: { link?: string; scannedBy?: string; refused?: string; onAgain: () => void }) {
  return (
    <View style={look.code}>
      <Show
        when={!props.refused}
        fallback={
          <>
            <View role="alert" style={look.refused}>
              <Icon name="warning-circle" />
              <Text style={look.grows}>{props.refused}</Text>
            </View>
            <Button onPress={props.onAgain}>Show a New Code</Button>
          </>
        }
      >
        <QrCode link={props.link} label="A code a phone where you're signed in scans to let this device in" scanned={props.scannedBy && "Scanned"} />
        <View style={look.said}>
          <Show when={props.scannedBy} fallback={<Text>Scan with your phone's camera</Text>}>
            <Text>Scanned by {props.scannedBy}</Text>
          </Show>
          <Text style={look.small}>{props.scannedBy ? "Tap Let In on it to finish." : `Your phone needs to be signed in to ${app()}.`}</Text>
        </View>
      </Show>
    </View>
  )
}

/// What a code scanned here is: a code a signed-in device showed (`phone_code`) signs this browser in, as its own camera
/// would have opened it, and anything else says why not, in the words of the Scan Code tab's states.
function scannedCode(text: string): CodeProblem | void {
  const url = URL.canParse(text) ? new URL(text) : undefined
  const ours = url && (url.hash.startsWith("#phone=") || url.searchParams.has("let_in") || url.searchParams.has("unlock"))
  if (url && ours && url.origin !== location.origin) return { icon: "globe", heading: "This code is for another network", text: `It's from ${url.host}. Scan a code from ${app()}.` }
  if (!url || !url.hash.startsWith("#phone=") || url.pathname !== "/sign-in/") {
    return { icon: "qr-code", heading: "This isn't a sign-in code", text: "Scan the code under Add a Device, in Settings › Devices, on a device where you're signed in." }
  }
  location.replace(text)
  location.reload()
}

/// This browser's code, and where it can scan one: a browser signing in beside a camera has both (Show Code, Scan Code).
const Codes = () =>
  flow.flow === "signIn" ? <CodeTabs show={<OwnCode {...own()} onAgain={() => void showOwnCode()} />} onScan={scannedCode} /> : <OwnCode {...own()} onAgain={() => void showOwnCode()} />

/// Whether the sheet with this browser's code is open (Scan from my phone).
const [sheet, setSheet] = createSignal(false)
/// A browser signing in shows its own code once its sheet opens. The app's own window shows the code its device has,
/// which needs no asking.
const showsCode = () => (flow.flow === "signIn" && sheet()) || flow.flow === "deviceInApp"
createEffect(
  () => flow.flow === "signIn" && showsCode() && ownCode() === undefined,
  (needed) => void (needed && !asking && showOwnCode()),
)
const own = (): { link?: string; scannedBy?: string; refused?: string } => {
  if (flow.flow === "deviceInApp") return { link: letIn(flow.code) }
  const now = ownCode()
  return now && "refused" in now ? { refused: now.refused } : { link: now?.link, scannedBy: now?.scannedBy }
}

begin()

render(
  () => (
    <SignIn
      mark={shows().mark ?? mark}
      markDark={markDark}
      heading={shows().heading}
      note={shows().note}
      code={shows().code}
      warning={shows().warning}
      problem={shows().problem}
      status={shows().status}
      button={shows().button}
      quiet={shows().quiet}
      onSignIn={shows().onSignIn}
      stop={shows().stop}
      onStop={shows().onStop}
      beside={shows().beside}
      done={shows().done}
      setup={shows().setup}
      onSetup={shows().onSetup}
      more={shows().more}
      onMore={shows().onMore}
    >
      <Sheet heading="Sign in with a QR code" open={sheet()} onClose={() => setSheet(false)}>
        <Show when={sheet()}>
          <Codes />
        </Show>
      </Sheet>
      {shows().app && <Consent app={shows().app!} />}
      {shows().elsewhere && (
        <View style={look.elsewhere}>
          <Text style={look.grey}>Open this where you're signed in</Text>
          <Text style={look.link}>{typed}</Text>
          <Text style={look.grey}>It will show</Text>
          <Text style={look.shown}>{shown}</Text>
        </View>
      )}
      {shows().only && <Text style={look.account}>This invitation is for {shows().only}</Text>}
      {shows().asksName && !shows().done && (
        <Field>
          <Input name="name" aria-label="Your name" autoFocus autoComplete="name" placeholder="Your name" required value={called()} onChangeText={setCalled} />
        </Field>
      )}
    </SignIn>
  ),
)
