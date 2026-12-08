// Plays each scene's checks, walks it by Tab and draws it the same however it came to be.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PNG } from "pngjs"
import { messages } from "../../../../../core/ui/src/words.ts"
import { dark, glass, here, only, out, root, seeds } from "./options.js"
import { build, pageFolder } from "./pages.js"
import { judgedRun, panelled, scenesOf } from "./headless.js"
import { pressed } from "./gesture.js"
import { requests, unlike, unmoved } from "./judges.js"
import { legibility } from "./output.js"
import { coveredBy } from "../rules.js"

/// What judging a run's answers depends on beside the run and its scene: the code that judges them (and reads a picture,
/// and the words it looks for) and the packages that read the pictures. A verdict is kept by it (`judgedRun`).
const JUDGING = new Bun.CryptoHasher("sha256").update(["checks.js", "judges.js", "gesture.js", "output.js", "options.js"].map((file) => readFileSync(here(`animation/${file}`), "utf8")).concat(["clients/app/renderer/tests/bun.lock", "core/ui/src/words.ts"].map((file) => readFileSync(join(root, file), "utf8"))).join("\n")).digest("hex")
/// What else a scene's verdicts are by, beside its checks, which `by` has apart: the scene, but for where its traces are.
const sceneBy = ({ from, checks, seeds, motions, ...scene }) => [JUDGING, glass, scene]

/// A page that threw while drawing shows `render`'s Problem, "Can't show this page", and nothing to press but Try Again,
/// so what a check or the Tab walk finds there says nothing of the page; what it threw fails the headless renderer's run (it's
/// logged, as Telemetry has it). The request that finds it at a run's end, and from its answer, whether it did.
const crash = { op: "query" }
const crashed = (answer) =>
  (answer?.result?.nodes ?? []).some((node) => node.name === messages.cantShowPage) ? `the page crashed, showing "${messages.cantShowPage}"` : undefined

/// Plays each check of `scene`, once as it is and with each seed. → each check's name and how each run went.
async function check(built, scene, folder) {
  const at = pageFolder(built, scene.page, folder, scene.uses)
  const taps = scene.taps.flatMap((tap) => [pressed(tap), { op: "clock", step: 1000 }])
  const played = Object.entries(scene.checks).flatMap(([name, steps]) =>
    [0, ...Array.from({ length: seeds }, (_, n) => n + 1), ...(scene.seeds ?? [])].map((seed) => ({ name, steps, seed })),
  )
  return Promise.all(
    played.map(async ({ name, steps, seed }) => {
      const ran = requests(steps, scene.from, scene.answers)
      const own = join(folder, name.replace(/[^\w.-]+/g, "-"), String(seed))
      mkdirSync(own, { recursive: true })
      const failed = await judgedRun(at, own, scene, [{ op: "clock", step: 1000 }, ...taps, ...ran.map(({ request }) => request), crash], seed, ["check", sceneBy(scene), steps], (done) => {
        const answers = done.answers.slice(1 + taps.length)
        return done.failed
          ? `the headless renderer failed: ${done.said.split("\n").at(-1)}`
          : crashed(answers[ran.length]) ?? ran.map(({ judge, request, step }, n) => (answers[n]?.error ? `${step} (${request.op}): ${answers[n].error}` : judge && judge(answers[n]) ? `${step}: ${judge(answers[n])}` : undefined)).find(Boolean)
      }, (failed) => !failed)
      return { name, seed, failed }
    }),
  )
}

/// How many times a scene that opens and shuts something (`repeats`) does, and the two earlier counts what it holds
/// is read at (`held`): after the first few, which fill what's kept once (the atlas, the pipelines, the encoders the GPU
/// keeps at most at once), and halfway.
const OPENED = 100
const WARM = 3
const HALF = Math.floor((OPENED + WARM) / 2)
/// How much of what's held (`held`) each time may leave behind, at most: nothing of what's kept by node, as `counts` says; a
/// buffer or an encoder in twenty, which the GPU's staging and command encoders reach late and by when a frame's done; and,
/// of its JS heap, a kilobyte, as it grows about 200 bytes each time a dialog, a menu or a sheet is opened and shut (not a
/// node: `counts.nodes` stays), so only a leak the size of a node's is one; and of the process's resident memory, what
/// nothing above counts (a Mac's Metal objects kept with no autorelease pool, 2 Dec: about 30 MB a second of frames),
/// 256 KB, past what its allocator keeps of what was let go.
const allowed = (name) => (name === "js bytes" ? 1024 : name === "resident bytes" ? 256 * 1024 : name.startsWith("gpu.") ? 0.05 : 0)

