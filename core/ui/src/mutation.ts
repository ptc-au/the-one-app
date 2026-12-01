// Every write a screen makes, optimistic by default: what it changes shows at once, the write goes out by `call` (asked
// again by itself while asking again can help, with one idempotency key), and the screen then shows what the server
// holds. It's TanStack Query's mutation (`onMutate`'s guess, rolled back on failure, the query invalidated once it's
// settled, mutations of one `scope` run one at a time) on Solid 2's own optimistic primitives: a guess made in an
// `action` (`createOptimisticStore`'s or `createOptimistic`'s setter) shows at once and reverts onto the truth once the
// action settles, whether the write was done or not. TanStack's own Solid adapters are for Solid 1 (`@tanstack/solid-db`)
// or a release candidate (`@tanstack/solid-query` 6).
import { action, refresh } from "solid-js"
import { toast } from "./styled-components/toast.tsx"
import { queued, settled, type Scope } from "./scope.ts"

const scopes = new Map<string, Scope>()
const starts = new Map<number, () => void>()
let ids = 0

/** Runs `write` once every write asked before it in `scope` has settled. → what it gives. */
function inTurn<T>(scope: string, write: () => Promise<T>): Promise<T> {
  return new Promise<T>((done, failed) => {
    const id = ++ids
    const next = (start: number | undefined) => start !== undefined && starts.get(start)?.()
    starts.set(id, () => {
      starts.delete(id)
      write()
        .then(done, failed)
        .finally(() => {
          const [after, start] = settled(scopes.get(scope)!)
          scopes.set(scope, after)
          next(start)
        })
    })
    const [after, start] = queued(scopes.get(scope) ?? { running: false, waiting: [] }, id)
    scopes.set(scope, after)
    next(start)
  })
}

/// `const tick = mutation({ guess: (id, ticked) => setReceipts((all) => void (all.find((one) => one.id === id)!.ticked = ticked)), write: (id, ticked) => call("claims_tick", { id, ticked }), refresh: receipts })`:
/// a write, optimistic: `guess` changes what's shown at once (a setter of `createOptimisticStore` or `createOptimistic`
/// over what the screen reads), `write` makes it, and `refresh` is what's asked again once it's done, onto which the
/// guess gives way, done or not. Writes of one `scope` (by default every write of the page) go one at a time, in the
/// order they were asked, so clicks made quickly each count, the last last. One that fails once asking again can't
/// help shows its error in a toast, and the screen goes back to what the server holds. Say what's set, not a toggle
/// (`ticked: !receipt.ticked`, read from what's shown), so each click means what it showed.
export function mutation<A extends unknown[]>(options: { guess?: (...args: A) => void; write: (...args: A) => Promise<unknown>; refresh?: Parameters<typeof refresh>[0]; scope?: string }) {
  const run = action(function* (...args: A) {
    options.guess?.(...args)
    try {
      yield inTurn(options.scope ?? "", () => options.write(...args))
    } catch (error) {
      void toast(error as Error)
    }
    if (options.refresh) refresh(options.refresh)
  })
  return (...args: A) => void run(...args)
}
