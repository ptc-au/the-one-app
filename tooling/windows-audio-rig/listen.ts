// The listener: a second user's call in a Virtual Office room, which says whether a tone arrives and which, so every case
// of the rig is checked end to end. It joins the room's voice as Virtual Office's page does (`apps/virtual-office/client/
// voice.tsx`: TURN servers, an offer with one Opus track, the SFU's answer and its offers for the voices already there, a
// sync to hear later ones), in headless Chromium, and reads what comes in with Web Audio.
//
//     bun listen.ts <network folder> <user> <room id> <seconds> [tone Hz]
//
// A room with someone in it is knocked on: set HOST to a user of the network who's in it, to let the listener in.
// With a tone, it also sends that pitch as its microphone, which is how the listener itself is checked.
//
// Prints `JOINED` once it's in the call, and when `seconds` after that are up one JSON line: the tones heard, `{freq,
// from, to}` as seconds since 1970, each a stretch of one pitch above the noise floor, and none if it heard none. Chromium comes from `playwright-core`'s cache (`bunx playwright-core
// install chromium`).
import { chromium } from "playwright-core"

const [folder, user, roomArg, secondsArg, toneArg] = process.argv.slice(2)
if (!secondsArg) throw new Error("bun listen.ts <network folder> <user> <room id> <seconds> [tone Hz]")
const room = Number(roomArg)
const one = process.env.ONE ?? "one"
const home = `${folder}/client`
const address = (await Bun.file(`${home}/network`).json()).address

const signedIn = Bun.spawnSync([one, "sign-in", "browser"], { env: { ...process.env, ONE_HOME: home, ONE_AS: user } })
if (signedIn.exitCode !== 0) throw new Error(`${user} couldn't sign a browser in: ${signedIn.stderr}${signedIn.stdout}`)
const state = JSON.parse(signedIn.stdout.toString())
const cookie = state.cookies.map((c: { name: string; value: string }) => `${c.name}=${c.value}`).join("; ")

