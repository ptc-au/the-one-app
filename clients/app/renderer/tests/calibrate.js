// Measures what a frame's work costs a real device, to calibrate the device tiers animation.js judges by (devices.json):
// `bun calibrate.js --ssh <host> --headless <its build of the headless renderer> [--window <its build of the window example>]
// [--name <device>] [--out <dir>]` in clients/app/renderer/tests, after `bun build.js` in core/ui, with a headless renderer built for that host (`cargo xwin
// build --release -p renderer --example headless --features fake --target x86_64-pc-windows-msvc` for a Windows one,
// which draws on its own GPU over ssh with Direct3D 12, and `--example window` for `--window`).
//
// It draws every scene of the gallery there, the first frames of each as it opens and every frame of each of its
// motions at 60 Hz, and every motion of the gallery's that keeps a tier (`keeps`) as animation.js plays them, each waited for
// on its GPU, as the headless renderer times its passes there (`gpu_ms`), at two device pixels a point, as a phone's or a
// laptop's at 4K is. Each frame's work (`work`: the pixels of each kind of thing drawn, the pixels copied, the bytes
// uploaded, and its draw calls and render passes) is the same on any device; how long its GPU took, and its thread
// drawing it for the GPU (`draw_ms`: making and submitting its command lists, which a driver may take longer for than
// the GPU takes for them), is that device's. It fits the cost of each (non-negative least squares) on half the scenes
// and says how far off that fit is on the other half, the calibration error, then fits on them all, and keeps the
// device's costs in devices.json's `measured`, with its CPU's time for the same frames (`paint_ms`, a frame's styling,
// layout and scene).
//
// Then it checks the model against the device, motion by motion, for each that keeps a tier: what its frames take there
// (their GPU's, their drawing's and how many it drops at 60 Hz) and what the model says they take, and with `--window`,
// what they take played in a real window there (`animation.js --present`), with frames in flight as an app's are, which the
// headless renderer never has. It fails where the two are further apart than MARGIN_MS at their 90th percentile, which a motion's
// few first frames of a kind (its pipelines compiled as it first draws with them, a driver's command lists first grown
// to as many passes) don't reach. It prices every kind of work, so it draws glass blurred whatever the device
// (`ONE_GLASS=blurred`): a weak GPU tints it by itself, and fitted on that, a backdrop and its blur cost nothing on
// every tier scaled from it (the Surface's fit of 22 Nov).
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { FACES, mac, moves, pageFolder, scenesOf, selector } from "./animation.js"
import { modelled, SHADED } from "./animation/tiers.js"

const here = (path) => fileURLToPath(new URL(path, import.meta.url))
const args = process.argv.slice(2)
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const host = option("--ssh")
const headless = option("--headless") && resolve(option("--headless"))
const windowed = option("--window") && resolve(option("--window"))
const name = option("--name") ?? host
// Its own worktree's, never a folder every agent on the machine shares, where one ran with another's UI build.
const out = resolve(option("--out") ?? join(here("../../../../"), "target", "calibrate"))
if (!host || !headless) throw new Error("Say where: --ssh <host> --headless <the headless renderer built for it>")

/// The work a frame did, as the GPU's fit takes it: millions of pixels of each kind (`SHADED`, those blurred behind
/// backdrops among them), its draw calls, megabytes uploaded and blurs taken; and as its drawing's fit takes it: its
/// render passes and draw calls.
export const FEATURES = [...SHADED, "draws", "uploaded", "blurs"]
export const features = (frame) => [...SHADED.map((kind) => (frame.work[kind] ?? 0) / 1e6), frame.draws, frame.work.uploaded / 1e6, frame.work.blurs ?? 0]
const DRAWING = ["passes", "draws"]
const drawing = (frame) => [frame.passes ?? 0, frame.draws]

/// How far the model and the device may be apart, at a motion's frames' 90th percentile: a quarter of a 60 Hz refresh.
const MARGIN_MS = 1000 / 60 / 4

