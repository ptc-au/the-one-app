// What the app's own page (`clients/app/page`) asks of where it runs, in a browser: the network's edge at the address
// it was opened at. It asks the network's servers as MCP over HTTP (`/mcp`), as whoever signed in here with their
// passkey, and an app's files come from the edge too (`/apps/`). It's what the app's Rust half answers, the same
// commands by the same names, less what a browser can't do, which each says.

import { originalPositionFor, TraceMap } from "@jridgewell/trace-mapping"
import * as path from "./page/path.js"
import { OFFLINE, UNANSWERED } from "./offline.js"
import { hasCamera, scanCode } from "./scan-code.js"
import { setVoiceReporter, voice } from "./voice.js"

/** @import { Commands } from "./page/host.d.ts" */

/// Where a person signs in: the authorization endpoint of the authorization server the network's metadata names (RFC
/// 9728, RFC 8414), kept in this browser's storage once it's looked, so going to sign in asks nothing more.
const AUTHORIZATION_ENDPOINT = "authorization_endpoint"
async function signIn() {
  const stored = localStorage.getItem(AUTHORIZATION_ENDPOINT)
  if (stored) return stored
  const { authorization_servers } = await (await fetch("/.well-known/oauth-protected-resource")).json()
  const issuer = new URL(authorization_servers[0])
  const { authorization_endpoint } = await (await fetch(`${issuer.origin}/.well-known/oauth-authorization-server${issuer.pathname}`.replace(/\/$/, ""))).json()
  localStorage.setItem(AUTHORIZATION_ENDPOINT, authorization_endpoint)
  return authorization_endpoint
}

/// What hears each event, by its name.
/** @type {Map<string, Set<(event: { payload: unknown }) => void>>} */
const hearing = new Map()
/** @type {typeof import("./page/host.d.ts").listen} */
export const listen = (event, handler) => {
  if (!hearing.has(event)) hearing.set(event, new Set())
  hearing.get(event)?.add(/** @type {(event: { payload: unknown }) => void} */ (handler))
}
/** @param {string} event @param {unknown} payload */
const emit = (event, payload) => hearing.get(event)?.forEach((handler) => handler({ payload }))

/// Where this browser's apps' files are, this browser as Devices lists it, and its key as a server knows it, once
/// it's signed in (`start`).
/** @type {string} */
let apps
/** @type {string} */
let device
/** @type {string} */
let key
/// What this browser kept of its network from when it last opened, as the app's client keeps it on disk, so it opens
/// from that at once while each is asked for again, as stale-while-revalidate has it: where its apps' files are and who
/// it is (`apps`, `device`, `key`), the files a server listed for each subject (`lists`, by subject, `""` its user's),
/// the tools (`tools`, by subject, `""` its user's), and what each app was answered that only reads (`reads`, by app and by what it asked). A
/// browser that's no longer signed in, or signed in as someone else, keeps none of it. It's a cache: what a build that
/// kept it otherwise left (tools as one list, or none) is started again, as what isn't there.
///
/// Each part is a localStorage item of its own (`kept:lists:<subject>`, `kept:tools:<subject>`, `kept:reads:<view>`, and
/// `kept:session` for the rest), so a change writes only the part it changed, and one that left it as it was writes nothing.
const KEPT = "kept:"
/** @typedef {{ apps?: string, device?: string, key?: string, secret?: string, lists: Record<string, any>, tools: Record<string, ListedTool[]>, reads: Record<string, Record<string, unknown>> }} Kept */
/// The parts changed since they were written, as the names they're kept by, and what each was written as.
/** @type {Set<string>} */
const changed = new Set()
/** @type {Map<string, string>} */
const written = new Map()
/** @type {Kept} */
const kept = { lists: {}, tools: {}, reads: {} }
try {
  // The copy a build before this one kept as a single item, which could be a megabyte.
  localStorage.removeItem("kept")
  for (let at = 0; at < localStorage.length; at++) {
    const name = localStorage.key(at)
    if (!name?.startsWith(KEPT)) continue
    const [, part, ...rest] = name.split(":")
    const text = localStorage.getItem(name) ?? "null"
    written.set(name, text)
    const stored = JSON.parse(text)
    if (part === "session") Object.assign(kept, stored)
    else if (part === "lists" || part === "tools" || part === "reads") /** @type {Record<string, any>} */ (kept[part])[rest.join(":")] = stored
  }
} catch {
  // A browser may refuse its storage, or hold what isn't JSON: what it kept is asked for again.
}
/** @param {string} name @returns {unknown} */
function partOf(name) {
  const [, part, ...rest] = name.split(":")
  if (part === "session") return { apps: kept.apps, device: kept.device, key: kept.key, secret: kept.secret }
  return /** @type {Record<string, any>} */ (kept)[/** @type {string} */ (part)]?.[rest.join(":")]
}
/// A part is written a moment after it changes, once for each run of changes; a browser out of room keeps what it had.
/** @type {ReturnType<typeof setTimeout> | undefined} */
let keeping
/** @param {"session" | "lists" | "tools" | "reads"} part @param {string} [subject] */
const keep = (part, subject) => {
  changed.add(subject === undefined ? `${KEPT}${part}` : `${KEPT}${part}:${subject}`)
  keeping ??= setTimeout(() => {
    keeping = undefined
    for (const name of changed) {
      const text = JSON.stringify(partOf(name))
      if (text === written.get(name)) continue
      try {
        localStorage.setItem(name, text)
        written.set(name, text)
      } catch {
        // A browser may refuse its storage (a private window, a full disk): what's kept here is asked for again.
      }
    }
    changed.clear()
  }, 500)
}
const forget = () => {
  clearTimeout(keeping)
  keeping = undefined
  changed.clear()
  written.clear()
  for (const name of Object.keys(localStorage)) if (name.startsWith(KEPT)) localStorage.removeItem(name)
  void caches.delete(FILES)
}

/// Where this browser keeps the large files a tool answered with a link to, as the app's client keeps them on disk
/// (`keep_files` in `core/client/src/cache.rs`): each by a name only what was given its answer knows, the SHA-256 of
/// this browser's own secret and the blob's name, at `/.file/<name>`. An app's page asks for one by the address its
/// answer gave it, `/.file/<name>/<type>` (`file`). A blob answered by link is never replaced, so one that's kept is
/// never fetched again.
const FILES = "files"
/// Fetches each file a tool answered with a link, by its link, as the answer comes, and keeps it unless it's kept already:
/// the answer then says where it's kept in the link's place, as the app's client's does. The link works only for a
/// minute (`Artifact.link`), and R2 allows this address to fetch it (the bucket's CORS).
/** @param {any} result */
async function keepFiles(result) {
  const parts = Array.isArray(result?.content) ? result.content.filter((/** @type {any} */ part) => part?.type === "resource_link") : []
  if (!parts.length) return
  const files = await caches.open(FILES)
  if (!kept.secret) (kept.secret = hex(32), keep("session"))
  await Promise.all(
    parts.map(async (/** @type {{ uri: string, name: string, mimeType?: string }} */ part) => {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(kept.secret + part.name))
      const name = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
      if (!(await files.match(`/.file/${name}`))) {
        const fetched = await fetch(part.uri).catch(() => undefined)
        if (!fetched?.ok) throw new Error("The file couldn't be fetched. Check this device is online.")
        await files.put(`/.file/${name}`, fetched)
      }
      part.uri = `/.file/${name}/${part.mimeType ?? "application/octet-stream"}`
    }),
  )
}

