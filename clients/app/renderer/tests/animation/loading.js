// Loads each scene's page with its answers coming in every interleaving the network may send them, and holds what it
// shows meanwhile to the invariants a page that loads well keeps (`--loading`), as the model checks explore every
// interleaving the environment allows (tooling/explore): here the network is the environment, each answer a page waits
// on coming fast, slow or failing, in any order, and the person, pressing what's in sight as an answer comes.
//
// A scene's page is opened once to learn which tools it asks (`asks`); then, for its first MAX_TOOLS of them, in every
// interleaving: all fast (FAST_MS apart, before the UI library's spinner shows), all slow (SLOW_MS apart, each past its
// delay), and slow with each one failing in turn (`$error`, as a tool that isn't answering); and slow with a press as
// each answer comes (PRESS_LEAD_MS before it, held as a click is). Its layout is read every SAMPLE_MS of the page's
// clock, and a frame apart around each answer, on the headless renderer's stepped clock (`--delays`): where each node
// is and what it is, never pixels, so it's the same natively and on the web. At each step it holds:
//
// - nothing shown moves (a layout shift), unless the person's own press moved it (within INPUT_MS of it): any move of
//   what was in sight, at least SHIFT_PX, fails, and the whole is scored as Core Web Vitals' Cumulative Layout Shift
//   (web.dev/articles/cls: each frame's impact fraction × distance fraction, summed in session windows, the largest
//   window), which must stay under GOOD_CLS, Google's "good". A placeholder that goes as what moved comes is named as
//   its cause: it wasn't the size of what replaced it.
// - nothing flashes: what comes into sight stays at least MIN_SHOWN_MS, as spin-delay holds a spinner once shown,
//   unless the person's press took it away.
// - every wait ends: once every answer has come and it's had SETTLE_MS, no spinner is left, and the screen isn't blank;
//   nor is it blank meanwhile, once past the spinner's delay. Where an answer failed, a problem shown has the one action
//   that fixes it (DESIGN.md: a problem box's action).
// - a press lands on what was under the finger when it went down: what's there as it comes up is the same.
//
// It says, scene by scene, the worst CLS and the execution that made it, and each invariant violated, with pictures
// of the frames either side of the worst move (`before.png`, `after.png`) in `--out`'s `loading/<app>/<scene>`, and
// `loading.json` there, every scene's numbers. A scene whose taps or wait bring it to its state is loaded as it opens:
// the same page's loading, so scenes alike but for those are loaded once.
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { messages } from "../../../../../core/ui/src/words.ts"
import { only, out } from "./options.js"
import { pressed as tap, selector } from "./gesture.js"
import { build, pageFolder } from "./pages.js"
import { run as play, scenesOf } from "./headless.js"

/// The most tools of a page whose answers are put in every interleaving; the rest come FAST_MS after they're asked,
/// and once slow, all of them at once.
const MAX_TOOLS = 3
/// The most rounds of asking a page's answers are waited for, which a page asking again on a timer must not stretch.
const MAX_ROUNDS = 3
/// How far apart answers come fast: all before the UI library's spinner shows (`Spinner`'s delay, 500 ms).
const FAST_MS = 40
/// When the first slow answer comes, and how far apart the rest: each just past the spinner's delay, as an answer that
/// comes as a spinner has just shown does.
const SLOW_FIRST_MS = 600
const SLOW_MS = 700
/// How long after the last answer what it shows is held to having ended its wait.
const SETTLE_MS = 1500
/// How often its layout is read, and around each answer a frame apart.
const SAMPLE_MS = 50
const FRAME_MS = 16
/// How often it's read while it waits on a second round of asking.
const LATE_SAMPLE_MS = 500
/// How long before an answer the read before it is: a page asks as it starts, two frames before its clock's 0.
const BEFORE_MS = 40
/// How long before an answer a press goes down, and how long it's held: a click's (the headless renderer's CLICK_MS).
const PRESS_LEAD_MS = 40
const HOLD_MS = 80
/// A move shorter than this is no layout shift, as Chromium's layout shift tracker has it (kMovementThreshold, 3 CSS px).
const SHIFT_PX = 3
/// A move this soon after the person's own input is theirs, as Core Web Vitals' `hadRecentInput` has it.
const INPUT_MS = 500
/// Google's "good" Cumulative Layout Shift.
const GOOD_CLS = 0.1
/// The least time what comes into sight stays: spin-delay's `minDuration` (github.com/smeijer/spin-delay), whose `delay`
/// is the UI library's spinner's.
const MIN_SHOWN_MS = 200
/// The UI library's spinner's delay (`Spinner`), past which a screen with nothing in sight is blank.
const SPINNER_DELAY_MS = 500
/// The invariant a failed answer that changed what's shown, with no problem saying so, violates. A failure of an answer
/// the page shows nothing of (an avatar's picture, which is its initials where it's not had; what a step before the Home
/// Screen needn't) loses no word, and isn't a problem to show.
const SILENT = "a failed answer showed no problem"
/// The invariant a failure that only a toast says violates: a toast goes in seconds and isn't where the person acted
/// (DESIGN.md: a problem shows on the thing itself). Unless what they pressed is gone by then (a Continue that went on
/// to the next step before what it saved came back): there is nothing left to show it on.
const TOAST = "a failure only a toast shows"
/// A tool's failure as a server says it.
const FAILING = "isn't answering right now"
/// Roles a press is taken by.
const PRESSABLE = new Set(["button", "link", "menuitem", "tab", "checkbox", "switch", "radio", "option", "row", "treeitem", "searchbox", "textbox", "combobox"])

