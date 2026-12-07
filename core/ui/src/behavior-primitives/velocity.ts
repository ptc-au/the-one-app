// How fast a finger or a pointer was going as it let go, from its moves: Vercel's UI SDK's tracker, as it ships.
import { createVelocityTracker, projectDistance } from "@ui-sdk/core/gesture"

export { createVelocityTracker }

/** How far something let go at `velocity` (px/ms) goes on by itself, slowing as a phone's scrolling does: UIKit's
 * normal deceleration rate, which the UI SDK's sheet coasts at (foundation/popups/sheet-pointer.ts). */
export const projected = (velocity: number, rate = 0.998) => projectDistance(velocity, rate)
