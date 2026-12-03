// A browser's container, as Chrome's service (`Chrome.Browser`) runs one for each browser: this starts its Chrome
// and Playwright's MCP server, and answers the service on `PORT`.
//
// Chrome runs in a network of its own with nothing in it but its loopback (`chrome.sh`): the web it reaches is the
// gate's, here, which lets it reach the public internet and nothing else (not this machine, the networks it's on, or
// the network's own address, `REFUSE`), as `gate` says. Its DevTools port is reached from here by a unix socket.
//
// What the service asks of it:
// - `GET /`: `{running, profile}`: whether Chrome and the MCP server are, and whether there's a profile here.
// - `POST /start`, `{headed}`: starts them, with the profile in `/data/user-data.tar.gz` if there's one there; a headed
//   browser draws Chrome's own window on Xvfb's screen `:0`.
// - `/mcp`: the MCP server's own.
// - `POST /quit`: writes down its cookies, quits Chrome as a person would, if it's running, and packs its profile into
//   `/data/user-data.tar.gz`: `{size, closed}`.
// - `POST /run`, `{script, arguments, env, timeout}`: runs a script in Node: `{exit, stdout, stderr}`.
// - `/files/<path>`: a file of the session's folder, `/data`, to `GET`, `PUT` or `DELETE`.
//
// A browser nobody has asked anything of for `QUIET`, and nobody's watching live, is frozen (`SIGSTOP`): its pages and
// memory stay and it uses no CPU, and the next request thaws it.
const http = require("http")
const net = require("net")
const fs = require("fs")
const path = require("path")
const crypto = require("crypto")
const dns = require("dns/promises")
const { spawn, execFileSync } = require("child_process")
const ipaddr = require("ipaddr.js")

const PORT = Number(process.env.PORT || 8080)
const DATA = "/data"
const PROFILE = `${DATA}/profile`
const HOME = `${DATA}/home`
const RUN = "/run/browser"
const CDP = "http://127.0.0.1:9222"
const MCP = 8931
const SCREEN = { width: 1280, height: 800 }
const QUIET = 90_000
// How long a request to the MCP server may take: Playwright's own wait for Chrome is as long (`--cdp-timeout`).
const REQUEST = 120_000
// Chrome's profile is `Local State` and `Default` without its caches, and its cookies as DevTools gives them
// (`cookies.json`): Chrome's own Cookies file is encrypted with a key of the machine it was written on.
const PACK = ["Cookies", "Cookies-journal", "Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache", "Service Worker/CacheStorage"].map((p) => `--exclude=./Default/${p}`)
// What keeps Chrome from work nobody asked it for, and from making more processes for pages than it needs.
const QUIET_FLAGS = ["--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-default-apps", "--disable-breakpad", "--disable-features=Translate,OptimizationHints,MediaRouter", "--renderer-process-limit=4"]

let browser = null // { chrome, mcp, xvfb, cdp: forwarder, frozen }
let opening = null // the start under way, which a second asks for too
let last = Date.now()

for (const folder of [PROFILE, HOME, `${DATA}/output`, RUN]) fs.mkdirSync(folder, { recursive: true })

// --- the gate

const refused = (process.env.REFUSE || "").toLowerCase()

/** Whether a request may reach `host`: never the network's own address; else why not, or null. */
function own(host) {
  host = host.replace(/\.$/, "").toLowerCase()
  return refused && (host === refused || host.endsWith("." + refused)) ? `${host} is this network's own address` : null
}

/** The addresses of `host`, each checked to be on the public internet: `{addresses}` or `{why}`. */
async function reach(host) {
  const why = own(host)
  if (why) return { why }
  const bare = host.replace(/^\[|\]$/g, "")
  const addresses = ipaddr.isValid(bare) ? [bare] : (await dns.lookup(host, { all: true, verbatim: true }).catch(() => [])).map((a) => a.address)
  if (!addresses.length) return { why: `${host} has no address` }
  // An IPv4 address held in IPv6 (::ffff:a.b.c.d) is judged as itself; any other range but the internet's is refused.
  const private_ = addresses.find((a) => ipaddr.process(a).range() !== "unicast")
  return private_ ? { why: `${host} is ${private_}, which isn't on the public internet` } : { addresses }
}