/// Whether its network answers, as the app's client says it (`Connection` in core/client), how soon it's asked
/// again while it doesn't, and that ask.
/** @type {import("./page/host.d.ts").Connection} */
let connection = "connecting"
/// How long it waits before asking again, doubling from `FIRST` to `MOST`, each wait a random time from half of it
/// to all of it (jitter, so browsers that lost the network together don't all ask together once it's back).
const [FIRST, MOST] = [1000, 3000]
let again = FIRST
/** @type {ReturnType<typeof setTimeout> | undefined} */
let asking

/// How long a request may take before it's reported as slow, as the app's client has it.
const SLOW = 2000
/** Random bytes in hex, as a trace's ids are. @param {number} bytes */
const hex = (bytes) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("")

/** Which client this is, to a server. */
const CLIENT = { name: "one-web" }
/// `google.rpc.Status`'s UNAUTHENTICATED: what the edge answers a browser whose servers don't know it as anyone's (`core/edge/mcp/mcp.ts`).
const UNAUTHENTICATED = 16

/// How long this page waits for a server's answer, in milliseconds, where a request says none: what an interactive
/// client waits, as the app's client has it (`WAITS` in `core/client`).
const WAITS = 30_000
/// What it says of one that wasn't answered by then, `google.rpc.Status`'s DEADLINE_EXCEEDED.
const DEADLINE = "The server didn't answer in time."

/// Asks the network's servers `method`, as this browser's person. → its result. A browser that's no longer
/// signed in goes to sign in again.
/** @param {string} method @param {Record<string, any>} params @returns {Promise<any>} */
async function mcp(method, params = {}) {
  if (method === "tools/call") params = await filled(params)
  // The span this request is, carried as W3C's `traceparent`, which the edge's span and a server's are under, so a
  // trace runs from this browser on. It's reported if it fails or is slow, as the app's client reports its own
  // (`span` in `core/client`), but not when it failed for no server answering while none was already: that's the
  // outage, reported once it's over (`said`).
  const tool = method === "tools/call" ? params.name : undefined
  const span = { name: tool ? `${method} ${tool}` : method, traceId: hex(16), spanId: hex(8), kind: "client", attributes: { "mcp.method.name": method, "gen_ai.tool.name": tool, "one.reached": "edge" } }
  const [started, was] = [performance.now(), connection]
  /** @param {string} [error] */
  const ended = (error) => {
    const took = performance.now() - started
    if ((error && (was === "online" || connection === "online")) || took > SLOW) report({ ...span, took, error })
  }
  let response
  try {
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", traceparent: `00-${span.traceId}-${span.spanId}-01` }
    // It says which client it is, as MCP's 2026-07-28 has each request say, as the app's does (`say` in `core/client`).
    // And how long it waits (`_meta.timeout`, in milliseconds, as gRPC's `grpc-timeout`), which a server that stops waits
    // for it for no longer than, and which it gives up after: a request that says no more is waited for `WAITS`.
    const said = { ...params, _meta: { "io.modelcontextprotocol/clientInfo": CLIENT, timeout: WAITS, progressToken: ++tokens, ...params._meta } }
    response = await fetch("/mcp", { method: "POST", headers, signal: AbortSignal.timeout(said._meta.timeout), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: said }) })
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      ended(DEADLINE)
      const status = { code: 4, message: DEADLINE, details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "CLIENT_TIMEOUT", domain: "client", metadata: {} }] }
      throw Object.assign(new Error(DEADLINE), { code: -32000, data: status })
    }
    answered(false)
    ended(OFFLINE)
    // Asked again by what asked it, as a page's `call` does: `UNAVAILABLE`, as `google.rpc.Status` says it (core/ui/src/status.ts).
    const status = { code: 14, message: UNANSWERED, details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "NETWORK_UNREACHABLE", domain: "client", metadata: {} }] }
    throw Object.assign(new Error(UNANSWERED), { code: -32000, data: status })
  }
  if (response.status === 401) {
    forget()
    // Signed in, but its servers didn't know it as anyone's: the edge's word for why is shown where it signs in again.
    const { error } = await response.json().catch(() => ({}))
    const why = error?.data?.code === UNAUTHENTICATED ? error.message : undefined
    const to = new URL(await signIn(), location.href)
    if (why) to.searchParams.set("error_description", why)
    location.replace(to)
    throw new Error(why ?? "Sign in again.")
  }
  const { result, error } = await answer(response).catch(() => (response.ok ? Promise.reject(new Error("Not JSON")) : {}))
  // An answer that isn't a JSON-RPC one (the edge's own 502 or 504) says neither: it's an error, as a result is never undefined.
  if (result === undefined && !error) {
    ended(`The server answered ${response.status}`)
    const status = { code: 14, message: UNANSWERED, details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "NETWORK_UNREACHABLE", domain: "client", metadata: {} }] }
    throw Object.assign(new Error(UNANSWERED), { code: -32000, data: status })
  }
  // The edge answered that the network is asleep, as it does a request in the background that finds no server on (it
  // neither holds nor wakes one for it): this browser reached the edge, so it's online. The next thing its person does wakes it.
  const says = (/** @type {string} */ reason) => !!error?.data?.details?.some((/** @type {{ reason?: string }} */ detail) => detail.reason === reason)
  // Or that a server is on its way (`NETWORK_WAKING`), as one restarting onto an update or starting from asleep is: it's online, and asks again.
  // None answering is said in the status of a plain answer, and in the answer of a stream, whose status was said before it was known.
  answered(!(response.status === 503 || says("NO_SERVER_ANSWERED")) || says("NETWORK_ASLEEP"), says("NETWORK_WAKING"))
  ended(error?.message ?? (result?.isError ? (result.content?.[0]?.text ?? "The tool failed") : undefined))
  if (error) throw Object.assign(new Error(error.message), { code: error.code, data: error.data })
  if (method === "tools/call") await keepFiles(result)
  return result
}
/// A page's error's stack in the source it was built from, as a native client puts one (`source_mapped` in
/// clients/app/renderer/src/js/stack.rs): each frame a browser says, `at <function> (<file>:<line>:<column>)` in Chrome
/// and `<function>@<file>:<line>:<column>` in Firefox and Safari, is looked up in its file's sourcemap (`<file>.map`, which
/// an app's build writes beside each bundle). Only this origin's files are asked for, as a page's stack is its own say.
/// → the stack and the place of its first frame, the one that threw.
const FRAME = /^\s*(?:at\s+(?:.+?\s+\()?|[^@\s]*@)?(https?:\/\/.+?):(\d+):(\d+)\)?$/
/** @param {string} stack @returns {Promise<{ stack: string, place?: { file: string, line: number } }>} */
async function sourceMapped(stack) {
  const lines = stack.split("\n").filter((line) => line.trim())
  const files = new Set(lines.map((line) => FRAME.exec(line)?.[1]).filter((file) => file && new URL(file).origin === location.origin))
  /** @type {Map<string, TraceMap>} */
  const maps = new Map()
  await Promise.all([...files].map(async (file) => {
    const map = await fetch(`${file}.map`).then((answer) => (answer.ok ? answer.text() : undefined), () => undefined)
    if (map) maps.set(/** @type {string} */ (file), new TraceMap(map))
  }))
  /** @type {{ file: string, line: number } | undefined} */
  let place
  const mapped = lines.map((line) => {
    const [, file = "", row, column] = FRAME.exec(line) ?? []
    const map = maps.get(file)
    const at = map && originalPositionFor(map, { line: Number(row), column: Number(column) - 1 })
    if (!at?.source || at.line === null) return line
    const source = at.source.replace(/^(\.\.\/)+/, "")
    place ??= { file: source, line: at.line }
    return `    at ${source}:${at.line}:${at.column + 1}`
  })
  return { stack: mapped.join("\n"), place }
}
/// A report of an error with its stack, as a native client sends it: the stack and where it threw in the source.
/** @param {Record<string, any>} record */
async function mapped(record) {
  const stacktrace = record.attributes?.["exception.stacktrace"]
  if (typeof stacktrace !== "string") return record
  const { stack, place } = await sourceMapped(stacktrace)
  return { ...record, attributes: { ...record.attributes, "exception.stacktrace": stack, ...(place && { "code.file.path": place.file, "code.line.number": place.line }) } }
}
/// What this browser reported to Telemetry (`report`), kept in its storage until a server is told, a few hundred
/// at most, as the app's client keeps them on disk. Telling reports nothing itself.
const REPORTS = "reports"
/** @returns {Record<string, unknown>[]} */
const reports = () => JSON.parse(localStorage.getItem(REPORTS) ?? "[]")
/** @param {Record<string, any>} record */
function report(record) {
  const stored = reports()
  const attributes = { ...record.attributes, "service.name": "web", "user_agent.name": browser(), "os.type": os() }
  if (stored.length < 300) localStorage.setItem(REPORTS, JSON.stringify([...stored, { ...record, attributes, time: Date.now() }]))
  if (connection === "online") sendReports()
}
setVoiceReporter(report)
/// Which browser this is, by its name.
const browser = () => ["Edge", "Firefox", "Chrome", "Safari"].find((name) => navigator.userAgent.includes(name === "Edge" ? "Edg/" : `${name}/`))
/// The device's operating system, by the names the app's client reports its own by (Rust's `env::consts::OS`). An
/// iPad's Safari says it's a Mac, but has a touch screen.
const os = () => {
  const agent = navigator.userAgent
  if (/iPhone|iPad|iPod/.test(agent) || (agent.includes("Macintosh") && navigator.maxTouchPoints > 1)) return "ios"
  if (agent.includes("Android")) return "android"
  if (agent.includes("Mac OS X")) return "macos"
  if (agent.includes("Windows")) return "windows"
  if (agent.includes("CrOS")) return "chromeos"
  if (agent.includes("Linux")) return "linux"
  return undefined
}
/// Reports are told a few seconds after the first of them, as one batch.
/** @type {ReturnType<typeof setTimeout> | undefined} */
let sending
const sendReports = () => void (sending ??= setTimeout(() => ((sending = undefined), send()), 5000))
async function send() {
  const stored = reports()
  if (!stored.length) return
  localStorage.removeItem(REPORTS)
  const notification = { jsonrpc: "2.0", method: "notifications/one/measured", params: { records: stored } }
  // A report that can't be told is kept for the next try below, as it can't be reported another way.
  const sent = await fetch("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(notification) }).catch(() => undefined)
  if (!sent?.ok) localStorage.setItem(REPORTS, JSON.stringify([...stored, ...reports()].slice(0, 300)))
}
/// The `progressToken` of each request this page asks, with which MCP asks for progress notifications while it runs.
let tokens = 0
/// What the edge answered: its JSON, or, where it answers a call that takes a while as a stream of server-sent events (MCP's
/// streamable HTTP), its progress notifications and then its answer. A progress notification with a `message` says the
/// edge is waiting for a server to take the call, which is waking up: it's said over the page until it's answered.
/** @param {Response} response */
async function answer(response) {
  if (!response.headers.get("content-type")?.startsWith("text/event-stream")) return response.json()
  if (!response.body) throw new Error("The edge's answer has no body")
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let read = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) throw new Error("The edge's answer ended before it was said")
    read += value
    for (let end; (end = read.indexOf("\n\n")) >= 0; ) {
      const data = read.slice(0, end).split("\n").find((line) => line.startsWith("data: "))
      read = read.slice(end + 2)
      if (!data) continue
      const message = JSON.parse(data.slice(6))
      if (message.method !== "notifications/progress") return message
      if (message.params.message) connected("waking")
    }
  }
}
/// Since when no server has answered, which once one does is reported, if it was long enough to show.
let unanswered = 0

