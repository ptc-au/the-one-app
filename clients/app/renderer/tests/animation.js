// Plays every scene's gestures (its `motions`) on a native host's headless renderer, frame by frame, on its paused
// clock: `bun animation.js [<folder>…] [--scene <words>] [--hz 60,120] [--out <dir>] [--against <dir>|main] [--dark]
// [--release] [--watch] [--keeps] [--glass tinted|blurred] [--atlas starved] [--ssh <host> --headless <its build of the headless renderer>]` in core/ui, after `bun build.js`,
// on the headless renderer it builds, or the one built before from the same (`built`; `--release` for a release
// build's, whose costs are a shipped build's). `--ssh` plays them on a real device instead, as calibrate.js draws there (a Windows one's headless renderer built with
// `cargo xwin build --release … --target x86_64-pc-windows-msvc`, which draws with Direct3D 12 over ssh), at its tier's
// device pixels a point, and judges its tier by each frame's own times there: its GPU's (its timestamps), its thread's
// painting and drawing, and its JS's. With `--present` too, and the `window` example built for it as `--headless`, each
// motion of a computer's scene is played in a real window in the device's person's session instead (a scheduled
// task's), three times, each in a window opened afresh, drawn and presented on its display as the app's windows are,
// with the GPU's work in flight as it is there, which the headless renderer never has: a wheel's notches and the
// pointer's moves at their times, or a press where it starts, held or dragged. It fails where its frames' painting and
// drawing, or its GPU, took longer than a refresh at their 95th percentile, and says each part (waiting for an image,
// submitting, presenting). A device must start on the GPU there before each run (`window --gpu`), and the first that
// doesn't, or hangs, stops every run, as a driver that hung may hang everything that draws after it.
//
// `--glass tinted` draws glass as a weak GPU does (a plain tint, `ONE_GLASS`), and fails any frame that draws a backdrop or runs
// a blur pass; `blurred` draws it as a strong one does, on a device whose own GPU would tint it.
//
// `--atlas starved` packs the glyph and picture atlas as a device short of memory does (`ONE_ATLAS`): every turn lets go of
// every tile it didn't draw, so what's drawn again sits beside other tiles, and each motion played twice must draw the same
// frames (within `SAME` levels) packed either way.
//
// A folder is the gallery (clients/app/renderer/tests/gallery, its scenes in `*.scenes.tsx`) or an app's (apps/<app>, its previews in
// `client/previews.json`), as `screenshot.js` takes them; with none, the gallery and every app with a preview that has `motions` (with `--checks`, every app's previews). A motion is
// `{ from, gesture, follow }` (the `Motion` type in src/types/ui.d.ts): the press goes down on what `from` names, moves
// as `gesture` says, and what `follow` names is watched move, with what scrolls under the press. Each is played at
// each rate of `--hz` (a display's frames a second: 60 and 120 unless said) by the inspector's `replay`, through the
// gesture and spring code a window runs, and for each it keeps, in `--out`:
//
// - `filmstrip.png`: eight of its frames, from the press to where it comes to rest, and `frames/` every one, each a
//   picture numbered as it was drawn (`000.png` the first), to look at frame by frame;
// - `curve.svg`: how far what moved had gone at each frame, beside where the finger was and where iOS would have it
//   from the lift (a node let go springing back by SwiftUI's `.spring`, a list flung slowing as UIScrollView does),
//   each frame that took longer than a frame's time to paint marked red;
// - `frames.json`: every frame's time, position and cost, as `replay` gives it;
//
// and it says, motion by motion, how many frames it took to come to rest and how many went over their budget, and how
// many each kind of device would drop (devices.json's tiers: a low-end Android phone, an older and a current iPhone, a
// laptop's Intel GPU at 4K, a browser's WebGPU), from each frame's work, the same on any device, as calibrate.js
// measured a real one's GPU and its drawing take for it and as the tier's CPU and GPU score beside this machine's and
// that one's. With `--against` (an earlier run's `--out`, or `main`: its run of main, animation/baseline.js), each is compared with that run's: how far apart the curves
// come, at most, and how much of the filmstrips differs (`changed.png`), and it fails where a tier's GPU would take
// longer for its median frame or its worst than for that run's, as the model prices their work (`costlier`). `--keeps` plays only the motions that keep a
// tier (`keeps`). `index.html` in `--out` is a contact sheet of them all, before and after side by side. `--watch` plays them again as their app, the gallery or the UI library changes, a folder's
// own motions alone where only it changed, each round said with how long it took.
//
// `--checks` plays each scene's checks instead (`checks`, the `CheckStep` type): what people do with it, as the UI
// SDK's own tests do (keyboard, pointer, focus, dismissing, typeahead, placement), and what must hold as they do, on
// the fake platform's window, once as it is and again with `--seeds` (3 unless said) seeds that make it adversarial
// (the headless renderer's `--seed`: refreshes late, input as things move, presses held as long as a person might), and with
// each seed a check once failed on (`seeds`). Every check also comes to rest, leaves nothing drawn going, draws every
// picture, each within a few hundred ms of its page asking for it as the slowest device of its kind decodes it
// (devices.json's CPU scores, the headless renderer's `--slower`), any menu, list or dialog open at its end is drawn whole in
// the window, and its last frame, drawn on what the window kept from frames before, is the one drawn afresh. Every
// scene that opens and shuts something (`repeats`, steps as a check's) does it 100 times and fails where what it holds grew each time: what the screen keeps by node (the inspector's `counts`), the GPU's counts (`memory`) and its JS heap. Every
// scene is drawn the same too, the frame it keeps against one afresh, at rest, back from the background, with the
// system's appearance switched and on a computer its window made smaller; and every scene on a computer (not `touch`)
// is walked round by Tab, and what the keyboard comes to must draw otherwise than it does without it. It says, check
// by check, which passed, and for
// one that failed, its seed, which step and why; it exits 1 where one failed. Every scene at rest is drawn the same
// moved by whole device pixels too, as nothing it draws may hang on where in the window it is (a dither, a tile's
// grid, rounding to pixels).
//
// `--loading` loads each app's previews instead, its answers coming in every interleaving the network may send them, fast, slow,
// failing, and pressed as each comes, and holds what it shows meanwhile to the rules a page that loads well keeps (animation/loading.js
// says which): nothing shown moves (Core Web Vitals' Cumulative Layout Shift, from where each node is drawn), nothing
// flashes, every wait ends, and a press lands where it went down. It says, scene by scene, the worst CLS and the order
// that made it, with pictures of the frames either side of the worst move.
//
// `--generated <count>` plays that many generated scenes instead, from seed 1 or `--from`'s (gallery/generated.scenes.tsx:
// pages no app draws, a random tree of cards, shadows, glass, lists that scroll, things moved, turned and faded, and
// text, changing as their seed says), each in a phone's window under a finger's drags and flings or a computer's under
// a wheel, at 1 to 3 device pixels a point and 60 or 120 Hz, with the headless renderer's `--seed` too, and every frame drawn on
// what was kept must be the one drawn whole and the same drawn moved by whole device pixels. A seed that fails says
// its first wrong frame, with its pictures in `--out`'s `generated/<seed>`, and plays the same again: `--generated 1
// --from <seed>`. About a second a seed here, a hundred or so frames each.
import { existsSync, readdirSync, readFileSync, watch } from "node:fs"
import { join } from "node:path"
import { checks } from "./animation/checks.js"
import { loadings } from "./animation/loading.js"
import { changed } from "./animation/changed.js"
import { againstMain, built, checking, firstSeed, loading, flag, folders, generating, headless, here, out, root, setAgainst, setHeadless, ssh, ui } from "./animation/options.js"
import { baseline } from "./animation/baseline.js"
import { generated } from "./animation/generated.js"
import { copied, stale } from "./animation/pages.js"
import { round } from "./animation/play.js"
import { cpuName, hostScore } from "./animation/tiers.js"

