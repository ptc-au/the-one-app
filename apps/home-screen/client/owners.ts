// Whose Home Screen it is, what each owner's pages are as the tools answer them, and what's done to them: opening an
// app, putting one on a page or taking it off, keeping what was edited.
import { createEffect, createMemo, createOptimistic, createSignal, refresh, untrack } from "solid-js"
import { call, changed, confirm, mutation, open, reason, type Rect, type RpcStatus, toast } from "ui"
import { type Editing, fitted, type Page, shown } from "./machine.ts"
import { type Entrypoint, type Category, type Item, type Listed, type Pages, type Widget as WidgetItem } from "./types.ts"
import { state, setKept } from "./store.ts"

export const json = <T,>(tool: string, inputs?: object, subject?: string): Promise<T> => call(tool, inputs, { subject }).then(JSON.parse)

/** An owner: whose Home Screen it is, by the name a person reads, and what `home-screen_pages` answers for them. */
export interface Owner extends Pages {
  key: string
  subject?: string
  name: string
  /** Whose picture it's shown by: the person's own `users/<name>` for yours, else its subject. */
  avatar: string
  /** Set while its pages aren't there to draw: `true` while they're asked for, or why they couldn't be had. */
  missing?: true | Error
}

/// The groups whose page was refused as not theirs, with the group list that still named them: the client answers a
/// read it kept at once and asks again behind it, so a group someone was taken out of can be in the list a while, and
/// every read of the Home Screen in that while would ask for its page and fail. They're left out until the list changes.
const refused = { list: "", groups: new Set<string>() }

/// An owner whose pages haven't come, drawn in their place: `missing` is `true` while they're asked for, and why they
/// couldn't be had once they weren't.
const unseen = (who: Pick<Owner, "subject" | "name" | "avatar">, missing: true | Error): Owner => ({
  ...who,
  key: who.subject ?? "you",
  who: "",
  arranges: false,
  pages: [],
  library: [],
  widgets: [],
  apps: [],
  missing,
})

/// Every owner as they're answered: you, everyone, then each of your groups, in the order they're listed. A network
/// with nothing that keeps groups has none. The Home Screen is drawn once yours is, with each other owner's place in
/// it, and each fills in as their pages come: one that's slow doesn't hold the rest, and one that fails says so in
/// its place. Asked again and not answered, as while a server restarts, an owner is what they were, as a phone's Home
/// Screen stays: only a Home Screen that never had an answer says why.
export const answered = createMemo(async function* (was?: Owner[]) {
  const pages = (who: Pick<Owner, "subject" | "name" | "avatar">) =>
    json<Pages>("home-screen_pages", {}, who.subject).then((pages): Owner => ({
      ...pages,
      ...who,
      key: who.subject ?? "you",
    }))
  // Whose picture is yours, beside their pages, which don't wait on it.
  const picture = json<{ people: { who: string }[] }>("sign-in_people").then(({ people }) => people[0]?.who ?? "")
  // Asked now, beside the groups, and answered below: a refusal before then is theirs to read, not unhandled.
  const asked = <T,>(promise: Promise<T>) => (promise.catch(() => undefined), promise)
  const you = asked(Promise.all([picture, pages({ name: "You", avatar: "" })]).then(([avatar, yours]) => ({ ...yours, avatar })))
  const everyone = asked(pages({ subject: "network", name: "Everyone", avatar: "network" }))
  const groups = await json<{ groups: { group: string; called: string }[] }>("permissions_groups").then(({ groups }) => groups, (error) => {
    if (!was) throw error
    return undefined
  })
  if (!groups) {
    yield was!
    return
  }
  const listed = JSON.stringify(groups)
  if (listed !== refused.list) Object.assign(refused, { list: listed, groups: new Set() })
  const theirs = groups.filter(({ group }) => !refused.groups.has(group)).map(({ group, called }) => ({ subject: group, name: called, avatar: group }))
  const had = (key: string) => was?.find((owner) => owner.key === key && !owner.missing)
  const slots = new Map<string, Owner>()
  let yours: Owner
  try {
    yours = await you
  } catch (error) {
    if (!was) throw error
    yield was
    return
  }
  slots.set("you", yours)
  const rest = [{ subject: "network", name: "Everyone", avatar: "network" }, ...theirs]
  for (const who of rest) slots.set(who.subject, had(who.subject) ?? unseen(who, true))
  const all = () => ["you", ...rest.map((who) => who.subject)].flatMap((key) => slots.get(key) ?? [])
  yield all()
  const coming = new Set<Promise<void>>()
  for (const who of rest) {
    const arrived: Promise<void> = (who.subject === "network" ? everyone : pages(who)).then(
      (owner) => void slots.set(who.subject, owner),
      (error: Error) => {
        if (reason((error as { status?: RpcStatus }).status) === "NOT_A_MEMBER") {
          refused.groups.add(who.subject)
          slots.delete(who.subject)
        } else slots.set(who.subject, had(who.subject) ?? unseen(who, error))
      },
    ).finally(() => coming.delete(arrived))
    coming.add(arrived)
  }
  while (coming.size) {
    await Promise.race(coming)
    yield all()
  }
})
changed(() => refresh(answered))