/// Moves its connection to `next`, which the page hears: what was answered says it (`answered`), and asking again
/// while it doesn't answer is `reconnecting` (`tryAgain`).
/** @param {import("./page/host.d.ts").Connection} next */
function connected(next) {
  if (next === connection) return
  connection = next
  emit("state", state())
}

/// Says whether its network answered what was just asked, which leaves it offline until it's tried again
/// (`tryAgain`), and an answer to what was asked while it was offline is a try that was answered. While it doesn't
/// answer, this browser asks again by itself, every few seconds at most, as what's outside a device comes and goes,
/// and no person should have to ask for what was going to come back anyway: at once as the browser says it's online
/// again or the page is seen again, and otherwise as `again` says. Once it answers, every open app asks again, for
/// what it missed.
/** @param {boolean} now @param {boolean} [waking] */
function answered(now, waking = false) {
  const lost = connection === "offline" || connection === "reconnecting" || connection === "waking"
  const was = connection
  connected(now ? "online" : waking ? "waking" : "offline")
  if (was === connection) return
  if (now && lost) {
    // A listing that fails is the connection going out again (`answered`), which is reported as `one.client.unanswered` once it's back.
    for (const subject of new Set(["", ...tools.keys()])) listTools(subject || undefined).catch(() => {})
    heard({})
  }
  if (!now) unanswered ||= performance.now()
  if (now && unanswered && performance.now() - unanswered > 3000) report({ name: "one.client.unanswered", took: performance.now() - unanswered, error: "No server is answering" })
  else if (now) sendReports()
  // Answered, it stops trying again: what was waiting to would say it's reconnecting while it answers.
  if (now) ([again, unanswered] = [FIRST, 0]), clearTimeout(asking)
  else tryAgain()
}
/// Tries its network again once `again` has passed, or with `now`, at once: by opening again while it hasn't, and
/// by asking a server once it has.
function tryAgain(now = false) {
  clearTimeout(asking)
  asking = setTimeout(
    () => {
      again = Math.min(again * 2, MOST)
      connected("reconnecting")
      // A ping that fails is the connection still out (`answered`), reported once it's back.
      // In the background (`_meta.background`), so a sleeping network isn't woken for it, nor taken for offline.
      if (apps) mcp("ping", { _meta: { background: true } }).catch(() => {})
      else opened()
    },
    now ? 0 : again * (0.5 + Math.random() / 2),
  )
}
for (const [target, event] of /** @type {const} */ ([[window, "online"], [document, "visibilitychange"]]))
  target.addEventListener(event, () => connection === "offline" && document.visibilityState === "visible" && tryAgain(true))