/// What a window holds that a thing opened and shut again can leave behind, as `counts`, `memory` and `window` answer: every
/// number of theirs that isn't the GPU's allocator's (which pads) or the device's own count of textures.
const held = (counts, memory, window) => ({
  ...Object.fromEntries(Object.entries(counts?.result ?? {}).map(([name, count]) => [`counts.${name}`, count])),
  ...Object.fromEntries(["encoders", "buffers", "pipelines", "shaders"].map((name) => [`gpu.${name}`, memory?.result?.gpu?.[name]])),
  "atlas bytes": memory?.result?.atlas,
  ...Object.fromEntries((memory?.result?.windows ?? []).flatMap((win) => win.renderers.flatMap((renderer, n) => Object.entries(renderer).map(([name, bytes]) => [`renderer ${n}.${name}`, bytes])))),
  "js bytes": window?.result?.js_bytes,
  "resident bytes": memory?.result?.resident,
})

/// A scene that opens and shuts something (`repeats`, the steps of a check) does it OPENED times, and fails if anything it
/// holds (`held`) grew from WARM times to HALF and again to OPENED: a node's going leaves what's kept by its id (`Screen`'s
/// tables) behind, or memory goes on growing. Growth in one half only is a high-water mark reached late, not a leak.
/// → why it failed, or nothing.
async function repeated(built, scene, folder) {
  mkdirSync(folder, { recursive: true })
  const at = pageFolder(built, scene.page, folder, scene.uses)
  const taps = scene.taps.flatMap((tap) => [pressed(tap), { op: "clock", step: 1000 }])
  const once = requests(scene.repeats, scene.from, scene.answers).map(({ request }) => request)
  // What's let go as its shutting ends is, with the clock paused, let go as it's stepped.
  const look = [{ op: "clock", step: 2000 }, { op: "counts" }, { op: "memory" }, { op: "window" }]
  const times = (n) => Array.from({ length: n }, () => once).flat()
  const asked = [{ op: "clock", step: 1000 }, ...taps, ...times(WARM), ...look, ...times(HALF - WARM), ...look, ...times(OPENED - HALF), ...look, crash]
  const judging = (done) => {
    if (done.failed) return `the headless renderer failed: ${done.said.split("\n").at(-1)}`
    const answers = done.answers.slice(1 + taps.length)
    if (crashed(answers.at(-1))) return crashed(answers.at(-1))
    const second = WARM * once.length + look.length + (HALF - WARM) * once.length
    const at = [WARM * once.length, second, second + look.length + (OPENED - HALF) * once.length]
    const [warm, half, last] = at.map((from) => held(...answers.slice(from + 1, from + 4)))
    const grew = Object.entries(last).filter(([name, now]) => half[name] > warm[name] && now > half[name] && now - warm[name] > allowed(name) * (OPENED - WARM))
    return grew.length ? `opened and shut ${OPENED} times, it holds more each time: ${grew.map(([name, now]) => `${name} ${warm[name]}, ${half[name]}, ${now}`).join("; ")}` : undefined
  }
  return judgedRun(at, folder, scene, asked, 0, ["repeats", sceneBy(scene), scene.repeats], judging, (why) => !why)
}

/// How many times a scene's keyboard is moved on by Tab, at most, as `walk` goes round it.
const STOPS = 40

