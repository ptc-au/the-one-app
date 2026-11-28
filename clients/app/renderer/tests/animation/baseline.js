// `--against main`: the run of main to compare with, drawn here, where it was drawn by hand on a checkout of main. It's what
// a pass of the same folders and options draws on the commit this branch left main at (the merge base with origin/main),
// checked out (`git worktree`, as the tooling that builds it reads git) into a folder kept for the machine, `~/.cache/the-one-app/baselines/<commit>`, with its UI library
// built once. Every drawing of it is in the screenshot cache (cache.js) by what it was drawn from, so another agent's pass
// of main, or this one a second time, takes seconds, and no checkout of main is ever made, or run, by hand.
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { join, relative } from "node:path"
import { flock, LOCK_EX, LOCK_UN } from "./machine.js"
import { root } from "./options.js"

const KEPT = join(homedir(), ".cache/the-one-app/baselines")
/// How many commits' folders it keeps, the least recently used going first.
const MOST = 3
/// Options that take a value, and the two that aren't passed on as they are: where it draws (`--out`) and what it compares with.
const TAKING = ["--out", "--against", "--hz", "--scene", "--seeds", "--size", "--ssh", "--headless", "--glass", "--atlas", "--generated", "--from", "--jobs", "--notice"]

/// `argv` run in `cwd`, its standard output and error on this process's error, so what a pass prints stays its own.
function run(cwd, argv) {
  const ran = Bun.spawnSync(argv, { cwd, stdout: "ignore", stderr: "inherit" })
  if (ran.exitCode !== 0) throw new Error(`${argv.join(" ")} failed in ${cwd}`)
}

/// The folders of main that `tool`, `screenshot` or `animation`, draws for `targets` (folders of this worktree) and the
/// options this pass has: what it drew, to compare with. → that run's `--out`.
export function baseline(tool, targets) {
  const git = (...args) => Bun.spawnSync(["git", "-C", root, ...args], { stderr: "inherit" }).stdout.toString().trim()
  const commit = git("rev-parse", git("merge-base", "HEAD", "origin/main"))
  const dir = join(KEPT, commit.slice(0, 12))
  mkdirSync(KEPT, { recursive: true })
  const lock = openSync(`${dir}.lock`, "a")
  flock(lock, LOCK_EX)
  try {
    if (!existsSync(join(dir, "ready"))) {
      console.error(`Main at ${commit.slice(0, 9)}, to compare with: checking it out and building its UI library once`)
      rmSync(dir, { recursive: true, force: true })
      run(root, ["git", "worktree", "prune"])
      run(root, ["git", "worktree", "add", "--detach", dir, commit])
      run(join(dir, "core/ui"), ["bun", "install", "--frozen-lockfile"])
      run(join(dir, "clients/app/renderer/tests"), ["bun", "install", "--frozen-lockfile"])
      run(join(dir, "core/ui"), ["bun", "build.js"])
      writeFileSync(join(dir, "ready"), "")
    }
    utimesSync(dir, new Date(), new Date())
    const args = process.argv.slice(2)
    const passed = args.filter((arg, at) => !["--against", "--out"].includes(arg) && !["--against", "--out"].includes(args[at - 1]) && (arg.startsWith("--") || TAKING.includes(args[at - 1])))
    const out = join(dir, `${tool}-${createHash("sha1").update(passed.join(" ")).digest("hex").slice(0, 8)}`)
    const folders = targets.map((target) => relative(root, target)).filter((folder) => existsSync(join(dir, folder)))
    if (folders.length) {
      console.error(`Main's ${folders.join(", ")}:`)
      const ran = Bun.spawnSync(["bun", join(dir, `clients/app/renderer/tests/${tool}.js`), ...passed, "--out", out, ...folders.map((folder) => join(dir, folder))], { cwd: dir, stdout: "ignore", stderr: "inherit" })
      // A pass that fails (main's own, or a scene it hasn't) still drew what there is to compare with.
      if (ran.exitCode !== 0) console.error(`Main's ${tool} pass exited ${ran.exitCode}, which says why above`)
    }
    return out
  } finally {
    flock(lock, LOCK_UN)
    closeSync(lock)
    keep(dir)
  }
}

/// Only the `MOST` most recently used folders stay, never the one just used.
function keep(used) {
  const dirs = readdirSync(KEPT, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(KEPT, entry.name))
  const old = dirs.filter((dir) => dir !== used).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs).slice(MOST - 1)
  for (const dir of old) Bun.spawnSync(["git", "-C", root, "worktree", "remove", "--force", dir], { stderr: "inherit" })
}