/// What each open app was answered that only reads, by what it asked: it's answered that at once, as
/// stale-while-revalidate has it, as the app's client answers a view (`Subscription` in `core/client`). A write has
/// each answer of its app's tools asked again in the background (`fetching`), and the app is told as one comes back
/// different. One stale (`STALE_TIME`) is asked again as it's read or its user returns to it (`answered`).
/// Each remembers how many times its app had been told something changed when it last read it (`read`, as `told`
/// counts): an app told reads again what it shows, so what it didn't read since is no longer shown, and isn't asked
/// again.
/** @typedef {{ method: string, params: Record<string, unknown>, response: unknown, invalidated: number, fetched: number, read: number, answered?: number, fetching?: { generation: number, done: Promise<boolean> } }} CachedQuery */
/// How long a server's answer is fresh, as TanStack Query's `staleTime`, as the app's client has it (`STALE_TIME` in
/// `core/client/src/cache.rs`): what changes, a server says (`heard`).
const STALE_TIME = 5 * 60 * 1000
/** @param {CachedQuery} entry */
/// One that says how long it's fresh (`_meta.maxAge`, in seconds, as HTTP's `Cache-Control: max-age`: a widget that shows
/// what only time changes) is stale after that, counted from when it was asked, as HTTP's `Age` is.
const stale = (entry) => {
  const maxAge = /** @type {any} */ (entry.response)?._meta?.maxAge
  const fresh = typeof maxAge === "number" && maxAge >= 0 ? Math.min(STALE_TIME, maxAge * 1000) : STALE_TIME
  return entry.answered === undefined || performance.now() - entry.answered >= fresh
}
/** @type {Map<string, Map<string, CachedQuery>>} */
const views = new Map()
/** @param {string} view */
const responses = (view) => /** @type {NonNullable<ReturnType<typeof views.get>>} */ (views.get(view) ?? views.set(view, new Map()).get(view))
/// How many times each open app has been told something changed, by its view.
/** @type {Map<string, number>} */
const toldViews = new Map()
/// Tells `view` that what it was answered changed, so it reads again what it shows.
/** @param {string} view */
function tell(view) {
  toldViews.set(view, (toldViews.get(view) ?? 0) + 1)
  emit("changed", view)
}

/** @param {string} view @param {CachedQuery} entry @param {number} generation @returns {Promise<boolean>} */
function fetchEntry(view, entry, generation) {
  const asked = performance.now()
  const done = mcp(entry.method, entry.params).then(
    (fresh) => {
      if (entry.fetching?.generation === generation) entry.fetching = undefined
      // Kept before its tool said not to: it goes, and the app asks again, answered by a server.
      if (unkept(fresh)) {
        responses(view).delete(JSON.stringify([entry.method, entry.params]))
        delete kept.reads[view]?.[JSON.stringify([entry.method, entry.params])]
        keep("reads", view)
        tell(view)
        return true
      }
      if (generation < entry.invalidated || generation < entry.fetched) return true
      entry.fetched = generation
      entry.answered = asked
      // Asked again and answered the same, it's kept as it is.
      if (JSON.stringify(fresh) !== JSON.stringify(entry.response)) {
        ;(kept.reads[view] ??= {})[JSON.stringify([entry.method, entry.params])] = fresh
        keep("reads", view)
        entry.response = fresh
        tell(view)
      }
      return true
    },
    () => {
      // With no server answering, what was answered stays what's shown.
      if (entry.fetching?.generation === generation) entry.fetching = undefined
      return false
    },
  )
  entry.fetching = { generation, done }
  return done
}

/// Whether an answer says no device may keep it, as HTTP's `Cache-Control: no-store`: what an encrypted item holds (an
/// app's tool that says `no_store`), which this browser neither keeps nor shows again.
/** @param {any} response */
const unkept = (response) => response?._meta?.noStore === true

/// A read's params without its idempotency key (`_meta.idempotencyKey`), which only a write uses, as IETF's
/// `Idempotency-Key` is only for what isn't idempotent: with it in what a read is kept by, as `unkeyed` in
/// `core/client/src/cache.rs` says, no read was answered from what was kept.
/** @param {Record<string, any>} params */
const unkeyed = ({ _meta: { idempotencyKey, ...meta } = {}, ...params }) => (Object.keys(meta).length ? { ...params, _meta: meta } : params)

/** @param {string} view @param {string} method @param {Record<string, unknown>} params @returns {Promise<any>} */
async function read(view, method, params) {
  const request = JSON.stringify([method, params])
  const cached = responses(view).get(request)
  // What a write had asked again is waited for: what was kept from before it would undo what the view just did, as a
  // switch it turned on showing off again until the refetch came back (26 Nov, Virtual Office's door).
  if (cached?.fetching && cached.fetched < cached.invalidated) await cached.fetching.done
  if (cached) {
    cached.read = toldViews.get(view) ?? 0
    if (!cached.fetching && stale(cached)) fetchEntry(view, cached, cached.invalidated)
    return cached.response
  }
  // Answered before this browser last closed it: that at once, and asked again, the app told if it's changed.
  if (kept.reads[view] && request in kept.reads[view]) {
    const entry = { method, params, response: kept.reads[view][request], invalidated: 0, fetched: 0, read: toldViews.get(view) ?? 0 }
    responses(view).set(request, entry)
    fetchEntry(view, entry, 0)
    return entry.response
  }
  const asked = performance.now()
  const response = await mcp(method, params)
  if (unkept(response)) return response
  if (!responses(view).has(request)) responses(view).set(request, { method, params, response, invalidated: 0, fetched: 0, read: toldViews.get(view) ?? 0, answered: asked })
  ;(kept.reads[view] ??= {})[request] = response
  keep("reads", view)
  return /** @type {CachedQuery} */ (responses(view).get(request)).response
}

/// The tools a server lists for each subject (`""` its user's), by which a call is known to only read: asked for as
/// soon as this browser is signed in, as nearly every app's first call waits on it, and for any other subject on its
/// first call. Those kept from before say it meanwhile, refreshed once in the background, as which tools only read
/// hardly changes. Of each, only what this client reads is kept: a megabyte of schemas and descriptions it never reads
/// would be stored and parsed on every open.
/** @typedef {{ name: string, annotations?: { readOnlyHint?: boolean }, inputSchema?: { properties?: Record<string, { format?: string }> }, _meta?: { app?: string, path?: string, changes?: string[] } }} ListedTool */
/** @type {Map<string, Promise<ListedTool[]>>} */
const tools = new Map()
/** @param {ListedTool} tool @returns {ListedTool} */
const slim = ({ name, annotations, inputSchema, _meta }) => ({
  name,
  ...(annotations?.readOnlyHint && { annotations: { readOnlyHint: true } }),
  ...(inputSchema?.properties && { inputSchema: { properties: Object.fromEntries(Object.entries(inputSchema.properties).flatMap(([input, { format }]) => (format ? [[input, { format }]] : []))) } }),
  ...(_meta && { _meta: { app: _meta.app, path: _meta.path, changes: _meta.changes } }),
})
/** @param {string} [subject] */
function listTools(subject) {
  const at = subject ?? ""
  const listing = mcp("tools/list", subject ? { _meta: { subject } } : {}).then(
    (listed) => {
      kept.tools[at] = listed.tools.map(slim)
      keep("tools", at)
      return kept.tools[at]
    },
    (error) => {
      tools.delete(at)
      throw error
    },
  )
  tools.set(at, listing)
  return listing
}
/** @param {string} [subject] @returns {Promise<ListedTool[]>} */
function known(subject) {
  const at = subject ?? ""
  if (kept.tools[at]) {
    // Listed again behind what was kept: one that fails is the connection going out (`answered`), and what was kept answers.
    if (!tools.has(at)) listTools(subject).catch(() => {})
    return Promise.resolve(kept.tools[at])
  }
  return tools.get(at) ?? listTools(subject)
}
/** @param {Record<string, any> | undefined} params */
const subjectOf = (params) => (typeof params?._meta?.subject === "string" ? params._meta.subject : undefined)