/// The keyboard walked round a scene by Tab, as a person at a computer moves it: what it comes to must draw otherwise
/// where it is than it did before it came or after it left, as the OS's focus ring and the web's `:focus-visible` show
/// where it is. What scrolls into sight as it comes is judged by the picture it isn't moved in. → why it failed, or
/// nothing.
async function walk(built, scene, folder) {
  mkdirSync(folder, { recursive: true })
  const at = pageFolder(built, scene.page, folder, scene.uses)
  const taps = scene.taps.flatMap((tap) => [pressed(tap), { op: "clock", step: 1000 }])
  const look = [{ op: "query" }, { op: "snap" }]
  // Each picture two of the caret's blinks after the keyboard came, where a field's caret shows.
  const asked = [{ op: "clock", step: 1000 }, ...taps, ...look, ...Array.from({ length: STOPS }, () => [{ op: "key", key: "Tab" }, { op: "clock", step: 2400 }, ...look]).flat()]
  const judging = (done) => {
    if (done.failed) return `the headless renderer failed: ${done.said.split("\n").at(-1)}`
    const answers = done.answers.slice(1 + taps.length)
    if (crashed(answers[0])) return crashed(answers[0])
    // Each stop: what had the keyboard, where it was drawn, and the picture.
    const stops = []
    for (let n = 0; n <= STOPS; n++) {
      const [query, snap] = [answers[n * 4], answers[n * 4 + 1]]
      const node = query?.result?.nodes?.find((node) => node.focused)
      if (!snap?.result?.png) return `step ${n}: ${snap?.error ?? query?.error ?? "no picture"}`
      stops.push({ node, picture: PNG.sync.read(Buffer.from(snap.result.png, "base64")) })
      // Round to where it started.
      if (n > 1 && node && node.node === stops[1].node?.node) break
    }
    // Where a node is, in points, is in the picture's device pixels (a Surface's two a point).
    const same = (one, other, rect) => {
      const scale = one.width / scene.size[0]
      const [x0, y0] = [Math.max(0, Math.floor((rect.x - 4) * scale)), Math.max(0, Math.floor((rect.y - 4) * scale))]
      const [x1, y1] = [Math.min(one.width, Math.ceil((rect.x + rect.width + 4) * scale)), Math.min(one.height, Math.ceil((rect.y + rect.height + 4) * scale))]
      for (let y = y0; y < y1; y++) if (one.data.compare(other.data, (y * one.width + x0) * 4, (y * one.width + x1) * 4, (y * one.width + x0) * 4, (y * one.width + x1) * 4) !== 0) return false
      return true
    }
    const unseen = []
    for (const [n, { node, picture }] of stops.entries()) {
      if (!n || !node?.rect || !(node.opacity > 0) || !(node.seen > 0)) continue
      const around = [stops[n - 1], stops[n + 1]].filter((other) => other && other.node?.node !== node.node)
      if (around.some((other) => same(picture, other.picture, node.rect))) unseen.push(`${node.role ?? node.kind} "${node.name ?? ""}"`)
    }
    return unseen.length ? `Tab's keyboard focus draws nothing on ${[...new Set(unseen)].join(", ")}` : undefined
  }
  return judgedRun(at, folder, scene, asked, 0, ["walk", sceneBy(scene)], judging, (why) => !why)
}


/// How much of a window's images (its surface's, as `Renderer::memory` counts three, the frame it kept, its tiles and
/// pictures, its backdrops' and blurs) its renderers hold, as `memory` answers: hidden or with the app in the
/// background, a 1×1 surface's at most, as iOS ends an app that holds much in the background.
const images = (answer) => (answer?.result?.windows ?? []).flatMap((window) => window.renderers).reduce((all, held) => all + held.surface + held.canvas + held.rasters + held.backdrop, 0)
const IMAGES_HIDDEN = 4096

