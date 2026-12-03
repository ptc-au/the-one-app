---
name: qa
description: Use before you commit a change, to check it works and doesn't break what it could touch, and whenever you change a screen, which is shown with real pictures before it's called done. The only kept tests are the renderer's and model checks: you check your own change.
---

Check your work with a throwaway check and never commit it. The exceptions are the renderer's tests (`clients/app/renderer/tests`, below) and model checks (`checks/`, below). Use the cheapest thing that shows it works: call the
tool on a local network (`local-network`), open the screen (Screens, below), or run the function in `iex -S mix`
in `core/server/`.

Work out what your change touches, or could touch, including things that look unrelated, and check those too. The skill
`blast-radius` finds what it could break beyond the diff. If
that includes secrets, who may do what, an app's entrypoint reaching another's, or data kept and restored, try to break
it yourself on a local network. You decide the attacks; there is no fixed list.

A change to One Core's or an app's Elixir runs `mix credo` in `core/server/`, which refuses what its checks
(`core/server/credo/`) say, such as a wait without end on another machine. One that asks several servers or devices
is tried with one of them faulted (`local-network`'s Faults).

A failing check is chased until you know why, and reported. Never skip it, loosen it, or commit "a small fix" on a
guess you haven't reproduced.

## Types

A change to `clients/web/host.js` or the window's page (`clients/app/page/`, `host.d.ts` types what both are given)
runs `bunx --package typescript@7.0.2 tsc -p .` in `clients/web` and in `clients/app/page` (after `bun install` in
`clients/web` and in `core/ui`), which must print nothing: fix the type, never `any` or `@ts-ignore`.

## State machines

Changing a pure state machine (a function from a state and an event to the next state), such as the Home Screen's
`apps/home-screen/client/machine.ts`, `clients/cli/src/serving.rs`, the edge's `core/edge/updater/updater.ts` or the
database's `apps/database/server/database/lease.ex`, is checked well by a throwaway property test: random sequences
of events, and after each, what must always hold (one lease holder, no state it can't leave, every event answered).
Use the ecosystem's own: fast-check from a script in your scratch folder (`bun add fast-check` there, importing the
machine by its path), proptest in a `#[cfg(test)]` module with it added to the crate's dev-dependencies, or
StreamData in a script with `Mix.install([:stream_data])`. Like every check here it isn't committed: drop the module
and the dev-dependency before you commit. A sequence it finds that breaks the machine is a bug to fix, and the
shrunk sequence is what the commit says.

## Model checks

Code with a `checks/` folder beside it is model checked: run in every interleaving its steps could have. After any
change to that code, run its checks, and add a scenario for what your change makes possible. Each line says `ok` or
`BROKEN`, with the counterexample to each invariant violated, how many interleavings ran and how long they took; it
exits 1 if any invariant was violated.

Every scenario lets the environment do all it may (`crashes: 1`, `loses: 1`): a server stopping at any step, and an ask of
another service (a bucket write, a D1 statement) lost, its answer lost, held up past its caller's timeout and done
later, or done twice. Its invariant says what a request that stopped, or wasn't answered, may show, as it's unsure what it
did: never a half of what it does. Where every interleaving is more than a few minutes, the scenario bounds how often a
run preempts one request for another (`preemptions`, a preemption bound), saying how long every interleaving would
take. Bound only then: within a preemption bound the model checker can't leave out as many interleavings that end the same, so a bounded scenario often
takes as long as every interleaving does.

Each model checker (`explore.ts` and the Elixir `Explore`, stateless; `states.ts`, explicit-state) searches on every core unless `EXPLORE_THREADS`
says how many: on the shared machine, four, under `systemd-run --user --scope -p MemoryMax=4G -p CPUQuota=400%`.
While you work, `EXPLORE_SIMULATE=<runs>` runs a quick pass of any of them instead: that many random runs of each
scenario, its seed printed (`EXPLORE_SEED=<seed>` runs the same again). It says only that no run broke an invariant,
so run the full search before you commit.
The checks, each with how long it took alone on four:

- A page's calls, retried (`core/ui/src/request.ts`), and its optimistic writes (`core/ui/src/mutation.ts`): `bun tooling/explore/states.ts core/ui/checks/request.ts core/ui/checks/mutation.ts`, 5 s.
- Sign-in's edge (`apps/sign-in/edge`, after `bun install` there): `bun tooling/explore/explore.ts
  apps/sign-in/edge/checks/qr.ts`, about a minute. What ran live is checked against what they ran (trace validation): `bun
  apps/sign-in/edge/checks/trace-validation.ts 24` reads a day of the sign-in edge's requests, calls from other Workers and cron
  jobs from the network's telemetry in GreptimeDB (each says its statements, `one.statements`) and says which requests, and which two that ran at
  once on a table, the checks never ran alike: add a scenario for each that matters.
- Whether a database's next log entry is surely absent, as a write of it signed lands whenever the bucket's clock takes
  it: `bun tooling/explore/explore.ts core/edge/checks/absent.ts` (after `bun install` in `core/edge`), a few seconds.
- The client's poll for its code's answer (`core/client/src/poll.rs`): `nice -n 10 cargo test -p client --test poll -j
  4`, with Stateright.
- Encryption's slots for a person's key and which servers open what's encrypted: `elixir
  apps/encryption/server/checks/keys.exs`, a few seconds.
- The bucket's conditional writes, as a write sent again after it may have landed: `elixir
  core/server/checks/bucket.exs`, a few seconds.
- A database's lease and log (`apps/database/server/database/lease/rules.ex`, `log.ex`): `elixir
  apps/database/server/checks/lease.exs`, a few seconds: two servers writing the log's next entry in every interleaving, then a
  caller asking the server that lost the lease after the other wrote, with what it has seen (`_meta.session`) and
  without, which must violate an invariant, or the check couldn't tell, then two servers opening a database whose lease was handed on,
  then a server overloaded or not, or the network's beside its person's own, handing it on as each reads the other's
  load, right, stale or changing, and one that follows it looking at the log before it passes a call to one that would
  have handed it on.
  What ran live is checked against them (trace validation): `elixir apps/database/server/checks/lease.exs trace-validation 24` reads a day of
  each server's lease decisions (`database lease <rule>`) from the network's telemetry in GreptimeDB and runs each through `Rules` again, saying
  each decided otherwise, each log entry two servers read as naming different servers (which conditional writes rule
  out), and each value no scenario gives an invariant.
- The network's update (`core/edge/updater/rules.ts`): `bun tooling/explore/states.ts core/edge/checks/update.ts`,
  about 6 minutes (below); and what a server does as it's told (`OneCore.Release.decide/5`): `elixir
  core/server/checks/release.exs`, a few seconds. What ran live is checked against both (trace validation): `bun
  core/edge/checks/trace-validation.ts 24` runs a day of the updater's steps (`network update update` and `expire`) through
  `rules.ts` and `update.ts`'s invariants and assumptions, and `elixir core/server/checks/release.exs trace-validation 24` each server's
  decisions (`server update decide`) through `decide/5`, each saying what decided otherwise, violated an invariant, or was
  given what the check's fakes never give. Each takes the network's command last (`ptc` for PTC's; `one` if left out),
  as does the lease's.
- An app's timers set, moved and taken away as a schedule's call removes the alarms that fired, so none is left with
  nothing to fire it: `elixir apps/database/server/checks/timers.exs`, about a minute.
- Permissions' transfer, cut short and asked again: `elixir apps/permissions/server/checks/transfer.exs`, a few seconds.
- A backup made while Recently Deleted purges, then restored: `elixir apps/backups/server/checks/restore.exs`,
  about half a minute.
- Two servers making one scheduled call at once, as one that took a database's lease does: `elixir
  apps/sign-in/server/checks/notify.exs`, a few seconds.
- An event's webhook deliveries and the apps hooking into it, with a server stopping anywhere, a hook raising and a
  hook that's slow, which no call that emitted the event waits for: `elixir core/server/checks/events.exs`, a few
  seconds.
- Board's task claims as a clock passes a lease: `elixir apps/board/server/checks/claims.exs`, a few seconds.
- A hook and a tool call passing their call to the server holding their database's lease as it stops and comes back,
  with a task the tool started beside them, on the real `OneCore.Call` and `OneCore.Hooks`: `elixir
  core/server/checks/hooks.exs`, a few seconds.
- Which backup is the one under way at a destination, as another server, whose clock runs at any rate, takes it over:
  `elixir apps/backups/server/checks/claim.exs`, a second.
- Which server a call the edge passes on pings first (`core/edge/relay/route.ts`), and where a server passes it, as
  servers (a laptop among them) go off, to sleep, slow, or busy, and say they're overloaded or not, right or stale:
  `bun tooling/explore/states.ts core/edge/checks/route.ts`, a few seconds.
- The network's update (`core/edge/updater/rules.ts`), each server its real `one serve` record and steps
  (`clients/cli/src/serving/record.rs`, which the check builds for WebAssembly as it starts), as servers stop, hang,
  lose a report or fail an update at any step: `bun tooling/explore/states.ts core/edge/checks/update.ts`, about 6
  minutes, each of its threads holding about 450 MB.
- One Core's pure modules: `elixir core/server/checks/pure.exs`, a second.
- An app's deploys, roll backs and prunes in the bucket: `elixir core/server/checks/deploys.exs`, a few seconds; each
  `MUTANT` its header names must say BROKEN.
- The edge's minute of spans, each kept once in the bucket: `bun tooling/explore/explore.ts
  apps/greptimedb/edge/checks/alarm.ts` after `bun install` in `apps/greptimedb/edge`, a few seconds.

An Elixir check installs the model checker as a Mix package (`Mix.install([{:explore, path: …"tooling/explore"}])`; another
repo's check installs it from git, as `Explore`'s doc says) and loads only the files it runs, over the model
checker's fake bucket (`core/server/checks/explore/bucket.ex`) and its SQLite fake of an app's database
(`Explore.Database`), an environment's setup that calls the code it checks done once and restored for each later run
(`Explore.once/1`); where a step calls another part (another app), that part comes in as a function the check fakes. A sleep
(`Bucket`'s backoff) is a step that goes whenever the model checker chooses, and the time the code reads is stopped until a
scenario moves it (`clock.jump` in TypeScript, `Explore.jump/1` in Elixir), so no check waits for real and every run
reads the same time. A scenario is requests that run at once, what the environment may do, and an invariant that must
hold after every interleaving (`tooling/explore/explore.ts` and `Explore` say how). A run must go the same each time it's replayed: a
random value or the time in a step's label, or one drawn with `:crypto` where `:rand` would do, makes the model checker stop,
saying where a replay went otherwise.

A module that holds an area's decisions as step functions says it's pure: `@moduledoc pure: true` in Elixir, a
`// @pure` line atop the file in TypeScript and Rust. It does no I/O itself (no other process, shared state, file,
socket, clock or randomness): it returns what to do, and is handed what came back. Its area's checks refuse one that
does I/O. An Elixir check loads what it runs with `Explore.require/2`, which reads each pure module's calls
from its BEAM imports table, as Erlang's `xref` does (apps aren't built by Mix, so `mix xref` doesn't see them);
`explore.ts` reads the imports and globals of each pure file in the area of the checks it runs; a Rust crate's checks
run `tooling/explore/pure.rs` over its `src/` (the `pure` test). The environment keeps only the assumptions in its `checks/assumptions.ts` or `assumptions.exs`: one you add
needs the link to the doc that makes it.