/// A tool's call with the inputs a device fills in itself filled in where none is given, as the app's client fills
/// them (`core/client/src/resolve.rs`): `device`, this browser's key as a server knows it, and `device-name`, what
/// it's called. The rest are filled in by what only a device holds, which a browser doesn't.
/** @param {Record<string, any>} params */
async function filled(params) {
  const listed = await known(subjectOf(params))
  const tool = listed.find(({ name }) => name === params.name)
  /** @type {Record<string, string>} */
  const own = { device: key, "device-name": called() }
  const fills = Object.entries(tool?.inputSchema?.properties ?? {}).filter(([name, says]) => says.format && own[says.format] && params.arguments?.[name] === undefined)
  if (!fills.length) return params
  return { ...params, arguments: { ...params.arguments, ...Object.fromEntries(fills.map(([name, says]) => [name, own[/** @type {string} */ (says.format)]])) } }
}

/// Whether asking `method` only reads. A tool does when the server's list of tools for its subject says so.
/** @param {string} method @param {Record<string, unknown>} params */
async function reads(method, params) {
  if (["tools/list", "resources/list", "resources/read"].includes(method)) return true
  if (method !== "tools/call") return false
  return (await known(subjectOf(params))).some((tool) => tool.name === params.name && tool.annotations?.readOnlyHint === true)
}

/// Asks again, in the background, for each tool `view` was answered that `changed` says its write may have changed
/// (TanStack Query's `invalidateQueries`). An app's files aren't: what changes them, an install or a deploy, says so.
/** @param {string} view @param {Changed} changed */
function invalidate(view, changed) {
  for (const cached of views.get(view)?.values() ?? []) {
    if (cached.method !== "tools/call" || !covers(changed, cached)) continue
    cached.invalidated += 1
    fetchEntry(view, cached, cached.invalidated)
  }
}

/// Asks again for what `view` still reads that `changed` says may have changed (`covers`), and tells it as each answer
/// changes. One already being asked again, as after this browser's own call, is waited for, not asked twice. What it
/// hasn't read since it was last told something changed is no longer shown, as a screen it went on from, and is
/// forgotten rather than asked again, as the app's client does (`refresh` in `core/client/src/cache.rs`).
/// With `which`, what it asks again is what that says: what's stale, as its user returns to it (`refetchStale`).
/** @param {string} view @param {Changed} [changed] @param {(entry: CachedQuery) => boolean} [which] */
async function refresh(view, changed = {}, which = (entry) => covers(changed, entry)) {
  const cached = views.get(view)
  if (!cached) return
  const told = toldViews.get(view) ?? 0
  // What it reads that was forgotten as it raced the app reading it after it was told is answered from what was kept
  // as it's read again, and asked again behind it (`read`): the app isn't told for it.
  for (const [request, entry] of cached) if (entry.read < told) cached.delete(request)
  await Promise.all([...cached.values()].filter(which).map((entry) => entry.fetching?.done ?? fetchEntry(view, entry, entry.invalidated)))
}

/// What a server says changed (`notifications/one/changed`): the answers of the tools it names (`tools`), as what an
/// app's tool says it changes, or only some of One Core's own, as a server's build or status; one app's call's, its
/// tools' answers (`app`); or with neither, anything, as an install or a deploy changes. As `Changed` in `core/client/src/cache.rs`.
/** @typedef {{ app?: unknown, tools?: unknown, deployed?: unknown }} Changed */
/** @param {Changed} changed @param {CachedQuery} entry */
function covers({ app, tools }, { method, params }) {
  const tool = method === "tools/call" ? String(params.name) : undefined
  if (Array.isArray(tools)) return !!tool && tools.includes(tool)
  if (typeof app === "string") return !!tool?.startsWith(`${app}_`)
  return true
}

/// The open apps on screen, as the page says (`showing`): only they ask again as a server says something changed, and
/// each other one a server did asks again as it comes on screen (`missed`). While this page is hidden, none is.
/** @type {Set<string>} */
let onScreen = new Set()
/** @type {Set<string>} */
const missed = new Set()
/** @param {string} view */
const shows = (view) => !document.hidden && onScreen.has(view)
/// Has each open app that's now on screen ask again, if a server said something changed while it wasn't.
function caughtUp() {
  for (const view of missed) if (shows(view)) (missed.delete(view), refresh(view))
}
document.addEventListener("visibilitychange", caughtUp)

/// What the network's servers say unasked, heard as the app's client hears what it watches (`clients/app/src/session.rs`),
/// over MCP's stream of it (`GET /mcp`, `core/edge/mcp/mcp.ts`): what something's call changed, as another device's
/// call or a job did. Opened once signed in; after the browser connects again, what was said meanwhile wasn't heard,
/// so everything is asked again.
/** @type {EventSource | undefined} */
let listening
function subscribe() {
  if (listening && listening.readyState !== EventSource.CLOSED) return
  let cut = false
  listening = new EventSource("/mcp")
  listening.addEventListener("error", () => (cut = true))
  listening.addEventListener("open", () => cut && ((cut = false), heard({})))
  listening.addEventListener("message", ({ data }) => {
    const said = JSON.parse(data)
    if (said.method === "notifications/one/changed") heard(said.params ?? {})
  })
}
/// Has every open app on screen ask again for what a server says changed, and with anything said, the apps listed
/// too, as an install or a deploy changes them. Every server tells its clients of a change to what's installed, so the
/// same comes from each, a few ms apart, and only the first is asked about (`AGAIN`), as the app's client does
/// (`clients/app/src/session.rs`).
/** @type {[string, number] | undefined} */
let lastHeard
/// The subjects whose files the page lists again because a listing it was answered from before changed (`apps`),
/// answered from what was kept.
/** @type {Set<string>} */
let relisting = new Set()
/// How many listings of apps' files are being answered (`apps`), and whether a server said its apps changed
/// meanwhile: the page lists them again once those are answered, once however much was said.
let listings = 0
let appsChanged = false
function relist() {
  if (listings) appsChanged = true
  else (relisting.clear(), emit("changed", "client"))
}
const AGAIN = 2000
/// How long a server saying anything changed has to say nothing before what it said last is acted on. A server starting on
/// a new build says it of each app as it loads it, each saying a little more, and every open page listed its apps' files
/// and had each open app ask again for each, 83 listings a second for 10 s at a release (PTC, 30 Nov). The first is acted
/// on at once, and what comes while it's being answered once, when it's been quiet this long, as debouncing a search box does.
const SETTLE = 1000
/** @type {ReturnType<typeof setTimeout> | undefined} */
let quiet
let pending = false
function anything() {
  if (quiet) ((pending = true), clearTimeout(quiet))
  else act()
  quiet = setTimeout(() => ((quiet = undefined), pending && act()), SETTLE)
}
function act() {
  pending = false
  relist()
  for (const view of views.keys()) {
    if (shows(view)) refresh(view)
    else missed.add(view)
  }
}
/** @param {Changed} changed */
function heard(changed) {
  if (typeof changed.app !== "string") {
    const said = JSON.stringify(changed)
    if (lastHeard?.[0] === said && performance.now() - lastHeard[1] < AGAIN) return
    lastHeard = [said, performance.now()]
  }
  // A deploy's notice is acted on at once, whatever came just before it, as the app's client does: what's left to
  // settle is a server start's, which says no deploy.
  if (typeof changed.app !== "string" && !Array.isArray(changed.tools)) return changed.deployed ? act() : anything()
  for (const view of views.keys()) {
    if (shows(view)) refresh(view, changed)
    else missed.add(view)
  }
}