/// Every order of `list`.
const orders = (list) => (list.length <= 1 ? [list] : list.flatMap((first, at) => orders([...list.slice(0, at), ...list.slice(at + 1)]).map((rest) => [first, ...rest])))

/// A node in sight: drawn, not see-through, some of it in the window.
const shown = (node) => node.rect && node.rect.width > 0 && node.rect.height > 0 && (node.opacity ?? 1) > 0.05 && (node.seen ?? 1) > 0
/// What a person reads of a node: its words, a spinner's or a problem's role.
const said = (node) => node.name || node.role || node.kind
/// Whether a node is content a person reads: words, a picture, a spinner or a problem.
const content = (node) => Boolean(node.name?.trim()) || node.kind === "image" || node.role === "img" || node.role === "status" || node.role === "alert"
const spinner = (node) => node.role === "status" && node.name === messages.loading

/// The area of the union of `rects`, each `[left, top, right, bottom]`, by cutting the plane where their edges are.
function unionArea(rects) {
  if (!rects.length) return 0
  const xs = [...new Set(rects.flatMap(([l, , r]) => [l, r]))].sort((a, b) => a - b)
  let area = 0
  for (let i = 0; i + 1 < xs.length; i++) {
    const [x0, x1] = [xs[i], xs[i + 1]]
    const spans = rects.filter(([l, , r]) => l <= x0 && r >= x1).map(([, t, , b]) => [t, b]).sort((a, b) => a[0] - b[0])
    let [covered, end] = [0, -Infinity]
    for (const [t, b] of spans) {
      if (b <= end) continue
      covered += b - Math.max(t, end)
      end = b
    }
    area += covered * (x1 - x0)
  }
  return area
}

/// A run's requests (after the scene's taps but its last, which is made at `tapped.at`): its layout read at each of `times` (its clock moved on there first), or with a press at `press`
/// (`{ at, x, y }`), until it's held HOLD_MS, read as it would come up; and, at `snaps`, its picture too. Each request draws a
/// frame first, which moves the clock on a frame too, so each read is at the time its clock said. → the requests, and for
/// each read, which answer it is and which answer says its time.
function plan(times, press, snaps = [], tapped) {
  const requests = [{ op: "clock", step: 0 }, ...(tapped?.before ?? [])]
  const reads = []
  let tapping = Boolean(tapped)
  const read = (time) => {
    reads.push({ at: requests.length, clock: requests.length - 1, planned: time })
    // A picture in place of a read, as either draws a frame first, which moves the clock on.
    // What's inert is drawn all the same, as a list a screen is pushed over.
    requests.push(snaps.includes(time) ? { op: "snap" } : { op: "query", includeInert: true, layout: true, frames: true })
  }
  for (const time of times) {
    // The last of its scene's taps, at its own time, once what's before it has been read.
    if (tapping && time >= tapped.at) {
      requests.push({ op: "clock", seek: tapped.at }, ...tapped.ops)
      tapping = false
    }
    // Held down, and read as it would come up, but never let go: what letting go does (a screen opened, a Back with
    // nowhere to go) is that screen's, not its loading's.
    if (press && time >= press.at) {
      requests.push({ op: "clock", seek: press.at })
      read(press.at)
      requests.push({ op: "down", x: press.x, y: press.y }, { op: "clock", step: HOLD_MS })
      read(press.at + HOLD_MS)
      break
    }
    requests.push({ op: "clock", seek: time })
    read(time)
  }
  return { requests, reads }
}

