// A page's calls in every interleaving: `bun tooling/explore/states.ts core/ui/checks/request.ts`.
//
// It runs the real request machine (`src/request.ts`) as `call` drives it (`src/bridge.ts`): each attempt says the
// request's one idempotency key, each answer and error is a message, time passes only to the next timer that's due,
// and the jitter is its least or its most. The environment, keeping to its assumptions (`assumptions.ts`), stops and
// restarts the server, freezes it (the client's connection then errors, as `SILENT` in core/client's transport has
// it), loses a request on its way or an answer after the server ran it, sends an answer twice, crashes the server as it
// runs a write (its claim stays, as `core/runtime/src/serve/writes.rs`' does), and takes the device offline and back. The server keeps
// writes by their keys as `core/runtime/src/serve/writes.rs` does (checked in `core/runtime/checks/writes.rs`): one run per key, done ones answered again, a running one
// answered `ABORTED` (`WRITE_NOT_RUN`), and one that never began kept nowhere.
// After each step:
// - each key's write runs at most once;
// - an attempt is asked again only within the budget (more than half its tokens left) and the deadline;
// - an error that asking again can't help (`PERMISSION_DENIED`) fails at once, on its first attempt;
// - nothing is asked after the deadline, and nothing is still under way past it;
// and once nothing more can happen, every request has ended, `success` or `failed`, and where the server only
// restarted, coming back with time to spare, each has succeeded.
import type { Machine } from "../../../tooling/explore/states.ts"
import { begin, budgetAt, refilled, step, BUDGET, POLICY, type Budget, type Effect, type Message, type Request } from "../src/request.ts"
import { Code, type RpcStatus } from "../src/status.ts"

const UNAVAILABLE: RpcStatus = { code: Code.UNAVAILABLE, message: "No server answered" }
const ABORTED: RpcStatus = { code: Code.ABORTED, message: "It's still being done", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "WRITE_NOT_RUN", domain: "core" }] }
const DENIED: RpcStatus = { code: Code.PERMISSION_DENIED, message: "You don't have access to this." }

type Call = {
  request: Request
  /** The idempotency key each of its attempts says. */
  key: string
  /** When its timer is due, in ms, or -1 for none. */
  due: number
  /** How many of its attempts are on their way, or being run. */
  flying: number
  /** Its attempts, the first too. */
  attempts: number
  /** When its last attempt was asked. */
  sent: number
}

/** How long a connection that's gone silent takes to error (`SILENT`, core/client/src/transport.rs). */
const SILENT = 4_000

type World = {
  now: number
  budget: Budget
  calls: Call[]
  server: "up" | "down" | "frozen"
  online: boolean
  /** What the server keeps of each key: a write it's running or has done (`core/runtime/src/serve/writes.rs`). */
  claims: Record<string, "running" | "done">
  /** How many times each key's write ran. */
  ran: Record<string, number>
  /** How many more faults the environment may make. */
  faults: number
  /** Whether the server refuses everything for who's asking (`PERMISSION_DENIED`). */
  denies: boolean
  /** When the server is back for good (a restart), or -1. */
  back: number
  /** The invariant a step violated, kept to report it. */
  broke?: string
}

type Options = {
  calls?: number
  faults?: number
  server?: World["server"]
  denies?: boolean
  back?: number
  /** Whether the device may go offline (for as long as it likes). */
  offline?: boolean
  /** Whether the server may crash as it runs a write, its claim kept. */
  crashes?: boolean
  /** A change to how `call` drives the machine, which must be killed. */
  mutant?: "newKeyEachAttempt" | "noBudget" | "noDeadline" | "retriesEverything" | "pausedForever"
}