/// A scene drawn the same however it came to be, as a frame drawn on what was kept from frames before must be, by what
/// changes under a page that isn't its own: opened and at rest, then in the background (holding no images there) and back, then after the app's been there and back
/// (`away`, which on an iPhone draws it in the other appearance and back for the app switcher, and puts a Mac's launcher
/// away as it takes the keyboard, so it's summoned again, as its person does), the system's appearance switched, hidden
/// under an app as a phone's root window is (a panel put away) and shown again, holding none of its window's images
/// meanwhile, and on a computer its window made smaller, but for a panel, which is as big as its page asks. And at rest
/// it's drawn the same moved by whole device pixels (`moved`), as a surface moved across its window must be. → why each
/// failed, or nothing: `{ fresh, moved }`.
async function agrees(built, scene, folder) {
  mkdirSync(folder, { recursive: true })
  const at = pageFolder(built, scene.page, folder, scene.uses)
  const taps = scene.taps.flatMap((tap) => [pressed(tap), { op: "clock", step: 1000 }])
  const rest = { op: "clock", step: 2000 }
  const changes = [
    ["at rest", []],
    ["in the background and back", [{ op: "background", on: true }, { op: "clock", step: 2000 }, { op: "memory" }, { op: "background", on: false }, ...(panelled(scene) ? [{ op: "summon" }] : [])]],
    ["back from the background", [{ op: "away", ms: 1000 }, ...(panelled(scene) ? [{ op: "summon" }] : [])]],
    [`switched to ${dark ? "Light" : "Dark"}`, [{ op: "appearance", dark: !dark }]],
    panelled(scene) ? ["put away and summoned again", [{ op: "put_away" }, { op: "memory" }, { op: "summon" }]] : ["hidden under an app and shown again", [{ op: "hide" }, { op: "memory" }, { op: "hide", hidden: false }]],
    ...(scene.touch || panelled(scene) ? [] : [["made smaller", [{ op: "resize", width: scene.size[0] - 120, height: scene.size[1] - 80 }]]]),
  ]
  const asked = [{ op: "clock", step: 1000 }, ...taps, { op: "query" }, ...OVER.map((role) => ({ op: "query", role, descendants: true })), { op: "snap" }, rest, { op: "moved" }, ...changes.flatMap(([, ops]) => [...ops, rest, { op: "fresh" }]), crash]
  const judging = (done) => {
    if (done.failed) return { fresh: `the headless renderer failed: ${done.said.split("\n").at(-1)}` }
    const answers = done.answers.slice(1 + taps.length)
    if (crashed(answers.at(-1))) return { fresh: crashed(answers.at(-1)) }
    const moved = unmoved(answers[3 + OVER.length], join(folder, "moved"))
    const { words, faint } = illegible(answers[0], answers.slice(1, 1 + OVER.length), answers[1 + OVER.length], scene.size[0])
    if (faint) return { moved, fresh: faint, words }
    let n = 4 + OVER.length
    for (const [what, ops] of changes) {
      const memory = ops.findIndex((op) => op.op === "memory")
      const held = memory < 0 ? 0 : images(answers[n + memory])
      if (held > IMAGES_HIDDEN) return { moved, words, fresh: `${what}: it still holds ${(held / 1e6).toFixed(1)} MB of images its window's size (its surface's, the frame it kept, its blurs)` }
      n += ops.length + 1
      const own = join(folder, what.replace(/[^\w.-]+/g, "-"))
      mkdirSync(own, { recursive: true })
      const why = unlike(answers[n++], own)
      if (why) return { moved, words, fresh: `${what}: ${why} (${own})` }
    }
    return { moved, words }
  }
  const said = await judgedRun(at, folder, scene, asked, 0, ["agrees", sceneBy(scene)], judging, (said) => !said.fresh && !said.moved)
  // Every text's contrast, kept with the verdict, so it's there to look at however the run came to be judged.
  if (said.words) writeFileSync(join(folder, "words.json"), JSON.stringify(said.words))
  return said
}

/// The least contrast (WCAG's ratio) a text drawn whole and in sight may have with what's behind it: the faintest any
/// scene draws is 2.2:1 in light and 2.8:1 in dark (22 Nov), and a text left in the other appearance's colour, as dark
/// text on a dark page, 1.2:1.
const LEGIBLE = 1.6

/// What's over the page and covers what's behind it, so only its own words are read where one is open (and where a
/// menu or the like covers part of it, the words under it aren't).
const OVER = ["dialog", "alertdialog"]

