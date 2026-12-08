// A motion played on a scene, and a round of them over folders.
import { PNG } from "pngjs"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { basename, join, relative } from "node:path"
import { against, glass, keeping, only, out, present, rates, root, ssh } from "./options.js"
import { build, pageFolder } from "./pages.js"
import { costlier, device, devices, hostScore, judge } from "./tiers.js"
import { presentThere, run, scenesOf } from "./headless.js"
import { finger, ios, moves, projected, selector, single, travel } from "./gesture.js"
import { wordsApart } from "../rules.js"
import { requests, unlike as unlikeAfresh } from "./judges.js"
import { apart, arrives, contactSheet, curve, cut, differs, dips, filmstrip, lull, rect, sharpness, strayInk } from "./output.js"

/// How long a mouse wheel's notch eases what it scrolls, as the renderer has it (`NOTCH_MS` in view/bounce.rs).
const NOTCH_MS = Number(readFileSync(join(root, "clients/app/renderer/src/view/bounce.rs"), "utf8").match(/const NOTCH_MS: f64 = ([\d.]+)/)[1])


/// `replay` with each frame's picture, its own and its nodes written in `folder`'s `frames` as it's drawn, where the
/// headless renderer runs here: its reply held them all, which ran a long motion out of memory (L90).
const written = (replay, folder) => (ssh ? replay : { ...replay, frames: join(folder, "frames") })

/// A replay's `frames`, each with its picture (`png`), its own (`own`) and its nodes read from `folder`'s `frames` as
/// they're asked for, never all held at once: those a device's reply held (`--ssh`) are written there first.
function onDisk(frames, folder) {
  mkdirSync(join(folder, "frames"), { recursive: true })
  return frames.map((frame, n) => {
    const file = (suffix) => join(folder, "frames", `${String(n).padStart(3, "0")}${suffix}`)
    const parts = [["png", ".png", (bytes) => bytes.toString("base64")], ["own", "-own.png", (bytes) => bytes.toString("base64")], ["nodes", "-nodes.json", (bytes) => JSON.parse(bytes)]]
    for (const [key, suffix, read] of parts) {
      if (key in frame) {
        writeFileSync(file(suffix), key === "nodes" ? JSON.stringify(frame[key]) : Buffer.from(frame[key], "base64"))
        delete frame[key]
      }
      if (existsSync(file(suffix))) Object.defineProperty(frame, key, { get: () => read(readFileSync(file(suffix))), enumerable: false })
    }
    return frame
  })
}

/// How the display's link ticks at `hz`, as a real one: a Mac's starts three refreshes after it's asked for frames,
/// a ProMotion display's (120 Hz, a Mac's or an iPhone's) stops for four once it's ticked eight, as if idle, and
/// Windows' compositor clock says each refresh up to half a ms late, as its thread wakes (a Surface's, 22 Nov). The
/// loop's own clock stands in for it meanwhile.
const link = (hz) => ({ starts: 3, late_ms: 0.5, ...(hz > 60 ? { pauses: [8, 4] } : {}) })

/// A motion played at `hz` on a scene: its frames, filmstrip and curve kept in `folder`. → what it says, and its row in
/// the contact sheet.
/// How long after the last icon of a closing folder lands its captions may be missing, in ms.
const NAMED_WITHIN_MS = 100