function machine(name: string, options: Options, breaks = false): Machine<World> {
  const policy = options.mutant === "noDeadline" ? { ...POLICY, deadline: Number.MAX_SAFE_INTEGER / 4 } : POLICY
  const told = (world: World, index: number, message: Message, random = 0): World => {
    const calls = world.calls.slice()
    const call = { ...calls[index] }
    let request: Request
    let budget: Budget
    let effect: Effect
    const said = message
    if (options.mutant === "retriesEverything" && message.type === "errored" && message.status === DENIED) message = { ...message, status: UNAVAILABLE }
    if (options.mutant === "pausedForever" && call.request.state === "paused" && message.type === "due") return world
    const given = options.mutant === "noBudget" ? budgetAt(world.now) : world.budget
    ;[request, budget, effect] = step(call.request, given, message, world.now, random, policy)
    const retry = effect.send && call.request.state === "retrying"
    // The mutant spends from the page's budget as it asks again, but never looks at it first.
    if (options.mutant === "noBudget") budget = retry ? { ...refilled(world.budget, world.now), tokens: refilled(world.budget, world.now).tokens - 1 } : world.budget
    let broke = world.broke
    if (retry && budget.tokens < BUDGET.tokens / 2 - 1e-9) broke ??= `${name}: asked again leaving ${budget.tokens.toFixed(2)} tokens`
    if (effect.send) {
      if ("started" in call.request && world.now >= call.request.started + POLICY.deadline) broke ??= `${name}: asked again at ${world.now} ms, past the deadline`
      call.flying += 1
      call.attempts += 1
      call.sent = world.now
      if (options.mutant === "newKeyEachAttempt") call.key = `${call.key.split("#")[0]}#${call.attempts}`
    }
    if (said.type === "errored" && said.status?.code === Code.PERMISSION_DENIED && request.state !== "failed") broke ??= `${name}: PERMISSION_DENIED wasn't failed at once`
    call.due = request.state === "success" || request.state === "failed" ? -1 : effect.wait !== undefined ? world.now + effect.wait : call.due
    call.request = request
    calls[index] = call
    return { ...world, calls, budget, broke }
  }
  const init: World[] = []
  let world: World = {
    now: 0,
    budget: budgetAt(0),
    calls: [],
    server: options.server ?? "up",
    online: true,
    claims: {},
    ran: {},
    faults: options.faults ?? 2,
    denies: options.denies ?? false,
    back: options.back ?? -1,
  }
  for (let index = 0; index < (options.calls ?? 1); index++) {
    const [request, effect] = begin(0, policy)
    world = { ...world, calls: [...world.calls, { request, key: `k${index}`, due: effect.wait!, flying: 1, attempts: 1, sent: 0 }] }
  }
  init.push(world)

  // An attempt of `index` reaching the server: what it does and answers (`core/runtime/src/serve/writes.rs`), as a message.
  const reached = (world: World, index: number): [World, Message] => {
    const key = world.calls[index].key
    if (world.denies) return [world, { type: "errored", status: DENIED, offline: false }]
    if (world.claims[key] === "done") return [world, { type: "answered" }]
    if (world.claims[key] === "running") return [world, { type: "errored", status: ABORTED, offline: false }]
    return [{ ...world, claims: { ...world.claims, [key]: "done" }, ran: { ...world.ran, [key]: (world.ran[key] ?? 0) + 1 } }, { type: "answered" }]
  }
  const landed = (world: World, index: number) => {
    const calls = world.calls.slice()
    calls[index] = { ...calls[index], flying: calls[index].flying - 1 }
    return { ...world, calls }
  }

  return {
    name,
    init,
    breaks,
    most: 3_000_000,
    moves(world) {
      if (world.broke) return []
      const moves: [string, World][] = []
      world.calls.forEach((call, index) => {
        if (call.flying === 0) return
        const fault = world.faults > 0
        const offline = !world.online
        if (world.server === "up" && world.online) {
          const [ran, message] = reached(landed(world, index), index)
          moves.push([`call ${index} answered`, told(ran, index, message)])
          // An answer sent twice, the copy heard at once too.
          if (fault) moves.push([`call ${index} answered twice`, told(told({ ...ran, faults: ran.faults - 1 }, index, message), index, message)])
          // Run, and its answer lost: the client's connection errors.
          if (fault) moves.push([`call ${index} ran, answer lost`, told({ ...ran, faults: ran.faults - 1 }, index, { type: "errored", status: UNAVAILABLE, offline })])
          // The server crashes as it runs a write, its claim kept.
          if (fault && options.crashes !== false && !world.claims[call.key] && !world.denies) {
            const crashed = { ...landed(world, index), server: "down" as const, faults: world.faults - 1, claims: { ...world.claims, [call.key]: "running" as const } }
            moves.push([`call ${index} crashed the server`, told(crashed, index, { type: "errored", status: UNAVAILABLE, offline })])
          }
        }
        // Lost on its way, or no server answers, or the connection to a frozen one errors: it never ran.
        if (fault || world.server !== "up" || !world.online)
          moves.push([`call ${index} unanswered`, told({ ...landed(world, index), faults: world.server !== "up" || !world.online ? world.faults : world.faults - 1 }, index, { type: "errored", status: UNAVAILABLE, offline })])
      })
      // The server stops, freezes, or comes back; the device goes offline or comes back, which resumes what's paused.
      if (world.faults > 0 && world.server === "up" && world.back < 0) {
        moves.push(["server stops", { ...world, server: "down", faults: world.faults - 1 }])
        moves.push(["server freezes", { ...world, server: "frozen", faults: world.faults - 1 }])
      }
      if (world.server !== "up" && world.back < 0 && world.faults > 0) moves.push(["server back", { ...world, server: "up", faults: world.faults - 1 }])
      if (world.faults > 0 && world.online && options.offline !== false) moves.push(["offline", { ...world, online: false, faults: world.faults - 1 }])
      if (!world.online) {
        let back = { ...world, online: true }
        back.calls.forEach((call, index) => {
          if (call.request.state === "paused") back = told(back, index, { type: "online" })
        })
        moves.push(["online", back])
      }
      // Time passes to the next timer due, or to when the server's back, each jitter its least or its most.
      const dues = world.calls.map((call) => call.due).filter((due) => due >= 0)
      if (world.back >= 0 && world.server !== "up") dues.push(world.back)
      // An attempt on its way is answered or errors within `SILENT` (`client-answers` in assumptions.ts).
      const silent = world.calls.filter((call) => call.flying > 0).map((call) => call.sent + SILENT)
      if (dues.length && !(Math.min(...silent) < Math.min(...dues))) {
        const now = Math.min(...dues)
        for (const random of [0, 0.999]) {
          let later: World = { ...world, now, server: world.back >= 0 && now >= world.back ? "up" : world.server }
          later.calls.forEach((call, index) => {
            if (call.due === now) later = told(later, index, { type: "due" }, random)
          })
          moves.push([`${now} ms${random ? ", jitter most" : ""}`, later])
        }
      }
      return moves
    },
    key: (world) => JSON.stringify({ ...world, now: undefined, budget: Math.round(refilled(world.budget, world.now).tokens * 1000), calls: world.calls.map((call) => ({ ...call, due: call.due < 0 ? -1 : call.due - world.now, sent: call.flying ? call.sent - world.now : 0, request: { ...call.request, started: undefined, next: undefined, at: "started" in call.request ? call.request.started - world.now : 0 } })), back: world.back < 0 ? -1 : world.back - world.now }),
    always(_before, _label, after) {
      if (after.broke) return after.broke
      const writes: Record<string, number> = {}
      for (const [key, times] of Object.entries(after.ran)) writes[key.split("#")[0]] = (writes[key.split("#")[0]] ?? 0) + times
      for (const [key, times] of Object.entries(writes)) if (times > 1) return `call ${key.slice(1)}'s write ran ${times} times`
      for (const call of after.calls) {
        const ended = call.request.state === "success" || call.request.state === "failed"
        if (!ended && "started" in call.request && after.now >= call.request.started + POLICY.deadline) return `a call was still ${call.request.state} at ${after.now} ms, past the deadline`
      }
      return null
    },
    end(world) {
      for (const call of world.calls) if (call.request.state !== "success" && call.request.state !== "failed") return `a call never ended: ${call.request.state}`
      if (options.back !== undefined && world.calls.some((call) => call.request.state !== "success")) return "the server came back in time, and a call failed"
      return null
    },
  }
}

export const machines: Machine<World>[] = [
  machine("a write through every fault", { faults: 3 }),
  machine("two calls share the budget, the server stopped", { calls: 2, faults: 1, server: "down" }),
  machine("a restart: the server back at 5 s", { faults: 0, server: "down", back: 5_000 }),
  machine("a restart: the server back at 20 s, an answer lost once", { faults: 1, server: "down", back: 20_000, crashes: false, offline: false }),
  machine("a restart: the server back at 50 s, two answers lost", { faults: 2, server: "down", back: 50_000, crashes: false, offline: false }),
  machine("refused: permission", { faults: 2, denies: true }),
  // Each must be killed, which shows the invariants would see it.
  machine("mutant: a new key each attempt", { faults: 2, mutant: "newKeyEachAttempt" }, true),
  machine("mutant: no budget", { calls: 2, faults: 0, server: "down", mutant: "noBudget" }, true),
  machine("mutant: no deadline", { faults: 1, server: "down", mutant: "noDeadline" }, true),
  machine("mutant: asks again what can't help", { faults: 0, denies: true, mutant: "retriesEverything" }, true),
  machine("mutant: paused forever", { faults: 1, mutant: "pausedForever" }, true),
]