/// The order you just put your groups in, shown at once (`reorder`), until what's kept answers.
const [ordering, setOrdering] = createOptimistic(() => answered()[0].order)

/// The owners in the order they're moved between: you first, then your groups in the order you put them in
/// (`reorder`), those you haven't put in one after them as they're listed, and everyone last.
export const owners = createMemo(() => {
  const [yours, everyone, ...groups] = answered()
  const order = ordering() ?? []
  const at = (owner: Owner) => (order.includes(owner.subject!) ? order.indexOf(owner.subject!) : order.length)
  return [yours, ...groups.toSorted((a, b) => at(a) - at(b)), everyone]
})

/// Whether an owner is one of your groups, which you put in order, between you and everyone.
export const group = (owner: Owner) => !!owner.subject && owner.subject !== "network"

/// Puts your groups' Home Screens in an order, by their subjects, kept for you on every device.
export const reorder = mutation<[order: string[]]>({
  guess: (order) => setOrdering(order),
  write: (order) => call("home-screen_reorder", { order }),
  refresh: answered,
})

/// The red count on an app's icon, by who it's for and its badge tool (`badge`): what its app says waits for whoever's
/// looking, asked again with everything else as anything changes. While a read fails, its last known count stays (and
/// never invents 0 when none was known yet).
const [badges, setBadges] = createSignal<Record<string, number>>({})

export const badgeOf = (entrypoint: Entrypoint) => (entrypoint.badge ? badges()[`${entrypoint.subject ?? ""} ${entrypoint.badge}`] : undefined)
createEffect(owners, (all) => {
  const asked = new Map<string, Promise<number | undefined>>()
  for (const owner of all)
    for (const item of [...owner.pages.flatMap((page) => page.items), ...owner.library.flatMap((category) => category.entrypoints)]) {
      const entrypoint = item as Entrypoint
      if (!entrypoint.badge) continue
      const subject = entrypoint.subject
      const key = `${subject ?? ""} ${entrypoint.badge}`
      if (!asked.has(key)) asked.set(key, json<{ count?: number }>(entrypoint.badge, {}, subject).then(({ count }) => count ?? 0, () => undefined))
    }
  Promise.all([...asked].map(async ([key, count]) => [key, await count] as const)).then((counted) => {
    const was = untrack(badges)
    const next: Record<string, number> = {}
    for (const [key, count] of counted) {
      if (count !== undefined) next[key] = count
      else if (key in was) next[key] = was[key]
    }
    setBadges(next)
  })
})

