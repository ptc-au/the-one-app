// A mutation scope's queue, as a pure machine (`mutation` in mutation.ts drives it; core/ui/checks/mutation.ts runs it
// through every order): TanStack Query's mutation `scope`, whose mutations run one at a time, in the order asked.

/** A scope's writes: whether one is under way, and those waiting, first first. The order is the order of the clicks. */
export type Scope = { running: boolean; waiting: number[] }

/** Write `id` asked in `scope`: the scope after, and the write to start now, if any. */
export const queued = (scope: Scope, id: number): [Scope, number | undefined] =>
  scope.running ? [{ running: true, waiting: [...scope.waiting, id] }, undefined] : [{ running: true, waiting: scope.waiting }, id]

/** The write under way in `scope` settled: the scope after, and the next to start, if any. */
export const settled = (scope: Scope): [Scope, number | undefined] =>
  scope.waiting.length ? [{ running: true, waiting: scope.waiting.slice(1) }, scope.waiting[0]] : [{ running: false, waiting: [] }, undefined]