/// When its layout is read, for answers that come at `arrivals`: every SAMPLE_MS, and just before and after each answer,
/// until SETTLE_MS after the last. Two reads take two frames, so none is nearer the one before than that.
function times(arrivals, rounds = 1) {
  const end = Math.max(0, ...arrivals) + SETTLE_MS
  const all = new Set()
  for (let at = 0; at <= end; at += SAMPLE_MS) all.add(at)
  for (const at of arrivals) for (const near of [at - BEFORE_MS, at + FRAME_MS]) if (near > 0) all.add(near)
  // A page that asks a tool again once the first answers are in (it needs them to know whom to ask) is waited on for as
  // long again as the slowest answer took, and nothing's read as often there.
  for (let at = end + LATE_SAMPLE_MS; at <= Math.max(0, ...arrivals) * rounds + SETTLE_MS; at += LATE_SAMPLE_MS) all.add(at)
  return [...all].sort((a, b) => a - b).filter((time, at, sorted) => at === 0 || time - sorted[at - 1] >= 2 * FRAME_MS || arrivals.some((arrival) => time === arrival - BEFORE_MS))
}

/// What a run's reads say: each a time, as its clock said, and the nodes in sight then, by their ids; a read whose clock
/// couldn't go back to its time is at the clock's.
/// What's inside a spinner turns as it spins, so it's left out.
const frames = (answers, reads) =>
  reads.map(({ at, clock, planned }) => {
    // A page in a frame is read where it's drawn in the window, its ids its own: by the frames it's in as well.
    const nodes = (answers[at]?.result?.nodes ?? []).filter(shown).map((node) => (node.in?.length ? { ...node, node: `${node.in.join(".")}/${node.node}` } : node))
    const spinners = nodes.filter(spinner).map((node) => node.rect)
    const turning = (node) => !spinner(node) && spinners.some((rect) => node.rect.x >= rect.x - 4 && node.rect.y >= rect.y - 4 && node.rect.x + node.rect.width <= rect.x + rect.width + 4 && node.rect.y + node.rect.height <= rect.y + rect.height + 4)
    return { time: Math.round(answers[clock]?.result?.time ?? planned), planned, nodes: new Map(nodes.filter((node) => !turning(node)).map((node) => [node.node, node])) }
  })

