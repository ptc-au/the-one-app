import { unbase64 } from "../../../../apps/sign-in/client/passkey.ts"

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