/** Connects to the first of `addresses` that answers on `port`, the addresses checked, never the name again. */
function connect(addresses, port) {
  return new Promise((resolve, reject) => {
    const next = (i) => {
      if (i >= addresses.length) return reject(new Error("unreachable"))
      const socket = net.connect({ host: addresses[i], port, timeout: 10_000 })
      socket.once("connect", () => (socket.setTimeout(0), resolve(socket)))
      socket.once("error", () => next(i + 1))
      socket.once("timeout", () => (socket.destroy(), next(i + 1)))
    }
    next(0)
  })
}

const refuse = (socket, status, why = "") => socket.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${why}\n`)

const gate = http.createServer(async (request, response) => {
  // A request that isn't a tunnel comes in absolute form, and goes on in the form its host reads, closed after.
  let url
  try {
    url = new URL(request.url)
  } catch {
    return response.writeHead(400).end()
  }
  if (url.protocol !== "http:") return response.writeHead(400).end()
  const port = Number(url.port || 80)
  const reached = await reach(url.hostname)
  if (reached.why) return response.writeHead(403, { "content-type": "text/plain" }).end(reached.why + "\n")
  const headers = { ...request.headers, connection: "close" }
  delete headers["proxy-connection"]
  delete headers["keep-alive"]
  let upstream
  try {
    upstream = await connect(reached.addresses, port)
  } catch {
    return response.writeHead(502).end()
  }
  const out = http.request({ createConnection: () => upstream, method: request.method, path: url.pathname + url.search, headers, setHost: false }, (answer) => {
    response.writeHead(answer.statusCode, answer.rawHeaders)
    answer.pipe(response)
  })
  out.on("error", () => response.destroy())
  request.pipe(out)
})

gate.on("connect", async (request, client, head) => {
  const target = new URL(`http://${request.url}`)
  const reached = await reach(target.hostname)
  if (reached.why) return refuse(client, "403 Forbidden", reached.why)
  try {
    const upstream = await connect(reached.addresses, Number(target.port || 443))
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
    if (head.length) upstream.write(head)
    upstream.pipe(client).on("error", () => client.destroy())
    client.pipe(upstream).on("error", () => upstream.destroy())
    upstream.on("error", () => client.destroy())
    client.on("error", () => upstream.destroy())
  } catch {
    refuse(client, "502 Bad Gateway")
  }
})
gate.on("clientError", (_e, socket) => socket.destroy())

fs.rmSync(`${RUN}/gate.sock`, { force: true })
gate.listen(`${RUN}/gate.sock`)

// --- Chrome

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Waits for `check` to give something, every 100 ms for up to `ms`, else throws `why`. */
async function until(check, ms, why) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) {
    const got = await check().catch(() => null)
    if (got) return got
  }
  throw new Error(typeof why === "function" ? why() : why)
}

/** Starts a program in a process group of its own, so it's stopped, frozen and thawed with everything it starts. */
function start(command, args, env = {}) {
  const child = spawn(command, args, { detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME, LANG: "C.UTF-8", ...env } })
  child.said = ""
  const keep = (data) => (child.said = (child.said + data).slice(-2000))
  child.stdout.on("data", keep)
  child.stderr.on("data", keep)
  child.ended = new Promise((resolve) => child.on("exit", (code, signal) => resolve(code ?? signal)))
  return child
}

const group = (child, signal) => {
  try {
    process.kill(-child.pid, signal)
  } catch {}
}

const alive = (child) => child && child.exitCode === null && child.signalCode === null
const running = () => !!browser && alive(browser.chrome) && alive(browser.mcp)