/// The apps of an App Library whose names have `words` in them: with a screen of their own, or `background`. Those
/// whose name starts with them come first, then those with a word that does, then the rest, each A to Z, as
/// Raycast's root search ranks what it finds.
export const findIn = (library: Category[], words: string, background: boolean) => {
  const typed = words.trim().toLowerCase()
  const rank = (name: string) => (name.toLowerCase().startsWith(typed) ? 0 : name.toLowerCase().split(/[\s&-]+/).some((word) => word.startsWith(typed)) ? 1 : 2)
  return library
    .flatMap((category) => category.entrypoints)
    .filter((listed) => !listed.entrypoint === background && listed.name.toLowerCase().includes(typed))
    .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
}

/// Everything an App Library has whose name has `words` in it: the apps with a screen of their own, then the
/// background apps, each in `findIn`'s order, which is the order the launcher's search chooses among them in.
export const findAll = (library: Category[], words: string) => [...findIn(library, words, false), ...findIn(library, words, true)]

/** Where an icon or a widget is drawn, with how round its corners are there, which an app grows out of. */
export type From = Rect & { radius: number }

/// Opens an app for you, wherever its icon sits, as a phone opens one on a shared Home Screen, or for the group whose
/// install it is, which runs for the group. `behind` only starts it, as a finger lands on it. It grows out of its icon or widget, `from`, as
/// an iPhone's does.
export const launch = (entrypoint: Entrypoint, behind?: boolean, from?: From) => open(entrypoint.entrypoint, { subject: entrypoint.subject, behind, from })

/// An owner's pages as they're kept: each with what's on it and whether it's hidden, to edit.
export const draft = (owner: Owner, index: number): Editing => ({ owner: index, pages: fitted(owner.pages.map((page) => ({ items: [...page.items], hidden: page.hidden }))) })

/// Taking an item off a Home page asks first, as an iPhone's does: an app stays in the App Library, and a widget's app
/// and data stay.
export const removal = (item: Item): Parameters<typeof confirm>[0] =>
  item.widget ? { heading: "Remove Widget?", action: "Remove", destructive: true } : { heading: `Remove “${item.name}”?`, text: "It stays in your App Library.", action: "Remove from Home Screen" }

/// The pages of the owner Home is on, to edit, as they're kept, for what's lifted before editing began.
export const pending = () => {
  const at = state().context.at.owner
  return draft(untrack(owners)![at], at)
}

/// An app of an App Library as an entrypoint, which it opens, or nothing, for an app with none.
export const opens = (listed: Listed): Entrypoint | undefined => (listed.entrypoint ? (listed as Entrypoint) : undefined)

/// Opens an app of an App Library: its entrypoint, or for an app with none, its page in Settings, by a link
/// (`one:settings#app&name=<app>&for=<whose>`), or one from the App Store, its page there, growing out of its icon as
/// any app does.
export const press = (listed: Listed, behind?: boolean, from?: From) => {
  if (opens(listed)) {
    launch(opens(listed)!, behind, from)
    return
  }
  if (behind) return
  // One from the App Store has no screens until it's trusted: its App Store page says so.
  if (listed.store) open(`app-store#/${encodeURIComponent(listed.app)}`, { from })
  else open(`settings#app&name=${encodeURIComponent(listed.settings.name)}&for=${encodeURIComponent(listed.settings.for)}`, { from })
}


