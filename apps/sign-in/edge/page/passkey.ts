// What lets a passkey unlock its person's key on a new device, as the encryption app keeps that key
// (`apps/encryption/client/native`). A passkey's WebAuthn PRF output, which only the device it's used on ever has,
// derives an X-Wing key pair, whose private key is 32 bytes derived from it. Its public key is kept with the passkey, and
// a device that holds the person's key encrypts it to that key with HPKE: X-Wing, HKDF-SHA256 and AES-256-GCM, as the
// encryption app's `cipher` does, with HPKE's suite IDs first (`X_WING`). Before X-Wing, the PRF output derived an
// X25519 key pair (HPKE's `DeriveKeyPair`), and what was encrypted to it, or to a machine's X25519 form, starts with
// none: that's still opened here, and encrypted again with X-Wing in its place as it is. On a new device, the passkey's PRF output
// opens it here, and it's encrypted to the new device's own key, as a device that holds it lets one in. Nothing but
// the public key leaves this page: not the PRF output, nor the person's key unencrypted. The same key opens a group's
// or the network's that's sealed to it (`wrap`), and hands what's encrypted to the servers that act for whose it is
// (`forServers`), as the encryption app's `cipher` and device code do (`apps/encryption/client/native`).
import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from "@hpke/core"
import { Chacha20Poly1305 } from "@hpke/chacha20poly1305"
import { XWing } from "@hpke/hybridkem-x-wing"
import { ed25519 } from "@noble/curves/ed25519.js"
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js"

/// HPKE as the encryption app's `cipher` has it: X-Wing, HKDF-SHA256 and AES-256-GCM.
const kem = new XWing()
const xWing = new CipherSuite({ kem, kdf: new HkdfSha256(), aead: new Aes256Gcm() })
/// HPKE as it was before X-Wing: X25519, HKDF-SHA256 and ChaCha20-Poly1305.
const x25519 = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Chacha20Poly1305() })
/// What's encrypted with X-Wing starts with: its HPKE suite's IDs (X-Wing, HKDF-SHA256, AES-256-GCM).
const X_WING = [0x64, 0x7a, 0x00, 0x01, 0x00, 0x02]
/// An X-Wing encapsulated key's length.
const ENCAPPED = 1120

/// What a passkey's PRF is asked for: the same on every device, and its own for each network. Better Auth's types
/// have WebAuthn's JSON form of extensions, which has no PRF yet, and it hands them on as they are.
export const PRF = { prf: { eval: { first: new TextEncoder().encode(`one/encryption/1/passkey\n${location.host}`) } } } as AuthenticationExtensionsClientInputs

/// What a passkey that can't unlock anything is told.
export const NO_PRF = "This passkey can't unlock your key on a new device."

/// The PRF output a passkey gave, if it gave one. A passkey that says it has PRF may still give none as it's made.
export function output(results: AuthenticationExtensionsClientOutputs | undefined) {
  const first = results?.prf?.results?.first
  return first ? new Uint8Array(first as ArrayBuffer) : undefined
}

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const unbase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0))
const text = (what: string) => new TextEncoder().encode(what)

/// Whether `sealed` was encrypted with X-Wing, by what it starts with.
export const isXWing = (sealed: Uint8Array) => sealed.length > X_WING.length + ENCAPPED && X_WING.every((byte, at) => sealed[at] === byte)

/// The X-Wing private key a passkey's PRF output derives.
const passkeySeed = (prf: Uint8Array) => derived(prf.slice(), "one/encryption/2/passkey")

/// The X-Wing public key whose private key is `seed`, as X-Wing's own key generation has it.
async function xWingPublic(seed: Uint8Array) {
  const { publicKey } = await kem.generateKeyPairDerand(seed)
  return new Uint8Array(await kem.serializePublicKey(publicKey))
}

/// The public key a passkey's PRF output derives, in hex, as it's kept with the passkey.
export const prfKey = async (prf: Uint8Array) => bytesToHex(await xWingPublic(await passkeySeed(prf)))