/// The runtime version each entrypoint a server last listed needs to be drawn by the renderer, by its subject and
/// entrypoint (`<subject>|<entrypoint>`), where it names one (`runtime_version`).
/** @type {Map<string, number>} */
const runtimes = new Map()
/// Whether this browser has the WebGPU or WebGL2 the renderer draws every app's page on, asked as the page loads: one
/// with neither is sent to a page that says so (`unsupported.html`).
const drawable = (navigator.gpu ? navigator.gpu.requestAdapter().then(Boolean, () => false) : Promise.resolve(false)).then((webgpu) => webgpu || !!document.createElement("canvas").getContext("webgl2"))
/// The version of each app a server last listed, by the subject it's listed for.
/** @type {Map<string | undefined, Map<string, string>>} */
const versions = new Map()
/// The open apps for `subject` whose apps have a new version since the last list, each as its address names it
/// (`<app>[.<subject, last part first>]`).
/** @param {string | undefined} subject @param {{ uri: string, _meta?: { runtimeVersion?: number } }[]} resources */
function outdated(subject, resources) {
  for (const { uri, _meta } of resources) {
    const [app, , ...page] = uri.slice("ui://".length).split("/")
    if (_meta?.runtimeVersion) runtimes.set(`${subject ?? ""}|${app}/${page.join("/")}`, _meta.runtimeVersion)
  }
  const now = new Map(resources.map(({ uri }) => /** @type {[string, string]} */ (uri.slice("ui://".length).split("/", 2))))
  const was = versions.get(subject)
  versions.set(subject, now)
  if (!was) return []
  const changed = [...now].filter(([app, version]) => was.has(app) && was.get(app) !== version).map(([app]) => app)
  const whose = subject ? `.${subject.split("/").reverse().join(".")}` : ""
  return changed.map((app) => app + whose)
}

/// Where this browser is with its network, as the page hears it (`State` in core/client): its session, as its network's
/// address last said it, with how many moves of it the page has been told of, and whether its network answers.
/** @type {Omit<import("./page/host.d.ts").Told, "seq">} */
let session = { session: { state: "opening" } }
let told = 0
/// What the window says over its page while this browser's network doesn't answer, none while it does.
const banner = () => (connection === "offline" ? OFFLINE : connection === "reconnecting" ? "Reconnecting…" : connection === "waking" ? "Waking up the server…" : undefined)
/** @returns {import("./page/host.d.ts").State} */
const state = () => ({ seq: told, ...session, connection, banner: banner() })
/// Moves its session to `now`, which the page hears.
/** @param {Omit<import("./page/host.d.ts").Told, "seq">} now */
function moved(now) {
  session = now
  told += 1
  emit("state", state())
}
/// Asks the network's address whether this browser is signed in, as it opens, and moves its session on by what it
/// says: signed in here, or sent to sign in, with where it does. An address that doesn't answer leaves it opening.
async function opened() {
  let response
  try {
    response = await fetch("/apps")
  } catch {
    return answered(false)
  }
  if (response.status === 401) {
    forget()
    moved({ session: { state: "signIn" }, link: await signIn() })
    return answered(true)
  }
  if (!response.ok) return answered(false)
  const now = await response.json()
  // Signed in as someone else since, what was kept isn't theirs: it opens again with none.
  if (kept.apps && now.apps !== kept.apps) {
    forget()
    return location.reload()
  }
  ;({ apps, device, key } = now)
  Object.assign(kept, now)
  keep("session")
  if (session.session.state !== "signedIn") moved({ session: { state: "signedIn" } })
  answered(true)
  // A listing that fails is the connection going out again (`answered`).
  listTools().catch(() => {})
  subscribe()
  // Its person may have turned its notifications on or off in the browser's settings since.
  if (push && push.state !== "homeScreen") {
    if (Notification.permission === "granted") registerPush()
    else pushed({ state: Notification.permission === "denied" ? "denied" : "notAsked" })
  }
}

/// Where this browser is with being woken by its notifications, as a phone's is (`Push` in
/// apps/notifications/client/native): nothing where a browser has no push, and on an iPhone or iPad until the web
/// client is on its Home Screen, where Safari gives one push (webkit.org/blog/13878), `homeScreen`. Unlike a phone's
/// app, a browser asks its person only as they turn notifications on (`push`), as browsers ask that a site does.
/** @type {import("./page/host.d.ts").Push | undefined} */
let push =
  "PushManager" in window && "serviceWorker" in navigator
    ? { state: Notification.permission === "denied" ? "denied" : "notAsked" }
    : os() === "ios" && !(/** @type {{ standalone?: boolean }} */ (navigator).standalone)
      ? { state: "homeScreen" }
      : undefined
/// Moves its push on to `next`, and has every open app ask again, as Notifications shows it.
/** @param {import("./page/host.d.ts").Push} next */
function pushed(next) {
  push = next
  for (const view of views.keys()) tell(view)
}
/// Where it was signed in when it last opened, which it opens as, and whether it's signed in now, asked of its
/// network's address as the page loads, beside whether this browser has WebGPU, not after.
if (kept.apps) {
  ;({ apps, device, key } = /** @type {{ apps: string, device: string, key: string }} */ (kept))
  session = { session: { state: "signedIn" } }
}
const opening = opened()

/// Each operating system, as a person calls it, by `os()`'s names: what a browser is called, beside its own name.
/** @type {Record<string, string>} */
const SYSTEMS = { ios: "iPhone", android: "Android", macos: "Mac", windows: "Windows", chromeos: "ChromeOS", linux: "Linux" }
/// Whether this is an iPad, which Apple names iPadOS: it's `os()`'s "ios", and its Safari says it's a Mac with a touch screen.
const ipad = () => os() === "ios" && !/iPhone|iPod/.test(navigator.userAgent)
/// What this browser is called, as Sign-In calls it: "Chrome on Linux", "Safari on iPad".
const called = () => `${browser() ?? "Browser"} on ${ipad() ? "iPad" : (SYSTEMS[os() ?? ""] ?? "this device")}`
/// Has this browser's service worker give the network its push subscription, as a phone gives its push token: each
/// time it's signed in, so a network that lost it gets it again, and the worker does it too as the push service
/// replaces the subscription (`sw.js`).
async function registerPush() {
  if (push?.state !== "registered") pushed({ state: "registering" })
  try {
    await navigator.serviceWorker.register("/sw.js")
    const { active } = await navigator.serviceWorker.ready
    const { arguments: own } = await filled({ name: "notifications_register", arguments: {} })
    const { port1, port2 } = new MessageChannel()
    const done = new Promise((resolve) => (port1.onmessage = ({ data }) => resolve(data)))
    active?.postMessage({ register: own }, [port2])
    const { error } = await done
    if (error) throw new Error(error)
    pushed({ state: "registered" })
  } catch (error) {
    pushed({ state: "failed", why: /** @type {Error} */ (error).message })
  }
}
// A notification tapped while a window of this address is open opens its app here (`sw.js`).
navigator.serviceWorker?.addEventListener("message", ({ data }) => data?.open && emit("open", data.open))
// Safari puts the web client on an iPhone's Home Screen as an app of its own, which a push reaches, by its manifest,
// which names it as the network is named (`core/edge/sign-in/worker.ts`), as the edge names its tab (`core/edge/web/web.ts`).
document.head.append(Object.assign(document.createElement("link"), { rel: "manifest", href: "manifest.webmanifest" }))

/// What a browser can't do, as it's said where it's asked.
/** @param {string} why */
const cannot = (why) => () => Promise.reject(new Error(why))
const NO_KEY = "A browser can't hold your key. Use the app on your phone or computer for that."