async function play(built, scene, name, motion, hz, folder) {
  mkdirSync(folder, { recursive: true })
  const at = pageFolder(built, scene.page, folder, scene.uses)
  const { moves: stretches, lift, trace } = moves(motion.gesture)
  const events = trace && JSON.parse(readFileSync(join(scene.from, trace), "utf8"))
  // The scene's taps, each settled, then what the motion does first (`before`), at its own times, as a person would.
  const taps = [...scene.taps.flatMap((tap) => [tap.key ? { op: "key", ...tap } : tap.type ? { op: "type", text: tap.type } : { op: "tap", ...selector(tap) }, { op: "clock", step: 1000 }]), ...requests(motion.before ?? [], scene.from, scene.answers).map(({ request }) => request)]
  if (present) {
    if (hz !== device.hz) return { said: `  ${hz} Hz: the device's display is ${device.hz} Hz` }
    // What a computer's window plays as a person would, at its times, its taps first, each settled: a wheel's notches and the pointer's moves, or a
    // press held where `from` is, or dragged from there as far as its moves go.
    const fingers = events?.some((event) => event.kind === "touch")
    if (scene.touch || fingers || motion.frameMs || motion.reducedMotion) return { said: `  ${hz} Hz: ${scene.touch || fingers ? "a finger's, which a computer's window doesn't take" : motion.frameMs ? "paced as a loaded device's" : "with less motion"}, which only the headless renderer plays` }
    const [dx, dy] = stretches.reduce(([x, y], stretch) => [x + (stretch.dx ?? 0), y + (stretch.dy ?? 0)], [0, 0])
    const ms = stretches.reduce((sum, stretch) => sum + stretch.ms, 0)
    const played = events
      ? events.flatMap((event) => (event.kind === "wheel" ? [{ at: event.ms, op: "scroll", x: event.x, y: event.y, dx: event.dx, dy: event.dy, notchesX: event.notchesX, notchesY: event.notchesY }] : event.kind === "move" ? [{ at: event.ms, op: "hover", x: event.x, y: event.y }] : []))
      : [dx || dy ? { at: 0, op: "drag", ...selector(motion.from), dx, dy, ms } : { at: 0, op: "tap", ...selector(motion.from) }]
    const answers = { ...scene.answers, "ui/initialize": scene.answers?.["ui/initialize"] ?? { hostContext: { link: scene.link, containerDimensions: { width: scene.size[0], height: scene.size[1] }, deviceCapabilities: { touch: scene.touch, hover: !scene.touch }, ...(scene.os ? { os: scene.os } : {}) } } }
    writeFileSync(join(folder, "answers.json"), JSON.stringify(answers))
    const shown = await presentThere(at, folder, scene, played, taps.filter((tap) => tap.op !== "clock"))
    // A window the display doesn't show (it's off, or another window is over it) takes no time to present, where one
    // shown takes a few tenths of a ms (a Surface's 0.3 to 0.55 at its 95th percentile), and its frames come every
    // other refresh: what it says isn't what a person sees, so it says nothing.
    const unseen = shown.said.length > 0 && shown.said.every((round) => round.present_ms < 0.05)
    if (unseen) {
      process.exitCode = 1
      writeFileSync(join(folder, "presented.json"), "[]")
      return { said: `  ${hz} Hz presented FAILS: its window wasn't shown (no frame took any time to present: the display is off, or another window is over it)` }
    }
    writeFileSync(join(folder, "presented.json"), JSON.stringify(shown.said))
    const said = (value) => `${value} ms`
    const lines = shown.said.map((round, n) => `  ${hz} Hz presented, motion ${n + 1}: ${round.frames} frames, p95 painting ${said(round.paint_ms)}, drawing ${said(round.draw_ms)} (waiting for an image ${said(round.acquire_ms)}, submitting ${said(round.submit_ms)}, presenting ${said(round.present_ms)}), GPU ${said(round.gpu_ms)} (median ${said(round.gpu_median_ms)}), ${round.long} refreshes missed, render passes p95 ${round.passes} (most ${round.most_passes})`)
    if (!shown.said.length) lines.push(`  ${hz} Hz presented: nothing said: ${shown.stderr.trim().split("\n").at(-1)}`)
    const memory = shown.stderr.split("\n").map((line) => line.trim()).filter((line) => line.startsWith('{"memory"')).map((line) => JSON.parse(line).memory.gpu).at(-1)
    if (memory) lines.push(`  ${hz} Hz presented, the GPU at its end: ${memory.encoders} command encoders, ${((memory.reserved ?? 0) / 1e6).toFixed(1)} MB reserved (${((memory.allocated ?? 0) / 1e6).toFixed(1)} MB allocated)`)
    if (shown.failed) {
      process.exitCode = 1
      lines.push(`  ${hz} Hz presented FAILS: ${device.name}'s frames took longer than its ${(1000 / hz).toFixed(1)} ms refresh`)
    }
    return { said: lines.join("\n") }
  }
  // Where what it opens should first be drawn: what `opensFrom` names, before the press.
  const origin = motion.opensFrom && { op: "query", ...selector(motion.opensFrom) }
  const replay = { op: "replay", ...(motion.from ? selector(motion.from) : {}), ...(events ? { events } : { moves: stretches, lift }), hz, snap: true, ...(motion.follow ? { track: selector(motion.follow) } : {}), ...(motion.once ? { count: { ...selector(motion.once), includeHidden: true } } : {}), ...(motion.shows ? { shows: { ...selector(motion.shows), includeHidden: true } } : {}), ...(motion.holds ? { holds: { ...selector(motion.holds), includeHidden: true } } : {}), ...(motion.named ? { named: { ...selector(motion.named), includeHidden: true } } : {}), ...(motion.apart ? { apart: { ...selector(motion.apart), includeHidden: true } } : {}), ...(motion.frameMs ? { frame_ms: motion.frameMs } : {}), ...(ssh ? {} : { whole: true, nodes: true }), link: link(hz) }
  rmSync(join(folder, "frames"), { recursive: true, force: true })
  // Then, at rest, the frame it ends on is the one drawn afresh, with nothing kept and no surface (`fresh`): a surface
  // drawn wrong only once something scrolled (a card's list's rows shown past its box, 23 Nov) passed every frame drawn
  // whole, which draws from the same surfaces, and the scene's own fresh check, before the scroll.
  const ran = await run(at, folder, { ...scene, reducedMotion: motion.reducedMotion, hz }, [{ op: "clock", step: 1000 }, ...taps, ...(origin ? [origin] : []), written(replay, folder), ...(ssh ? [] : [{ op: "fresh" }])])
  const answer = ran.answers.at(ssh ? -1 : -2)
  if (ran.failed || !answer?.result) {
    process.exitCode = 1
    return { said: `  ${hz} Hz FAILS: ${answer?.error ?? ran.said.split("\n").at(-1)}` }
  }
  const { budget_ms: budget, over, leaving } = answer.result
  const frames = onDisk(answer.result.frames, folder)
  // Whether its frames wait for its page's JS: a wheel's notches and the pointer moving don't, as a window scrolls them
  // at once, as a browser's compositor does (`Windows::waits`); a press, a key or a finger does.
  const waits = !events?.every((event) => ["wheel", "move"].includes(event.kind))
  const [way, values] = travel(frames)
  // Whether a mouse wheel's notches scroll it, which this machine's headless renderer eases (`Screen::wheel_scroll`): not
  // what turns a page a notch itself, as the launcher's pages do.
  const scrolls = (frame) => frame.scroll && (frame.scroll.x !== frames[0].scroll?.x || frame.scroll.y !== frames[0].scroll?.y)
  const eases = !ssh && !motion.reducedMotion && Boolean(events?.some((event) => event.kind === "wheel" && (event.notchesX || event.notchesY))) && frames.some(scrolls)
  const light = frames.map(({ width, height, unlike_whole, ...frame }) => ({ ...frame, ...(unlike_whole ? { unlike_whole: unlike_whole.map(({ whole, presented, ...unlike }) => unlike) } : {}) }))
  const beforeAt = against && join(against, relative(out, folder))
  const before = beforeAt && existsSync(join(beforeAt, "frames.json")) ? JSON.parse(readFileSync(join(beforeAt, "frames.json"), "utf8")) : undefined
  const beforeTravel = before && { frames: before.frames, values: travel(before.frames)[1] }
  writeFileSync(join(folder, "frames.json"), JSON.stringify({ hz, budget, way, frames: light }))
  const apple = ios(frames, way, values, stretches)
  writeFileSync(join(folder, "curve.svg"), curve(frames, way, values, stretches, budget, beforeTravel, apple))
  filmstrip(frames, join(folder, "filmstrip.png"))
  const worst = Math.max(...frames.map((frame) => frame.paint_ms))
  const script = Math.max(...frames.map((frame) => frame.script_ms ?? 0))
  const rest = frames.at(-1).at
  const said = [`  ${hz} Hz: ${way} ${Math.round(Math.max(...values.map(Math.abs)))} pt, at rest after ${Math.round(rest)} ms (${frames.length} frames${motion.frameMs ? `, one each ${motion.frameMs} ms` : ""}), ${over} over its ${budget} ms budget, the worst ${worst} ms painting and ${script} ms of JS, in ${Math.round(ran.ms)} ms`]
  // What fails it: anything it took out still drawn once it's settled, and glass it should keep blurred drawn plain.
  const failed = []
  if (leaving) failed.push(`${leaving} taken out still drawn going once it settled`)
  const afresh = !ssh && unlikeAfresh(ran.answers.at(-1), folder)
  if (afresh) failed.push(`at rest, ${afresh}`)
  // Every frame, drawn only where it changed on what was kept of the frames before, is the one drawn whole, within a
  // level: the frame drawn whole beside it as `frames/<n>-whole.png`.
  const unlike = frames.findIndex((frame) => frame.unlike_whole)
  frames.forEach((frame, n) => frame.unlike_whole?.forEach(({ whole, window }) => writeFileSync(join(folder, "frames", `${String(n).padStart(3, "0")}-whole-${window}.png`), Buffer.from(whole, "base64"))))
  // No two words in sight drawn over each other in any frame, as at rest (rules.js), as a large title over a bar's while
  // it collapses (L24) or a folder's names twice over as it opens (L37) were.
  const crossed = frames.map((frame, n) => ({ n, said: frame.nodes ? wordsApart(frame.nodes) : [] })).find((frame) => frame.said.length)
  if (crossed) failed.push(`at frame ${crossed.n + 1} (${frames[crossed.n].at} ms) ${crossed.said[0]}${crossed.said.length > 1 ? `, and ${crossed.said.length - 1} more` : ""}`)
  if (unlike >= 0) failed.push(`${frames.filter((frame) => frame.unlike_whole).length} frames differ from the same drawn whole, the first frame ${unlike} (${frames[unlike].at} ms): ${frames[unlike].unlike_whole.map(({ window, differ, most, box, sizes }) => (sizes ? `window ${window} drawn at another size` : `window ${window} in ${differ} pixels, by up to ${most} levels, from ${box.x},${box.y} ${box.width}×${box.height} px`)).join("; ")}`)
  // With less motion what moves fades instead, as iOS's Reduce Motion has it: no frame cuts more of the window than a fade
  // does, once the finger has let go: while it's down, the pages are the finger's, as they are with all their motion.
  const lifted = events?.findLast((event) => event.kind === "up" || ["ended", "cancelled"].includes(event.phase))
  const end = events ? (lifted ?? events.at(-1)).ms : stretches.reduce((sum, stretch) => sum + stretch.ms, 0)
  const lifting = frames.slice(Math.max(0, frames.findLastIndex((frame) => frame.at < end)))
  // What a finger moved and holds still is drawn nothing again while it's held still, once it's stopped, as Core
  // Animation keeps a still layer's pixels: a card held still was drawn afresh, then from its layer's picture, each third
  // frame, its edge half a pixel aside each time (L86). A press that hasn't moved yet draws what it presses. A caret blinking
  // in a field that has the keyboard is drawn as it blinks, whatever is held still, and so is what else is still on its
  // way (`arriving`), as the rows a row held in a list passed glide into their places.
  const where = (n) => finger(stretches, frames[n].at - 1000 / hz, way)
  const holding = (n) => where(n - 2) === where(n) && where(n) !== where(0) && [n - 2, n - 1].every((was) => JSON.stringify(frames[was].rect) === JSON.stringify(frames[n].rect))
  // More than the page draws by itself at rest: a page whose badges fade and icons turn throughout draws as much held as at rest.
  const idle = frames.at(-1).work?.damage ?? 0
  const redrawn = events || !motion.follow ? -1 : frames.findIndex((frame, n) => n > 1 && frame.at < end && holding(n) && !frames[n - 1].arriving && frame.work?.damage > idle && frame.caret === frames[n - 1].caret)
  if (redrawn >= 0) failed.push(`frame ${redrawn} (${frames[redrawn].at} ms) drew ${frames[redrawn].work.damage} pixels again while what the finger holds was held still`)
  // A frame the same as the one before, with nothing on its way since (the headless renderer's `arriving`), is drawn nothing and
  // presents nothing new, as a compositor with no damage presents none: on 22 Nov 77 motions drew and presented frames
  // the same as the one before, 797 of them, most at rest, where the frame at rest drew whole (23.7 ms on the Surface
  // for the long Vault) for nothing. One on its way may change too little to see (a spring's last hundredth of a
  // point, a page fading out under another), which its renderer can't know without drawing it; and so may what its page
  // changed since the frame drawn before (its `mutations`, which a frame counts as it takes them, for the next to draw),
  // as an icon handed back where it came to rest, the same to the pixel.
  const changed = (n) => frames.slice(Math.max(0, frames.findLastIndex((frame, at) => at < n && frame.drawn)), n + 1).some((frame) => frame.mutations)
  const same = frames.filter((frame, n) => n > 0 && frame.drawn && !frames[n - 1].arriving && !changed(n) && frame.png === frames[n - 1].png)
  if (same.length) failed.push(`${same.length} frames the same as the one before were drawn and presented, the first frame ${frames.indexOf(same[0])} (${same[0].at} ms), ${same[0].work?.damage ?? 0} pixels drawn again`)
  // What `follow` names, where it's a surface of its own, has what's in it painted once, as it's first drawn: moved,
  // faded, grown or scrolled, its picture is, as Core Animation moves a layer. Painted again a frame after it was drawn
  // from its surface, it was dropped and made again (`view::Surfaced`).
  const drew = frames.filter((frame) => frame.drawn)
  // Not where a field in it has the keyboard, whose caret is drawn as it blinks, nor with less motion, where a surface
  // cross-dissolving is made again for each frame, as a snapshot is taken then (`Transitions::dissolving`).
  const repainted = drew.findIndex((frame, n) => n > 0 && frame.surface === "painted" && drew[n - 1].surface && !frame.caret && !motion.reducedMotion)
  if (repainted >= 0) failed.push(`frame ${frames.indexOf(drew[repainted])} (${drew[repainted].at} ms) painted what's in ${JSON.stringify(motion.follow)} again, though it was drawn from its surface the frame before, which only moves`)
  const cutting = motion.reducedMotion && cut(lifting)
  if (cutting) failed.push(cutting)
  // And all of it at once, with no pause between its parts, as a folder's name and its apps' are dissolved with it.
  const lulled = motion.reducedMotion && lull(lifting)
  if (lulled) failed.push(lulled)
  // And never through an empty window.
  const dipped = motion.reducedMotion && dips(lifting)
  if (dipped) failed.push(dipped)
  // And it gets where the same gesture goes with all its motion: a drag that follows nothing with less motion, and so
  // changes nothing, is no cut.
  if (motion.reducedMotion) {
    const whole = join(folder, "full")
    mkdirSync(whole, { recursive: true })
    rmSync(join(whole, "frames"), { recursive: true, force: true })
    const full = await run(at, whole, { ...scene, reducedMotion: false, hz }, [{ op: "clock", step: 1000 }, ...taps, ...(origin ? [origin] : []), written(replay, whole)])
    const there = full.answers.at(-1)?.result?.frames && onDisk(full.answers.at(-1).result.frames, whole)
    const short = there?.length ? arrives(frames, there) : `the full-motion run drew nothing: ${full.said.split("\n").at(-1)}`
    if (short) failed.push(short)
  }
  // A refresh that drew nothing new (a busy device's) shows the frame drawn before it, and one drawn only where it
  // changed, none of the glass, its glass as it was: its glass is blurred where its blur was taken or kept.
  let blurs
  const plain = motion.blurred && glass !== "tinted" ? frames.findIndex((frame, n) => ((blurs = frame.drawn === false ? blurs : (frame.work?.blurs ?? 0) + (frame.work?.blurs_kept ?? 0)), n > 0 && !blurs)) : -1
  // What a swipe moves goes one way while it's under the fingers, a trace's till they lift: never back.
  const toward = Math.sign(values.at(-1) - values[0])
  const back = motion.steady ? values.findIndex((value, n) => n > 0 && frames[n].at <= end && (value - values[n - 1]) * toward < -1) : -1
  // What `onward` follows never goes back against the way it's going, in any frame, as a frame that draws it where it began
  // for one refresh does.
  const onward = motion.onward ? values.findIndex((value, n) => n > 1 && (value - values[n - 1]) * Math.sign(values.at(-1) - values[0]) < -1) : -1
  // What `apart` names is where it was at first in every frame, each one the screens that come and go draw: a list that a
  // screen opens beside doesn't move, whichever drawing of it is on show.
  if (motion.still) {
    const first = frames.find((frame) => frame.apart?.length)?.apart[0]
    const moved = first && frames.findIndex((frame) => frame.apart?.some((box) => Math.abs(box.x - first.x) >= 0.5 || Math.abs(box.y - first.y) >= 0.5))
    if (!motion.apart) failed.push("`still` reads `apart`, which it hasn't")
    else if (!first) failed.push("what's apart is never drawn")
    else if (moved >= 0) failed.push(`${JSON.stringify(motion.apart)} is drawn at ${frames[moved].apart.map((box) => `${box.x.toFixed(1)}, ${box.y.toFixed(1)}`).join(" and ")} at frame ${moved + 1} (${frames[moved].at} ms), from ${first.x.toFixed(1)}, ${first.y.toFixed(1)}, where it should stay`)
  }
  if (onward >= 0) failed.push(`it went back ${Math.abs(values[onward] - values[onward - 1]).toFixed(0)} pt at frame ${onward + 1} (${frames[onward].at} ms)`)
  if (back >= 0) failed.push(`it went back ${Math.abs(values[back] - values[back - 1]).toFixed(0)} pt at frame ${back + 1} (${frames[back].at} ms)`)
  // A press let go moves on from where the finger last showed it, as UIScrollView's deceleration and SwiftUI's spring
  // do: no frame as it's let go jumps further than the finger moved in a refresh just before, or than the frame after
  // goes on (a fling's first eased step), within a point. Two frames drawn in the refresh it lifts in show only the
  // second, a jump that skips where the finger was.
  if (!events && lift && way !== "still" && !motion.reducedMotion) {
    const refresh = 1000 / hz
    const at = frames.findIndex((frame) => frame.at >= end)
    const step = (n) => (n > 0 && n < values.length ? Math.abs(values[n] - values[n - 1]) : 0)
    const fingered = Math.max(...[0, 1, 2].map((n) => Math.abs(finger(stretches, end - n * refresh, way) - finger(stretches, end - (n + 1) * refresh, way))))
    const jump = at > 0 ? [at, at + 1].reduce((most, n) => (step(n) > step(most) ? n : most)) : -1
    if (jump > 0 && step(jump) > Math.max(fingered, step(jump + 1)) + 1)
      failed.push(`it jumped ${step(jump).toFixed(0)} pt at frame ${jump + 1} (${frames[jump].at} ms) as it was let go, where the finger moved at most ${fingered.toFixed(0)} pt a refresh and the frame after ${step(jump + 1).toFixed(0)} pt`)
  }
  // Let go, it goes on a refresh at a time from the frame that last drew it under the finger: no step's change as it's
  // let go is more than twice the change before and after it, and half a point, as a spring sampled each refresh gives,
  // where a frame that draws two refreshes of it lurches (a card swiped past its end at 120 Hz: 2.4 pt a refresh,
  // then 0.1, -0.6). And flung toward where it rests hard enough that its momentum, slowing as UIScrollView's does,
  // gets it there, it goes no faster than the finger last moved it, within half a point a refresh, as a fling eases
  // in, where a page's spring sped a launcher's page swiped at 16.8 pt a refresh on to 34.
  // What a tap sets off from rest (a folder opened) wasn't under the finger, and starts as its spring does from still.
  const letGo = events ? events.some((event) => event.kind === "up" || ["ended", "cancelled"].includes(event.phase)) : lift
  const carried = frames.some((frame, n) => frame.at < end && Math.abs(values[n] - values[0]) > 0.5)
  const liftAt = letGo && carried && way !== "still" && !motion.reducedMotion && !motion.frameMs ? frames.findIndex((frame) => frame.at >= end) : -1
  if (liftAt > 2) {
    const step = (n) => (n > 0 && n < values.length ? values[n] - values[n - 1] : 0)
    const change = (n) => Math.abs(step(n + 1) - step(n))
    const lurch = [0, 1, 2, 3].map((n) => liftAt + n).find((n) => n + 2 < values.length && change(n) > 2 * Math.max(change(n - 1), change(n + 1)) + 0.5)
    if (lurch !== undefined) failed.push(`it lurched as it was let go at frame ${lurch + 2} (${frames[lurch + 1].at} ms): ${[-1, 0, 1, 2].map((n) => step(lurch + n).toFixed(1)).join(", ")} pt a refresh`)
    const going = Math.max(...[0, 1, 2].map((n) => Math.abs(step(liftAt - n))))
    const left = values.at(-1) - values[liftAt]
    const flung = Math.sign(step(liftAt)) === Math.sign(left) && projected(going * hz) >= Math.abs(left)
    const faster = flung ? values.findIndex((_, n) => n > liftAt && Math.abs(step(n)) > going + 0.5) : -1
    if (faster >= 0) failed.push(`flung at ${going.toFixed(1)} pt a refresh, it sped on to ${Math.abs(step(faster)).toFixed(1)} at frame ${faster + 1} (${frames[faster].at} ms), where its momentum would carry it the ${Math.abs(left).toFixed(0)} pt to where it rests`)
  }
  // What it opens is first drawn from where what it opens from is, its top and its middle there, as an iPhone's folder
  // grows out of its square and its apps out of the square's: within a point, or a step of its own motion, which may
  // have taken one before the frame it's first drawn on.
  if (origin) {
    // Its answer is the one before the replay's (`answer`), which a fresh frame follows here.
    const { node: opensFrom, why } = single(ran.answers.at(ssh ? -2 : -3), motion.opensFrom)
    const from = opensFrom?.rect
    const drawn = frames.flatMap((frame) => (frame.rect ? [frame.rect] : []))
    const apart = (a, b) => Math.max(Math.abs(a.y - b.y), Math.abs(a.x + a.width / 2 - b.x - b.width / 2))
    const [first] = drawn
    const next = drawn.find((one) => apart(one, first) > 0)
    if (why) failed.push(`what it opens from: ${why}`)
    else if (!from || !first) failed.push(`${from ? "what it follows" : "what it opens from"} isn't there to compare`)
    else if (apart(first, from) > Math.max(1, next ? apart(next, first) : 0)) failed.push(`it's first drawn at ${rect(first)}, not where it opens from, ${rect(from)}`)
  }
  // What each turn of a mouse's wheel moves goes over several frames, as Windows' apps (WinUI) and Chrome smooth-scroll
  // a notch, in every motion a wheel's notches move, natively, where nothing reduces motion: no frame moves it as far as
  // one turn does by itself. (A Mac's moves at once, as AppKit's does; this machine's headless renderer eases.) A check
  // a motion had to ask for (`eases`) ran nowhere once no preview asked (23 Nov).
  if (eases) {
    const turn = Math.max(0, ...(events ?? []).filter((event) => event.kind === "wheel").map((event) => Math.max(Math.abs(event.dx ?? 0), Math.abs(event.dy ?? 0))))
    const jump = values.findIndex((value, n) => n > 0 && Math.abs(value - values[n - 1]) >= turn - 0.5)
    if (turn && jump >= 0) failed.push(`it moved ${Math.abs(values[jump] - values[jump - 1]).toFixed(0)} pt at frame ${jump + 1} (${frames[jump].at} ms), as far as a turn of the wheel moves it, all at once`)
    // A steady hand's notches (each as far, each as long after the one before) scroll at a steady speed, as a Mac's
    // smooth scrolling does: where they send it all their way (no end slows it), over the second half of their turning
    // and once a notch's ease has passed since the first (`NOTCH_MS`), before which it's still speeding up,
    // no refresh moves it more than 2 pt further than another (a point either way, on whole points), where a spring
    // sent on at each notch pulsed (8, 7, 6, 7, 10, 10 pt a refresh at 120 Hz).
    const notches = (events ?? []).filter((event) => event.kind === "wheel" && (event.dx || event.dy))
    const apart = notches.slice(1).map((notch, n) => notch.ms - notches[n].ms)
    const whole = Math.abs(values.at(-1) - values[0]) >= notches.reduce((sum, notch) => sum + Math.hypot(notch.dx ?? 0, notch.dy ?? 0), 0) - 0.5
    const steady = whole && notches.length > 3 && notches.every((notch) => Math.hypot(notch.dx ?? 0, notch.dy ?? 0) === Math.hypot(notches[0].dx ?? 0, notches[0].dy ?? 0)) && apart.every((ms) => Math.abs(ms - apart[0]) < 1)
    const [from, to] = steady ? [notches[0].ms + Math.max((notches.at(-1).ms - notches[0].ms) / 2, NOTCH_MS), notches.at(-1).ms] : [0, -1]
    const paced = values.map((value, n) => (n && frames[n - 1].at >= from + 1000 / hz && frames[n].at <= to + 1000 / hz ? Math.abs(value - values[n - 1]) : undefined)).filter((step) => step !== undefined)
    if (paced.length > 1 && Math.max(...paced) - Math.min(...paced) > 2) failed.push(`its steady notches moved it ${Math.min(...paced).toFixed(0)} to ${Math.max(...paced).toFixed(0)} pt a refresh as they turned, not a steady speed`)
    // And slowing to rest from the last of its fastest steps, no step is a point or more longer than the one before, as
    // an easing that only slows is drawn on whole points, where rounded alone a list's last steps went 1, 2, 0, 1 pt.
    const moves = values.map((value, n) => (n ? Math.abs(value - values[n - 1]) : 0))
    const fastest = moves.lastIndexOf(Math.max(...moves))
    const surges = moves.findIndex((step, n) => n > fastest + 1 && step >= moves[n - 1] + 1)
    if (surges >= 0) failed.push(`slowing to rest it sped up again at frame ${surges + 1} (${frames[surges].at} ms): ${moves.slice(surges - 2, surges + 2).map((step) => step.toFixed(0)).join(", ")} pt a refresh`)
  }
  // From the frame it first moves (by more than half a point: a node put on whole pixels first isn't moving yet), no
  // refresh shows the frame before it again (within a twentieth of a point) while it's more than 2 pt short of where it
  // comes to rest (its end, which it nears by less than a point a frame, on whole points): while what moves it moved in
  // the refresh before (a finger along its moves, a trace's wheel turning or its finger or pressed pointer
  // moving), from the refresh after what moves it is done (a finger lifted, a wheel's last turn), and in the one that
  // shows that where it moved in the refresh before, as a trackpad's page let go held there (16.8 pt a refresh, then
  // none), and as a wheel's notches turn it (`eases`), as a spin of it glides on. A frame held so is one a refresh missed: the loop's own
  // clock paced slower than the display, as one at 60 Hz on a 120 Hz display misses every other, a display link that
  // stopped ticking with nothing standing in for it, or a move drawn a refresh late from then on. A device others load
  // (`frameMs`) takes several refreshes a frame.
  const moved = values.findIndex((value) => Math.abs(value - values[0]) > 0.5)
  const refresh = 1000 / hz
  const pressed = (n) => events.slice(0, n).findLast((event) => event.kind === "down" || event.kind === "up")?.kind === "down"
  const driven = (n) => events
    ? events.some((event, at) => event.ms > frames[n - 1].at - refresh && event.ms <= frames[n].at - refresh && (event.kind === "wheel" ? Boolean(event.dx || event.dy) : event.kind === "touch" ? event.phase === "moved" : event.kind === "move" && pressed(at)))
    : Math.abs(finger(stretches, frames[n].at - refresh, way) - finger(stretches, frames[n - 1].at - refresh, way)) > 1
  // What turns as it goes is still turning where its box is at its highest or its widest, as it grows or shrinks; and
  // what goes back the way it came, at the top of its arc, as a card let go past its end springs back.
  const resized = (n) => frames[n].rect && frames[n - 1].rect && Math.max(Math.abs(frames[n].rect.width - frames[n - 1].rect.width), Math.abs(frames[n].rect.height - frames[n - 1].rect.height)) >= 0.05
  const turned = (n) => n > 1 && n + 1 < values.length && (values[n - 1] - values[n - 2]) * (values[n + 1] - values[n]) < 0
  // What moves less than a device pixel a refresh, as a scroll slowing to a stop on whole pixels (`view::paint`'s, as
  // Chromium's and UIKit's are) does, shows a frame again between pixels: that's no refresh missed.
  const pixel = 1 / (device?.scale ?? 1)
  const slow = (n) => Math.abs((values[n + 1] ?? values[n]) - values[n - 1]) < 2 * pixel - 0.01
  const held = moved < 0 || motion.frameMs || motion.reducedMotion ? -1 : values.findIndex((value, n) => n > moved && (eases || frames[n].at > end + refresh + 0.5 || (frames[n].at > end + 0.5 && Math.abs(values[n - 1] - values[n - 2]) > 0.5) || driven(n)) && Math.abs(value - values[n - 1]) < 0.05 && !resized(n) && !turned(n) && !slow(n) && Math.abs(value - values.at(-1)) > 2)
  if (held >= 0) failed.push(`it held still at frame ${held + 1} (${frames[held].at} ms) as it moved`)
  // What `tracks` follows moves with the finger while it's down, in every refresh the finger moves it, from the first it
  // moves in, as a list under a screen swiped back follows it, not still till the finger lifts, then springing.
  if (motion.tracks) {
    const down = frames.findLastIndex((frame) => frame.at <= end)
    const still = values.findIndex((value, n) => moved >= 0 && n > moved && n <= down && driven(n) && Math.abs(value - values[n - 1]) < 0.05)
    if (moved < 0 || moved > down) failed.push(`it didn't move with the finger: ${moved < 0 ? "it never moved" : `it first moved at frame ${moved + 1}`}, and the finger last moved at frame ${down + 1}`)
    else if (still >= 0) failed.push(`it held still at frame ${still + 1} (${frames[still].at} ms) as the finger moved it`)
  }
  // No refresh draws nothing while something on the window is on its way somewhere (the headless renderer's `held`), whatever
  // it follows: a refresh so is one the loop missed, the frame before shown twice, then a jump. A device others load
  // (`frameMs`) takes several refreshes a frame. Before the motion's first frame there's no frame before: a press that
  // came as its refresh's frame was drawn is drawn at the next, as a display link's frame begins at its tick.
  // A window hands the display at most one frame a refresh, as a display link's frame is one a vsync: one drawn twice
  // for a refresh shows the second, and the first, never seen, skips where the finger was (a fling jumped as it was
  // let go, fbb4e1c9e).
  const doubled = frames.findIndex((frame) => frame.frames_drawn > 1)
  if (doubled >= 0) failed.push(`${frames[doubled].frames_drawn} frames were drawn for the refresh at frame ${doubled + 1} (${frames[doubled].at} ms), which shows one`)
  const missed = motion.frameMs ? -1 : frames.findIndex((frame, n) => frame.held && frames.slice(0, n).some((before) => before.drawn))
  if (missed >= 0) failed.push(`the refresh at frame ${missed} (${frames[missed].at} ms) drew nothing as it moved`)
  // Each refresh moves it as far as the time between refreshes takes it, once what moves it is done, and as it moves it
  // where that's even (a finger along its moves, a wheel's notches as they turn): no step is longer than both beside it
  // and the next shorter than both beside it, by more than 2 pt and a quarter of their mean, as a frame drawn for a
  // refresh at the time it was drawn (a stopped link's late one, a busy frame) and the next on time are; and none goes
  // the same way as both beside it and further than the longer by 2 pt and half of it, as a frame that draws two
  // refreshes' worth does (a lift drawn with the finger's last move). Steps on whole points (a wheel's) go by a point
  // either way; a curve's fastest step is one step longer, alone.
  const steps = values.map((value, n) => (n ? value - values[n - 1] : 0))
  const bend = (n) => steps[n + 1] - steps[n]
  const even = !events || eases
  const after = (n) => even || frames[n - 1].at > end + refresh + 0.5
  const spike = (n) => Math.sign(steps[n - 1]) === Math.sign(steps[n]) && Math.sign(steps[n]) === Math.sign(steps[n + 1]) && Math.abs(steps[n]) - Math.max(Math.abs(steps[n - 1]), Math.abs(steps[n + 1])) > Math.max(2, Math.max(Math.abs(steps[n - 1]), Math.abs(steps[n + 1])) / 2)
  const uneven = moved < 0 || motion.frameMs ? -1 : steps.findIndex((step, n) => n > moved + 1 && after(n) && n + 2 < steps.length && ((Math.sign(bend(n - 1)) === -Math.sign(bend(n)) && Math.sign(bend(n)) === -Math.sign(bend(n + 1)) && Math.abs(bend(n)) > Math.max(2, (Math.abs(step) + Math.abs(steps[n + 1])) / 8)) || spike(n)))
  if (uneven >= 0) failed.push(`it moved unevenly at frames ${uneven + 1} and ${uneven + 2} (${frames[uneven].at} ms): ${steps.slice(uneven - 1, uneven + 3).map((step) => Math.abs(step).toFixed(1)).join(", ")} pt a refresh`)
  // It settles into where it rests: its last step there is no more than twice the one before, where it's over a
  // twentieth of a point (frames say where it is to a hundredth), as a spring put at rest once it's near does, never
  // cut short a step several times the last it moved (a card let go went 0.02, then 0.09 pt).
  const moving = steps.flatMap((step, n) => (Math.abs(step) > 1e-6 ? [n] : []))
  const [last, into] = moving.slice(-2)
  if (!motion.frameMs && !motion.reducedMotion && into !== undefined && last !== undefined && Math.abs(steps[into]) > 0.05 && Math.abs(steps[into]) > 2 * Math.abs(steps[last]))
    failed.push(`it jumped ${Math.abs(steps[into]).toFixed(2)} pt into where it rests at frame ${into + 1} (${frames[into].at} ms), after ${Math.abs(steps[last]).toFixed(2)} pt`)
  // What `once` names is never in sight twice in a frame, read or not, as a large title and its bar's are cross-faded.
  const twice = motion.once ? frames.findIndex((frame) => frame.count > 1) : -1
  if (twice >= 0) failed.push(`${frames[twice].count} of ${JSON.stringify(motion.once)} drawn at once at frame ${twice + 1} (${frames[twice].at} ms)`)
  // What `shows` names is drawn from the frame what `follow` names has landed (it moves less than half a point from there
  // on), as a folder's apps are handed back to its square as they get there: a hand-back that waits leaves them drawn
  // in the layer they flew in, and the square's undrawn, for as long as it waits.
  if (motion.shows) {
    const where = frames.map((frame) => frame.rect).filter(Boolean)
    const last = where.at(-1)
    const lands = frames.findIndex((frame, n) => frame.rect && frames.slice(n).every((later) => !later.rect || Math.abs(later.rect.x - last.x) < 0.5 && Math.abs(later.rect.y - last.y) < 0.5))
    const missing = lands < 0 ? -1 : frames.findIndex((frame, n) => n >= lands && frame.shows === 0)
    if (!last) failed.push("what it follows isn't there to land")
    else if (missing >= 0) failed.push(`${JSON.stringify(motion.shows)} isn't drawn at frame ${missing + 1} (${frames[missing].at} ms), where what moved landed at frame ${lands + 1} (${frames[lands].at} ms)`)
  }
  // What `holds` names is drawn in every frame from the first where what `follow` moves to the one where it lands: apps
  // flying out of a folder, or back into it, are drawn on their way, not handed over before they've gone.
  if (motion.holds) {
    const where = frames.map((frame) => frame.rect)
    const first = where.findIndex((rect, n) => rect && where[n + 1] && (Math.abs(where[n + 1].x - rect.x) > 0.5 || Math.abs(where[n + 1].y - rect.y) > 0.5))
    const last = where.findLastIndex((rect, n) => rect && where[n - 1] && (Math.abs(where[n - 1].x - rect.x) > 0.5 || Math.abs(where[n - 1].y - rect.y) > 0.5))
    const hidden = first < 0 ? -1 : frames.findIndex((frame, n) => n >= first && n <= last && frame.holds === 0)
    if (first < 0) failed.push("what it follows doesn't move")
    else if (hidden >= 0) failed.push(`${JSON.stringify(motion.holds)} isn't drawn at frame ${hidden + 1} (${frames[hidden].at} ms), while what moves is on its way (frames ${first + 1} to ${last + 1})`)
  }
  // What `named` names (a square's captions) is never seen while an icon of what `apart` names is on its way (its box
  // moves from the frame before, faster than 120 pt/s): as a folder closes, its captions come in as its icons land, not under them.
  if (motion.named) {
    // On its way is faster than 2 pt a refresh at 60 Hz (120 pt/s), a speed, so a display's rate doesn't move where it lands: slower, it's a few points from its place, under a caption's gap.
    const flying = (frame, n) => (frame.apart ?? []).some((box, at) => n > 0 && frames[n - 1].apart?.[at] && Math.max(Math.abs(box.x - frames[n - 1].apart[at].x), Math.abs(box.y - frames[n - 1].apart[at].y)) > (2 * (frame.at - frames[n - 1].at)) / (1000 / 60))
    const under = frames.findIndex((frame, n) => frame.named > 0 && flying(frame, n))
    // And they're there as the icons land, as a folder hands its icons' names back: within a tenth of a second of the last
    // of them settling, never a stretch of icons with no names beside names on their neighbours.
    const last = frames.findLastIndex(flying)
    const first = frames.findIndex((frame) => frame.named > 0)
    if (!motion.apart) failed.push("`named` reads `apart`, which it hasn't")
    else if (under >= 0) failed.push(`${JSON.stringify(motion.named)} is drawn at frame ${under + 1} (${frames[under].at} ms) while icons of what's apart are still on their way`)
    else if (last >= 0 && (first < 0 || frames[first].at - frames[last].at > NAMED_WITHIN_MS)) failed.push(`${JSON.stringify(motion.named)} ${first < 0 ? "is never drawn" : `is first drawn at frame ${first + 1} (${frames[first].at} ms), ${Math.round(frames[first].at - frames[last].at)} ms after the last icon of what's apart landed at frame ${last + 1}, over ${NAMED_WITHIN_MS} ms`}`)
  }
  // The last frame any of what `apart` names is drawn in and the one after, where they've been handed back, look the
  // same around each of them in the first (its box, grown by 12 pt for a badge at its corner), within a level of each
  // colour: apps flown back into a folder's square are handed to it unseen, as an iPhone's come to rest on the picture
  // they stay on.
  if (motion.seamless) {
    const last = frames.findLastIndex((frame) => frame.apart?.length)
    if (!motion.apart) failed.push("`seamless` reads `apart`, which it hasn't")
    else if (last < 0 || last + 1 >= frames.length) failed.push(`what's apart is ${last < 0 ? "never drawn" : "never handed back"}`)
    else {
      const [flown, handed] = [frames[last], frames[last + 1]].map((frame) => PNG.sync.read(Buffer.from(frame.png, "base64")))
      const k = flown.width / scene.size[0]
      let worst = { by: 0, count: 0 }
      for (const box of flown.width === handed.width ? frames[last].apart : []) {
        const [left, right, top, bottom] = [box.x - 12, box.x + box.width + 12, box.y - 12, box.y + box.height + 12].map((point) => Math.round(point * k))
        let [by, count] = [0, 0]
        for (let y = Math.max(top, 0); y < Math.min(bottom, flown.height); y++)
          for (let x = Math.max(left, 0); x < Math.min(right, flown.width); x++) {
            const at = (y * flown.width + x) * 4
            const most = Math.max(...[0, 1, 2].map((channel) => Math.abs(flown.data[at + channel] - handed.data[at + channel])))
            if (most > 1) count++
            by = Math.max(by, most)
          }
        if (by > worst.by) worst = { by, count, box }
      }
      if (flown.width !== handed.width) failed.push("the frames either side of its hand-back aren't the same size")
      else if (worst.by > 1) failed.push(`${worst.count} pixels around ${rect(worst.box)} change by up to ${worst.by} levels at frame ${last + 2} (${frames[last + 1].at} ms), where what's apart is handed back, from the frame before`)
    }
  }
  // No two icons of what `apart` names (apps, each box's middle three fifths across, at its top, as wide as that) cover each
  // other by more than a tenth of the smaller, in any frame: apps flying from one place to another don't cross over each other.
  // Not where `still` reads them: a screen that's replaced is under the one that replaces it as it fades out.
  if (motion.apart && !motion.still) {
    const icon = (box) => ({ x: box.x + box.width * 0.2, y: box.y, width: box.width * 0.6, height: box.width * 0.6 })
    const covers = (a, b) => (Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))) / Math.min(a.width * a.height, b.width * b.height)
    let worst = { by: 0 }
    frames.forEach((frame, n) => (frame.apart ?? []).map(icon).forEach((a, i, all) => all.slice(i + 1).forEach((b) => covers(a, b) > worst.by && (worst = { by: covers(a, b), n, a, b }))))
    if (worst.by > 0.1) failed.push(`two of ${JSON.stringify(motion.apart)} cover each other by ${Math.round(worst.by * 100)}% at frame ${worst.n + 1} (${frames[worst.n].at} ms): ${rect(worst.a)} and ${rect(worst.b)}`)
  }
  // The red of a badge beside what `follow` names (an app) is as wide in every frame as in the first, as an iPhone's badge isn't
  // scaled with its app: read from the frames' pictures, the box of the red pixels in the app's top right corner.
  if (motion.sized) {
    const widths = frames.flatMap((frame, n) => {
      if (!frame.rect || !frame.png) return []
      const { data, width, height } = PNG.sync.read(Buffer.from(frame.png, "base64"))
      const k = width / scene.size[0]
      const [left, right, top, bottom] = [frame.rect.x, frame.rect.x + frame.rect.width + 12, frame.rect.y - 12, frame.rect.y + frame.rect.width * 0.5].map((point) => Math.round(point * k))
      let [min, max] = [Infinity, -Infinity]
      for (let y = Math.max(top, 0); y < Math.min(bottom, height); y++)
        for (let x = Math.max(left, 0); x < Math.min(right, width); x++) {
          const at = (y * width + x) * 4
          // Red by its hue, whatever the red token's value, light or dark: far more red than green and blue, which are
          // about alike (an orange's green isn't).
          const [r, g, b] = [data[at], data[at + 1], data[at + 2]]
          if (r > 150 && r - Math.max(g, b) > 100 && Math.abs(g - b) < 60) [min, max] = [Math.min(min, x), Math.max(max, x)]
        }
      return max < min ? [] : [{ n, width: (max - min + 1) / k }]
    })
    const [first] = widths
    const off = widths.find((one) => Math.abs(one.width - first.width) > 1.5)
    if (!first) failed.push("no badge is drawn at the corner of what it follows")
    else if (off) failed.push(`its badge is ${off.width.toFixed(1)} pt wide at frame ${off.n + 1} (${frames[off.n].at} ms), ${first.width.toFixed(1)} in the first it's drawn in`)
  }
  // The glyphs of what `follow` names are inside its rect in every frame it's drawn in, as the inspector's rect is where it's drawn
  // however it's moved, grown or turned on its way.
  if (motion.located) {
    const stray = frames.flatMap((frame, n) => (frame.rect && frame.png ? [{ n, why: strayInk(frame.png, scene.size[0], frame.rect) }] : [])).find((one) => one.why)
    if (!frames.some((frame) => frame.rect)) failed.push("what it follows is never drawn")
    else if (stray) failed.push(`at frame ${stray.n + 1} (${frames[stray.n].at} ms) ${stray.why}`)
  }
  // The words of what `follow` names are drawn as sharp in every frame as where they come to rest (within 15%), as
  // SwiftUI draws a text moved and grown: its glyphs drawn where they are, at the size they are, never a picture of
  // them grown or moved by a fraction of a pixel, softer, that snaps sharp as it lands.
  if (motion.sharp) {
    const drawn = frames.flatMap((frame, n) => (frame.rect && frame.png ? [{ n, sharp: sharpness(frame.png, scene.size[0], frame.rect) }] : [])).filter((one) => one.sharp !== undefined)
    const rest = drawn.at(-1)
    const soft = rest && drawn.find((one) => one.sharp < rest.sharp * 0.85)
    if (!rest) failed.push("what it follows is never drawn")
    else if (soft) failed.push(`its words are drawn soft at frame ${soft.n + 1} (${frames[soft.n].at} ms), ${soft.sharp.toFixed(2)} sharp where they're ${rest.sharp.toFixed(2)} at rest`)
  }
  // No frame waits for pipelines to compile, as the first to draw glass did while its blur's were compiled as it drew
  // (half a second on the Surface): the headless renderer's compile as long as the Surface's (`run`), and a frame's drawing by
  // the clock, what its thread waited for too.
  const compiling = devices.measured.surface.open.pipelines_ms
  const drawing = (frame) => (frame.draw_ms ?? 0) + (frame.draw_wait_ms ?? 0)
  const waited = ssh ? -1 : frames.findIndex((frame) => drawing(frame) >= compiling)
  if (waited >= 0) failed.push(`frame ${waited + 1} (${frames[waited].at} ms) took ${drawing(frames[waited]).toFixed(0)} ms to draw, as long as pipelines take to compile (${compiling} ms)`)
  // With a plain tint for glass, no frame draws a backdrop or runs a blur pass.
  const blurring = glass === "tinted" ? frames.findIndex((frame) => frame.work?.backdrops > 0 || frame.work?.blurs > 0 || frame.work?.blurred > 0) : -1
  if (blurring >= 0) failed.push(`glass drawn tinted still blurs in frame ${blurring + 1} of ${frames.length} (${frames[blurring].at} ms): ${frames[blurring].work.backdrops} backdrop pixels, ${frames[blurring].work.blurs} blur passes`)
  if (plain >= 0) failed.push(`glass not blurred from frame ${plain + 1} of ${frames.length} (${frames[plain].at} ms, pressure ${frames[plain].pressure})`)
  // Every frame within the budget of the device it's to keep (`keeps`), at that device's rate, its JS too, the frames a
  // press lands and lifts on as much as any: what a press sets off starts on the next frame, as on iOS, not a hitch on.
  const tier = motion.keeps && devices.tiers.find((tier) => tier.name === motion.keeps)
  if (motion.keeps && (!tier || (!hostScore && !device))) failed.push(tier ? `this CPU isn't one of devices.json's hosts, to judge "${motion.keeps}" by` : `no tier named "${motion.keeps}" in devices.json`)
  const keeping = tier?.hz === hz && (hostScore || device) && judge(frames, hz, waits).find(({ tier }) => tier === motion.keeps)
  if (keeping?.dropped) failed.push(`${keeping.tier} drops ${keeping.dropped} of ${keeping.drawn} frames (the worst ${keeping.worst.ms.toFixed(1)} ms, its ${keeping.worst.by})`)
  if (before) failed.push(...costlier(frames, before.frames, hz))
  if (failed.length) {
    process.exitCode = 1
    said.push(`  ${hz} Hz FAILS: ${failed.join("; ")}`)
  }
  if (apple) {
    const compared = frames.flatMap((frame, n) => (apple[n] === undefined ? [] : [Math.abs(values[n] - apple[n])]))
    said.push(`  ${hz} Hz against iOS (${way.startsWith("scrolled") ? "UIScrollView's deceleration" : "SwiftUI's .spring"}, from the lift): at most ${Math.max(...compared).toFixed(1)} pt apart`)
  }
  const judged = judge(frames, hz, waits)
  if (judged.length)
    said.push(`  ${hz} Hz on devices: ${judged.map(({ tier, dropped, drawn, worst }) => `${tier} drops ${dropped} of ${drawn} frames (the worst ${worst.ms.toFixed(1)} ms, its ${worst.by})`).join("; ")}`)
  if (before) {
    const diff = existsSync(join(beforeAt, "filmstrip.png")) && differs(join(beforeAt, "filmstrip.png"), join(folder, "filmstrip.png"), join(folder, "changed.png"))
    said.push(`  ${hz} Hz against before: curves at most ${apart(frames, values, beforeTravel).toFixed(1)} pt apart, at rest after ${Math.round(before.frames.at(-1).at)} ms then, filmstrips ${diff === undefined ? "not the same size" : `${(diff * 100).toFixed(1)}% different`}`)
  }
  return { said: said.join("\n"), row: { scene: scene.name, motion: name, hz, folder: relative(out, folder), before: before && beforeAt } }
}