// What screenshot.js and calibrate.js import from here.
export { built, env, folderOf, FACES, glass, headless, jobs, lavapipe, pLimit, setHeadless, slot } from "./animation/options.js"
export { stopped, work } from "./animation/workers.js"
export { decoded, differs } from "./animation/output.js"
export { machine } from "./animation/machine.js"
export { cached, judged } from "./animation/cache.js"
export { changed } from "./animation/changed.js"
export { moves, selector } from "./animation/gesture.js"
export { monospaced } from "./animation/judges.js"
export { COMPACT, IPHONE, mac, panel, phone, runThere, scenesOf, TITLE_ROW } from "./animation/headless.js"
export { build, COMPONENTS, copied, library, pageFolder, previewsOf, stale, usedFolder } from "./animation/pages.js"

/// Every folder with motions, or with `--checks` every folder with scenes: the gallery, and each app's.
const every = () => [here("gallery"), ...readdirSync(join(root, "apps")).map((app) => join(root, "apps", app)).filter((app) => existsSync(join(app, "client/previews.json")) && (checking || loading || readFileSync(join(app, "client/previews.json"), "utf8").includes('"motions"')))]
/// Of those, the ones what changed since main draws differently (`changed`).
const everything = () => changed(every())

// Run, rather than imported for what it shares (calibrate.js).
if (import.meta.main) {
  if (stale()) throw new Error(stale())
  if (!ssh) setHeadless(built())
  // `--watch` plays what it builds again as it changes.
  if (!flag("--watch")) setHeadless(copied(ssh ? undefined : headless, out) ?? headless)
  // A debug build's CPU is several times a shipped one's.
  if (!flag("--release") && !ssh) console.log("Its CPU times are a debug build's, so devices are judged by their GPU and drawing, as measured, alone: --release judges their painting and JS too")
  if (!hostScore && !ssh) console.log(`This CPU (${cpuName.trim()}) has no Geekbench score in devices.json's hosts, so devices are judged by their GPUs alone`)
  const started = performance.now()
  if (generating) {
    const { said, failed } = await generated(generating, firstSeed)
    console.log(said.join("\n"), `\nin ${Math.round(performance.now() - started)} ms`)
    process.exit(failed ? 1 : 0)
  }
  if (checking) {
    const { said, failed } = await checks(folders().length ? folders() : everything())
    console.log(said.join("\n"), `\nin ${Math.round(performance.now() - started)} ms`)
    process.exit(failed ? 1 : 0)
  }
  if (loading) {
    const { said, failed } = await loadings((folders().length ? folders() : everything()).filter((target) => !target.endsWith("renderer/tests/gallery")))
    console.log(said.join("\n"), `\nin ${Math.round(performance.now() - started)} ms`)
    process.exit(failed ? 1 : 0)
  }
  const played = folders().length ? folders() : everything()
  if (againstMain) setAgainst(baseline("animation", played))
  console.log((await round(played)).join("\n"), `\nin ${Math.round(performance.now() - started)} ms`)

  if (flag("--watch")) {
    // What changed, played again: the UI library's own source rebuilds it first and plays everything.
    const watched = folders().length ? folders() : every()
    let pending
    const changed = new Set()
    const again = async () => {
      const touched = [...changed]
      changed.clear()
      const started = performance.now()
      const library = touched.some((file) => file.startsWith(ui("src")))
      if (library) Bun.spawnSync(["bun", "build.js"], { cwd: ui(".") })
      if (!ssh) setHeadless(built())
      const targets = library ? watched : watched.filter((target) => touched.some((file) => file.startsWith(target)))
      console.log((await round(targets)).join("\n"), `\nin ${Math.round(performance.now() - started)} ms`)
    }
    for (const folder of [ui("src"), ...watched.map((target) => (target.endsWith("renderer/tests/gallery") ? target : join(target, "client")))])
      watch(folder, { recursive: true }, (_, file) => {
        if (!file || file.includes("node_modules") || file.includes("dist/")) return
        changed.add(join(folder, file))
        clearTimeout(pending)
        pending = setTimeout(again, 100)
      })
    console.log("Watching for changes")
  }
}