/// `data` encrypted with X-Wing to `to`, for what `about` says, with its suite's IDs first.
async function sealedTo(to: Uint8Array, about: string, data: Uint8Array<ArrayBuffer>) {
  const recipientPublicKey = await xWing.kem.deserializePublicKey(to.slice().buffer)
  const { enc, ct } = await xWing.seal({ recipientPublicKey, info: text(about) }, data)
  return base64(new Uint8Array([...X_WING, ...new Uint8Array(enc), ...new Uint8Array(ct)]))
}

/// What `encrypted` holds, for what `about` says: with X-Wing, opened by the private key `seed`; or as it was before
/// X-Wing, by the X25519 private key `before` gives.
async function openedWith(encrypted: string, about: string, seed: Uint8Array, before: () => Promise<CryptoKey>) {
  const sealed = unbase64(encrypted)
  if (isXWing(sealed)) {
    const recipientKey = await xWing.kem.deserializePrivateKey(seed.slice().buffer)
    const enc = sealed.slice(X_WING.length, X_WING.length + ENCAPPED)
    return new Uint8Array(await xWing.open({ recipientKey, enc, info: text(about) }, sealed.slice(X_WING.length + ENCAPPED)))
  }
  return new Uint8Array(await x25519.open({ recipientKey: await before(), enc: sealed.slice(0, 32), info: text(about) }, sealed.slice(32)))
}

/// A passkey's key, as its person checks it's the one a device of theirs allows, as Signal's safety numbers are: 20
/// digits in fours of five from its SHA-256, the same the server lists (`server/sign_in.ex`).
export async function code(key: string) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", text(`one/passkey/1/code\n${key}`)))
  const number = hash.slice(0, 9).reduce((number, byte) => (number << 8n) | BigInt(byte), 0n)
  return (number % 10n ** 20n).toString().padStart(20, "0").match(/.{5}/g)!.join(" ")
}

/// `owner`'s key, as a device that holds it encrypted it to the passkey `credential`, opened by its PRF output.
export async function opened(prf: Uint8Array, owner: string, credential: string, encrypted: string) {
  const about = `one/encryption/1/passkey\n${owner}\n${credential}`
  return openedWith(encrypted, about, await passkeySeed(prf), async () => (await x25519.kem.deriveKeyPair(prf.slice().buffer)).privateKey)
}

/// A key derived from another for what `what` says, as the encryption app's `cipher` derives one: HKDF-SHA256 (RFC
/// 5869) with no salt.
async function derived(key: Uint8Array<ArrayBuffer>, what: string): Promise<Uint8Array<ArrayBuffer>> {
  const hkdf = await crypto.subtle.importKey("raw", key, "HKDF", false, ["deriveBits"])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: text(what) }, hkdf, 256))
}

/// What tells a key from another without giving it away, as the encryption app keeps it beside the key.
export const check = async (key: Uint8Array<ArrayBuffer>) => bytesToHex(await derived(key, "one/encryption/1/check"))

/// What a machine signs to say an X-Wing key is its own.
const xWingSigned = (key: Uint8Array) => new Uint8Array([...text("one/encryption/2/x-wing\n"), ...key])

/// A machine's X-Wing private key, derived from the seed of the Ed25519 one it's reached by.
const machineSeed = (seed: Uint8Array) => derived(seed.slice(), "one/encryption/2/x-wing")

/// The X-Wing key of the machine whose Ed25519 key's seed is `seed`, as it publishes it (`cipher::x_wing`): the key
/// with its signature of it, in base64. What `tooling/keys.ts` publishes for a server of a network being built.
export async function xWingOf(seed: Uint8Array) {
  const key = await xWingPublic(await machineSeed(seed))
  return base64(new Uint8Array([...key, ...ed25519.sign(xWingSigned(key), seed)]))
}

/// `data` encrypted to the machine whose Ed25519 key is `to`, in base64, for what `about` says, with the X-Wing key
/// it published, `xWingKey`, once it's checked that it signed it: as the encryption app's `cipher::seal`.
async function sealed(to: string, xWingKey: string, about: string, data: Uint8Array<ArrayBuffer>) {
  const published = unbase64(xWingKey)
  const [key, signature] = [published.slice(0, -64), published.slice(-64)]
  if (!ed25519.verify(signature, xWingSigned(key), hexToBytes(to))) throw new Error(`${to.slice(0, 8)}… didn't publish that X-Wing key, so nothing was encrypted to it.`)
  return sealedTo(key, about, data)
}