## Screens

UI work is shown with real pictures of the real app, never described. Pictures are for checking your own change:
take the few that check it, not every size and theme, a before only where judging it needs one, and where motion
is what changed, its filmstrip and curve (Animation tests, below). A change that goes live in seconds, as an app deploy does, is seen live.
A phone-sized desktop window (390×844) shows most screen changes; build for a phone or simulator only when the change
is about that platform. Save pictures in your scratch folder, never in the repo, and look at each before
you show it. Screen wording and look follow `DESIGN.md`: read the section of the screen you change first.

### Screenshot tests: every UI change

The renderer's tests are kept in `clients/app/renderer/tests`, the one exception to "no kept tests" (AGENTS.md): a
subtle pixel bug only a picture comparison finds. A screen's states are scenes (the gallery's, a component's in
`clients/app/renderer/tests/gallery/*.scenes.tsx`) or previews (an app's, in `apps/<app>/client/previews.json`, what each
screen shows with what it's given, as SwiftUI and Compose have them; the format is `screenshot.js`'s header). What several
scenes share, a subtree or a data URL, is said once in the file's top-level `$defs` and used as `{ "$ref": "#/$defs/<key>" }`,
JSON Schema's form; readers go through `previewsOf` (`tests/animation/pages.js`). No network
is needed to see either. A change that makes a screen, or a state of one, adds its preview. An app's previews hold no
expectations of its own: the renderer's tests run over every one. Every change to how something looks runs, in
`clients/app/renderer/tests`, after `bun build.js` in `core/ui`:

    bun screenshot.js --release --against main --out <scratch>/after [<folders>]