export const and = (words: string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(words)

/// The app something on a page opens: an app's own, or a widget's app.
export const opener = (item: Item): Entrypoint | undefined => (item.widget ? ((item as WidgetItem).opens ?? undefined) : (item as Entrypoint))

/// Whether an app opens on an owner's pages: it runs for them.
export const runsFor = (item: Entrypoint, owner: Owner) => owner.apps.some((one) => one.app === item.app)

/// Whether an app can be added to an owner's pages from the App Library: whoever's adding arranges them, it opens
/// there, and it isn't on them already, even on a page they hide.
export const addable = (item: Item, owner: Owner) =>
  !item.widget && owner.arranges && runsFor(item as Entrypoint, owner) && !owner.pages.some((page) => page.items.some((other) => !other.widget && other.entrypoint === theirs(item as Entrypoint, owner)))

/// Puts an app last on an owner's last page, as a phone's App Library does.
export function addToHome(owner: Owner, at: number, item: Item) {
  const editing = draft(owner, at)
  const last = shown(editing.pages).at(-1)
  const pages = last === undefined ? [...editing.pages, { items: [item] }] : editing.pages.map((page, index) => (index === last ? { ...page, items: [...page.items, item] } : page))
  keep([{ ...editing, pages: fitted(pages) }])
}

/// Takes what's on an owner's page off it, once its alert says that's what's wanted: `page` is which of the pages shown.
export async function removeFromHome(owner: Owner, at: number, page: number, index: number, item: Item) {
  const editing = draft(owner, at)
  if (!(await confirm(removal(item)))) return
  const kept = shown(editing.pages)[page]
  const pages = editing.pages.map((one, which) => (which === kept ? { ...one, items: one.items.toSpliced(index, 1) } : one))
  keep([{ ...editing, pages: pages.filter((one) => one.items.length) }])
}

/// An app's entrypoint as an owner's pages name it: by the name its app is installed by for them, which may not be
/// the one it has where it was taken from.
export const theirs = (item: Entrypoint, owner: Owner) => {
  const name = owner.apps.find((one) => one.app === item.app)?.name
  return name ? `${name}/${item.entrypoint.slice(item.entrypoint.indexOf("/") + 1)}` : item.entrypoint
}

/// Keeps owners' pages as they were edited, each that changed, for everyone who sees them, and says why if they
/// couldn't be.
export async function keep(edited: Editing[]) {
  const all = untrack(owners)!
  // Pages as `arrange` takes them, each app by the name it's installed by for the owner, and an empty page gone.
  const asked = (pages: Page[], owner: Owner) =>
    pages.filter((page) => page.items.length).map((page) => ({ items: page.items.map((item) => (item.widget ? { widget: item.widget, size: item.size } : { entrypoint: theirs(item as Entrypoint, owner) })), ...(page.hidden ? { hidden: true } : {}) }))
  const changed = edited.filter((one) => JSON.stringify(asked(one.pages, all[one.owner])) !== JSON.stringify(asked(all[one.owner].pages, all[one.owner])))
  // Nothing changed, nothing to say or to ask for again.
  if (!changed.length) return
  setKept(changed)
  await Promise.all(
    changed.map((one) =>
      call("home-screen_arrange", { pages: asked(one.pages, all[one.owner]) }, { subject: all[one.owner].subject }).catch((error) => toast(error as Error)),
    ),
  )
  refresh(answered)
}

/// The owner whose App Library an app added from the App Store is in, where whoever holds it may take it out.
export const removableFrom = (listed: Listed | undefined) => (listed?.added ? untrack(owners).find((owner) => owner.who === listed.settings.for && owner.arranges) : undefined)

/// Takes an app added from the App Store out of an owner's App Library, as an iPhone's Remove App does, once its alert
/// says that's what's wanted: what it kept stays, there when it's added again.
export async function removeFromLibrary(owner: Owner, listed: Listed) {
  const whose = owner.subject ? `${owner.name}'s App Library` : "your App Library"
  if (!(await confirm({ heading: `Remove “${listed.title}”?`, text: `It's still in the App Store, and what it keeps stays, there when it's added to ${whose} again.`, action: "Remove from App Library", destructive: true }))) return
  await call("library_remove", { app: listed.app }, { subject: owner.subject }).catch((error) => toast(error as Error))
  refresh(answered)
}

/// Who an owner is in a sentence: you, Everyone, or a group by its name.
export const named = (owner: Owner) => (owner.subject ? owner.name : "you")