/** Whether Chrome's own sandbox can nest in its namespaces here: where it can't, the container is its only wall. */
function nests() {
  try {
    execFileSync("unshare", ["-Urn", "unshare", "--user", "--map-user=1000", "--map-group=1000", "--", "unshare", "--user", "--pid", "--fork", "true"], { stdio: "ignore", timeout: 15_000 })
    return true
  } catch {
    return false
  }
}

/** Starts Chrome and the MCP server, once, however many ask at once. */
const open = (options) => (opening ??= begin(options).finally(() => (opening = null)))

async function begin({ headed }) {
  if (running()) return { version: browser.version }
  if (browser) stop()
  const tarball = `${DATA}/user-data.tar.gz`
  if (fs.existsSync(tarball)) {
    execFileSync("tar", ["-xzf", tarball, "-C", PROFILE])
    fs.rmSync(tarball)
  }
  // The profile and home are Chrome's user's, who is the container's root in the namespaces it runs in.
  const version = execFileSync("google-chrome", ["--version"]).toString().trim()
  const major = version.match(/(\d+)\.\d+\.\d+\.\d+/)[1]
  const b = { version, frozen: false }
  browser = b
  let display = {}
  if (headed) {
    // Xvfb says its display once it's ready (`-displayfd`), so Chrome never starts before it.
    b.xvfb = spawn("Xvfb", [":0", "-screen", "0", `${SCREEN.width}x${SCREEN.height}x24`, "-nolisten", "tcp", "-displayfd", "3"], { detached: true, stdio: ["ignore", "ignore", "ignore", "pipe"] })
    await until(() => new Promise((resolve) => b.xvfb.stdio[3].once("data", () => resolve(true))), 10_000, "Xvfb didn't start")
    display = { DISPLAY: ":0" }
  }
  const flags = [
    // A headed Chrome's bar warning of the flags it's run with is one its person can't act on: `--test-type` skips it.
    ...(headed ? ["--window-position=0,0", "--test-type"] : ["--headless=new"]),
    `--user-data-dir=${PROFILE}`,
    "--remote-debugging-port=9222",
    "--proxy-server=http://127.0.0.1:3128",
    "--proxy-bypass-list=<-loopback>",
    "--no-first-run",
    "--no-default-browser-check",
    `--window-size=${SCREEN.width},${SCREEN.height}`,
    // What a headless Chrome says of itself that a person's doesn't; a headed one says what a person's does already.
    ...(headed ? [] : [`--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`, "--disable-blink-features=AutomationControlled"]),
    ...QUIET_FLAGS,
    ...(nests() ? [] : ["--no-sandbox"]),
    "about:blank",
  ]
  b.chrome = start("unshare", ["-Urn", "sh", "/browser/chrome.sh", "google-chrome", ...flags], display)
  // DevTools is reached here at `CDP`, as Playwright's MCP server and the service's scripts reach it.
  fs.rmSync(`${RUN}/cdp.sock`, { force: true })
  b.cdp = start("socat", ["TCP-LISTEN:9222,bind=127.0.0.1,fork,reuseaddr", `UNIX-CONNECT:${RUN}/cdp.sock`])
  await until(async () => alive(b.chrome) ? (await fetch(`${CDP}/json/version`)).ok : Promise.reject(), 30_000, () => `Chrome didn't start: ${b.chrome.said}`)
  if (fs.existsSync(`${PROFILE}/cookies.json`)) await devtools("Storage.setCookies", { cookies: cookiesIn(JSON.parse(fs.readFileSync(`${PROFILE}/cookies.json`, "utf8"))) })
  b.mcp = start("node", ["/browser/node_modules/@playwright/mcp/cli.js", "--port", String(MCP), "--host", "127.0.0.1", "--cdp-endpoint", CDP, "--cdp-timeout", String(REQUEST), "--shared-browser-context", "--output-dir", `${DATA}/output`])
  await until(() => new Promise((resolve) => net.connect(MCP, "127.0.0.1").once("connect", function () { this.destroy(); resolve(true) }).once("error", () => resolve(false))), 20_000, () => `Playwright's MCP server didn't start: ${b.mcp.said}`)
  return { version }
}