/// Non-negative least squares, by coordinate descent: the costs `c` ≥ 0 and the constant `k` ≥ 0 for which each
/// `x · c + k` comes nearest each `y`, each cost named as `names` says.
export function fit(xs, ys, names = FEATURES) {
  const n = xs[0].length + 1
  const rows = xs.map((x) => [...x, 1])
  const c = new Array(n).fill(0)
  for (let round = 0; round < 2000; round++) {
    for (let j = 0; j < n; j++) {
      const [num, den] = rows.reduce(([num, den], row, i) => {
        const others = row.reduce((sum, v, k) => (k === j ? sum : sum + v * c[k]), 0)
        return [num + row[j] * (ys[i] - others), den + row[j] * row[j]]
      }, [0, 0])
      c[j] = den > 0 ? Math.max(0, num / den) : 0
    }
  }
  return { costs: Object.fromEntries(names.map((feature, j) => [feature, c[j]])), constant: c[n - 1] }
}

export const predict = ({ costs, constant }, frame) => features(frame).reduce((sum, v, j) => sum + v * costs[FEATURES[j]], constant)

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
const p90 = (values) => [...values].sort((a, b) => a - b)[Math.round(0.9 * (values.length - 1))]

// Every gallery scene, and its motions, in a folder of its own with what the headless renderer is asked.
const gallery = here("gallery")
const batch = join(out, "batch")
rmSync(out, { recursive: true, force: true })
mkdirSync(batch, { recursive: true })
const built = join(out, "build")
const make = Bun.spawnSync(["bun", here("../../../../core/ui/dist/build/app.js"), gallery, built])
if (make.exitCode !== 0) throw new Error(`The gallery didn't build: ${make.stderr}`)
const scenes = await scenesOf(gallery, built, join(out, "listing"), true)
const lines = []
// A Mac's shell is sh, a Windows PC's cmd.
const [sep, exe] = mac ? ["/", "headless"] : ["\\", "headless.exe"]
scenes.forEach((scene, n) => {
  const folder = join(batch, `${n}`)
  const page = pageFolder(built, scene.page, join(out, "pages", `${n}`))
  cpSync(page, join(folder, "page"), { recursive: true, dereference: true })
  writeFileSync(join(folder, "answers.json"), JSON.stringify({ "ui/initialize": { hostContext: { link: scene.link, containerDimensions: { width: scene.size[0], height: scene.size[1] }, deviceCapabilities: { touch: scene.touch, hover: !scene.touch }, ...(scene.os ? { os: scene.os } : {}) } } }))
  const taps = scene.taps.flatMap((tap) => [tap.key ? { op: "key", ...tap } : tap.type ? { op: "type", text: tap.type } : { op: "tap", ...selector(tap) }, { op: "clock", step: 1000 }])
  const played = Object.values(scene.motions ?? {}).map((motion) => ({ op: "replay", ...selector(motion.from), ...moves(motion.gesture), hz: 60, after: 600 }))
  const requests = [{ op: "clock", step: 1000 }, ...taps, { op: "profile", at: [0, 17, 33, 50], snap: false }, ...played]
  writeFileSync(join(folder, "requests.jsonl"), requests.map((request, id) => JSON.stringify({ v: 1, id: id + 1, ...request })).join("\n"))
  lines.push(`${mac ? "./" : ""}${exe} ${n}${sep}page ${n}${sep}end.png ${n}${sep}end.json --ui ui --answers ${n}${sep}answers.json --size ${scene.size[0]}x${scene.size[1]} --scale 2 ${scene.touch ? "--touch " : ""}--requests ${n}${sep}requests.jsonl > ${n}${sep}answers.jsonl 2> ${n}${sep}said.txt`)
})
cpSync(here("../../../../core/ui/dist/client"), join(batch, "ui"), { recursive: true, dereference: true })
cpSync(headless, join(batch, exe))
if (!mac) for (const face of FACES) cpSync(face, join(batch, basename(face)))
const script = mac ? "run.sh" : "run.cmd"
writeFileSync(join(batch, script), mac ? ['cd "$(dirname "$0")"', "export ONE_GLASS=blurred", ...lines].join("\n") : ["@echo off", "cd /d %~dp0", 'set "ONE_GLASS=blurred"', ...lines].join("\r\n"))