Main passes every scene and check, and every motion but two of the Launcher's (a trackpad's swipe draws the owner pill
in the panel's corner; a wheel's notch skips the refresh after it), so another failure is your change's, and no pass of
main is made to prove it isn't. `--against main` draws main's pictures itself, of the same folders, at the commit your branch left main at
(`animation/baseline.js`: a git worktree kept for the machine, its UI library built once), and compares with them;
what main drew before is in the cache, so it takes seconds. Name no folders and a pass draws only those what changed
since your branch left main can draw differently (`git diff` from their merge base, uncommitted too,
`animation/changed.js`): every one for a change to the renderer, its tests or the UI library, else the gallery's, or
an app's client's own and those of the apps whose previews `uses` or `opens` it (Settings draws Sign In's screens); it
says which on stderr as it starts, and `--all` draws every one. A folder is named as `settings`, `gallery` or a path,
from any directory, and a pass says every 10 s how many runs are done, running and waiting for a core. Run every
folder once, with `--all`, at the end of a change to the renderer or the UI library, never after each step: a change
to one app's client is checked in its own folder (about 20 s with its checks and motions).

It draws every scene and preview, or those of the folders named, on a native host by the headless renderer, which it
builds, or takes the one any worktree on the machine built from the same (`tooling/cached-build`; `--release` for a
release build: a debug build draws several times slower), on the machine's
GPU (the Linux machine's RTX 5070 Ti; lavapipe where there's none): every one of 300 in about a minute and 4 CPU-minutes,
each drawn twice, and in 2 seconds where each was drawn before (23 Nov). Like animation.js, it
runs headless renderers side by side, at most half the machine's pool (8 on the Linux machine), and says
what it found in the same order whatever finished first; `--jobs <n>` sets how many. The pool is the machine's, shared by
every pass any agent runs, as make's jobserver is (`animation/machine.js`: a core each, 16 there), so three agents' passes
take turns rather than load it to 50. A screenshot drawn from the same headless renderer, page, UI library, answers and
requests as one any worktree drew before is taken from `~/.cache/the-one-app/screenshots` (`animation/cache.js`, 2 GB, the least
recently used going), so main's "before" is drawn once for every agent, and a pass after a change draws only what it changed;
what the rules said of each is kept beside it (`judged`), so what was drawn before isn't judged again. Each app's built page is kept there too, by its files, the UI library's build and bun's version, so it isn't built again. Each is a persistent worker
(`--persistent_worker`, Bazel's protocol) that keeps its GPU and draws one run after another, every run else its own;
together, whoever started them, they have at most 40% of the machine's memory (systemd's `headless.slice`, at CPU weight 10 as batch work). `--lavapipe` draws on Mesa's lavapipe, on the CPU, instead: the second
GPU, whose frames must agree with the first's (within 0.1% on 22 Nov), run once at the end of a change to the renderer,
not every time. Compare only runs made on the same GPU. What counts is **what changed since `--against`** on our renderer
(`changed.png`, drawn where they differ): a tree that changed, or pictures more than 2% apart, is looked at. A difference that's meant is said
in the commit; one that isn't is fixed. Our renderer is the reference, judged against DESIGN.md (Raycast-inspired), not
the browser: it draws the web too. A native host that hasn't the runtime version the UI library needs draws nothing, which it says.
Every scene and preview is held to the same rules too, whatever its page (`rules.js`, and `core/ui/lint-tokens.js` for the colours
styles give words): a kind of bug found once in one gets a rule there, with any exception named and why, not a
check of that one alone.

### Checks: every change to the UI library or the renderer

A change under `core/ui/` or `clients/app/renderer/` runs the checks before it's committed, in `clients/app/renderer/tests`, after `bun
build.js` in `core/ui` (a minute and a bit for all 891 on
the Linux machine, 8 headless renderers at once; a debug build takes several times as long, so name the folders your change
can touch while you work). Each check's verdict is kept in the screenshot cache by its run (renderer, page, scene, seed, theme)
and what judges it, so a pass over what already passed, as on main, takes 3 s, and only a check that failed runs again:

    bun animation.js --checks --release [<folder>…]
    bun animation.js --checks --release --dark [<folder>…]
    bun animation.js --generated 4 --release
    bun animation.js --generated 4 --release --dark

A scene that opens and shuts a sheet, menu, dialog or screen has `repeats` (a check's steps): `--checks` plays it 100 times and fails if the screen's tables (`counts`), the GPU's or the JS heap grew, as `bun animation.js --checks --scene "A sheet opened"` plays one alone.

A change to an app's client, or to the UI library, also loads its previews in every interleaving their answers may come
(about half a second a screen, a few seconds an app, and seconds again from the cache), and what it shows meanwhile must
not move, flash, wait for ever or take a press somewhere else (animation/loading.js says each rule and where it's from):

    bun animation.js --loading --release [<folder>…]

A gallery scene's `checks` (the `CheckStep` type in `core/ui/src/types/ui.d.ts`) are what people do with it and what must
hold, as the UI SDK's own tests have them, played on the headless renderer's window, a fake platform's under the loop
every host's windows run, once as it is and again with seeds that make it adversarial (refreshes late, input as
things move, presses held as long as a person's). A failure says its seed; a fix keeps it in the scene's `seeds`. Every scene at rest is drawn the same moved by whole device pixels too.
`--generated` plays pages no app draws (random cards, shadows, glass, lists, transforms and text, changing under random
drags or a wheel), every frame against the same drawn whole and moved, as other people's apps will draw what the
gallery doesn't: a seed that fails plays again alone with `--generated 1 --from <seed>`. A
component or primitive changed or added gets checks for what it promises, ported from its upstream file's tests where
it's copied from the UI SDK. A bug a device showed that the checks passed is the tests' too: make a check fail on
it first (a scene shaped like where it happened), say why the tests missed it, then fix both.

### The web

The check every change runs is the native pass above: our renderer draws the web too, so a change's web pictures are its
native ones (Andre, 23 Nov). `--web` draws each scene on the web as well, in headless Chromium (Playwright's, which
`bunx playwright-core install chromium` fetches where it's missing), on the machine's GPU, and compares `web.png` with
`native.png`: a tool for debugging the web client itself, on the scenes it's about (`--scene`), never a routine check.

### Mutants: every change to the renderer's tests

The checks are shown to work by putting back the bugs we've had, one at a time, and seeing a check fail on each, as
mutation testing does (cargo-mutants, Stryker):

    bun mutants.js [<mutant>…] [--light | --dark]

Each mutant is a bug planted where it was, behind `ONE_MUTANT=<name>` (`renderer::mutants`), which only the headless renderer's
builds have; each plays only the scenes, motions and checks that could show it, after a baseline run
of them with none. It says which it caught, by which check, and which it missed (`--list` lists them). A change to the
headless renderer, animation.js, screenshot.js or a check runs it, and must miss none. A bug a device found that the tests
missed gets a mutant beside the check that now catches it.

### Animation tests: every change to how something moves

What moves under a finger or a pointer (a drag, a swipe, a sheet pulled, a list flung or pulled past its end) and how
it springs is played headless, through the real gesture and spring code, on a paused clock, at 60 and 120 Hz, in a
few seconds: give the gallery scene that shows it `motions` (the `Motion` type in `core/ui/src/types/ui.d.ts`), then, in
`clients/app/renderer/tests`, after `bun build.js` in `core/ui`:

    bun animation.js --release --against main --out <scratch>/after [<folder>…] [--watch]

(every motion in about 20 seconds) and the same again with `--dark` (an `--out` of its own): a frame drawn on what was kept is checked against the same
drawn whole, and a light card on a near-white page leaves little to be wrong by, so on 22 Nov partial redraws that
passed in light failed 4 motions in dark.

Each motion gets a filmstrip, a position-over-time curve beside the finger's and before's, and the frames that went
over their budget, and how many frames each tier of device in `clients/app/renderer/tests/devices.json` would drop (with `--release`,
whose CPU times are a shipped build's); `index.html` there is the contact sheet. `bun calibrate.js` measures a real
device's GPU against the same work, keeping what it found there. `--watch` plays them again as you edit. A live window
takes the same `replay` through the inspector.



On a computer every app's page opens as a native window: drive it with the inspector (Native windows, below). A
screen's states with no network → `bun screenshot.js` (above): before against after.

### Native windows

An app's window is drawn natively by the launcher's process, so WebDriver doesn't reach it: drive it with the
inspector, which every native window answers (`clients/app/renderer/src/inspect.rs` is its
protocol). Find nodes by role and text, tap, type, `settle`, then `snap`, never a sleep:

- Offscreen, the same on every run, with no network: `bun dist/build/app.js apps/<app>/client <out>` in `core/ui`
  (after `bun build.js`), then `cargo run -p renderer --example headless --features fake -- <out> <png> <json>
  --ui core/ui/dist/client --answers <answers.json> --requests <requests.jsonl>`, its header says how. Its clock is
  paused: `clock` `step` moves it.
- On Windows (the Surface, `one remote-shell` with `--device surface`, which runs in the logged-in session, waits, and
  copies files: `upload`, `copy`): build with `cargo xwin build --target x86_64-pc-windows-msvc` (the
  headless renderer as `--example headless --features fake`, the app as `-p one`) and upload it to a folder of your
  own in `%TEMP%`; the headless renderer runs as it is (Direct3D 12 draws offscreen without a desktop). The app's
  windows are drawn in that session too: start it there detached, with its output redirected (`start /b <program>
  >out.log 2>&1`, with `ONE_HOME` set in the command), and a second `one.exe one:<app>` with the same `ONE_HOME` hands
  it the link. A local
  network's edge is on this machine's localhost: `ssh -N -R <port>:localhost:<port> surface` puts it at the same
  address there. Its screen is often locked: `computer-use screenshot` with the window's `pid` and `window_id`
  still pictures it. Delete the folder and the debug build's `%LOCALAPPDATA%\app.theone.client.dev` after.
- In the app on a local network (about 9 s to a picture), with your worktree's build, `target/debug/one` (the
  `one` on your PATH is the live release, which hasn't your change; the app and the CLI are that one program):
  start `openbox` and `target/debug/one one:<app>` in a desktop of your own, so nothing is shared with other agents and nothing is left
  running (`ONE_HOME=<folder>/client ONE_AS=owner dbus-run-session -- xvfb-run -a -s "-screen 0 1280x900x24" sh -c
  'openbox & target/debug/one one:<app>'`: without a window manager the launcher loses its focus as it resizes and
  puts itself away, and without `dbus-run-session` GTK waits half a minute), then call its tools as that user:
  `target/debug/one inspector windows`, `… inspector tap --text …`, `… inspector settle`, `… inspector snap >
  <scratch>/<name>.png` (stdout is the PNG, the window's own size,
  1024×720 at first). They reach the window through the launcher, as an agent on another device does: it draws every
  native window itself.

### The app around its windows: every change to `clients/app/src/`

What a device does with the app itself, not one page (its launcher, an app's window opened, closed and opened
again, a second start, an update's restart, pages gone stale as it starts) is checked by a throwaway check: the app
on a local network of your own (`local-network`), in a desktop of your own (Native windows, above), driven with the
inspector and capped as every process an agent starts on a machine others share is (one render grew to 28 GB and froze
the whole container, 21 Nov). Nothing of it is kept. A bug a device found there is reproduced first, then fixed.

### Android

An emulator with the AVD `one-phone` (Android 36, x86_64, KVM) is set up here:

    ~/Android/Sdk/emulator/emulator -avd one-phone -no-window -no-audio &
    adb install -r <the APK `cargo tauri android build` says it made>
    adb exec-out screencap -p > <scratch>/<name>.png

How to build the APK is in `clients/app/README.md`. Rust alone checks for Android with the NDK's compilers on `PATH`:
`PATH=~/Android/Sdk/ndk/<version>/toolchains/llvm/prebuilt/linux-x86_64/bin:$PATH cargo check -p renderer --target
x86_64-linux-android`. In a worktree that hasn't built yet, run `tooling/copy-build --android` first
(Cargo's Android target, Gradle's build folders and the generated project come from the worktree that built an APK last, so the
build is about a minute, not minutes); sccache and `~/.gradle` are already shared by every worktree. A new AVD's Chrome asks to
sign in and about notifications the first time it opens, and ignores its command-line file (`--disable-fre`) on a phone that
isn't debuggable: tap "Use without an account" and "No thanks" once (find them with `adb shell uiautomator dump`), and the
AVD keeps that. A phone's app needs a network's address
(the one `tooling/network` prints, in its home's `network` file: `clients/app/README.md`); `adb reverse tcp:<port> tcp:<port>` makes
the emulator's `localhost:<port>` this machine's. Stop the emulator when you're done (`adb emu kill`).

A debug build's app is a WebView that takes CDP: `adb forward tcp:0 localabstract:webview_devtools_remote_$(adb
shell pidof app.theone.client)` gives the port, `/json` there its page, and an app's frame is in `Page.getFrameTree`.
That's how touch and a second finger reach it (`Input.dispatchTouchEvent`); `adb shell input` has one finger.

### iPhone simulator

On the Mac (the `iphone` skill for ssh), build with `--target aarch64-sim --debug`, then:

    xcrun simctl boot "one throwaway iPhone"
    xcrun simctl install booted <the .app>
    xcrun simctl launch booted app.theone.client
    xcrun simctl io booted screenshot <file>.png

`scp mac:<file>.png` brings the picture back. Shut the simulator down after (`xcrun simctl shutdown booted`).

The app keeps its client in its App Group, which the simulator gives it, so `main.mm` sets `ONE_HOME` to that and
`SIMCTL_CHILD_ONE_HOME` changes nothing. To open it on a network of your own, set aside what's in
`xcrun simctl get_app_container booted app.theone.client group.app.theone.client`, put your client's `key` and
`network` there, make the network's address the Mac's too (`ssh -N -R <port>:localhost:<port> mac`), launch with
`SIMCTL_CHILD_ONE_AS=owner`, and put back what was there after. `axe tap -x <x> -y <y> --udid <udid>` taps, in points. `axe swipe` and drags need `--delta 4` to move like a finger: its default
steps of 50 px look like a velocity bug in any gesture.

## Mistakes already made

- Pictures in the web client (`clients/web`) in Chrome: a browser signs in with a passkey and holds nobody's key, so
  the Vault and what's encrypted don't open there as they do in the app.

- Checking again after rebasing onto other people's unrelated commits.
- A check that read a log before the process had created it, and failed for that. Follow a log with `tail -F`, as
  `tooling/network` does, never by reading it once.
- Merging a fix whose check was failing, on the guess that the check was wrong.
- Reproducing a reported bug in your own setup when it only happens in the reporter's: half an hour at the default
  text size for a bug that showed only at the owner's. Start with their exact device, size, text size and build.
