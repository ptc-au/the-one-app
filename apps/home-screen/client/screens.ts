import { createEffect, createMemo, untrack } from "solid-js"
import { link, navigate, safeArea, toolInput, viewport } from "ui"
import { launcherRoom, measure } from "./layout.ts"
import { type Kind, pack, type Page, shown, spans } from "./machine.ts"
import { home, state, seen, at, screensOf, lastOf, editingNow, editing, drafts, editingOwner, launcher, room, setRoom, kept, setKept } from "./store.ts"
import { type Owner } from "./owners.ts"
import { type Cell } from "./pages.tsx"
import { lingering } from "./lingering.ts"

export function createScreens(props: { owners: Owner[] }) {
  // The owners as they are when a spring, a gesture or what the machine sends asks, outside anything that tracks them.
  const owned = () => untrack(() => props.owners)
  // + and Done, and the pages' overview, fade out as they go, at the settle pace.
  const [editBar, editBarGoing] = lingering(editingNow, 200)
  const [overview, overviewGoing] = lingering(() => editingNow() && state().matches({ editing: "overview" }) && editing(), 200)
  // The room the pages have: the window, or in the launcher, a page in its card. A window with no size, as a phone's
  // system lays one out from nothing for a moment, keeps the room it had: nothing shows in none, and where the pages
  // are is a share of it, which none made NaN, and the owner pill and the dots threw on it until the app was closed (21 Nov).
  createEffect(
    () => ({ size: viewport(), safe: safeArea(), launcher: launcher() }),
    ({ size, safe, launcher }) => void ((launcher || (size.width && size.height)) && setRoom(launcher ? launcherRoom(safe) : measure(size.width, size.height, safe))),
  )

  /// Each owner's Home pages as they're drawn: the ones they keep shown, or while they're edited, as they're edited,
  /// each placed on its grid. A page kept with more than fits goes on over the next ones.
  const pages = createMemo(() =>
    props.owners.map((owner, index) => {
      const drafted = editingOwner(index) ? editing()!.pages : editingNow() ? drafts().find((one) => one.owner === index)?.pages : undefined
      const edited = drafted ?? kept().find((one) => one.owner === index)?.pages ?? owner.pages
      const showing: Page[] = shown(edited).map((at) => edited[at])
      const cells = showing.map((page): Cell[] => page.items.map((item, at) => ({ item, index: at })))
      if (!cells.length) cells.push([])
      return cells.flatMap((page) => (editingOwner(index) ? [pack(page, (cell) => spans(cell.item)).flat()] : pack(page, (cell) => spans(cell.item))))
    }),
  )
  /// Each owner's screenfuls: Home's, each as many of their pages side by side as fit, from which page and how many;
  /// then the App Library, the same for everyone, a screenful.
  const screens = createMemo(() => {
    const fit = room().fit
    return pages().map((homes) => [...Array.from({ length: Math.ceil(homes.length / fit) }, (_, at) => ({ kind: "home" as Kind, from: at * fit, count: Math.min(fit, homes.length - at * fit) })), { kind: "library" as Kind, from: 0, count: 1 }])
  })
  /// Each owner's Home screenfuls, which their row of pages has.
  const homes = (owner: number) => screens()[owner]?.filter(({ kind }) => kind === "home") ?? []
  const laid = createMemo(() => ({ owners: props.owners.map((owner) => owner.key), screens: screens().map((owner) => owner.map(({ kind }) => kind)), fit: room().fit }), { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) })
  // What was just kept shows until its owner's pages have been asked again, which come one owner at a time.
  createEffect(
    () => props.owners,
    (now, was) => void setKept(kept().filter((one) => now[one.owner] === was?.[one.owner])),
    { defer: true },
  )
  createEffect(laid, ({ owners, screens, fit }) => home.send({ type: "laid", owners, screens, fit }))
  /// The App Library is a screen of the page's like any app's, `home-screen_library` at /home-screen/library, and the Home
  /// screenfuls are `home-screen_pages` at `/`: a link, reload or Back to one shows it, and showing one by hand, as the
  /// pager or the library button does, navigates to it, so its address says it and Back goes back. Where it navigated
  /// comes back here a pass later (`sent`), by when the pages may have moved on: that isn't followed, or the two chased
  /// each other a pass apart without end once an owner's pages came in under the App Library (2 Dec: the launcher's JS
  /// turn never ended). Nor is the address followed again as the screens change, but once they're laid where it came
  /// before them (`owed`): after that, where the pages are is what's so, and the address follows it.
  const sent: string[] = []
  let owed = false
  createEffect(
    () => (link(), { name: toolInput("home-screen_pages").name, screens: laid().screens }),
    ({ name, screens }, was) => {
      const echo = sent.indexOf(name)
      if (echo >= 0) return void sent.splice(0, echo + 1)
      // The screens alone changed: the address didn't, nor was it followed again.
      if (was && name === was.name && screens !== was.screens && !owed) return
      const { owner, screen } = home.getSnapshot().context.at
      const library = screens[owner]?.indexOf("library") ?? -1
      owed = library < 0
      const wanted = name === "home-screen_library"
      if (owed || wanted === (screen === library)) return
      home.send(wanted ? { type: "link", screen: library } : { type: "go", screen: library - 1 })
    },
  )
  const library = () => kindOf(at().owner) === "library"
  /// The section of the screenful an owner is on: the one shown, for whoever's shown.
  const kindOf = (owner: number) => {
    const [last, screens] = [lastOf(), screensOf()]
    return screens[owner]?.[owner === seen().owner ? seen().screen : (last[owner] ?? 0)] ?? "home"
  }
  createEffect(
    () => library(),
    (now) => {
      const name = now ? "home-screen_library" : "home-screen_pages"
      if (toolInput("home-screen_pages").name === name) return
      sent.push(name)
      navigate(name)
    },
    { defer: true },
  )
  return { owned, editBar, editBarGoing, overview, overviewGoing, pages, screens, homes, laid, library, kindOf }
}

export type Screens = ReturnType<typeof createScreens>
