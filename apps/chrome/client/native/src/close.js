(async () => {
  const info = await (await fetch(process.argv[1] + "/json/version")).json()
  const ws = new WebSocket(info.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/, process.argv[1].replace(/^http/, "ws")))
  ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Browser.close" }))
  ws.onclose = () => process.exit(0)
  setTimeout(() => process.exit(0), 5000)
})().catch(() => process.exit(1))
