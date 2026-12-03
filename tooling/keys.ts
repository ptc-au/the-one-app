// What a passkey does on the sign-in page, done from a device that holds the key instead, for a network being built,
// where nobody has a passkey, and once on a live one to encrypt a group's or the network's key to its owner's:
//
//     bun tooling/keys.ts make [scope]      makes the key of whoever `one` acts as, or of <scope>, held by this device,
//                                           as a passkey's first unlock does; only with ONE_AS, on a network being built
//     bun tooling/keys.ts wrap <scope>      encrypts <scope>'s key to the key of whoever `one` acts as, both of which this
//                                           device holds, so their passkey opens it (`encryption`'s `store`, `wrapped`)
//     bun tooling/keys.ts servers [scope]   hands the keys of what's encrypted for whoever `one` acts as, or for
//                                           <scope>, to the servers waiting for them; only with ONE_AS, on a network
//                                           being built
//     bun tooling/keys.ts setup             `make`, then lists their Vault for the servers and `servers`, for whoever
//                                           `one` acts as, unless they have a key; only with ONE_AS, as a network
//                                           being built starts (`tooling/network`)
//
// It's the sign-in page's own code (`apps/sign-in/edge/page/passkey.ts`), with the key opened from this device's copy
// rather than from a passkey: a device that holds a key can always hand it on, which is what the encryption app's skill
// says the design trusts. `one` is ONE_PROGRAM, or the installed one, and the device is ONE_HOME's.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

// passkey.ts asks a passkey's PRF for its network's host as it loads, which nothing here uses.
Object.assign(globalThis, { location: { host: "" } })
const { check, forDevice, forServers, fromDevice, wrap, xWingOf } = await import("../apps/sign-in/edge/page/passkey.ts")

const [command, scope] = process.argv.slice(2)
const one = process.env.ONE_PROGRAM ?? "one"
const home = process.env.ONE_HOME ?? join(homedir(), ".local/share/app.theone.client")

/// What `one mcp` is, one for whoever each call is for, as long as there are calls: a call of `one` is a process of its
/// own that reaches the network anew (0.4 s), where MCP's, over the one it holds, is 50 ms.
const sessions = new Map<string, ReturnType<typeof open>>()
function open(subject?: string) {
  const env = { ...process.env, ...(subject && { ONE_SUBJECT: subject }) }
  const child = Bun.spawn([one, "mcp"], { env, stdin: "pipe", stdout: "pipe", stderr: "inherit" })
  const waiting = new Map<number, (message: any) => void>()
  let ids = 0
  void (async () => {
    let said = ""
    for await (const chunk of child.stdout) {
      said += new TextDecoder().decode(chunk)
      for (let end = said.indexOf("\n"); end >= 0; end = said.indexOf("\n")) {
        const message = JSON.parse(said.slice(0, end))
        said = said.slice(end + 1)
        waiting.get(message.id)?.(message)
      }
    }
  })()
  const request = (method: string, params: object) =>
    new Promise<any>((resolve) => {
      const id = ++ids
      waiting.set(id, resolve)
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
    })
  const ready = request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "keys", version: "0" } }).then(() =>
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"),
  )
  return {
    async call(name: string, inputs: object) {
      await ready
      const { result, error } = await request("tools/call", { name, arguments: inputs })
      if (error || result.isError) throw new Error(`one ${name} failed: ${error?.message ?? JSON.stringify(result.content)}`)
      return result.structuredContent ?? JSON.parse(result.content[0].text)
    },
    close: () => child.stdin.end(),
  }
}

/// A tool's answer, for whoever `one` acts as or for `subject`. What's handed over is encrypted, so it may be seen in a call.
function tool(name: string, subject?: string, inputs: object = {}) {
  const key = subject ?? ""
  if (!sessions.has(key)) sessions.set(key, open(subject))
  return sessions.get(key)!.call(name.replaceAll(" ", "_"), inputs)
}

/// The key of whoever `one` acts as, or of `subject`, opened from this device's copy, with whose it is.
async function held(subject?: string) {
  const holds = await tool("encryption key", subject)
  if (!holds.slot) throw new Error(`This device doesn't hold ${holds.owner}'s key.`)
  const key = await fromDevice(new Uint8Array(readFileSync(join(home, "key"))), holds.owner, holds.device, holds.slot)
  return { key, owner: holds.owner as string, holds }
}

/// Makes the key, held by this device, of whoever `one` acts as, or of `subject`, unless it has one already.
async function make(subject?: string) {
  if (!process.env.ONE_AS) throw new Error("Only on a network being built, with ONE_AS: on any other, a passkey makes it.")
  const holds = await tool("encryption key", subject)
  if (holds.check) throw new Error(`${holds.owner} has a key already.`)
  const key = crypto.getRandomValues(new Uint8Array(32))
  const xWing = await xWingOf(new Uint8Array(readFileSync(join(home, "key"))))
  await tool("encryption store", subject, { check: await check(key), device: { key: holds.device, name: "This client", ...(await forDevice(key, holds.owner, holds.device, xWing)) } })
  console.log(`${holds.owner}'s key is made, held by this device.`)
}

/// Hands the keys of what's encrypted for whoever `one` acts as, or for `subject`, to the servers waiting for them.
async function servers(subject?: string) {
  if (!process.env.ONE_AS) throw new Error("Only on a network being built, with ONE_AS: on any other, a passkey hands keys over.")
  const { key, holds } = await held(subject)
  // Only servers that published an X-Wing key are handed keys, as on the sign-in page.
  type Server = { key: string; x_wing: string | null }
  const waiting = holds.access.filter((artifact: { missing: Server[]; extra: Server[] }) => artifact.missing.some((server) => server.x_wing) || artifact.extra.length)
  const artifacts = []
  for (const { artifact, epoch, servers, missing, extra } of waiting) {
    const should = [...servers, ...missing].filter((server: Server) => server.x_wing && !extra.some((other: Server) => other.key === server.key))
    if (should.length) artifacts.push(await forServers(key, artifact, epoch, should))
  }
  if (artifacts.length) await tool("encryption store", subject, { artifacts })
  console.log(`${artifacts.length} artifact${artifacts.length === 1 ? "" : "s"} of ${holds.owner}'s handed to the servers waiting.`)
}

try {
  if (command === "make") {
    await make(scope)
  } else if (command === "wrap" && scope) {
    const [mine, theirs] = [await held(), await held(scope)]
    await tool("encryption store", scope, { wrapped: await wrap(theirs.key, mine.key, mine.owner, scope) })
    console.log(`${scope}'s key is encrypted to ${mine.owner}'s.`)
  } else if (command === "servers") {
    await servers(scope)
  } else if (command === "setup") {
    // Their Vault is listed for the servers once they have the key, so each knows what's theirs to be handed one for.
    if (!(await tool("encryption key")).check) {
      await make()
      await tool("vault list").catch(() => {})
      await servers()
    }
  } else {
    console.error("bun tooling/keys.ts make [scope] | wrap <scope> | servers [scope] | setup")
    process.exitCode = 2
  }
} finally {
  for (const session of sessions.values()) session.close()
}