/// How many levels a channel may differ between two plays: a GPU's bilinear weights are fixed-point, so a tile packed
/// elsewhere in the atlas (`--atlas starved`) reads a level apart from where it was, never more.
const SAME = 2

/// What two plays of a motion, in `first` and `again`, drew differently: the first frame where its time, where what moved
/// was, what it counted or its picture isn't the same, or nothing. What each cost isn't drawn, and may differ.
function differently(first, again) {
  const [one, two] = [first, again].map((folder) => JSON.parse(readFileSync(join(folder, "frames.json"), "utf8")).frames)
  if (one.length !== two.length) return `${one.length} frames, then ${two.length}`
  const drawn = ["at", "x", "y", "rect", "scroll", "gone", "drawn", "count", "shows", "holds", "apart", "windows"]
  for (let n = 0; n < one.length; n++) {
    const key = drawn.find((key) => JSON.stringify(one[n][key]) !== JSON.stringify(two[n][key]))
    if (key) return `frame ${n + 1} (${one[n].at} ms) has its ${key} ${JSON.stringify(one[n][key])}, then ${JSON.stringify(two[n][key])}`
    const picture = (folder) => PNG.sync.read(readFileSync(join(folder, "frames", `${String(n).padStart(3, "0")}.png`))).data
    const [was, now] = [picture(first), picture(again)]
    if (was.some((level, at) => Math.abs(level - now[at]) > SAME)) return `frame ${n + 1} (${one[n].at} ms) is drawn otherwise`
  }
}

