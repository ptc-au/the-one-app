// Unlock with Passkey and Add Passkey in the app itself, on a device with a passkey sheet of its own (`canUsePasskeys`:
// a phone's), which gives a passkey's PRF output where an app's web view doesn't. The sheet answers WebAuthn's
// requests, which the sign-in edge makes as it makes the sign-in page's (`passkey_request`, by way of this person's
// server, as the app has no browser session), and what the passkey then lets happen is the sign-in page's own code
// (`hand-over.ts`). Where the device has no sheet, or its passkey has no PRF, or the sheet couldn't, it's done on the
// sign-in page in the device's browser, as it always was.
import { call, canUsePasskeys, createPasskey, getPasskey, open, toast, type PasskeyJSON } from "ui"
import { answered, listed, unlock, type Asks, type Used } from "./hand-over.ts"
import { base64, prf, unbase64 } from "./passkey.ts"

/// What the passkey's requests and the network's tools are asked as: the sign-in edge's session the passkey makes,
/// whose cookies each request gives back for the next, as a browser keeps them. Each request goes by way of a server,
/// encrypted to the network's edge by the device (`request`), with a key of its own the edge answers with, so the
/// server reads and changes nothing of them: not the session's cookies, nor what the passkey hands over.
function asking(): Asks {
  let cookie = ""
  return {
    async ask<T>(path: string, body: object) {
      const reply = crypto.getRandomValues(new Uint8Array(32))
      const request = JSON.stringify({ path, body, cookie, reply: base64(reply) })
      const { sealed } = JSON.parse(await call("sign-in_passkey_request", { request })) as { sealed: string }
      const bytes = unbase64(sealed)
      const key = await crypto.subtle.importKey("raw", reply, "AES-GCM", false, ["decrypt"])
      const opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: new TextEncoder().encode("one/sign-in/1/passkey-answer") }, key, bytes.slice(12))
      const answer: { status: number; body: { message?: string } | null; cookie: string } = JSON.parse(new TextDecoder().decode(opened))
      cookie = answer.cookie
      if (answer.status >= 400) throw new Error(answer.body?.message ?? "That didn't work. Try again.")
      return answer.body as T
    },
    tool: async (name, inputs, subject) => JSON.parse(await call(name, inputs, subject ? { subject } : undefined)),
  }
}

const base64url = (bytes: Uint8Array) => base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

/// WebAuthn's options, as the sign-in edge gives them, with PRF asked of the network at `host` (`passkey.ts`), in JSON.
const withPrf = (options: { extensions?: object }, host: string) => ({ ...options, extensions: { ...options.extensions, prf: { eval: { first: base64url(prf(host).prf.eval.first) } } } })

/// The PRF output a passkey gave in the sheet, if it gave one.
const output = (credential: PasskeyJSON) => {
  const first = credential.clientExtensionResults?.prf?.results?.first
  return typeof first === "string" ? unbase64(first.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(first.length / 4) * 4, "=")) : undefined
}

/// What the sign-in edge checks of a passkey: its JSON but what its extensions gave, which stays here.
const response = ({ clientExtensionResults: _, ...rest }: PasskeyJSON) => rest

/// The sheet's answer, or why it couldn't as an error of its own, which the browser is the way past (`elsewhere`).
class Couldnt extends Error {}
const sheet = (asked: Promise<PasskeyJSON | undefined>) => asked.catch((error: Error) => Promise.reject(new Couldnt(error.message)))

/// Signs in with a passkey of this person's, with the sheet, asked for its PRF output, `only` the one named, if it is:
/// the passkey used, as the sign-in page keeps it, and its key's code, none where the sheet was closed.
async function signIn(asks: Asks, host: string, only?: string): Promise<{ used: Used; code?: string } | undefined> {
  const options = await asks.ask<{ extensions?: object }>("/passkey/generate-authenticate-options", {})
  const used = await sheet(getPasskey({ ...withPrf(options, host), ...(only && { allowCredentials: [{ id: only, type: "public-key" }] }) }))
  if (!used) return undefined
  await asks.ask("/passkey/verify-authentication", { response: response(used) })
  return answered(asks, used.id, output(used) ?? null)
}

