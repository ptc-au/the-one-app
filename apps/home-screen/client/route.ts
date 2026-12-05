// Which of the Home Screen's screens the page's route is at, which the route (`routes/`) says: the Home screenfuls, `/`,
// or the App Library, `/library`. The launcher is one state machine, so both routes draw it, and what it shows follows this.
import { createSignal } from "solid-js"

export type Shown = "home" | "library"
export const PATHS: Record<Shown, string> = { home: "/", library: "/library" }
export const [shown, setShown] = createSignal<Shown>("home")