/// Every motion played, by its folder, for the contact sheet: a round that plays some keeps the rest.
const rows = new Map()

/// Plays every motion of `targets`, every target at once, its headless renderers as many at once as `jobs`. → each line it
/// says, in the order of `targets`.
export async function round(targets) {
  const played = await Promise.all(targets.map(async (target) => {
    const name = basename(target)
    const built = join(out, name, ".build")
    const unbuilt = await build(target, built)
    if (unbuilt) return { said: [`${name}: ${unbuilt}`], results: [] }
    const scenes = (await scenesOf(target, built, join(out, name, ".scenes"))).filter((scene) => !only || scene.name.toLowerCase().includes(only))
    // A trace a motion plays is beside its scenes.
    for (const scene of scenes) scene.from = target.endsWith("renderer/tests/gallery") ? target : join(target, "client")
    // Each motion at each rate on a headless renderer of its own.
    const jobs = scenes.flatMap((scene) => Object.entries(scene.motions).filter(([, played]) => !keeping || played.keeps).flatMap(([motion, played]) => rates.map((hz) => ({ scene, motion, played, hz }))))
    const folderOf = ({ scene, motion, hz, again }) => join(out, name, scene.name.replace(/[^\w.-]+/g, "-"), motion.replace(/[^\w.-]+/g, "-"), `${hz}hz${again ? "-again" : ""}`)
    // The headless renderer draws the same frames for the same build each time, however busy the machine: the first motion is
    // played again, on a headless renderer of its own beside it and the others, and any frame it draws otherwise fails the round,
    // as a frame clock or input that went by the wall clock does (the App Library's category opening, at 60 Hz, drew the
    // icon flying at y 547.40 or 543.75 in its 6th frame, by how busy the machine was).
    if (jobs.length && !present) jobs.splice(1, 0, { ...jobs[0], again: true })
    const results = await Promise.all(jobs.map((job) => play(built, job.scene, job.motion, job.played, job.hz, folderOf(job)).then((result) => ({ ...job, ...result }))))
    const said = []
    let heading
    for (const result of results.filter((result) => !result.again)) {
      const title = `${name} · ${result.scene.name} · ${result.motion}`
      if (title !== heading) said.push((heading = title))
      said.push(result.said)
    }
    const again = results.find((result) => result.again)
    const otherwise = again?.row && results[0].row && differently(folderOf(results[0]), folderOf(again))
    if (again && !otherwise) said.push(`${name} · ${again.scene.name} · ${again.motion}, ${again.hz} Hz, played twice: the same frames`)
    if (otherwise) {
      process.exitCode = 1
      said.push(`${name} · ${again.scene.name} · ${again.motion}, ${again.hz} Hz, played twice, FAILS: ${otherwise}`)
    }
    return { said, results }
  }))
  for (const { results } of played) for (const result of results.filter((result) => !result.again && result.row)) rows.set(result.row.folder, result.row)
  const said = played.flatMap((target) => target.said)
  contactSheet([...rows.values()])
  said.push(join(out, "index.html"))
  return said
}