/// A tool as the web client calls it, for this user.
async function tool(name: string, args: object = {}) {
  const response = await fetch(`${address}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args, _meta: { "io.modelcontextprotocol/clientInfo": { name: "one-web" } } },
    }),
  })
  const { result, error } = await response.json()
  const failed = error?.message ?? (result.isError ? result.content[0].text : undefined)
  if (failed !== undefined) throw new Error(`${name}: ${failed}`)
  const text = result.content?.[0]?.text
  return result.structuredContent ?? (text?.startsWith("{") ? JSON.parse(text) : text)
}

const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] })
const page = await browser.newPage()
await page.goto("about:blank")
// A silent microphone, and an analyser on whatever comes in: the loudest pitch each 100 ms and its level.
await page.evaluate(() => {
  const w = window as any
  w.heard = []
  w.log = []
  w.pc = null
  w.start = async (iceServers: unknown, tone?: number) => {
    const context = new AudioContext({ sampleRate: 48000 })
    const silence = context.createMediaStreamDestination()
    if (tone) {
      const oscillator = context.createOscillator()
      oscillator.frequency.value = tone
      oscillator.connect(silence)
      oscillator.start()
    }
    const pc = new RTCPeerConnection({ iceServers: iceServers as RTCIceServer[], iceTransportPolicy: "relay" })
    pc.addTrack(silence.stream.getAudioTracks()[0], silence.stream)
    pc.ontrack = (event) => {
      w.log.push(`track ${event.transceiver.mid}`)
      const stream = new MediaStream([event.track])
      const audio = new Audio()
      audio.srcObject = stream
      void audio.play()
      const analyser = context.createAnalyser()
      analyser.fftSize = 4096
      context.createMediaStreamSource(stream).connect(analyser)
      const bins = new Float32Array(analyser.frequencyBinCount)
      const samples = new Float32Array(analyser.fftSize)
      const begun = performance.now()
      setInterval(() => {
        analyser.getFloatFrequencyData(bins)
        analyser.getFloatTimeDomainData(samples)
        let peak = 0
        for (let i = 1; i < bins.length; i++) if (bins[i] > bins[peak]) peak = i
        const rms = Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length)
        w.heard.push({ at: Date.now(), mid: event.transceiver.mid, freq: (peak * context.sampleRate) / analyser.fftSize, rms })
      }, 100)
    }
    w.pc = pc
    pc.oniceconnectionstatechange = () => w.log.push(`ice ${pc.iceConnectionState}`)
    await pc.setLocalDescription(await pc.createOffer())
    if (pc.iceGatheringState !== "complete") {
      await new Promise<void>((done) => pc.addEventListener("icegatheringstatechange", () => pc.iceGatheringState === "complete" && done()))
    }
    return pc.localDescription!.sdp
  }
  w.answer = async (sdp: string) => void (await w.pc.setRemoteDescription({ type: "answer", sdp }))
  w.reply = async (sdp: string) => {
    await w.pc.setRemoteDescription({ type: "offer", sdp })
    await w.pc.setLocalDescription(await w.pc.createAnswer())
    return w.pc.localDescription.sdp
  }
  w.connected = () => w.pc.iceConnectionState
})

const known = new Set<string>()
let session = ""
async function offered(offer: string | null, peers: { session_id: string }[]) {
  if (process.env.DEBUG) console.error("offered", user, !!offer, peers.map((p) => p.session_id.slice(0, 6)))
  if (!offer) return
  const heard = peers.map((p) => p.session_id)
  heard.forEach((id) => known.add(id))
  const sdp = await page.evaluate((o) => (window as any).reply(o), offer)
  // As the page does, a renegotiation that fails is tried again by the next sync.
  await tool("virtual-office_voice_renegotiate", { session_id: session, sdp, heard }).catch(() => {})
}

// Present, as the page is (it sends a heartbeat every 20 s): someone who looks away has a knock taken back (Virtual Office 45).
await tool("virtual-office_heartbeat")
const heartbeat = setInterval(() => void tool("virtual-office_heartbeat").catch(() => {}), 10_000)

// A room with someone in it is knocked on; HOST (a user of the network, such as the one on Windows) lets this listener in.
try {
  await tool("virtual-office_enter", { room_id: room })
} catch (error) {
  if (!String(error).includes("Knock") || !process.env.HOST) throw error
  // Already in there (an earlier run's, which the room keeps), the listener needs no knock.
  const knocked = await tool("virtual-office_knock", { room_id: room }).catch((why) => (String(why).includes("already") ? undefined : Promise.reject(why)))
  if (knocked) {
    const answered = Bun.spawnSync([one, "virtual-office", "answer_knock", "--id", String(knocked.knock.id), "--action", "accept"], {
      env: { ...process.env, ONE_HOME: home, ONE_AS: process.env.HOST },
    })
    // Letting someone in puts them in the room.
    if (answered.exitCode !== 0) throw new Error(`${process.env.HOST} couldn't answer the knock: ${answered.stderr}`)
  }
}
const { iceServers } = await tool("virtual-office_voice_ice")
const sdp: string = await page.evaluate(([s, t]) => (window as any).start(s, t), [iceServers, toneArg ? Number(toneArg) : undefined])
const joined = await tool("virtual-office_voice_join", { room_id: room, sdp })
session = joined.sessionId
if (process.env.DEBUG) console.error("joined", user, session.slice(0, 6), "standby", joined.standby, "peers", joined.peers.map((p: any) => p.user))
await page.evaluate((a) => (window as any).answer(a), joined.answer)
await page.waitForFunction(() => ["connected", "completed"].includes((window as any).connected()), null, { timeout: 30_000 })
await offered(joined.offer, joined.peers)
console.log("JOINED")

const end = Date.now() + Number(secondsArg) * 1000
while (Date.now() < end) {
  await Bun.sleep(1500)
  // Quiet, as the page's sync is: a voice that's published but not sending yet is asked for again.
  const synced = await tool("virtual-office_voice_sync", { room_id: room, session_id: session, known_sessions: [...known] }).catch(() => undefined)
  if (synced) await offered(synced.offer, synced.peers)
}

const heard: { at: number; freq: number; rms: number; mid: string | null }[] = await page.evaluate(() => (window as any).heard)
// Tones: runs of samples above the floor whose pitch stays within 3% of each other.
const loud = heard.filter((h) => h.rms > 0.005).map((h) => ({ ...h, at: h.at / 1000 }))
const tones: { freq: number; from: number; to: number }[] = []
for (const h of loud) {
  const last = tones.at(-1)
  if (last && Math.abs(h.freq - last.freq) / last.freq < 0.03 && h.at - last.to < 0.5) {
    last.to = h.at
  } else tones.push({ freq: Math.round(h.freq), from: +h.at.toFixed(2), to: +h.at.toFixed(2) })
}
if (process.env.DEBUG) console.error(await page.evaluate(() => (window as any).log))
console.log(JSON.stringify({ heard: tones.length ? "tone" : "silent", tones: tones.filter((t) => t.to - t.from >= 0.3), samples: heard.length }))
await tool("virtual-office_voice_leave", { session_id: session }).catch(() => {})
await browser.close()
clearInterval(heartbeat)