/**
 * `owner`'s key for the device whose key is `device`, as the encryption app's `store` takes it: encrypted to the
 * X-Wing key the device published, `xWingKey`, and what tells it from another key.
 */
export async function forDevice(key: Uint8Array<ArrayBuffer>, owner: string, device: string, xWingKey: string) {
  return { check: await check(key), slot: await sealed(device, xWingKey, `one/encryption/1/owner\n${owner}\n${device}`, key) }
}

/// `owner`'s key as `forDevice` encrypted it to the device whose Ed25519 key's seed is `seed`, opened with it: what a
/// device does, which `tooling/keys.ts` does for a device of a network being built.
export async function fromDevice(seed: Uint8Array, owner: string, device: string, slot: string) {
  const before = () => x25519.kem.deserializePrivateKey(ed25519.utils.toMontgomerySecret(seed).slice().buffer)
  return openedWith(slot, `one/encryption/1/owner\n${owner}\n${device}`, await machineSeed(seed), before)
}

/// `owner`'s key, encrypted to their passkey `credential`'s key, which its PRF output derives (`prfKey`).
export const forPasskey = (key: Uint8Array<ArrayBuffer>, owner: string, credential: string, prfKey: string) =>
  sealedTo(hexToBytes(prfKey), `one/encryption/1/passkey\n${owner}\n${credential}`, key)

/// The X-Wing private key `owner`'s key derives that a group's or the network's key is sealed to, for each of its
/// owners, so their passkey opens it with their own. Before X-Wing, it was sealed to the X25519 form of an Ed25519 key
/// derived from it (`one/encryption/1/wrap`, its seed).
const wrapping = (key: Uint8Array<ArrayBuffer>) => derived(key, "one/encryption/2/wrap")
const about = (scope: string, owner: string) => `one/encryption/1/scope\n${scope}\n${owner}`

/// `scope`'s key sealed to its owner `owner`'s own key, as the encryption app's `store` keeps it (`wrapped`).
export async function wrap(scopeKey: Uint8Array<ArrayBuffer>, key: Uint8Array<ArrayBuffer>, owner: string, scope: string) {
  return { check: await check(scopeKey), slot: await sealedTo(await xWingPublic(await wrapping(key)), about(scope, owner), scopeKey) }
}

/// `scope`'s key, as `wrap` sealed it to `owner`'s, opened with their key.
export async function unwrap(key: Uint8Array<ArrayBuffer>, owner: string, scope: string, wrapped: string) {
  const before = async () => x25519.kem.deserializePrivateKey(ed25519.utils.toMontgomerySecret(await derived(key, "one/encryption/1/wrap")).slice().buffer)
  return openedWith(wrapped, about(scope, owner), await wrapping(key), before)
}

/**
 * An artifact's keys for every epoch up to the next one after `was`, each sealed to one of `servers`, by the X-Wing key
 * it published, with its owner's signature of which servers they are, as the encryption app's `store` takes them
 * (`artifacts`). Every handover starts a new epoch, so a server that's left out, or held them unlisted, is never given
 * what's written next.
 */
export async function forServers(key: Uint8Array<ArrayBuffer>, artifact: string, was: number, to: { key: string; x_wing: string }[]) {
  const servers = to.map((server) => server.key)
  const epoch = was + 1
  const keys = new Uint8Array(32 * epoch)
  for (let at = 1; at <= epoch; at++) keys.set(await derived(key, `one/encryption/1/artifact\n${artifact}\n${at}`), 32 * (at - 1))
  const slots: Record<string, string> = {}
  try {
    for (const { key: server, x_wing } of to) slots[server] = await sealed(server, x_wing, `one/encryption/1/keys\n${artifact}\n${server}`, keys)
  } finally {
    keys.fill(0)
  }
  const signer = await derived(key, "one/encryption/1/signer")
  const list = `one/encryption/1/servers\n${artifact}\n${epoch}\n${servers.toSorted().join("\n")}`
  return { artifact, epoch, was, slots, signature: bytesToHex(ed25519.sign(text(list), signer)), signer: bytesToHex(ed25519.getPublicKey(signer)) }
}