// There, and back.
const started = performance.now()
const say = (command) => {
  const ran = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" })
  if (ran.exitCode !== 0) throw new Error(`${command.join(" ")}: ${ran.stderr.toString().trim()}`)
  return ran.stdout.toString().trim()
}
const remote = mac ? `${say(["ssh", host, "echo $TMPDIR"]).replace(/\/$/, "")}/one-calibrate` : `${say(["ssh", host, "echo %TEMP%"])}\\one-calibrate`
const gone = mac ? `rm -rf "${remote}"` : `rmdir /s /q "${remote}"`
say(["ssh", host, mac ? gone : `if exist "${remote}" ${gone}`])
say(["scp", "-rq", batch, `${host}:${remote.replaceAll("\\", "/")}`])
say(["ssh", host, mac ? `sh "${remote}/${script}"` : `"${remote}\\${script}"`])
rmSync(join(out, "back"), { recursive: true, force: true })
say(["scp", "-rq", `${host}:${remote.replaceAll("\\", "/")}`, join(out, "back")])
say(["ssh", host, gone])
console.log(`${scenes.length} scenes drawn on ${name} in ${Math.round((performance.now() - started) / 1000)} s`)

// The gallery's motions that keep a tier, played there as animation.js plays them (and with `--window`, in a real window), each
// motion's frames kept in a folder of its own: `gallery/<scene>/<motion>/60hz/frames.json` (and `presented.json`).
const playThere = (folder, ...more) => {
  const played = Bun.spawnSync(["bun", here("animation.js"), gallery, "--keeps", "--hz", "60", "--glass", "blurred", "--ssh", host, "--out", join(out, folder), ...more], { cwd: here("."), stdout: "pipe", stderr: "pipe" })
  if (!existsSync(join(out, folder))) throw new Error(`animation.js played nothing there: ${played.stderr.toString().trim()}`)
}
playThere("motions", "--headless", headless)
if (windowed) playThere("presented", "--present", "--headless", windowed)
const kept = (folder, file) =>
  readdirSync(join(out, folder), { recursive: true })
    .filter((path) => path.endsWith(`60hz/${file}`))
    .map((path) => ({ motion: path.split("/").slice(0, 3).join(" · "), said: JSON.parse(readFileSync(join(out, folder, path), "utf8")) }))
const motions = kept("motions", "frames.json").map(({ motion, said }) => ({ motion, frames: said.frames.filter((frame) => frame.work && frame.gpu_ms !== undefined && frame.draws > 0) }))
const presented = windowed ? Object.fromEntries(kept("presented", "presented.json").map(({ motion, said }) => [motion, said])) : {}