/// The sign-in page in the device's browser, which does it where the app can't: with `why`, the sheet's words, said
/// first, with the way there; without, at once. → false: it wasn't done here.
async function elsewhere(link: string, why?: string) {
  if (why === undefined) await open(link)
  else await toast(why, { action: { label: "Use Browser", run: () => void open(link) } })
  return false
}

/// What a passkey handed over, as the sign-in page says it.
const said = (handed: [whose: string, names: string[]][]) =>
  handed.length ? handed.map(([whose, names]) => `${listed(names)} can open ${whose} Vault now.`).join(" ") : "Nothing was waiting for your key."

/// Hands the person's key on, with its passkey's PRF output, as the sign-in page's Unlock with Passkey does: to this
/// device or another of theirs asking for it (`device`, as `encryption_key` lists it asking), and to the servers
/// waiting for the keys it opens, theirs, or only a group's or the network's they own (`scope`). A passkey with no PRF
/// is replaced on the sign-in page, which says so. → whether it was done here, which it says.
export async function unlockWithPasskey(inputs: { device?: string; scope?: string } = {}) {
  const { link } = JSON.parse(await call("sign-in_unlock_with_passkey", inputs))
  if (!canUsePasskeys()) return elsewhere(link)
  const asks = asking()
  try {
    const { used } = (await signIn(asks, new URL(link).host)) ?? {}
    if (!used) return false
    if (!used.prf) return elsewhere(link)
    await toast(said(await unlock(asks, used, inputs.device, inputs.scope, () => {})))
    return true
  } catch (error) {
    if (error instanceof Couldnt) return elsewhere(link, error.message)
    throw error
  } finally {
    asks.ask("/sign-out", {}).catch(() => {}) // It ends by itself soon after (`passkeyRequest` in `edge/auth.ts`).
  }
}

/// Makes another passkey of the person's, with the sheet, as the sign-in page's Add a passkey does: with its PRF output,
/// which it gives as it's made or, as most passkey managers have it, once it's used, with a tap of its own. Someone
/// setting up their first goes on to make their key with it and hand it to the device that asked (`unlock`, as
/// `encryption_key` lists it asking, or "" for none), as the sign-in page's Set Up Your Passkey does. → whether it was
/// done here, which it says.
export async function addPasskey(inputs: { unlock?: string } = {}) {
  const { link, message } = JSON.parse(await call("sign-in_add_passkey")) as { link?: string; message?: string }
  if (!link) throw new Error(message)
  const browser = inputs.unlock === undefined ? link : `${link}&unlock=${inputs.unlock}`
  if (!canUsePasskeys()) return elsewhere(browser)
  const url = new URL(link)
  const asks = asking()
  try {
    const options = await asks.ask<{ extensions?: object }>("/passkey/generate-register-options", { context: new URLSearchParams(url.hash.slice(1)).get("passkey") })
    const made = await sheet(createPasskey(withPrf(options, url.host)))
    if (!made) return false
    await asks.ask("/passkey/verify-registration", { response: response(made), createSession: true })
    const given = output(made)
    const { used, code } = given || !made.clientExtensionResults?.prf?.enabled ? await answered(asks, made.id, given ?? null) : ((await signIn(asks, url.host, made.id)) ?? {})
    if (inputs.unlock !== undefined && used && !used.prf) return elsewhere(browser)
    if (inputs.unlock !== undefined && used) return toast(said(await unlock(asks, used, inputs.unlock || undefined, undefined, () => {}))).then(() => true)
    // This device lets it unlock the key itself where it holds it (Sign In & Security), and another device that holds
    // it, once its person sees the same code there.
    const holds = (await asks.tool<{ slot: string | null }>("encryption_key", {})).slot != null
    await toast(code && !holds ? `Passkey added. Allow it on a device that holds your key, in Sign In & Security, where its code is ${code}.` : "Passkey added.")
    return true
  } catch (error) {
    if (error instanceof Couldnt) return elsewhere(browser, error.message)
    throw error
  } finally {
    asks.ask("/sign-out", {}).catch(() => {})
  }
}
