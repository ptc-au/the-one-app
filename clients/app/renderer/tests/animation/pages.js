// Building a folder into what the headless renderer loads: the UI library, an app's client and its page.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative } from "node:path"
import { inputs } from "../../../../../core/ui/inputs.js"
import { cachedBuild, digest } from "./cache.js"
import { root, slot, ui, v8 } from "./options.js"

/// What's built from other than what's there now, as after a pull, so what a run draws and checks would be of the
/// build, not the source: the UI library, by the hash of what it's built from (`inputs`). → what to build again, if anything.
export function stale() {
  if (!existsSync(ui("dist/.inputs")) || readFileSync(ui("dist/.inputs"), "utf8") !== inputs()) return "Build the UI library: `bun build.js` in core/ui"
}

/// The UI library's build a pass runs: its own, until the pass copies it (`copied`).
let dist = ui("dist")
/// `path` in the UI library's build a pass runs.
export const library = (path) => join(dist, path)

/// What a pass runs, copied into `out` as it starts: the UI library's build, and the headless renderer where it's this machine's,
/// so either built again while the pass goes on (by whoever else works in the same checkout) can't change what draws
/// the rest of it. → the headless renderer to run.
export function copied(headless, out) {
  const kept = join(out, ".built")
  rmSync(kept, { recursive: true, force: true })
  cpSync(ui("dist"), join(kept, "dist"), { recursive: true, dereference: true })
  dist = join(kept, "dist")
  if (!headless || !existsSync(headless)) return headless
  cpSync(headless, join(kept, basename(headless)))
  return join(kept, basename(headless))
}

/// A built page's folder as the headless renderer loads it: its `index.html` with what it loads beside it, and each app it `uses`
/// (whose components it draws, as Settings draws its sections) built and beside it as `<app>/client/`, as screenshot.js has it.
export function pageFolder(built, page, folder, uses = []) {
  const at = join(folder, "page")
  rmSync(at, { recursive: true, force: true })
  mkdirSync(at, { recursive: true })
  writeFileSync(join(at, "index.html"), readFileSync(join(built, page), "utf8").replace(/(src|href)="(\.\.\/)+/g, '$1="').replace(/(src|href)="\.\//g, '$1="'))
  // A component's page is beside the modules its client's build made, which it loads from beside it.
  if (page.startsWith(`${COMPONENTS}/`)) {
    for (const entry of readdirSync(join(built, COMPONENTS))) if (!entry.endsWith(".html")) symlinkSync(join(built, COMPONENTS, entry), join(at, entry))
  } else {
    symlinkSync(join(built, "assets"), join(at, "assets"))
    beside(join(built, dirname(page)), at)
  }
  for (const app of uses) {
    mkdirSync(join(at, app))
    symlinkSync(usedFolder(built, app), join(at, app, "client"))
  }
  if (existsSync(join(built, dirname(page), "styles.json"))) cpSync(join(built, dirname(page), "styles.json"), join(at, "styles.json"))
  return at
}

/// What a server serves of an app's client as it was deployed, beside what it built (`OneCore.Entrypoint.build`): its
/// pictures, sounds, videos and fonts, which a page names by their paths (Settings' `updates.svg`), put in `built` as
/// the server has them.
const AS_IS = /\.(svg|png|jpe?g|gif|webp|avif|ico|mp3|wav|ogg|m4a|aac|mp4|webm|mov|woff2?|ttf|otf)$/i
export function servedAsIs(target, built) {
  const client = join(target, "client")
  if (!existsSync(client)) return
  for (const file of readdirSync(client, { recursive: true }).map(String).filter((file) => AS_IS.test(file) && !file.split("/").includes("node_modules")))
    cpSync(join(client, file), join(built, "client", file))
}

/// What's beside a page in `from` that it names by path, as `servedAsIs` put it, linked beside it in `at`.
export function beside(from, at) {
  if (!existsSync(from)) return
  for (const entry of readdirSync(from)) if (AS_IS.test(entry) && !existsSync(join(at, entry))) symlinkSync(join(from, entry), join(at, entry))
}

/// Where an app's exported components are built (its client, as a server builds it), for a scene that names one
/// (`component`) rather than a page: the component alone, drawn in grouped cards, as Settings draws its sections.
export const COMPONENTS = "components"

/// `argv` run in `cwd` once a slot of `jobs` is free. → its exit status and stderr.
const spawned = (argv, cwd) =>
  slot(async () => {
    const made = Bun.spawn(argv, { cwd, stdout: "ignore", stderr: "pipe" })
    const [stderr] = await Promise.all([new Response(made.stderr).text(), made.exited])
    return { exitCode: made.exitCode, stderr }
  })

/// An app's own packages, which its client's package.json names, as a server installs them before it builds the app.
/// → why they didn't install, if they didn't.
async function install(client) {
  const manifest = join(client, "package.json")
  if (!existsSync(manifest)) return
  const about = JSON.parse(readFileSync(manifest, "utf8"))
  if (!Object.keys({ ...about.dependencies, ...about.devDependencies }).length) return
  const made = await spawned(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], client)
  if (made.exitCode !== 0) return made.stderr.trim()
}

/// What a folder is built from: the files git has in it (`tooling/input-hash` and core/ui/build.js's rule), each by its
/// content, so packages installed in it, and what it's built into, are not.
function sources(folder) {
  const listed = Bun.spawnSync(["git", "-C", folder, "ls-files", "-co", "--exclude-standard", "-z", "--", "."], { stdout: "pipe" }).stdout.toString()
  // A folder git doesn't list (`--v8`'s made page, in a folder git ignores) is read as it is.
  const files = listed ? listed.split("\0") : readdirSync(folder, { recursive: true }).map(String).filter((file) => !file.split("/").includes("node_modules"))
  return files.filter((file) => file && statSync(join(folder, file)).isFile()).sort().map((file) => [file, digest(join(folder, file))])
}

/// What `source` builds into `out` as a server builds it (its pages and modules, from its packages, which `client`'s
/// manifest names), kept for every worktree on the machine by everything it reads: `source`'s files, the UI library's
/// build (app.js, and the package versions it asks for), the folder it's said to be in (its sourcemaps name it), and bun.
/// → why it didn't build, if it didn't.
const bundle = (source, out, client = source) =>
  cachedBuild([sources(source), digest(library("build")), relative(root, source), Bun.version], out, async () => {
    const packages = await install(client)
    if (packages) return `its packages didn't install\n${packages}`
    const made = await spawned(["bun", library("build/app.js"), source, out, relative(root, source)])
    if (made.exitCode !== 0) return `didn't build\n${made.stderr.trim()}`
  })

/// `target`'s `client/previews.json`, its scenes by name, with each `{ "$ref": "#/$defs/<key>" }` (JSON Schema's, a subtree or
/// a data URL that several scenes share, said once in the top-level `$defs`) replaced by what it names.
export function previewsOf(target) {
  const read = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {})
  const { $defs: oldDefs = {}, ...old } = read(join(target, "client/previews.json"))
  const { $defs: newDefs = {}, ...made } = v8 ? read(join(target, "v8/client/previews.json")) : {}
  const defs = { ...oldDefs, ...newDefs }
  const scenes = { ...old, ...made }
  if (!Object.keys(scenes).length) return {}
  const expand = (value) => {
    if (Array.isArray(value)) return value.map(expand)
    if (value && typeof value === "object") return typeof value.$ref === "string" ? expand(defs[value.$ref.slice("#/$defs/".length)]) : Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, expand(inner)]))
    return value
  }
  return expand(scenes)
}

