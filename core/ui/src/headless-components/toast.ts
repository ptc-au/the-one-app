// Toasts, with their state and no look: which show, for how long, and what a screen reader hears of them. From
// Vercel's UI SDK (Apache-2.0) at ab55044caee66cc8228fa7ed3525088a1b7b5af7: when each closes by itself,
// packages/core/src/components/toast/toast-timers.ts, copied (one countdown per toast, paused while the pointer rests
// on them or the page isn't seen, and the time paused kept, never reset); at most a few at once, the oldest going for a
// new one (toast-api.ts's `maxVisible`); each read out as it comes (foundation/platform/announce.ts). Swiped away as
// Sonner's (emilkowalski/sonner, MIT, src/index.tsx) are: let go 45 px along or flicked faster than 0.11 px/ms, it's
// dismissed, and paused while it's held; it rests above what a screen anchors it to, as Material's
// `Snackbar.setAnchorView` has it, and the pointer pauses it only as a mouse's does (Sonner's `onMouseEnter`).
import { createEffect, createRoot, createSignal } from "solid-js"
import { touch, visible } from "#bridge"
import { announce } from "../behavior-primitives/announce.tsx"
import type { Dragged } from "../types/ui.d.ts"

/** Why the countdowns are paused: the pointer on them, a finger holding one, the page not seen. */
type PauseReason = "item-hover" | "item-drag" | "page-hide"

type Countdown = { duration: number; remaining: number; startedAt?: number; timer?: ReturnType<typeof setTimeout> }

/** One countdown per toast shown, and one set of pause reasons, each cleared on its own. */
function createToastTimers(expire: (id: number) => void, now = () => Date.now()) {
  const countdowns = new Map<number, Countdown>()
  const reasons = new Set<PauseReason>()
  function stop(countdown: Countdown) {
    if (countdown.startedAt === undefined) return
    clearTimeout(countdown.timer)
    countdown.remaining -= now() - countdown.startedAt
    countdown.startedAt = undefined
    countdown.timer = undefined
  }
  function start(id: number, countdown: Countdown) {
    if (countdown.startedAt !== undefined) return
    countdown.startedAt = now()
    countdown.timer = setTimeout(() => (countdowns.delete(id), expire(id)), Math.max(0, countdown.remaining))
  }
  const apply = () => {
    for (const [id, countdown] of countdowns) reasons.size ? stop(countdown) : start(id, countdown)
  }
  return {
    add: (id: number, duration: number) => (countdowns.set(id, { duration, remaining: duration }), apply()),
    remove: (id: number) => {
      const countdown = countdowns.get(id)
      if (countdown) stop(countdown)
      countdowns.delete(id)
    },
    /** Pauses every countdown for a reason, until that reason is cleared. */
    pause: (reason: PauseReason) => void (!reasons.has(reason) && (reasons.add(reason), apply())),
    /** Clears one reason. Countdowns resume once no reason is left. */
    resume: (reason: PauseReason) => void (reasons.delete(reason) && apply()),
  }
}

/** A toast: what it says, and its one action. */
export type Toast = { id: number; title: string; action?: { label: string; run: () => void } }

/** At most this many show at once; the oldest goes for a new one. */
const MOST = 3

/** Sonner's `SWIPE_THRESHOLD`: let go this far along, in pixels, a toast is dismissed. */
const SWIPE = 45
/** Sonner's `swipeVelocityThreshold`: flicked faster than this, in pixels a millisecond, it's dismissed. */
const FLICK = 0.11

const [anchors, setAnchors] = createSignal<number[]>([])
/** `createEffect(() => height, (height) => height ? anchor(height) : undefined)`: a screen's controls at the foot of
 * the window, `height` from its bottom edge, which toasts sit above (Material's `setAnchorView`), as long as they're
 * there. → what stops it. */
export function anchor(height: number): () => void {
  setAnchors((now) => [...now, height])
  return () => setAnchors((now) => now.filter((_, at) => at !== now.indexOf(height)))
}
/** How far above the window's bottom edge the toasts rest: the tallest of what's anchored them, or 0. */
export const anchored = () => Math.max(0, ...anchors())

/** `const toasts = createToaster()`: the toasts, which `show` adds and `dismiss` takes away, which the host draws
 * going (its style's `exiting`); spread `item(id, swiped)` on each. */
export function createToaster() {
  const [toasts, setToasts] = createSignal<Toast[]>([])
  let made = 0
  // Whose pointer rests on them, and which a finger holds: a toast that goes while held never hears its pointer leave.
  const held = { "item-hover": new Set<number>(), "item-drag": new Set<number>() }
  const hold = (reason: keyof typeof held, id: number, on: boolean) => {
    held[reason][on ? "add" : "delete"](id)
    held[reason].size ? timers.pause(reason) : timers.resume(reason)
  }
  const dismiss = (id: number) => {
    timers.remove(id)
    hold("item-hover", id, false)
    hold("item-drag", id, false)
    setToasts((now) => now.filter((one) => one.id !== id))
  }
  const timers = createToastTimers(dismiss)
  // A page that isn't seen keeps its toasts until it is.
  createRoot(() => createEffect(visible, (seen) => (seen ? timers.resume("page-hide") : timers.pause("page-hide"))))
  return {
    toasts,
    dismiss,
    show: (title: string, action?: Toast["action"], error = false) => {
      if (toasts().length >= MOST) dismiss(toasts()[0].id)
      const id = ++made
      setToasts((now) => [...now, { id, title, action }])
      // An error stays long enough to read three lines.
      timers.add(id, error ? 12000 : action ? 8000 : 4000)
      announce(title)
    },
    /** One toast's parts: paused while a mouse rests on it, or while it's dragged (down, or along), and dismissed once
     * dragged far enough or flicked, which `swiped` is told as it goes: the way it's going, `x` or `y` -1, 0 or 1. */
    item: (id: number, swiped: (away: { x: number; y: number }) => void) => ({
      // A finger lands on it as its pointer does and never leaves, so only a mouse's hover counts.
      onPointerEnter: () => !touch() && hold("item-hover", id, true),
      onPointerLeave: () => hold("item-hover", id, false),
      drag: true as const,
      // Up it gives a little, as a pulled sheet's top does: down and along are where it goes.
      dragConstraints: { top: 0 },
      onDragStart: () => hold("item-drag", id, true),
      onDragEnd: ({ offset, velocity, canceled }: Dragged) => {
        hold("item-drag", id, false)
        if (canceled) return
        const along = Math.abs(offset.x) > Math.abs(offset.y)
        const [amount, speed] = along ? [offset.x, velocity.x] : [offset.y, velocity.y]
        // Down at the foot of the window, or either way along; never up, where it came from.
        if (!along && amount <= 0) return
        if (Math.abs(amount) >= SWIPE || (Math.sign(speed) === Math.sign(amount) && Math.abs(speed) / 1000 > FLICK)) {
          swiped(along ? { x: Math.sign(amount), y: 0 } : { x: 0, y: 1 })
          dismiss(id)
        }
      },
    }),
    /** Escape dismisses every toast: where there's a keyboard, a toast that has no button has no other way to go. */
    dismissAll: () => toasts().forEach((one) => dismiss(one.id)),
  }
}