/// The node of `before` that `node` of the frame after is: the one with its id (and what it says, as an id is made again
/// for another node), or else, where its page made it again,
/// the one that says what it says in its place, as a person sees the same words: of those that go and those that come
/// with the same words (a title in the bar and again large, a Back), as many as the other, the first to the first, top
/// to bottom and left to right.
function same(node, before, after) {
  const kept = (one, frame) => {
    const there = frame.get(one.node)
    return there?.kind === one.kind && there.role === one.role && there.name === one.name ? there : undefined
  }
  if (kept(node, before)) return kept(node, before)
  // A spinner that goes and another that comes elsewhere is one placeholder made for another, not one that moved, as
  // Chrome's layout shift takes a node taken out and another added.
  if (!content(node) || !node.name || spinner(node)) return undefined
  const [alike, twins] = [
    [...before.values()].filter((was) => !kept(was, after) && was.kind === node.kind && was.name === node.name),
    [...after.values()].filter((now) => !kept(now, before) && now.kind === node.kind && now.name === node.name),
  ]
  if (!alike.length || alike.length !== twins.length) return undefined
  const place = (a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x
  return alike.sort(place)[twins.sort(place).indexOf(node)]
}

/// The layout shifts between each two reads: what was in sight in both and moved at least SHIFT_PX, but within INPUT_MS
/// of the person's press, each scored as Core Web Vitals score one, in a window `size`.
function shifts(read, size, pressed) {
  const [width, height] = size
  const clip = ({ x, y, width: w, height: h }) => [Math.max(0, x), Math.max(0, y), Math.min(width, x + w), Math.min(height, y + h)]
  const found = []
  for (let i = 1; i < read.length; i++) {
    const [before, after] = [read[i - 1], read[i]]
    if (pressed !== undefined && after.time >= pressed && after.time - pressed <= INPUT_MS) continue
    const moved = [...after.nodes.values()].flatMap((node) => {
      const was = same(node, before.nodes, after.nodes)
      if (!was) return []
      const [dx, dy] = [node.rect.x - was.rect.x, node.rect.y - was.rect.y]
      return Math.max(Math.abs(dx), Math.abs(dy)) >= SHIFT_PX ? [{ node, was, dx, dy }] : []
    })
    if (!moved.length) continue
    const impact = unionArea(moved.flatMap(({ node, was }) => [clip(was.rect), clip(node.rect)]).filter(([l, t, r, b]) => r > l && b > t)) / (width * height)
    const distance = Math.max(...moved.map(({ dx, dy }) => Math.max(Math.abs(dx), Math.abs(dy)))) / Math.max(width, height)
    // What went and came as they moved: a placeholder that went is what wasn't the size of what replaced it.
    const matched = new Set([...after.nodes.values()].map((node) => same(node, before.nodes, after.nodes)?.node))
    const went = [...before.nodes.values()].filter((node) => !matched.has(node.node) && content(node))
    const came = [...after.nodes.values()].filter((node) => !same(node, before.nodes, after.nodes) && content(node))
    found.push({ from: before.time, to: after.time, planned: [before.planned, after.planned], score: impact * distance, moved, went, came })
  }
  return found
}

/// Core Web Vitals' Cumulative Layout Shift of `found`: the largest sum of shifts in a session window, shifts less than
/// a second apart in a window of at most 5 s.
function cls(found) {
  let [worst, sum, start, last] = [0, 0, -Infinity, -Infinity]
  for (const shift of found) {
    if (shift.to - last > 1000 || shift.to - start > 5000) [sum, start] = [0, shift.to]
    sum += shift.score
    last = shift.to
    worst = Math.max(worst, sum)
  }
  return worst
}

/// What came into sight and went again in less than MIN_SHOWN_MS, but what the person's press took away. A node first read
/// at a time may have come any time since the read before, so it's a flash only if it wasn't there MIN_SHOWN_MS even from then.
function flashes(read, pressed) {
  let seen = new Map()
  let last = new Map()
  let before
  const found = []
  for (const { time, nodes } of read) {
    const next = new Map()
    for (const node of nodes.values()) {
      if (!content(node)) continue
      const was = same(node, last, nodes)
      next.set(node.node, was && seen.has(was.node) ? seen.get(was.node) : { node, from: time, since: before ?? time })
    }
    const kept = new Set(next.values())
    for (const shown of seen.values()) {
      if (kept.has(shown)) continue
      const { node, from, since } = shown
      if (time - since < MIN_SHOWN_MS && !(pressed !== undefined && time >= pressed)) found.push({ node, from, to: time })
    }
    ;[seen, last, before] = [next, nodes, time]
  }
  return found
}

/// The innermost node in sight that takes a press at `x`, `y`.
const under = (nodes, x, y) =>
  [...nodes.values()].filter((node) => PRESSABLE.has(node.role) && x >= node.rect.x && y >= node.rect.y && x < node.rect.x + node.rect.width && y < node.rect.y + node.rect.height).sort((a, b) => a.rect.width * a.rect.height - b.rect.width * b.rect.height)[0]

const named = (node) => (node ? `"${said(node)}"` : "nothing")
/// A node named by its words, or a box by the first words it holds, from `nodes`.
const called = (node, nodes) => (node.name ? named(node) : `${node.role ?? node.kind} holding ${named([...nodes.values()].find((one) => content(one) && one.name && one.rect.x >= node.rect.x && one.rect.y >= node.rect.y && one.rect.x < node.rect.x + node.rect.width && one.rect.y < node.rect.y + node.rect.height))}`)
const px = (n) => `${Math.round(n)}`

/// Whether `node` is inside `box`.
const inside = (node, box) => node.rect.x >= box.rect.x - 0.5 && node.rect.y >= box.rect.y - 0.5 && node.rect.x + node.rect.width <= box.rect.x + box.rect.width + 0.5 && node.rect.y + node.rect.height <= box.rect.y + box.rect.height + 0.5

/// The words a person reads in `nodes`.
const wordsOf = (nodes) => [...new Set(nodes.filter(content).map((node) => node.name).filter(Boolean))]

/// The invariants a run violated, from what it read, each `[invariant, what happened]`.
function judge(read, run, scene) {
  const broken = []
  const found = shifts(read, scene.size, run.press?.at ?? run.tapped)
  const score = cls(found)
  const first = found[0]
  if (first) {
    // Named by its words where it has them, else by those it holds.
    const { node, was, dx, dy } = first.moved.find(({ node }) => content(node) && node.name) ?? first.moved.find(({ node }) => node.name && node.role) ?? first.moved[0]
    const placeholder = first.went.find((gone) => gone.role === "status" || gone.role === "alert")
    const cause = placeholder ? `, as ${named(placeholder)} (${px(placeholder.rect.width)}×${px(placeholder.rect.height)}) went for what replaced it` : first.came.length ? `, as ${first.came.slice(0, 2).map(named).join(" and ")} came` : ""
    broken.push(["what was shown moved", `${called(node, read.find((frame) => frame.time === first.to).nodes)} went from ${px(was.rect.x)},${px(was.rect.y)} by ${px(dx)},${px(dy)} between ${first.from} and ${first.to} ms${cause}${first.moved.length > 1 ? `, with ${first.moved.length - 1} more` : ""}`])
  }
  if (score > GOOD_CLS) broken.push(["Cumulative Layout Shift over Google's good 0.1", score.toFixed(3)])
  const flashed = flashes(read, run.press?.at)
  if (flashed.length) broken.push(["it flashed", `${flashed.slice(0, 2).map(({ node, from, to }) => `${named(node)} for ${to - from} ms, from ${from}`).join(", ")}${flashed.length > 2 ? `, and ${flashed.length - 2} more` : ""}`])
  const blank = read.filter(({ time, nodes }) => time >= (run.tapped ?? 0) + SPINNER_DELAY_MS && ![...nodes.values()].some(content))
  if (blank.length) broken.push(["it was blank", `from ${blank[0].time} ms, past the spinner's delay${blank.at(-1) === read.at(-1) ? `, and still ${SETTLE_MS} ms after every answer came` : ""}`])
  if (run.press) {
    // What was pressed is under the finger as it comes up: the same node, or its page's making of it again.
    const [down, up] = [read.find((frame) => frame.planned === run.press.at), read.find((frame) => frame.planned === run.press.at + HOLD_MS)]
    const [pressed, lifted] = [down && under(down.nodes, run.press.x, run.press.y), up && under(up.nodes, run.press.x, run.press.y)]
    if (pressed && (!lifted || same(lifted, down.nodes, up.nodes) !== pressed)) broken.push(["a press came up on something else", `${named(pressed)} at ${px(run.press.x)},${px(run.press.y)} came up on ${named(lifted)} as an answer came`])
    return { broken, score, shift: first && { planned: first.planned } }
  }
  const all = [...read.at(-1).nodes.values()]
  if (!run.pending && all.some(spinner)) broken.push(["a spinner never ended", `${SETTLE_MS} ms after every answer came`])
  if (run.failing && !run.pending) {
    // The failure is shown as a problem, with the one action that fixes it (Try Again, as the tool isn't answering).
    // Where another answer's problem is shown already (a device that's nobody's), that one's is what's said.
    const problem = all.find((node) => node.role === "alert" && all.some((text) => text.name?.includes(FAILING) && inside(text, node)))
    // Those that follow it in the tree, which are in it: a screen behind a sheet it's in comes before.
    const actions = problem && all.slice(all.indexOf(problem) + 1).filter((node) => PRESSABLE.has(node.role) && inside(node, problem) && node.name !== messages.showDetails && node.name !== messages.hideDetails)
    // A toast is a listitem of the Notifications region (`toast.tsx`), drawn over the window for a few seconds.
    const toasted = read.some((frame) => [...frame.nodes.values()].some((node) => node.role === "listitem" && node.name?.includes(FAILING)))
    // A failure said in words on what the person acted on (a field's problem) is shown where they acted.
    const toasts = all.filter((node) => node.role === "listitem" && node.name?.includes(FAILING))
    const said = all.some((node) => node.name?.includes(FAILING) && node.role !== "listitem" && !toasts.some((one) => inside(node, one)))
    // What the person pressed is gone by then if it's no longer the node it was: nothing is left to show it on.
    const target = scene.tapped?.target
    const pressedNode = target && read.filter((frame) => frame.planned < run.tapped).at(-1)?.nodes
    const was = pressedNode && [...pressedNode.values()].find((node) => (target.name === undefined || node.name === target.name) && (target.role === undefined || node.role === target.role))
    const gone = was && !read.at(-1).nodes.has(was.node)
    if (!all.some((node) => node.role === "alert") && !said && !(toasted && gone)) broken.push(toasted ? [TOAST, `${run.failing} failed and only a toast says so`] : [SILENT, `${run.failing} failed and nothing says so`])
    else if (problem && actions.length !== 1) broken.push(["a problem without the one action that fixes it", `${actions.length} actions: ${actions.map(named).join(", ")}`])
  }
  return { broken, score, shift: first && { planned: first.planned }, words: wordsOf(all), ever: wordsOf(read.flatMap((frame) => [...frame.nodes.values()])) }
}

/// A run's name, as the report says it: each tool and when it answered, or that it failed.
const ordered = (run) => run.order.map((tool) => `${tool}${run.failing === tool ? " fails" : ""} at ${run.delays[tool]} ms`).join(", ") + (run.press ? `, pressed at ${run.press.at} ms` : "")

/// The runs that load `scene`, whose page asks `tools`: every interleaving of the first MAX_TOOLS, fast and slow, each
/// failing in turn, and pressed as each answer comes (`press`, filled once the slow run says what's in sight).
function runs(tools) {
  const [explored, rest] = [tools.slice(0, MAX_TOOLS), tools.slice(MAX_TOOLS)]
  const delaysOf = (order, first, apart) => Object.fromEntries([...order.map((tool, at) => [tool, first + at * apart]), ...rest.map((tool) => [tool, FAST_MS])])
  const all = []
  for (const order of orders(explored)) {
    all.push({ order, delays: delaysOf(order, FAST_MS, FAST_MS) })
    all.push({ order, delays: delaysOf(order, SLOW_FIRST_MS, SLOW_MS), slow: true, kept: !all.some((one) => one.slow) })
  }
  for (const tool of explored) all.push({ order: explored, delays: delaysOf(explored, SLOW_FIRST_MS, SLOW_MS), failing: tool })
  // What comes after the first MAX_TOOLS: slow, all at once, once those are in, and its last one failing.
  if (rest.length) {
    const late = { ...Object.fromEntries(explored.map((tool) => [tool, FAST_MS])), ...Object.fromEntries(rest.map((tool) => [tool, SLOW_FIRST_MS])) }
    all.push({ order: [...explored, ...rest], delays: late, slow: true })
    all.push({ order: [...explored, ...rest], delays: late, slow: true, failing: rest.at(-1) })
  }
  return all
}

/// Where a press goes as each answer of `run` comes: PRESS_LEAD_MS before it, on what takes a press and is in sight then,
/// the lowest, as what's above it loads.
const presses = (read, run, scene) =>
  Object.values(run.delays).flatMap((arrival) => {
    const time = arrival - PRESS_LEAD_MS
    const frame = read.filter((one) => one.time <= time).at(-1)
    const target = [...(frame?.nodes.values() ?? [])].filter((node) => PRESSABLE.has(node.role) && node.rect.y >= 0 && node.rect.y + node.rect.height <= scene.size[1]).sort((a, b) => b.rect.y - a.rect.y)[0]
    return target ? [{ at: time, x: Math.round(target.rect.x + target.rect.width / 2), y: Math.round(target.rect.y + target.rect.height / 2) }] : []
  })

/// When a run is read that taps at `at`: twice before, long enough that what's there already isn't taken for new, then as
/// answers that come `delays` after the tap are.
const afterTap = (at, delays) => [at - 250, at - 50, ...times(delays.map((delay) => delay + FRAME_MS * 2)).map((time) => at + time)]

/// One run of `scene` loading as `run` has it, its reads judged. With `snaps`, its pictures at those times too.
async function loaded(at, folder, scene, run, snaps = []) {
  mkdirSync(folder, { recursive: true })
  const answers = run.failing ? { ...scene.answers, [run.failing]: { $error: `${run.failing} ${FAILING}.` } } : scene.answers
  const { requests, reads } = plan(run.tapped === undefined ? times(Object.values(run.delays), scene.rounds) : afterTap(run.tapped, Object.values(run.delays)), run.press, snaps, run.tapped === undefined ? undefined : scene.tapped)
  const done = await play(at, folder, { ...scene, answers, delays: run.delays, errors: [...(scene.errors ?? []), FAILING] }, requests)
  // A page that threw as its answers came in this interleaving (it reads one before it's there, outside its `Loading`)
  // violated an invariant of its own; a run that failed otherwise says why.
  if (done.failed) return done.said.includes("the page threw") ? { broken: [["the page threw as its answers came", done.said.split("\n").at(-1).replace(/^Error: the page threw: /, "")]], score: 0 } : { failed: `the headless renderer failed: ${done.said.split("\n").at(-1)}` }
  const read = frames(done.answers, reads)
  const judged = judge(read, run, scene)
  // What it read of a run that violated an invariant, to look at: each time, and each node in sight then, its id, what it says and where it is.
  if (judged.broken.length) writeFileSync(join(folder, "timeline.json"), JSON.stringify(read.map(({ time, nodes }) => ({ time, nodes: [...nodes.values()].map((node) => [node.node, said(node), Math.round(node.rect.x), Math.round(node.rect.y), Math.round(node.rect.width), Math.round(node.rect.height), Number((node.opacity ?? 1).toFixed(2))]) }))))
  const pictures = Object.fromEntries(snaps.map((time) => [time, done.answers[reads.find((one) => one.planned === time).at]?.result?.png]))
  // What it read is let go once judged, as a pass over every app reads thousands of runs, but for the run whose reads
  // say what to press (`kept`), which keeps only where.
  return { presses: run.kept ? presses(read, run, scene) : undefined, ...judged, pictures }
}

/// The tools `scene`'s page asks as it opens, each by its name, but those whose answer never comes (`$pending`).
async function asked(at, folder, scene) {
  mkdirSync(folder, { recursive: true })
  const done = await play(at, folder, scene, [{ op: "clock", step: 1000 }, { op: "asks" }])
  if (done.failed) return { failed: `the headless renderer failed: ${done.said.split("\n").at(-1)}` }
  const asks = (done.answers[1]?.result?.asks ?? []).map((ask) => ask.split(" for ")[0])
  const tools = [...new Set(asks)]
  // The most times one tool is asked: a page asking it again once it has an answer (for each group, say) takes a round more.
  const rounds = Math.min(MAX_ROUNDS, Math.max(1, ...tools.map((tool) => asks.filter((ask) => ask === tool).length)))
  return { tools: tools.filter((tool) => !scene.answers[tool]?.$pending), pending: tools.some((tool) => scene.answers[tool]?.$pending), rounds }
}

/// The tools `scene`'s page asks only once its last tap is made, which are put in every interleaving as a page's others are.
async function askedAfter(at, folder, scene) {
  mkdirSync(folder, { recursive: true })
  const { before, ops } = scene.tapped
  const done = await play(at, folder, scene, [{ op: "clock", step: 0 }, ...before, { op: "asks" }, ...ops, { op: "clock", step: 1000 }, { op: "asks" }])
  if (done.failed) return { failed: `the headless renderer failed: ${done.said.split("\n").at(-1)}` }
  const [first, last] = [before.length + 1, before.length + 1 + ops.length + 1 + 1]
  const asks = (answers) => (answers?.result?.asks ?? []).map((ask) => ask.split(" for ")[0])
  const earlier = new Set(asks(done.answers[first]))
  const tools = [...new Set(asks(done.answers[last]))].filter((tool) => !earlier.has(tool))
  return { tools: tools.filter((tool) => !scene.answers[tool]?.$pending), pending: tools.some((tool) => scene.answers[tool]?.$pending), rounds: 1 }
}

/// A scene loaded in every interleaving: each run's verdict, the worst, and the pictures either side of its worst move.
async function explore(built, scene, folder) {
  const at = pageFolder(built, scene.page, folder, scene.uses)
  const { tools, pending, rounds, failed } = await (scene.tapped ? askedAfter : asked)(at, join(folder, "asks"), scene)
  if (failed) return { failed }
  if (!tools.length) return { tools, results: [] }
  scene = { ...scene, rounds }
  // After a tap only what's slow is waited for: what comes within the first half second of one is the person's own.
  const all = runs(tools).filter((one) => !scene.tapped || one.slow || one.failing).map((one) => (scene.tapped ? { ...one, pending, kept: false, tapped: scene.tapped.at } : { ...one, pending }))
  const results = await Promise.all(all.map(async (one, n) => ({ run: one, ...(await loaded(at, join(folder, String(n)), scene, one)) })))
  // A press as each answer comes, in the first slow interleaving, on what takes a press and is in sight then, the lowest,
  // as what's above it loads.
  const slow = results.find(({ run }) => run.kept)
  const pressed = (slow?.presses ?? []).map((press) => ({ ...slow.run, slow: false, kept: false, press }))
  results.push(...(await Promise.all(pressed.map(async (one, n) => ({ run: one, ...(await loaded(at, join(folder, `press-${n}`), scene, one)) })))))
  // A failure that left every word the page says with all its answers, at some time, is no silent one.
  const whole = results.find(({ run, failed, words }) => !failed && words && !run.failing && !run.press && !run.pending)?.words
  if (whole)
    for (const result of results) {
      if (!result.broken?.some(([invariant]) => invariant === SILENT)) continue
      // Said at any time, as a screen that cycles (Welcome's slides) says each in its turn.
      const shown = new Set(result.ever)
      if (whole.every((word) => shown.has(word))) result.broken = result.broken.filter(([invariant]) => invariant !== SILENT)
    }
  const worst = results.filter((result) => !result.failed).sort((a, b) => b.score - a.score || (b.shift ? 1 : 0) - (a.shift ? 1 : 0))[0]
  // The frames either side of the worst move, drawn again with pictures.
  if (worst?.shift) {
    const again = await loaded(at, join(folder, "worst"), scene, worst.run, [worst.shift.planned[0], worst.shift.planned[1]])
    for (const [name, time] of [["before", worst.shift.planned[0]], ["after", worst.shift.planned[1]]]) if (again.pictures?.[time]) writeFileSync(join(folder, `${name}.png`), Buffer.from(again.pictures[time], "base64"))
  }
  return { tools, results, worst }
}

/// Loads every scene of `targets` in every interleaving. → each line it says, how many scenes violated an invariant, and
/// `loading.json` in `--out`.
export async function loadings(targets) {
  const report = []
  const played = await Promise.all(
    targets.map(async (target) => {
      const name = target.endsWith("renderer/tests/gallery") ? "gallery" : target.split("/").at(-1)
      const built = join(out, "loading", name, ".build")
      const unbuilt = await build(target, built)
      if (unbuilt) return [{ said: [`${name}: ${unbuilt}`], failed: 1 }]
      const scenes = (await scenesOf(target, built, join(out, "loading", name, ".scenes"), true)).filter((scene) => !only || scene.name.toLowerCase().includes(only))
      // Scenes alike but for their taps and how long they're watched load alike: once.
      const alike = new Map()
      for (const scene of scenes) {
        const { name: _, taps, checks, motions, seeds, ...loads } = scene
        const key = JSON.stringify(loads)
        if (!alike.has(key)) alike.set(key, { ...scene, taps: [], alike: [] })
        alike.get(key).alike.push(scene.name)
      }
      // What a scene's last tap loads is waited for too: its scene opened with every answer at once, its taps made, and the
      // last one's page loading in every interleaving (scenes alike but for their names are taken once).
      const tapped = new Map()
      for (const scene of scenes) {
        if (!scene.taps.length) continue
        const { name: _, checks, motions, seeds, ...loads } = scene
        const key = JSON.stringify(loads)
        if (tapped.has(key)) continue
        const earlier = scene.taps.slice(0, -1)
        tapped.set(key, { ...scene, name: `${scene.name}, after its taps`, taps: [], alike: [scene.name], tapped: { before: [{ op: "clock", seek: 1000 }, ...earlier.flatMap((one) => [tap(one), { op: "clock", step: 1000 }])], ops: [tap(scene.taps.at(-1))], target: selector(scene.taps.at(-1)), at: 1400 + 1000 * earlier.length } })
      }
      return Promise.all(
        [...alike.values(), ...tapped.values()].map(async (scene) => {
          const folder = join(out, "loading", name, scene.name.replace(/[^\w.-]+/g, "-"))
          const explored = await explore(built, scene, folder)
          const label = `${name} · ${scene.name}`
          if (explored.failed) return { said: [`✗ ${label} · loading: ${explored.failed}`], failed: 1 }
          if (!explored.tools.length) return { said: [`· ${label} · loading: asks nothing ${scene.tapped ? "more after its taps" : "as it opens"}`], failed: 0 }
          const bad = explored.results.filter((result) => result.failed || result.broken.length)
          const worst = explored.worst
          report.push({ app: name, scene: scene.name, alike: scene.alike, tools: explored.tools, runs: explored.results.length, cls: worst?.score ?? 0, worst: worst && ordered(worst.run), broken: bad.map((result) => ({ run: ordered(result.run), failed: result.failed, broken: Object.fromEntries(result.broken ?? []) })), pictures: worst?.shift ? folder : undefined })
          const said = [`${bad.length ? "✗" : "✓"} ${label} · loading in ${explored.results.length} interleavings of ${explored.tools.join(", ")}: worst CLS ${(worst?.score ?? 0).toFixed(3)}${worst?.score ? ` (${ordered(worst.run)})` : ""}`]
          // Each invariant violated once, with the first run that violated it.
          const invariants = new Map()
          for (const result of bad) for (const [invariant, what] of result.failed ? [["the headless renderer failed", result.failed]] : result.broken) if (!invariants.has(invariant)) invariants.set(invariant, `    ${invariant}: ${what} (${ordered(result.run)})`)
          said.push(...invariants.values())
          if (worst?.shift) said.push(`    before and after: ${folder}/before.png, after.png`)
          return { said, failed: bad.length ? 1 : 0 }
        }),
      )
    }),
  )
  const all = played.flat()
  mkdirSync(join(out, "loading"), { recursive: true })
  writeFileSync(join(out, "loading", "loading.json"), JSON.stringify(report, null, 1))
  const failed = all.reduce((sum, scene) => sum + scene.failed, 0)
  return { said: [...all.flatMap((scene) => scene.said), `${all.length - failed} scenes load well, ${failed} don't; every scene's numbers in ${join(out, "loading", "loading.json")}`], failed }
}