/** Sends one DevTools command to the browser itself, and gives its result. */
async function devtools(method, params = {}) {
  const info = await (await fetch(`${CDP}/json/version`)).json()
  const ws = new WebSocket(info.webSocketDebuggerUrl)
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => (ws.close(), reject(new Error(`${method} wasn't answered`))), 15_000)
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }))
    ws.onerror = () => (clearTimeout(timer), reject(new Error(`DevTools couldn't be reached for ${method}`)))
    ws.onmessage = ({ data }) => {
      const said = JSON.parse(data)
      if (said.id !== 1) return
      clearTimeout(timer)
      ws.close()
      said.error ? reject(new Error(said.error.message)) : resolve(said.result)
    }
  })
}

// Cookies as `Storage.setCookies` takes them back: one of a host alone by its URL, which keeps it that host's (a
// `__Host-` cookie can't have a domain at all), and one of a domain by its domain.
const cookiesIn = (cookies) =>
  cookies.map((c) => ({
    name: c.name, value: c.value, path: c.path, secure: c.secure, httpOnly: c.httpOnly, priority: c.priority,
    ...(c.domain.startsWith(".") ? { domain: c.domain } : { url: `${c.secure || c.sourceScheme === "Secure" ? "https" : "http"}://${c.domain}${c.path}` }),
    ...(c.sameSite && { sameSite: c.sameSite }),
    ...(!c.session && { expires: c.expires }),
    ...(c.sourceScheme && { sourceScheme: c.sourceScheme }),
    ...(c.sourcePort !== undefined && { sourcePort: c.sourcePort }),
    ...(c.partitionKey && { partitionKey: c.partitionKey }),
  }))

/** Stops what runs of the browser at once. */
function stop() {
  if (!browser) return
  thaw()
  for (const child of [browser.mcp, browser.cdp, browser.chrome, browser.xvfb]) if (child) group(child, "SIGKILL")
  browser = null
}

/**
 * Quits Chrome as a person would, so it writes everything down, with every cookie, session cookies too, in the
 * profile's `cookies.json`, so a sign-in that's only a session cookie (Okta's, NetSuite's) stays; then packs the
 * profile.
 */
async function quit() {
  let closed = true
  if (running()) {
    thaw()
    const b = browser
    const { cookies } = await devtools("Storage.getCookies")
    fs.writeFileSync(`${PROFILE}/cookies.json`, JSON.stringify(cookies))
    await devtools("Browser.close").catch(() => null)
    closed = await Promise.race([b.chrome.ended.then(() => true), wait(10_000).then(() => false)])
  }
  stop()
  if (!fs.existsSync(`${PROFILE}/Local State`)) throw new Error("The browser has no profile to pack")
  const preferences = `${PROFILE}/Default/Preferences`
  if (fs.existsSync(preferences)) fs.writeFileSync(preferences, fs.readFileSync(preferences, "utf8").replace('"exit_type":"Crashed"', '"exit_type":"Normal"'))
  const tarball = `${DATA}/user-data.tar.gz`
  // GNU tar is told to keep patterns whole and not to mind a file that changed as it was read (status 1).
  try {
    execFileSync("tar", ["-czf", tarball, "-C", PROFILE, "--anchored", "--warning=no-file-changed", ...PACK, ...["./Local State", "./Default", "./cookies.json"].filter((p) => fs.existsSync(`${PROFILE}/${p}`))], { stdio: ["ignore", "ignore", "pipe"] })
  } catch (e) {
    if (e.status !== 1) throw new Error(`Couldn't pack the profile: ${e.stderr}`)
  }
  return { size: fs.statSync(tarball).size, closed }
}

function freeze() {
  if (!running() || browser.frozen) return
  for (const child of [browser.chrome, browser.mcp]) group(child, "SIGSTOP")
  browser.frozen = true
}

function thaw() {
  if (!browser?.frozen) return
  for (const child of [browser.chrome, browser.mcp]) group(child, "SIGCONT")
  browser.frozen = false
}