/// Builds `target` into `built` as a server builds an app: its packages, its page where one of its scenes draws a page
/// (an app whose scenes are all of components has none, and may have no page at all), what it keeps as it is, and its
/// client into COMPONENTS, with a page beside each module a scene names, that draws it. → why it didn't build, if it didn't.
export async function build(whole, built) {
  const scenes = previewsOf(whole)
  // With `--v8`, what the runtime builds of the app's screens (`page()`): their page and server, made by check/page.ts.
  let target = whole
  if (v8) {
    target = join(dirname(built), "v8-page")
    const made = Bun.spawnSync(["bun", join(root, "core/runtime/check/page.ts"), join(whole, "v8"), target, basename(whole)], { stdout: "ignore", stderr: "pipe" })
    if (made.exitCode !== 0) return `its page didn't make\n${made.stderr.toString().trim()}`
  }
  const ofComponent = (scene) => !!scene && (scene.component || ofComponent(scenes[scene.like]))
  if (!Object.keys(scenes).length || Object.values(scenes).some((scene) => !ofComponent(scene))) {
    const unbuilt = await bundle(target, built, join(target, "client"))
    if (unbuilt) return unbuilt
    servedAsIs(target, built)
  }
  for (const app of new Set(Object.values(scenes).flatMap((scene) => [...(scene.uses ?? []), ...Object.values(scene.opens ?? {})]))) {
    const unbuilt = await usedApp(app, built)
    if (unbuilt) return unbuilt
  }
  const named = [...new Set(Object.values(scenes).map((scene) => scene.component).filter(Boolean))]
  if (!named.length) return
  const at = join(built, COMPONENTS)
  const unbuilt = await bundle(join(target, "client"), at)
  if (unbuilt) return `its components: ${unbuilt}`
  for (const component of named) {
    // Drawn as Settings draws a section: told its screen's own arguments, the device it's on (`device`), and how to go to another (`settings_section`).
    writeFileSync(join(at, `${component}.scene.js`), `import { ListStyle, navigate, render, toolInput } from "/ui/client/ui.js"
import Shown from "./${component}.js"
const first = "${basename(whole)}_${component}"
render(() => ListStyle({ value: "insetGrouped", get children() { return Shown({ get inputs() { return toolInput(first).arguments }, get device() { return toolInput(first).arguments.device }, show: (inputs) => navigate(first, inputs) }) } }))
`)
    writeFileSync(join(at, `${component}.html`), `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<script type="module" src="./${component}.scene.js"></script>
`)
  }
}

/// Where an app another's page uses is built, its client, in the pass's folder beside `built` (`.uses`), once a pass.
export const usedFolder = (built, app) => join(dirname(dirname(built)), ".uses", app)
const usedApps = new Map()
/// Builds an app another's page uses into `usedFolder`, once a pass. → why it didn't build, if it didn't.
function usedApp(app, built) {
  const folder = usedFolder(built, app)
  if (!usedApps.has(folder))
    usedApps.set(
      folder,
      (async () => {
        rmSync(folder, { recursive: true, force: true })
        let client = join(root, "apps", app, "client")
        if (v8) {
          // As the runtime builds its page: its server's tools as calls, made by check/page.ts.
          const source = `${folder}-source`
          const made = Bun.spawnSync(["bun", join(root, "core/runtime/check/page.ts"), join(root, "apps", app, "v8"), source, app], { stdout: "ignore", stderr: "pipe" })
          if (made.exitCode !== 0) return `${app}'s page didn't make\n${made.stderr.toString().trim()}`
          client = join(source, "client")
        }
        const unbuilt = await bundle(client, folder)
        if (unbuilt) return `${app}'s components: ${unbuilt}`
      })(),
    )
  return usedApps.get(folder)
}
