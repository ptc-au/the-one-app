// What a passkey does once it's used, on the sign-in page and in the app's own passkey sheet (`with-passkey.ts`): it
// says which key its PRF output derives, and Unlock with Passkey opens its person's key with it, or makes it, and hands
// it to the device that asked and to the servers waiting. Each asks the sign-in edge's passkey requests (`ask`, under
// `/sign-in/auth`) and the network's tools (`tool`) as whoever the passkey signed in: the page by its browser's session,
// the app by its own (`passkey_request`).
import { check, code, forDevice, forPasskey, forServers, isXWing, NO_PRF, opened as openedKey, prfKey, unwrap, wrap } from "./passkey.ts"

/// What the hand-over asks: the sign-in edge's passkey requests, by their path under `/sign-in/auth`, and a tool of the
/// network's, for the person or for a group or the network they own (`subject`).
export interface Asks {
  ask<T = unknown>(path: string, body: object): Promise<T>
  tool<T = unknown>(name: string, inputs: object, subject?: string): Promise<T>
}

/// The passkey just used, by its credential ID, with its PRF output if it gave one, and when.
export type Used = { credential: string; prf?: Uint8Array; at: number }

/// Names as a sentence says them: "A", "A and B", "A, B and C".
export const listed = (names: string[]) => (names.length < 3 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`)

/// Says of the passkey just used or made, `credential`, which key its PRF output derives, or that it gave none (`null`),
/// which a device that holds its person's key encrypts the key to (`edge/auth.ts`), and the passkey it replaces, if it
/// was made to. Nothing is said where it has PRF but gave no output as it was made (`undefined`). The passkey, and the
/// code of its key, which a device that allows it shows too.
export async function answered(asks: Asks, credential: string, prf: Uint8Array | undefined | null, replaces?: string) {
  const used: Used = { credential, prf: prf ?? undefined, at: Date.now() }
  const key = prf && (await prfKey(prf))
  const encrypted = key ? await rewrapped(asks, used, prf!, key) : undefined
  if (prf !== undefined) await asks.ask("/passkey/prf-key", { credential, key, encrypted, replaces })
  return { used, code: key ? await code(key) : undefined }
}

/// The person's key encrypted to the X-Wing key `key` the passkey just used derives, where what's kept with it was
/// encrypted to the X25519 key its PRF output derived before X-Wing, which the edge keeps in its place.
async function rewrapped(asks: Asks, used: Used, prf: Uint8Array, key: string) {
  const { owner, key: encrypted, prf_key } = await asks.ask<{ owner: string; key: string | null; prf_key: string | null }>("/passkey/encrypted-key", { credential: used.credential })
  if (!encrypted || prf_key === key || prf_key?.length !== 64) return undefined
  const opened = await openedKey(prf, owner, used.credential, encrypted)
  try {
    return await forPasskey(opened, owner, used.credential, key)
  } finally {
    opened.fill(0)
  }
}

/// What the encryption app says of someone's key (`encryption_key`): what tells it from another, once there's one, the
/// devices asking for it, a group's or the network's sealed to the person's own, and which servers should hold the
/// keys of what's encrypted for them and don't.
export interface Held {
  check: string | null
  asking: { device: string; name: string; x_wing: string | null }[]
  wrapped: string | null
  access: { artifact: string; epoch: number; servers: Server[]; missing: Server[]; extra: Server[] }[]
}
/// A server, with the X-Wing key it published, which its keys are encrypted to: one that hasn't is handed them by
/// another server once it has (`encryption_check`).
type Server = { key: string; name: string | null; x_wing: string | null }

/// Someone's whose a key is, as a person reads it.
export const whose = (scope: string) => (scope === "network" ? "the network's" : `${scope.split("/").pop()}'s`)

/**
 * The person's own key, which the passkey just answered here opens, with whose it is. Where they have none yet, it's
 * made here, sealed to this passkey, which is how anyone's key is first made. Where they have one this passkey can't
 * open, it says how to allow it.
 */
async function ownKey(asks: Asks, used: Used): Promise<{ owner: string; who: string; key: Uint8Array<ArrayBuffer>; made: boolean }> {
  if (!used.prf) throw new Error(NO_PRF)
  // `owner` is who the key was made for, by the username they had then, which what's sealed with it names; `who` is
  // who they are now.
  const { owner, who = owner, key } = await asks.ask<{ owner: string; who?: string; key: string | null }>("/passkey/encrypted-key", { credential: used.credential })
  if (key) return { owner, who, key: await openedKey(used.prf, owner, used.credential, key), made: false }
  if ((await asks.tool<Held>("encryption_key", {})).check) throw new Error("This passkey can't unlock your key yet. Allow it in Sign In & Security on a device that holds your key, then try again.")
  const made = crypto.getRandomValues(new Uint8Array(32))
  const { passkeys } = await asks.tool<{ passkeys: { id: string; credential: string; public_key: string | null }[] }>("sign-in_devices", {})
  const passkey = passkeys.find((passkey) => passkey.credential === used.credential)
  if (!passkey?.public_key) throw new Error(NO_PRF)
  await asks.tool("encryption_store", { check: await check(made) }, owner)
  const keys = JSON.stringify({ [passkey.credential]: { prf_key: passkey.public_key, key: await forPasskey(made, owner, passkey.credential, passkey.public_key) } })
  await asks.tool("sign-in_encrypt_for_passkeys", { passkey: passkey.id, keys })
  return { owner, who, key: made, made: true }
}

/// What the encryption app says of whose each scope's key is, for the scopes the person's own key opens: theirs, and
/// the network's and the groups' they own that are sealed to theirs, all asked at once. One they can't read, or whose
/// key isn't sealed to theirs, isn't.
async function sealedTo(asks: Asks, who: string): Promise<[string, Held][]> {
  const { groups } = await asks.tool<{ groups: { group: string; owners: string[] }[] }>("permissions_groups", {})
  const scopes = ["network", ...groups.filter((group) => group.owners.includes(who)).map((group) => group.group)]
  const held = await Promise.all(scopes.map((scope) => asks.tool<Held>("encryption_key", {}, scope).catch(() => null) /* a scope they've no key for is refused */))
  return scopes.flatMap((scope, at) => (held[at]?.wrapped ? [[scope, held[at]!] as [string, Held]] : []))
}

/// The machines a scope's keys go to: the device the link names, where it's asking for its person's own key, and the
/// servers that should hold the keys of what's encrypted for the scope and don't. By what each is called.
const going = (held: Held, device?: string) => [
  ...(device ? held.asking.filter((asked) => asked.device === device).map((asked) => asked.name) : []),
  ...held.access.flatMap((artifact) => artifact.missing.map((server) => server.name ?? server.key.slice(0, 8))),
]

/**
 * Hands a scope's keys over in one `encryption_store`: to the device the link names, if it's one of its person's
 * asking for their own key, as the Vault asks before it opens the link; and to the servers that act for the scope and
 * are waiting for them, taking them from any that hold them and no longer act for it. A group's or the network's key
 * is sealed to its owner's own, and made here the first time. The machines it went to.
 */
async function handOver(asks: Asks, key: Uint8Array<ArrayBuffer>, owner: string, scope: string, held: Held, device?: string) {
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
    // What's encrypted is encrypted with X-Wing, so a server that hasn't published its key isn't handed any (`missing` has none).
    // Only the servers the network's edge lists as its own are, whatever a server says, so a hacked one can't have them
    // handed to one of its own.
    const { servers: network } = await asks.ask<{ servers: string[] }>("/passkey/servers", {})
    store.artifacts = await Promise.all(
      held.access.flatMap(({ artifact, epoch, servers, missing, extra }) => {
        if (!missing.length && !extra.length) return []
        const should = [...servers, ...missing].filter((server) => server.x_wing && network.includes(server.key) && !extra.some((other) => other.key === server.key))
        return should.length ? [forServers(opened, artifact, epoch, should as { key: string; x_wing: string }[])] : []
      }),
    )
    if (store.check || store.wrapped || store.device || store.artifacts.length) await asks.tool("encryption_store", store, scope)
    return going(held, device)
  } finally {
    if (opened !== key) opened.fill(0)
  }
}

