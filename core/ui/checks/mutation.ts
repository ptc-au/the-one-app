// Quick clicks of an optimistic write in every interleaving: `bun tooling/explore/states.ts core/ui/checks/mutation.ts`.
//
// A person clicks a tick three times quickly (on, off, on), each click a write of what it showed (`mutation` in
// `src/mutation.ts`): its scope's real queue (`queued`, `settled`) and each write's real request machine
// (`src/request.ts`), with the server keeping writes by their keys (`core/runtime/src/serve/writes.rs`, `assumptions.ts`), while the
// environment loses answers, loses requests, and stops the server until it's back. Each click shows at once (the guess);
// the screen shows the guesses until every write has settled, then what the server holds.
// After each step:
// - each click's write runs at most once, and the server takes them in the order they were clicked;
// and once nothing more can happen, every write has ended, the screen shows what the server holds, and where the
// server came back in time, that's the last click: none was lost.
import type { Machine } from "../../../tooling/explore/states.ts"
import { begin, budgetAt, refilled, step, type Budget, type Message, type Request } from "../src/request.ts"
import { queued, settled, type Scope } from "../src/scope.ts"
import { Code, type RpcStatus } from "../src/status.ts"

const UNAVAILABLE: RpcStatus = { code: Code.UNAVAILABLE, message: "No server answered" }
const SILENT = 4_000

type Write = { value: boolean; request?: Request; due: number; flying: number; sent: number }
type World = {
  now: number
  budget: Budget
  scope: Scope
  writes: Write[]
  /** What the server holds, and the clicks it took, in the order it took them. */
  held: boolean
  took: number[]
  server: "up" | "down"
  back: number
  faults: number
  /** Whether the order is broken: one taken before one clicked earlier. */
  broke?: string
}

function machine(name: string, options: { faults: number; back?: number; mutant?: "allAtOnce" }, breaks = false): Machine<World> {
  // Starts write `index`: its request begins.
  const start = (world: World, index: number | undefined): World => {
    if (index === undefined) return world
    const [request, effect] = begin(world.now)
    const writes = world.writes.slice()
    writes[index] = { ...writes[index], request, due: world.now + effect.wait!, flying: 1, sent: world.now }
    return { ...world, writes }
  }
  // Write `index` is told `message`; a write that ends lets the next of its scope start.
  const told = (world: World, index: number, message: Message, random = 0): World => {
    const write = world.writes[index]
    const [request, budget, effect] = step(write.request!, world.budget, message, world.now, random)
    const writes = world.writes.slice()
    const ended = request.state === "success" || request.state === "failed"
    writes[index] = { ...write, request, due: ended ? -1 : effect.wait !== undefined ? world.now + effect.wait : write.due, flying: write.flying + (effect.send ? 1 : 0), sent: effect.send ? world.now : write.sent }
    let after: World = { ...world, writes, budget }
    if (ended && write.request!.state !== request.state && options.mutant !== "allAtOnce") {
      const [scope, next] = settled(after.scope)
      after = start({ ...after, scope }, next)
    }
    return after
  }
  // The clicks, each queued as it's made.
  let world: World = { now: 0, budget: budgetAt(0), scope: { running: false, waiting: [] }, writes: [], held: false, took: [], server: options.back !== undefined ? "down" : "up", back: options.back ?? -1, faults: options.faults }
  ;[true, false, true].forEach((value, index) => {
    world = { ...world, writes: [...world.writes, { value, due: -1, flying: 0, sent: 0 }] }
    if (options.mutant === "allAtOnce") return void (world = start(world, index))
    const [scope, next] = queued(world.scope, index)
    world = start({ ...world, scope }, next)
  })

  const ran = (world: World, index: number): World => {
    if (world.took.includes(index)) return world
    const broke = world.took.some((other) => other > index) ? `click ${index} was taken after a later click` : world.broke
    return { ...world, held: world.writes[index].value, took: [...world.took, index], broke }
  }
  const landed = (world: World, index: number): World => {
    const writes = world.writes.slice()
    writes[index] = { ...writes[index], flying: writes[index].flying - 1 }
    return { ...world, writes }
  }

  return {
    name,
    init: [world],
    breaks,
    most: 3_000_000,
    moves(world) {
      if (world.broke) return []
      const moves: [string, World][] = []
      world.writes.forEach((write, index) => {
        if (!write.flying) return
        if (world.server === "up") {
          moves.push([`write ${index} answered`, told(ran(landed(world, index), index), index, { type: "answered" })])
          if (world.faults > 0) moves.push([`write ${index} ran, answer lost`, told({ ...ran(landed(world, index), index), faults: world.faults - 1 }, index, { type: "errored", status: UNAVAILABLE, offline: false })])
        }
        if (world.faults > 0 || world.server !== "up")
          moves.push([`write ${index} unanswered`, told({ ...landed(world, index), faults: world.server === "up" ? world.faults - 1 : world.faults }, index, { type: "errored", status: UNAVAILABLE, offline: false })])
      })
      const dues = world.writes.map((write) => write.due).filter((due) => due >= 0)
      if (world.back >= 0 && world.server !== "up") dues.push(world.back)
      const silent = world.writes.filter((write) => write.flying > 0).map((write) => write.sent + SILENT)
      if (dues.length && !(Math.min(...silent) < Math.min(...dues))) {
        const now = Math.min(...dues)
        for (const random of [0, 0.999]) {
          let later: World = { ...world, now, server: world.back >= 0 && now >= world.back ? "up" : world.server }
          later.writes.forEach((write, index) => {
            if (write.due === now) later = told(later, index, { type: "due" }, random)
          })
          moves.push([`${now} ms${random ? ", jitter most" : ""}`, later])
        }
      }
      return moves
    },
    key: (world) =>
      JSON.stringify({ ...world, now: undefined, budget: Math.round(refilled(world.budget, world.now).tokens * 1000), back: world.back < 0 ? -1 : world.back - world.now, writes: world.writes.map((write) => ({ ...write, due: write.due < 0 ? -1 : write.due - world.now, sent: write.flying ? write.sent - world.now : 0, request: write.request && { ...write.request, started: undefined, next: undefined, at: "started" in write.request ? write.request.started - world.now : 0 } })) }),
    always: (_before, _label, after) => after.broke ?? null,
    end(world) {
      if (world.writes.some((write) => write.request?.state !== "success" && write.request?.state !== "failed")) return "a write never ended"
      // Every write has settled: the guesses give way to what the server holds, which the screen then shows.
      if (options.back !== undefined && world.held !== world.writes.at(-1)!.value) return `the server holds ${world.held}, and the last click was ${world.writes.at(-1)!.value}: a click was lost`
      return null
    },
  }
}

export const machines: Machine<World>[] = [
  machine("three quick clicks through lost answers and requests", { faults: 2 }),
  machine("three quick clicks while the server restarts, back at 10 s", { faults: 1, back: 10_000 }),
  // Must be killed: clicks sent all at once, as with no scope, can be taken out of order.
  machine("mutant: no scope, every click sent at once", { faults: 1, mutant: "allAtOnce" }, true),
]