/// Why some of a scene's words can't be read, if they can't: a text in sight, opaque, and inside what's `over` the page
/// where something is, whose ink stands off what's behind it at under LEGIBLE (`legibility`), of the `query` and `snap`
/// answers, in a window `points` wide. → every text's contrast, and why some can't be read, if they can't.
function illegible(query, over, snap, points) {
  if (!snap?.result?.png) return { faint: `no picture to read its words in: ${snap?.error ?? query?.error}` }
  const picture = PNG.sync.read(Buffer.from(snap.result.png, "base64"))
  const covering = new Set(over.flatMap((answer) => (answer?.result?.nodes ?? []).map((node) => node.node)))
  // What's drawn over, as a menu over the label of the field that opened it, isn't read (rules.js judges the rest).
  const covered = coveredBy(query?.result?.nodes ?? [])
  const texts = (query?.result?.nodes ?? []).filter((node) => (!covering.size || covering.has(node.node)) && !covered(node) && ["text", "raw-text"].includes(node.kind) && node.name?.trim() && node.rect && node.opacity > 0.99 && node.seen > 0.99 && node.rect.width >= 2 && node.rect.height >= 4)
  const read = texts.map((node) => ({ name: node.name, rect: node.rect, contrast: legibility(picture, points, node.rect) })).filter((text) => text.contrast !== undefined)
  const faint = read.filter((text) => text.contrast < LEGIBLE)
  return { words: read, faint: faint.length ? `its words can't be read: ${faint.slice(0, 3).map((text) => `"${text.name}" stands off what's behind it at ${text.contrast.toFixed(2)}:1, under ${LEGIBLE}:1`).join(", ")}${faint.length > 3 ? `, and ${faint.length - 3} more` : ""}` : undefined }
}

/// Plays every check of `targets`' scenes, every target and scene at once, its headless renderers as many at once as `jobs`.
/// → each line it says, in the order of `targets` and their scenes, and how many failed.
export async function checks(targets) {
  const played = await Promise.all(
    targets.map(async (target) => {
      const name = target.endsWith("renderer/tests/gallery") ? "gallery" : target.split("/").at(-1)
      const built = join(out, name, ".build")
      const unbuilt = await build(target, built)
      if (unbuilt) return [{ said: [`${name}: ${unbuilt}`], failed: 1, passed: 0 }]
      // Every scene is drawn the same however it came to be, each on a computer walked by Tab too, and those with checks
      // played.
      const scenes = (await scenesOf(target, built, join(out, name, ".scenes"), true)).filter((scene) => !only || scene.name.toLowerCase().includes(only))
      return Promise.all(
        scenes.map(async (scene) => {
          // A trace a check plays is beside its scenes: the gallery's, or an app's client.
          scene.from = target.endsWith("renderer/tests/gallery") ? target : join(target, "client")
          const own = join(out, name, scene.name.replace(/[^\w.-]+/g, "-"))
          const [results, tab, { fresh, moved }, repeats] = await Promise.all([scene.checks ? check(built, scene, own) : [], scene.touch ? undefined : walk(built, scene, join(own, "tab")), agrees(built, scene, join(own, "fresh")), scene.repeats ? repeated(built, scene, join(own, "repeats")) : undefined])
          if (!scene.touch) results.push({ name: "Tab shows where the keyboard is", seed: 0, failed: tab })
          results.push({ name: "Drawn the same however it came to be", seed: 0, failed: fresh }, { name: "Drawn the same moved by whole device pixels", seed: 0, failed: moved })
          if (scene.repeats) results.push({ name: `Opened and shut ${OPENED} times, it holds no more`, seed: 0, failed: repeats })
          const said = []
          let [failed, passed] = [0, 0]
          for (const [check, runs] of Object.entries(Object.groupBy(results, (result) => result.name))) {
            const bad = runs.filter((run) => run.failed)
            bad.length ? failed++ : passed++
            said.push(`${bad.length ? "✗" : "✓"} ${name} · ${scene.name} · ${check}${bad.length ? "" : ` (${runs.length} runs)`}`)
            for (const run of bad) said.push(`    ${run.seed ? `seed ${run.seed}` : "as it is"}: ${run.failed}`)
          }
          return { said, failed, passed }
        }),
      )
    }),
  )
  const all = played.flat()
  const [failed, passed] = [all.reduce((sum, scene) => sum + scene.failed, 0), all.reduce((sum, scene) => sum + scene.passed, 0)]
  return { said: [...all.flatMap((scene) => scene.said), `${passed} checks passed, ${failed} failed`], failed }
}