/// Where this tab keeps the address it was opened at while its person signs in.
const OPEN = "open"
// The address it was opened at is read as this file loads, before the window's page has run: its first launcher
// replaces the address (`restart` in client.js), which `start` below would find already gone where the network answers
// before the browser says it has WebGPU. The address goes back to the Home Screen's, which the app's own is pushed over
// (`go` in client.js), so Back goes home.
const linked = location.pathname === "/" ? null : `${location.pathname}${location.search}`
if (linked) {
  sessionStorage.setItem(OPEN, linked)
  history.replaceState(null, "", "/")
}
/// When this tab last came back from being stopped, its device asleep or the tab frozen in the background: a timer that
/// came 4 s or more late, so an open across it isn't told.
let stopped = 0
let ticked = Date.now()
setInterval(() => {
  const now = Date.now()
  if (now - ticked >= 6000) stopped = now
  ticked = now
}, 2000)

/** @type {{ [Command in keyof Commands]?: (...args: Parameters<Commands[Command]>) => ReturnType<Commands[Command]> | Promise<ReturnType<Commands[Command]>> }} */
const commands = {
  /// A page's call, whose microphone and connection this page takes, not its app's frame: a frame has no origin of
  /// its own to ask from (`voice.js`).
  voice,
  /// A page's code scanner, which reads a QR code through this browser's camera, here for the same reason (`scan-code.js`).
  scanCode,
  canScanCode: hasCamera,
  /// Where this browser is with its network, as the app's client says a device's session (`State` in core/client):
  /// signed in here, or sent to sign in, and whether its network answers. A browser keeps nothing of a network's, so
  /// with its address not answering it's still opening, and asks again by itself (`tryAgain`).
  /// Where the address it was opened at is, an app's screen (`/my-week/week/2026-11-23`, as `pathOf` makes it), is
  /// opened once it's signed in, as a link to it (`my-week#week&start=2026-11-23`) by the tools it lists, kept in
  /// this tab while its person signs in (`OPEN`), as a phone's app opens a link of the network's (`go` in
  /// clients/app/page/client.js).
  async start() {
    const asked = opening
    if (!(await drawable)) {
      location.replace("/unsupported")
      return new Promise(() => {})
    }
    // Signed in when it last opened, it opens as it was while its network says whether it still is.
    if (!kept.apps) await asked
    const opened = session.session.state === "signIn" ? null : sessionStorage.getItem(OPEN)
    if (opened) sessionStorage.removeItem(OPEN)
    const at = opened?.startsWith("/") ? new URL(opened, location.origin) : undefined
    const open = at ? path.linkOf(at.pathname, at.search, await known()) : opened
    return { state: state(), ...(open && { open }) }
  },
  /// The link to the place an address of this network is at, by the tools it lists (`linkOf`).
  async linked({ pathname, search }) {
    return path.linkOf(pathname, search, await known())
  },
  /// The files a server lists for `subject`, and the open apps that are out of date.
  /// Those kept from before are answered at once, and listed again: an open app whose app has a new version since is
  /// told it's stale, and the page lists them again where anything changed, as a server says it. What the page lists
  /// again for that is what was just kept, not asked again, or each answer that differed would have it ask again.
  async apps({ subject }) {
    const at = subject ?? ""
    const before = kept.lists[at]
    if (before && relisting.delete(at)) return { ...before, outdated: outdated(subject, before.resources) }
    listings += 1
    const listing = mcp("resources/list", subject ? { _meta: { subject } } : {}).then((listed) => {
      kept.lists[at] = listed
      keep("lists", at)
      return listed
    })
    listing.finally(() => (listings -= 1) || (appsChanged && ((appsChanged = false), relist()))).catch(() => {})
    if (!before) {
      const listed = await listing
      return { ...listed, outdated: outdated(subject, listed.resources) }
    }
    listing.then((listed) => {
      const stale = outdated(subject, listed.resources)
      if (stale.length) emit("stale", stale)
      if (JSON.stringify(listed) === JSON.stringify(before)) return
      relisting = new Set(Object.keys(kept.lists))
      emit("changed", "client")
    }, () => {})
    return { ...before, outdated: outdated(subject, before.resources) }
  },
  async request({ view, method, params }) {
    if (await reads(method, params)) return read(view, method, unkeyed(params))
    const response = await mcp(method, params)
    // A failed tool call changed nothing on the server; invalidating on it loops when a view calls an uninstalled tool.
    if (response?.isError) return response
    // What it may have changed, as its server tells every client: an app's tool's app's answers, as its listing says
    // (`_meta.app`), and One Core's own (`install`, `apps_update`) anything, the tools listed too.
    const meta = method === "tools/call" ? (await known(subjectOf(params)).catch(() => [])).find((tool) => tool.name === params?.name)?._meta : undefined
    const app = meta?.app
    // A listing that fails is the connection going out (`answered`), and the call it follows says so itself.
    if (method === "tools/call" && !app) listTools(subjectOf(params)).catch(() => {})
    // The view that wrote asks again for what it was answered of that, as the app's client's does
    // (`Subscription::request`); the others hear what it changed from the server, as every client does (`heard`).
    invalidate(view, app ? { app, tools: meta.changes } : {})
    return response
  },
  /// Its user returned to `view`: what's stale is asked again, as TanStack Query's `refetchOnWindowFocus`, and what
  /// changed while they were away, a server said.
  refresh: ({ view }) => refresh(view, {}, stale),
  close: ({ view }) => void (views.delete(view), toldViews.delete(view), missed.delete(view)),
  /// The open apps on screen, as the page says (`tellShowing` in clients/app/page/client.js).
  showing({ views }) {
    onScreen = new Set(views)
    caughtUp()
  },
  // The runtime version its renderer draws, which ships with this page: renderer::RUNTIME_VERSION.
  client: () => ({ device, network: location.origin, push, web: true, os: ipad() ? "ipados" : os(), runtimeVersion: 9 }),
  /// Turns on its notifications, as its person taps to: the browser asks them first, which it does only for a tap.
  async push() {
    if (push?.state === "homeScreen") throw new Error("Add this to your Home Screen first.")
    if ((await Notification.requestPermission()) !== "granted") pushed({ state: "denied" })
    else await registerPush()
    return { message: "" }
  },
  /// A file too large to go in a call goes where the network keeps it, by the link a server gives for it.
  async upload(file, { headers: { app } }) {
    const { content, isError } = await mcp("tools/call", { name: "upload", arguments: { app } })
    if (isError) throw new Error(content[0].text)
    const to = JSON.parse(content[0].text)
    const sent = await fetch(to.url, { method: to.method, headers: to.headers, body: file })
    if (!sent.ok) throw new Error("The file couldn't be sent. Try again.")
    return { upload: to.upload }
  },
  /// A large file this browser keeps, by the address its answer gave an app (`keepFiles`), as the app's client gives it
  /// (`file` in `clients/app/src/hosts.rs`): what kind of file it is, and the file in base64. The app's frame has an
  /// origin of its own (`sandbox`), so a service worker doesn't answer its fetches, and its renderer asks here.
  async file({ address }) {
    const [, name, kind] = /^\/\.file\/([0-9a-f]+)\/(.+)$/.exec(new URL(address, location.href).pathname) ?? []
    const hit = name && (await (await caches.open(FILES)).match(`/.file/${name}`))
    if (!hit) throw new Error("this client keeps no such file")
    const blob = await hit.blob()
    const url = await new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result)
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(blob)
    })
    return { kind, body: String(url).split(",")[1] }
  },
  /// A file an app opened (`open` in core/ui): in a tab of its own, as a browser shows a link to one, from what the
  /// answer gave, its `data:` address or where this browser keeps it (`file`). It's a blob of this page's, which a tab
  /// opens, as one can't be sent to a `data:` address, and is let go of after a while.
  async open_file({ address }) {
    allowed()
    const [, name, kind] = /^\/\.file\/([0-9a-f]+)\/(.+)$/.exec(address) ?? []
    const [, type, base64] = /^data:([^,;]*)(?:;base64)?,(.*)$/s.exec(address) ?? []
    const bytes = name ? await (await (await caches.open(FILES)).match(`/.file/${name}`))?.arrayBuffer() : base64 !== undefined && Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
    if (!bytes) throw new Error("this browser keeps no such file")
    const url = URL.createObjectURL(new Blob([bytes], { type: kind ?? type }))
    open(url, "_blank", "noopener")
    setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000)
  },
  retry: () => tryAgain(true),
  /// Its session is gone, and with it what the network kept of this browser (`sign-in.device_removed`): what its push
  /// service kept goes too.
  async sign_out() {
    forget()
    await (await navigator.serviceWorker?.getRegistration())?.pushManager.getSubscription().then((subscription) => subscription?.unsubscribe())
    location.reload()
  },
  update: cannot("A browser has the latest each time it opens."),
  recovery_key: cannot(NO_KEY),
  recover: cannot(NO_KEY),
  report: async ({ record }) => report(await mapped(record)),
  opened: ({ view, ms }) => Date.now() - stopped < ms ? undefined : report({ name: "one.client.open.duration", value: ms, attributes: { "one.view": view } }),
  // What the app does as it's seen, which a browser doesn't: it hears notifications.
  visible() {},
  listen() {},
  // A browser's back and forward gestures are its own, and so is its status bar.
  navigation_gestures() {},
  status_bar() {},
}