/// The app's own passkeys, where this page is in a phone's app: what asks the system's passkey sheet for it
/// (`onePasskey`: Android's in the app's `MainActivity`, an iPhone's in the renderer's `device.mm`), as the app's own,
/// which gives its PRF output where the web view's WebAuthn doesn't.
type Bridge = { postMessage(message: string): void; onmessage: ((event: { data: string }) => void) | null }
type Answer = { error: string | null; credential: Record<string, any> | null }
const android = (globalThis as { onePasskey?: Bridge }).onePasskey
const iphone = (globalThis as { webkit?: { messageHandlers?: { onePasskey?: { postMessage(message: unknown): Promise<Answer> } } } }).webkit?.messageHandlers?.onePasskey

/// Whether this page asks the app's own passkeys, which it then does for every passkey it uses or makes.
export const native = !!(android || iphone)

const base64url = (bytes: ArrayBuffer | ArrayBufferView) => {
  const view = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return btoa(String.fromCharCode(...view)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}
const unbase64url = (text: string) => unbase64(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4)).buffer

/// WebAuthn's options as JSON, as the system's passkey sheet takes them: every binary value in base64url.
const json = (value: unknown): unknown =>
  value instanceof ArrayBuffer || ArrayBuffer.isView(value)
    ? base64url(value)
    : Array.isArray(value)
      ? value.map(json)
      : value && typeof value === "object"
        ? Object.fromEntries(Object.entries(value).flatMap(([name, inner]) => (name === "signal" ? [] : [[name, json(inner)]])))
        : value

let asked = 0
/// What the system's passkey sheet answered for `request`: WebAuthn's JSON of the passkey used or made, as a
/// `PublicKeyCredential` is, none where its person cancelled; or it throws why it couldn't.
async function ask(create: boolean, request: unknown) {
  const id = ++asked
  const answer = iphone
    ? await iphone.postMessage({ create, request })
    : await new Promise<Answer>((done) => {
        android!.onmessage = ({ data }) => {
          const said = JSON.parse(data)
          if (said.id === id) done(said)
        }
        android!.postMessage(JSON.stringify({ id, create, request }))
      })
  if (answer.error) throw new Error(answer.error)
  return answer.credential
}

/// A `PublicKeyCredential` of WebAuthn's JSON of one, as a browser gives it.
function credential(made: Record<string, any>) {
  const response = made.response
  const bytes = (name: string) => (response[name] ? unbase64url(response[name]) : null)
  const extensions = structuredClone(made.clientExtensionResults ?? {})
  const first = extensions.prf?.results?.first
  if (typeof first === "string") extensions.prf.results.first = unbase64url(first)
  return {
    id: made.id,
    rawId: unbase64url(made.rawId ?? made.id),
    type: "public-key",
    authenticatorAttachment: made.authenticatorAttachment ?? "platform",
    response: {
      clientDataJSON: bytes("clientDataJSON"),
      authenticatorData: bytes("authenticatorData"),
      signature: bytes("signature"),
      userHandle: bytes("userHandle"),
      attestationObject: bytes("attestationObject"),
      getTransports: () => response.transports ?? [],
      getPublicKeyAlgorithm: () => response.publicKeyAlgorithm,
      getPublicKey: () => bytes("publicKey"),
      getAuthenticatorData: () => bytes("authenticatorData"),
    },
    getClientExtensionResults: () => extensions,
  }
}

/// A browser's cancelled sheet, as WebAuthn says it.
const cancelled = () => new DOMException("The passkey sheet was closed", "NotAllowedError")

if (native) {
  // WebAuthn as a browser has it, which Better Auth's client asks, answered by the app's own passkeys.
  const container = (navigator.credentials ?? Object.defineProperty(navigator, "credentials", { value: {} }).credentials) as CredentialsContainer
  container.get = async (options) => {
    const used = await ask(false, json(options?.publicKey))
    if (!used) throw cancelled()
    return credential(used) as unknown as Credential
  }
  container.create = async (options) => {
    const made = await ask(true, json(options?.publicKey))
    if (!made) throw cancelled()
    return credential(made) as unknown as Credential
  }
  if (typeof globalThis.PublicKeyCredential !== "function") (globalThis as { PublicKeyCredential?: unknown }).PublicKeyCredential = class PublicKeyCredential {}
}