/**
 * Unlock with Passkey: the passkey just used opens its person's key, or makes it, and hands it to the device the
 * link names, if it does, and to the servers waiting for the keys it opens: the person's own, and the network's and
 * their groups' sealed to it, or only the group's or network's the link names (`scope`), as older apps link it. Each
 * scope's is asked for and handed over at once, and a server that's asleep takes its keys once it's back. What was
 * handed to whom, by whose key it was, as `doing` said each step.
 */
export async function unlock(asks: Asks, used: Used, device: string | undefined, scope: string | undefined, doing: (what: string) => void) {
  doing("Unlocking your key…")
  const { owner, who, key, made } = await ownKey(asks, used)
  try {
    const own = device || !scope || scope === owner ? asks.tool<Held>("encryption_key", {}, owner).then((held) => [[owner, held] as [string, Held]]) : []
    const others = scope && scope !== owner ? asks.tool<Held>("encryption_key", {}, scope).then((held) => [[scope, held] as [string, Held]]) : scope || made ? [] : sealedTo(asks, who)
    const scopes = (await Promise.all([own, others])).flat()
    const names = [...new Set(scopes.flatMap(([each, held]) => going(held, each === owner ? device : undefined)))]
    if (names.length) doing(`Handing your key to ${listed(names)}…`)
    const handed = await Promise.all(scopes.map(([each, held]) => handOver(asks, key, owner, each, held, each === owner ? device : undefined)))
    return scopes.map(([each], at) => [each === owner ? "your" : whose(each), [...new Set(handed[at])]] as [string, string[]]).filter(([, names]) => names.length)
  } finally {
    key.fill(0)
  }
}
