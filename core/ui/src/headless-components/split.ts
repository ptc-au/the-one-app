// A list and what it opens pushed over it, with its state and no look: what's pushed is swiped back by a finger, as
// UINavigationController's interactive pop is, from its left edge or anywhere on it where nothing in it scrolls or
// drags across (iOS 26's content swipe). The host moves it as the finger does (`drag`): let go half the way
// across, or flicked toward the end, it closes; otherwise it springs back.
import type { Dragged } from "../types/ui.d.ts"

/** How fast a finger has to be going, in px/ms, for a swipe back to be a flick, which closes it from wherever it was let go,
 * and, the other way, which keeps it open from past half. */
const FLICK = 0.5

/** `{...createPop({ enabled: () => pushed() && touch(), onClose })}` on what's pushed over the list. Where it can't
 * be swiped, it has none of them, so it's nothing to a pointer or the keyboard. */
export function createPop(options: { enabled: () => boolean; onClose: () => void }) {
  const end = ({ offset, velocity, canceled, currentTarget }: Dragged) => {
    const width = currentTarget.getBoundingClientRect().width
    // As UINavigationController's interactive pop finishes: past half the way across, unless flicked back, or flicked on.
    const speed = velocity.x / 1000
    if (!canceled && (speed > FLICK || (offset.x > width / 2 && speed > -FLICK))) options.onClose()
  }
  return {
    get drag() {
      return options.enabled() ? ("x" as const) : undefined
    },
    // It goes only toward the end, and not at all the other way, as a pushed screen does.
    get dragConstraints() {
      return options.enabled() ? { left: 0 } : undefined
    },
    get dragElastic() {
      return options.enabled() ? 0 : undefined
    },
    get onDragEnd() {
      return options.enabled() ? end : undefined
    },
  }
}