// Each frame the GPU drew (one where nothing changed costs nothing, and isn't one), by its scene: the gallery's, then
// each motion's.
const frames = [
  ...scenes.flatMap((scene, n) => {
    const answers = existsSync(join(out, "back", `${n}`, "answers.jsonl")) ? readFileSync(join(out, "back", `${n}`, "answers.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []
    return answers.flatMap((answer) => answer.result?.frames ?? []).filter((frame) => frame.work && frame.gpu_ms !== undefined && frame.draws > 0).map((frame) => ({ ...frame, scene: n }))
  }),
  ...motions.flatMap(({ frames }, n) => frames.map((frame) => ({ ...frame, scene: scenes.length + n }))),
]
if (frames.length < 20) throw new Error(`Only ${frames.length} frames came back: see ${join(out, "back")}`)
const xs = (some) => some.map(features)
const error = (model, some) => median(some.map((frame) => Math.abs(predict(model, frame) - frame.gpu_ms) / frame.gpu_ms))
const [even, odd] = [frames.filter((frame) => frame.scene % 2 === 0), frames.filter((frame) => frame.scene % 2 === 1)]
const held = (error(fit(xs(even), even.map((frame) => frame.gpu_ms)), odd) + error(fit(xs(odd), odd.map((frame) => frame.gpu_ms)), even)) / 2
const model = fit(xs(frames), frames.map((frame) => frame.gpu_ms))
const round = (n, places = 4) => Number(n.toPrecision(places))
// A frame's drawing, fitted on all but the frames furthest off a first fit (a twentieth of them): a frame that first draws
// with a pipeline waits while it's compiled, hundreds of ms, which no pass or draw call costs again.
const first = fit(frames.map(drawing), frames.map((frame) => frame.draw_ms), DRAWING)
const off = (frame) => Math.abs(first.constant + DRAWING.reduce((sum, feature, j) => sum + drawing(frame)[j] * first.costs[feature], 0) - frame.draw_ms)
const usual = [...frames].sort((a, b) => off(a) - off(b)).slice(0, Math.ceil(frames.length * 0.95))
const drawn = fit(usual.map(drawing), usual.map((frame) => frame.draw_ms), DRAWING)
const rounded = ({ costs, constant }) => ({ costs: Object.fromEntries(Object.entries(costs).map(([feature, cost]) => [feature, round(cost)])), constant: round(constant) })
const measured = {
  gpu: { ...rounded(model), error: round(held, 2), frames: frames.length, scenes: scenes.length + motions.length },
  draw: rounded(drawn),
  paint_ms: round(median(frames.map((frame) => frame.paint_ms)), 3),
}
const devices = JSON.parse(readFileSync(here("devices.json"), "utf8"))
devices.measured[name] = { ...devices.measured[name], ...measured, on: new Date().toISOString().slice(0, 10) }
writeFileSync(here("devices.json"), `${JSON.stringify(devices, null, 2)}\n`)
console.log(`${frames.length} frames: GPU ms each`, measured.gpu.costs, `+ ${measured.gpu.constant}; off by ${Math.round(held * 100)}% (median) on scenes it wasn't fitted on; drawing ms each`, measured.draw.costs, `+ ${measured.draw.constant}; its CPU's median frame ${measured.paint_ms} ms`)

// The model against the device, motion by motion: at their 90th percentile, its frames' GPU and drawing, and how many
// it drops at 60 Hz (a frame's GPU, or its painting and drawing, longer than a refresh), there and as the model has it;
// and in a real window there, what its rounds took at their median.
const refresh = 1000 / 60
const apart = []
const ms = (value) => (value === undefined ? "–" : value.toFixed(1))
console.log(`\nThe model against ${name}, at their 90th percentile (model / device), more than ${ms(MARGIN_MS)} ms apart failing:`)
for (const { motion, frames: there } of motions) {
  const model = there.map((frame) => modelled(measured, frame)).map(({ shaded, calls, draw }, n) => ({ gpu: shaded + calls, draw, paint: there[n].paint_ms }))
  const drops = (times) => times.filter(({ gpu, draw, paint }) => Math.max(gpu, paint + draw) > refresh).length
  const sides = {
    GPU: [p90(model.map((frame) => frame.gpu)), p90(there.map((frame) => frame.gpu_ms))],
    drawing: [p90(model.map((frame) => frame.draw)), p90(there.map((frame) => frame.draw_ms))],
  }
  const shown = presented[motion]
  if (shown && !shown.length) apart.push(`${motion}: it said nothing of its frames in a window (see ${join(out, "presented")})`)
  if (shown?.length) {
    sides["GPU in a window"] = [sides.GPU[0], median(shown.map((round) => round.gpu_ms ?? 0))]
    // A window's rounds each say their 95th percentile.
    sides["painting and drawing in a window"] = [p90(model.map((frame) => frame.paint + frame.draw)), median(shown.map((round) => round.paint_ms + round.draw_ms))]
  }
  const off = Object.entries(sides).filter(([, [model, device]]) => !(Math.abs(model - device) <= MARGIN_MS))
  apart.push(...off.map(([side]) => `${motion}: ${side}`))
  console.log(`${off.length ? "FAILS " : ""}${motion}: ${Object.entries(sides).map(([side, [model, device]]) => `${side} ${ms(model)} / ${ms(device)}`).join(", ")}; drops ${drops(model)} / ${drops(there.map((frame) => ({ gpu: frame.gpu_ms, draw: frame.draw_ms, paint: frame.paint_ms })))} of ${there.length}`)
}
if (!motions.length) apart.push("no motion that keeps a tier was played there")
// A finger's motion isn't played in a computer's window (`--present`), so with none of a computer's, `--window` checked nothing.
if (windowed && !Object.values(presented).some((rounds) => rounds.length)) apart.push("--window: no motion that keeps a tier was played in a window (each is a finger's, which a computer's window doesn't take)")
if (apart.length) {
  console.log(`\nThe model and ${name} disagree: ${apart.join("; ")}`)
  process.exit(1)
}
