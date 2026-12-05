// What a run is asked (the command line), where it runs, and the most a headless renderer may use.
import { fileURLToPath } from "node:url"
import { machine, machineJobs } from "./machine.js"
import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import pLimit from "p-limit"

/// `path` in the renderer's tests, where animation.js is, whichever file of animation/ asks.
export const here = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url))
export const root = here("../../../../")
/// `path` in the UI library (core/ui), which the tests draw.
export const ui = (path) => join(root, "core/ui", path)
const args = process.argv.slice(2)
export const flag = (name) => args.includes(name)
export const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
// Its own worktree's, never a folder every agent on the machine shares, where one ran with another's UI build.
export const out = resolve(option("--out") ?? join(root, "target", "animation"))
/// What each scene is compared with: an earlier run's `--out`, or with `--against main` (`baseline`) a run of main's that's made once the
/// folders are known (`setAgainst`).
export const againstMain = option("--against") === "main"
export let against = againstMain ? undefined : option("--against") && resolve(option("--against"))
export const setAgainst = (path) => (against = path)
export const rates = (option("--hz") ?? "60,120").split(",").map(Number)
export const only = option("--scene")?.toLowerCase()
/// Only the motions that keep a tier (`keeps`), which calibrate.js checks the tiers' model against a device by.
export const keeping = flag("--keeps")
export const dark = flag("--dark")
/// Which glass the renderer draws, whatever its GPU says (`ONE_GLASS`): `tinted`, a plain tint, as it is on a weak GPU
/// (devices.json's low-end Android and Intel UHD laptop), or `blurred`. Unsaid, the GPU's own.
export const glass = option("--glass")
/// The atlas a device short of memory has (`ONE_ATLAS`, `starved`): what it draws again is packed anew beside other glyphs and
/// pictures, as `played twice` shows. Unsaid, as a device with room has it.
export const atlas = option("--atlas")
export const checking = flag("--checks")
/// Each scene's page loaded with its answers coming in every interleaving the network may send them (`--loading`, loading.js).
export const loading = flag("--loading")
/// An app's screens as the runtime serves them (`--v8`): from `apps/<app>/v8/`, its page made by core/runtime/check/page.ts
/// as `page()` makes it, drawn from the app's previews (`client/previews.json`), whose scenes `v8/client/previews.json`
/// replaces by name or adds to where the screens' routes or tools differ.
export const v8 = flag("--v8")
export const seeds = Number(option("--seeds") ?? 3)
/// How many generated scenes to play (`--generated`), from which seed (`--from`).
export const generating = option("--generated") && Number(option("--generated"))
export const firstSeed = Number(option("--from") ?? 1)
/// A folder a pass is asked for, from any directory: as given (`apps/settings` from the repo's root, a path from where you
/// are), else an app by its name (`settings`), the gallery as `gallery`, or a folder of the repo's.
export function folderOf(name) {
  const candidates = [resolve(name), join(root, name), join(root, "apps", name), here(name)]
  const found = candidates.find((path) => existsSync(path))
  if (!found) throw new Error(`No folder "${name}": name an app (settings), \`gallery\`, or a folder (apps/settings), as ${candidates.join(", ")} say`)
  return found
}
/// The folders named, which only a pass asks for (mutants.js, which takes mutants' names, imports this file too).
export const folders = () => args.filter((arg, at) => !arg.startsWith("--") && !["--out", "--against", "--hz", "--scene", "--seeds", "--ssh", "--headless", "--glass", "--atlas", "--generated", "--from", "--jobs"].includes(args[at - 1])).map(folderOf)
// On a device of devices.json's tiers over ssh (the one whose `measured` it is), with a headless renderer built for it, its own
// GPU and CPU draw each frame, as calibrate.js has them, and its tier is judged by the times it took there.
export const ssh = option("--ssh")
export const present = flag("--present")
/// How many headless renderers a pass runs at most at once (`--jobs`): half the machine's pool, as each keeps a worker
/// of 300 MB while its pass runs, or on `--ssh`'s device one, whose GPU each frame's time is of. Every headless
/// renderer and build a pass starts, here and in screenshot.js, takes one (`slot`), and one of the machine's, shared
/// with every other pass on it (`machine`).
export const jobs = ssh ? 1 : Number(option("--jobs") ?? Math.max(2, Math.floor(machineJobs / 2)))
const local = pLimit(jobs)
export const slot = (job) => {
  waiting++
  return local(() =>
    machine(async () => {
      waiting--
      running++
      try {
        return await job()
      } finally {
        running--
        finished++
      }
    }),
  )
}
// A pass says where it is every 10 s, its output coming in the order of what it draws, which a slow first scene holds back.
let waiting = 0
let running = 0
let finished = 0
setInterval(() => (running + waiting > 0 ? console.error(`… ${Math.round(performance.now() / 1000)} s: ${finished} runs done, ${running} running, ${waiting} waiting for a core`) : undefined), 10_000).unref()
// For clients/app/renderer/tests/mutants.js, which runs passes a few at once, and has no packages of its own.
export { pLimit }
export let headless = ssh ? option("--headless") && resolve(option("--headless")) : undefined
/// This machine's headless renderer, built once for what it's built from and kept for every worktree
/// (tooling/cached-build): a debug build, or with `--release` the `headless` profile's, a release build built again
/// incrementally. → its path.
export function built() {
  const cargo = Bun.spawnSync([join(root, "tooling/cached-build"), join(root, "clients/app/renderer"), "--example", "headless", "--features", "fake", ...(flag("--release") ? ["--profile", "headless"] : [])], { stdout: "pipe", stderr: "inherit" })
  if (cargo.exitCode !== 0) throw new Error("The headless renderer didn't build: Cargo says why above")
  return cargo.stdout.toString().trim()
}
/// Where every headless renderer draws, here and in screenshot.js: on the machine's GPU, the one wgpu prefers (Vulkan, or lavapipe
/// where there's none), or with `--lavapipe` on Mesa's software Vulkan, which draws on the CPU with 2 threads rather
/// than one a core (`LP_NUM_THREADS`), as a few run at once: a second GPU whose frames must agree with the first's.
export const lavapipe = flag("--lavapipe")
export const env = { ...process.env, ...(glass ? { ONE_GLASS: glass } : {}), ...(atlas ? { ONE_ATLAS: atlas } : {}), ...(lavapipe ? { VK_ICD_FILENAMES: "/usr/share/vulkan/icd.d/lvp_icd.json", LP_NUM_THREADS: process.env.LP_NUM_THREADS ?? "2" } : {}) }

/// The faces the headless renderer falls back to where its own font hasn't a character, this machine's, which a Windows device
/// it's sent to is sent beside it (renderer's `fake::fallback_fonts`); a Mac's are its own.
export const FACES = ["/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf"]

/// `--watch` plays the headless renderer a pass copied (`copied`), not the one it was given.
export const setHeadless = (path) => {
  headless = path
}