/// Light or dark for the browser's own bars, as its `theme-color` (index.html) names the page's background in each:
/// the chosen one's, or with `null` each as the device is.
const themeColors = [.../** @type {NodeListOf<HTMLMetaElement>} */ (document.querySelectorAll('meta[name="theme-color"]'))].map((meta) => /** @type {const} */ ([meta, meta.media]))
/** @type {typeof import("./page/host.d.ts").setTheme} */
export const setTheme = (theme) => {
  for (const [meta, media] of themeColors) meta.media = theme ? (media.includes(theme) ? "all" : "not all") : media
}

/** @type {typeof import("./page/host.d.ts").invoke} */
export const invoke = (command, ...args) => {
  if (!commands[command]) return Promise.reject(new Error(`A browser has no ${command}`))
  return Promise.resolve(commands[command](...args))
}

/// Where an app's page is: the edge's, under where this browser's apps' files are, by what names its address
/// (`<app>[.<subject, last part first>]`), as the app has its own address for each. It's at the version a server
/// last listed, which the edge keeps (`core/edge/mcp/mcp.ts`), or before its subject is listed, the latest.
/** @type {typeof import("./page/host.d.ts").address} */
export const address = (view) => {
  const [app, ...page] = view.entrypoint.split("/")
  const version = versions.get(view.subject)?.get(app)
  if (version) preload(view, app, version)
  const at = `${apps}/${view.host}/${version ? `${app}@${version}` : app}/${page.join("/")}`
  // It's drawn by the renderer, in its frame (`renderer/`), which loads the page's own and says what it needs.
  const runtime = runtimes.get(`${view.subject ?? ""}|${view.entrypoint}`) ?? 0
  return `${location.origin}/renderer/?runtime=${runtime}#${at}`
}

/// Where a file of an app's page is, by its resource's `ui://<app>/<version>/<path>`, beside the page's own: an app's icon.
/** @type {typeof import("./page/host.d.ts").fileAt} */
export const fileAt = ({ host }, uri) => {
  const [app, version, ...path] = uri.slice("ui://".length).split("/")
  return `${apps}/${host}/${app}@${version}/${path.join("/")}`
}

/// The files of apps' versions this tab has asked for ahead of their pages, by address, each once.
/** @type {Set<string>} */
const preloaded = new Set()
/// Asks the edge for every file of `app`'s `version` as its page opens, as a page preloads what it loads next: what the
/// edge hasn't kept it reads from a server now, beside the frame starting, where it read each the first time an app
/// opened, as the file before it had loaded and named it, one server's answer after another. The frame, whose origin
/// is its own, loads each itself, so what comes back here is dropped, and one that fails is the frame's to say.
/** @param {{ subject?: string, host: string }} view @param {string} app @param {string} version */
function preload({ subject, host }, app, version) {
  const prefix = `ui://${app}/${version}/`
  for (const { uri } of kept.lists[subject ?? ""]?.resources ?? []) {
    const at = `${apps}/${host}/${app}@${version}/${uri.slice(prefix.length)}`
    if (!uri.startsWith(prefix) || preloaded.has(at)) continue
    preloaded.add(at)
    fetch(at).then((response) => response.body?.cancel(), () => {})
  }
}

/// What an app's frame may do. Its address is this page's, so it's given an origin of its own, which reaches
/// nothing here: not this page, not another app, and not what this browser is signed in with.
export const sandbox = "allow-scripts allow-forms"

/// The window's address says where it is, as a web app's does, so going back and forward moves through it, loading it
/// again opens the same place, and a copied address opens it for whoever may see it: at the path its screen's tool
/// says, among the tools kept (path.js's `pathOf`).
/** @type {typeof import("./page/host.d.ts").pathOf} */
export const pathOf = (link) => path.pathOf(link, kept.tools[""] ?? [])

/// An app's page updated under it asks its person to reload it while it's on screen ("Updated · Reload"), as a web
/// app in a browser offers its update.
export const asksToReload = true

/// What a browser lets a page open: a tab or a window only just after its person's tap or key (transient activation, which
/// HTML's popup blocker goes by, about 5 s in Chrome), and one opened later is dropped with nothing said, and nothing
/// returned that says so (`noopener` has `open` return `null` always). So it asks first, and where it wasn't, says so as
/// `google.rpc.Status` has a precondition fail (`POPUP_BLOCKED`), which the page's `open` offers its person to tap again.
function allowed() {
  if (navigator.userActivation?.isActive !== false) return
  const message = "Your browser blocked the new tab, which a tap opens."
  const data = { code: 9, message, details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "POPUP_BLOCKED", domain: "core" }] }
  throw Object.assign(new Error(message), { code: -32000, data })
}

/// A web address an app opens, in a tab of its own.
/** @type {typeof import("./page/host.d.ts").openLink} */
export const openLink = (url) => (allowed(), void open(url, "_blank", "noopener"))

/// A haptic, as a short vibration where the browser has one and lets this page vibrate (Chrome on Android, after a
/// tap), and nothing elsewhere: iOS's Safari and a computer's browsers have none.
/** @type {Record<import("./page/host.d.ts").Haptic, number | number[]>} */
const VIBRATIONS = { light: 10, soft: 8, medium: 15, rigid: 15, heavy: 25, selection: 5, success: [10, 60, 10], warning: [20, 80, 20], error: [20, 40, 20, 40, 20] }
/** @type {typeof import("./page/host.d.ts").haptic} */
export const haptic = (kind) => void navigator.vibrate?.(VIBRATIONS[kind])