// Whether someone is watching it live: WebRTC's sender touches this file while it streams.
function watched() {
  try {
    return Date.now() - fs.statSync(`${DATA}/watching`).mtimeMs < 15_000
  } catch {
    return false
  }
}

setInterval(() => Date.now() - last > QUIET && !watched() && freeze(), QUIET / 4)

// --- what the service asks

/** Runs a script in Node, from a file named for it: its arguments are `process.argv.slice(1)`, as `node -e` has them. */
function run({ script, arguments: args = [], env = {}, timeout = 60 }) {
  const source = "process.argv.splice(1, 1);\n" + script
  const file = `/tmp/script-${crypto.createHash("sha256").update(source).digest("hex")}.js`
  if (!fs.existsSync(file)) fs.writeFileSync(file, source)
  return new Promise((resolve) => {
    const child = spawn("node", [file, ...args], { env: { ...process.env, HOME, ...env }, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (d) => (stdout += d))
    child.stderr.on("data", (d) => (stderr += d))
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout * 1000)
    child.on("close", (code) => (clearTimeout(timer), resolve({ exit: code ?? 137, stdout, stderr: stderr.slice(-4000) })))
  })
}

/** A path of the session's folder, never outside it. */
function file(name) {
  const full = path.resolve(DATA, decodeURIComponent(name))
  if (!full.startsWith(DATA + "/")) throw Object.assign(new Error(`${name} isn't in the browser's folder`), { status: 400 })
  return full
}

const body = (request) => new Promise((resolve, reject) => {
  let data = ""
  request.on("data", (d) => (data += d)).on("end", () => resolve(data ? JSON.parse(data) : {})).on("error", reject)
})

const json = (response, status, value) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value))

const server = http.createServer(async (request, response) => {
  last = Date.now()
  thaw()
  const { pathname } = new URL(request.url, "http://browser")
  try {
    if (pathname === "/" && request.method === "GET") return json(response, 200, { running: running(), profile: fs.existsSync(`${PROFILE}/Local State`) })
    if (pathname === "/start" && request.method === "POST") return json(response, 200, await open(await body(request)))
    if (pathname === "/quit" && request.method === "POST") return json(response, 200, await quit())
    if (pathname === "/run" && request.method === "POST") return json(response, 200, await run(await body(request)))
    if (pathname.startsWith("/mcp")) {
      if (!running()) return json(response, 503, { error: "The browser isn't running" })
      // The MCP server answers only a request for its own host, against DNS rebinding.
      const headers = { ...request.headers, host: `127.0.0.1:${MCP}` }
      const out = http.request({ host: "127.0.0.1", port: MCP, method: request.method, path: request.url, headers, timeout: REQUEST }, (answer) => {
        response.writeHead(answer.statusCode, answer.rawHeaders)
        answer.pipe(response)
      })
      out.on("error", (e) => response.headersSent ? response.destroy() : json(response, 502, { error: e.message }))
      return request.pipe(out)
    }
    if (pathname.startsWith("/files/")) {
      const at = file(pathname.slice("/files/".length))
      if (request.method === "GET") {
        if (!fs.existsSync(at)) return json(response, 404, { error: "There's no such file" })
        response.writeHead(200, { "content-type": "application/octet-stream", "content-length": fs.statSync(at).size })
        return fs.createReadStream(at).pipe(response)
      }
      if (request.method === "PUT") {
        fs.mkdirSync(path.dirname(at), { recursive: true })
        request.pipe(fs.createWriteStream(at)).on("finish", () => json(response, 200, { size: fs.statSync(at).size }))
        return
      }
      if (request.method === "DELETE") return (fs.rmSync(at, { force: true }), json(response, 200, {}))
    }
    json(response, 404, { error: `Nothing at ${request.method} ${pathname}` })
  } catch (e) {
    json(response, e.status || 500, { error: e.message })
  }
})

server.listen(PORT)
process.on("SIGTERM", () => (stop(), process.exit(0)))
