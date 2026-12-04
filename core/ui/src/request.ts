// The state every call of a page is in, as a pure machine: a request, a message (an answer, an error, its timer, the
// device back online), the time and a random number in, the request after and what to do out. `call` in bridge.ts
// drives it; core/ui/checks/request.ts runs it through every order of messages.
//
//   loading ─► success
//      │  └──► failed            (the error says asking again can't help, the deadline passed, or the budget is spent)
//      ├─► retrying ─► loading   (attempt n, asked again at `next`)
//      └─► paused ──► loading    (the device is offline, asked again once it's back)
//
// It's TanStack Query's retryer (`query-core/src/retryer.ts`: failures counted, paused while offline and continued
// once back) with what that leaves out: exponential backoff with full jitter (AWS's "Exponential Backoff and Jitter"),
// a server's `RetryInfo` honoured, a retry budget shared by every request of the page (gRPC's retry throttling, A6),
// and one deadline for the whole request. TanStack's own Solid adapter for Solid 2.0, `@tanstack/solid-query` 6, is a
// release candidate, and its retryer isn't exported from `query-core`, so it's copied here.
import { Code, retryDelay, type RpcStatus } from "./status.ts"

/** How a request is asked again, in milliseconds: backoff from `base`, never past `cap`, all of it within `deadline`. */
export const POLICY = { base: 500, cap: 8_000, deadline: 60_000 }

/**
 * The page's retry budget, gRPC's retry throttling (A6) with Finagle's floor: a retry takes a token, an answer gives back
 * `ratio`, a token comes back each `refill` ms, and a retry waits until it would leave at least half of them.
 */
export const BUDGET = { tokens: 10, ratio: 0.1, refill: 1_000 }

export type Request =
  | { state: "loading"; attempt: number; started: number; last?: RpcStatus }
  | { state: "retrying"; attempt: number; started: number; next: number; last: RpcStatus }
  | { state: "paused"; attempt: number; started: number; last: RpcStatus }
  | { state: "success"; attempt: number }
  | { state: "failed"; attempt: number; status: RpcStatus }

export type Message =
  | { type: "answered" }
  /** An attempt failed: with the status it said, if any, and whether the device was offline then. */
  | { type: "errored"; status?: RpcStatus; offline: boolean }
  /** The timer it last asked for went off. */
  | { type: "due" }
  /** The device reaches its network again. */
  | { type: "online" }

/** What to do: ask (again), and when to say `due`, in ms from now. */
export type Effect = { send?: true; wait?: number }

/** A page's budget: its tokens as of `at`. */
export type Budget = { tokens: number; at: number }

/** A full budget, at `now`. */
export const budgetAt = (now: number): Budget => ({ tokens: BUDGET.tokens, at: now })

/** `budget` at `now`, with the tokens that came back since. */
export const refilled = (budget: Budget, now: number): Budget => ({ tokens: Math.min(BUDGET.tokens, budget.tokens + Math.max(0, now - budget.at) / BUDGET.refill), at: now })

/** How long from `now` until a retry leaves at least half the tokens. */
const untilToken = (budget: Budget, now: number) => Math.max(0, Math.ceil((BUDGET.tokens / 2 + 1 - refilled(budget, now).tokens) * BUDGET.refill))

/** Whether asking again can help, as AIP-194 says of each code: a write too, as each attempt says its idempotency key. */
export const retryable = (status: RpcStatus) =>
  status.code === Code.UNAVAILABLE ||
  status.code === Code.DEADLINE_EXCEEDED ||
  status.code === Code.ABORTED ||
  (status.code === Code.RESOURCE_EXHAUSTED && retryDelay(status) !== undefined)

/** What a request that couldn't reach its network says, where its client said nothing more. */
const OFFLINE: RpcStatus = { code: Code.UNAVAILABLE, message: "Can't reach your network" }

/** A request begun at `now`: it asks, and its deadline is its timer. */
export const begin = (now: number, policy = POLICY): [Request, Effect] => [{ state: "loading", attempt: 1, started: now }, { send: true, wait: policy.deadline }]

/**
 * The request after `message` at `now`, with the page's `budget`, and `random` in [0, 1) for the jitter: the request,
 * the budget and what to do.
 */
export function step(request: Request, budget: Budget, message: Message, now: number, random: number, policy = POLICY): [Request, Budget, Effect] {
  const left = "started" in request ? request.started + policy.deadline - now : 0
  const failed = (status: RpcStatus): [Request, Budget, Effect] => [{ state: "failed", attempt: request.attempt, status }, budget, {}]
  switch (request.state) {
    case "loading":
      if (message.type === "answered") {
        const back = refilled(budget, now)
        return [{ state: "success", attempt: request.attempt }, { ...back, tokens: Math.min(BUDGET.tokens, back.tokens + BUDGET.ratio) }, {}]
      }
      if (message.type === "due") return left <= 0 ? failed(request.last ?? { code: Code.DEADLINE_EXCEEDED, message: `No answer in ${policy.deadline / 1000} s` }) : [request, budget, { wait: left }]
      if (message.type !== "errored") return [request, budget, {}]
      {
        const status = message.status ?? (message.offline ? OFFLINE : undefined)
        if (!status) return failed({ code: Code.UNKNOWN, message: "It failed" })
        // Offline isn't the server struggling: it waits for the device to be back, spending nothing.
        if (message.offline && retryable(status)) return [{ state: "paused", attempt: request.attempt, started: request.started, last: status }, budget, { wait: left }]
        if (!retryable(status)) return failed(status)
        const jittered = retryDelay(status) ?? Math.floor(random * Math.min(policy.cap, policy.base * 2 ** (request.attempt - 1)))
        const delay = jittered + untilToken(budget, now + jittered)
        if (delay >= left) return failed(status)
        return [{ state: "retrying", attempt: request.attempt, started: request.started, next: now + delay, last: status }, budget, { wait: delay }]
      }
    case "retrying": {
      if (message.type !== "due") return [request, budget, {}]
      if (left <= 0) return failed(request.last)
      // Another request may have taken the token meanwhile.
      const wait = Math.max(request.next - now, untilToken(budget, now))
      if (wait > 0) return wait >= left ? failed(request.last) : [request, budget, { wait }]
      const spent = refilled(budget, now)
      return [{ state: "loading", attempt: request.attempt + 1, started: request.started, last: request.last }, { ...spent, tokens: spent.tokens - 1 }, { send: true, wait: left }]
    }
    case "paused":
      if (message.type === "due" && left <= 0) return failed(request.last)
      if (message.type !== "online") return [request, budget, {}]
      return [{ state: "loading", attempt: request.attempt + 1, started: request.started, last: request.last }, budget, { send: true, wait: left }]
    default:
      return [request, budget, {}]
  }
}
