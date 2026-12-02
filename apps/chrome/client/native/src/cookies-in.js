(async () => {
  const cookies = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8")).map((c) => ({
    name: c.name, value: c.value, path: c.path, secure: c.secure, httpOnly: c.httpOnly, priority: c.priority,
    ...(c.domain.startsWith(".") ? { domain: c.domain } : { url: `${c.secure || c.sourceScheme === "Secure" ? "https" : "http"}://${c.domain}${c.path}` }),
    ...(c.sameSite && { sameSite: c.sameSite }),
    ...(!c.session && { expires: c.expires }),
    ...(c.sourceScheme && { sourceScheme: c.sourceScheme }),
    ...(c.sourcePort !== undefined && { sourcePort: c.sourcePort }),
    ...(c.partitionKey && { partitionKey: c.partitionKey }),
  }))
  const info = await (await fetch(process.argv[1] + "/json/version")).json()
  const ws = new WebSocket(info.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/, process.argv[1].replace(/^http/, "ws")))
  ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Storage.setCookies", params: { cookies } }))
  ws.onmessage = ({ data }) => {
    const said = JSON.parse(data)
    if (said.id !== 1) return
    if (said.error) (console.error(said.error.message), process.exit(1))
    process.exit(0)
  }
})().catch((e) => (console.error(String(e)), process.exit(1)))
