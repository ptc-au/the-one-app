(async () => {
  const info = await (await fetch(process.argv[1] + "/json/version")).json()
  const ws = new WebSocket(info.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/, process.argv[1].replace(/^http/, "ws")))
  ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Storage.getCookies" }))
  ws.onmessage = ({ data }) => {
    const said = JSON.parse(data)
    if (said.id !== 1) return
    if (said.error) (console.error(said.error.message), process.exit(1))
    require("fs").writeFileSync(process.argv[2], JSON.stringify(said.result.cookies))
    process.exit(0)
  }
})().catch((e) => (console.error(String(e)), process.exit(1)))
