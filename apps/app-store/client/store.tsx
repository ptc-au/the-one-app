// App Store: every app the network can install, a row of each category. An app's page has Add to, which puts it on a
// Home Screen, and a row for each owner, with where its install is for them and what to do about it: managing what's installed is
// otherwise the App Library's. An app's page is a screen of its own, `app-store_app { name }` at /app-store/notes, as
// GitHub's repos are, which a link, reload and Back open.
import { createMemo, createProjection, createSignal, For, Match, refresh, Show, Switch } from "solid-js"
import type { Element } from "solid-js"
import { Button, call, changed, confirm, Empty, Errored, go, Icon, Image, List, Loading, Menu, navigate, open, Pressable, Problem, Row, Screen, Search, Section, Shelf, Spinner, styles, Text, toast, tokens, toolInput, View } from "ui"
import { sizes } from "./sizes.ts"

const look = styles({
  /// An app's tile: its icon and its name under it, the size it is on a Home Screen, or as wide as a grid's column.
  tile: { alignItems: "center", gap: tokens.grid[1.5], width: sizes.tile, flexShrink: 0, borderRadius: tokens.radius.medium },
  fills: { width: "100%" },
  icon: { width: sizes.icon, height: sizes.icon, borderRadius: tokens.radius.icon },
  largeIcon: { width: sizes.largeIcon, height: sizes.largeIcon, borderRadius: tokens.radius.icon },
  /// Where an app has no icon.
  blank: { backgroundColor: tokens.colour.quinaryLabel },
  name: { font: tokens.type.caption, textAlign: "center", lineClamp: 2, width: "100%" },
  shelf: { gap: tokens.grid[3] },
  shelfHeading: { flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", minHeight: tokens.length.control },
  heading: { fontWeight: tokens.weight.medium },
  more: { font: tokens.type.caption },
  shelfApps: { gap: tokens.grid[3] },
  // One shelf under another, each the screen's whole column, which a shelf runs out of to the window's edges.
  shelves: { gap: tokens.grid[7] },
  grid: { display: "grid", gridTemplateColumns: { fill: tokens.grid[20] }, rowGap: tokens.grid[6], columnGap: tokens.grid[3] },
  chips: { gap: tokens.grid[2] },
  /// A category to choose, a pill: the one chosen is dark.
  chip: { flexShrink: 0, height: tokens.length.control, paddingInline: tokens.grid[4], alignItems: "center", justifyContent: "center", borderRadius: tokens.radius.full, backgroundColor: tokens.colour.quinaryLabel, color: tokens.colour.label },
  chosen: { backgroundColor: tokens.colour.label, color: tokens.colour.background },
  quiet: { color: tokens.colour.secondaryLabel },
  busy: { flexDirection: "row", alignItems: "center", gap: tokens.grid[2] },
  page: { gap: tokens.grid[6], maxWidth: tokens.length.readable },
  top: { flexDirection: "row", gap: tokens.grid[4] },
  about: { flexGrow: 1, flexShrink: 1, minWidth: 0, justifyContent: "space-between", gap: tokens.grid[1] },
  titles: { gap: tokens.grid[1] },
  title: { font: tokens.type.title, lineClamp: 2 },
  row: { flexDirection: "row" },
  requires: { display: "grid", gridTemplateColumns: { fill: tokens.grid[20] }, rowGap: tokens.grid[4], columnGap: tokens.grid[3] },
  tools: { flexDirection: "row", flexWrap: "wrap", columnGap: tokens.grid[4], rowGap: tokens.grid[1] },
  grows: { flexGrow: 1 },
  hidden: { display: "none" },
})

/** An app the network can install, as `app-store_marketplace` lists it. */
interface Listed {
  name: string
  app: string | null
  source: string | null
  title: string
  forks: { app: string; name: string }[]
  icon: string | null
  subtitle: string | null
  about: string | null
  category: string | null
  entrypoints: { name: string; icon: string | null }[]
  widgets: { name: string; sizes: string[] }[]
  tools: string[]
  trusted: boolean | null
  requires: { name: string; title: string; why: string | null }[]
}

/** An install, as `apps` lists it. */
interface Install {
  name: string
  for: string
  app: string | null
  state: "installing" | "installed" | "not_installed" | "recently_deleted" | null
  stage: string | null
  deleted: number | null
  trusted: boolean | null
  version: number | null
  requires: Record<string, string>
  required_by: string[]
}

/** Whoever apps are installed for that this person sees: themselves, everyone and their groups, by the name a
 * person reads, with what's installed for them and who may install for them. */
interface Owner {
  subject?: string
  name: string
  who: string
  installs: Install[]
  installers: string[]
}

const json = <T,>(tool: string, inputs?: object, subject?: string): Promise<T> => call(tool, inputs, { subject }).then(JSON.parse)

const market = createProjection(() => json<{ categories: string[]; apps: Listed[] }>("app-store_marketplace"))

const owners = createMemo(async () => {
  const [groups, people] = await Promise.all([
    json<{ groups: { group: string; called: string }[] }>("permissions_groups").then(({ groups }) => groups),
    json<{ people: { who: string; called?: string }[] }>("sign-in_everyone").then(({ people }) => people),
  ])
  const called = (who: string) => people.find((person) => person.who === who)?.called ?? who.replace(/^users\//, "").replace(/^./, (first) => first.toUpperCase())
  const whose: { subject?: string; name: string }[] = [{ name: "You" }, { subject: "network", name: "Everyone" }, ...groups.map(({ group, called }) => ({ subject: group, name: called }))]
  const all = await Promise.all(
    whose.map(async (owner): Promise<Owner> => {
      const listed = await json<{ for: string; apps: Install[] }>("apps", {}, owner.subject)
      // Anyone installs for themselves; for a group or everyone, whoever may.
      const installers = owner.subject ? await json<{ users: string[] }>("permissions_users", { artifact: owner.subject, relation: "installer" }).then(({ users }) => users) : [listed.for]
      return { ...owner, who: listed.for, installs: listed.apps.filter((install) => install.for === listed.for), installers }
    }),
  )
  return { owners: all, me: all[0].who, called }
})
/** A Home Screen, as `home-screen_pages` answers it: whether this person arranges it, what's on it and what opens there. */
interface Home {
  subject?: string
  name: string
  arranges: boolean
  pages: { items: { entrypoint?: string }[] }[]
  apps: { app: string; name: string }[]
}

/// The Home Screens this person sees: theirs, their groups' and everyone's. One that can't be read isn't offered.
const homes = createMemo(async () => {
  const groups = await json<{ groups: { group: string; called: string }[] }>("permissions_groups").then(({ groups }) => groups)
  const whose: { subject?: string; name: string }[] = [{ name: "You" }, ...groups.map(({ group, called }) => ({ subject: group, name: called })), { subject: "network", name: "Everyone" }]
  const all = await Promise.all(whose.map((home) => json<Home>("home-screen_pages", {}, home.subject).then((pages) => ({ ...pages, ...home }), () => undefined)))
  return all.filter((home) => !!home)
})
changed(() => (refresh(market), refresh(owners), refresh(homes)))

type Owners = Awaited<ReturnType<typeof owners>>
type Market = typeof market

/// Where the app is, as the screen shown says it (`toolInput`): the Marketplace, an app's page (`app-store_app { name }`) and
/// its See All (`app-store_details { name }`), each a step in that the Back button and the device's back take out again.
/// The category chosen is a filter of the Marketplace, which changes it in place.
const [category, setCategory] = createSignal<string>()
const screen = () => {
  const { name, arguments: inputs } = toolInput("app-store_marketplace")
  return { app: name === "app-store_app" || name === "app-store_details" ? String(inputs.name) : undefined, details: name === "app-store_details" }
}
/// Opens an app's page, or its See All.
const to = (listed: Listed, details = false) => go(() => navigate(details ? "app-store_details" : "app-store_app", { name: listed.name }))
/// One step out: See All to the app's page, an app's page to the Marketplace as it was.
const out = () => go(() => (screen().details ? navigate("app-store_app", { name: screen().app }) : navigate("app-store_marketplace")), { back: true })

/// What an install's app is, where the Marketplace doesn't list it: its name alone.
const listed = (market: Market, install: Install): Listed =>
  market.apps.find((listed) => listed.name === install.name) ?? { name: install.name, app: install.app, source: null, title: install.name, forks: [], icon: null, subtitle: null, about: null, category: null, entrypoints: [], widgets: [], tools: [], trusted: install.trusted, requires: [] }

const and = (words: string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(words)

/// Who may install for an owner, if not this person: "Only Andre can install for Everyone".
function only(all: Owners, owner: Owner) {
  if (owner.installers.includes(all.me) || owner.installers.includes("everyone")) return undefined
  const who = new Intl.ListFormat("en", { type: "disjunction" }).format(owner.installers.map(all.called))
  return owner.installers.length ? `Only ${who} can install for ${owner.name}` : `Nobody can install for ${owner.name}`
}

/// What's being done, by owner and app, while its call runs.
const [working, setWorking] = createSignal<string>()

/// Runs a call about an app for an owner, says what else it did (`also`: "Gmail uses Google Account to reach your
/// mail, so it's installed too."), and what went wrong, unless the install shows it itself.
async function act(owner: Owner, app: string | null, what: string, run: () => Promise<string>) {
  setWorking(`${owner.who}|${app}|${what}`)
  try {
    const done = JSON.parse(await run())
    if (done.also?.length) toast(done.also.join(" "))
  } catch (error) {
    const now = await json<{ apps: Install[] }>("apps", {}, owner.subject).catch(() => ({ apps: [] as Install[] }))
    const shown = now.apps.find((install) => install.for === owner.who && install.app === app)
    if (shown?.state !== "not_installed") toast(error as Error)
  } finally {
    setWorking()
    refresh(owners)
  }
}

const retry = (owner: Owner, done: Install) => act(owner, done.app, "retry", () => call("apps_retry", { name: done.name }, { subject: owner.subject }))

/// Uninstalls, first warning where apps installed for them require it: they go too.
async function uninstall(market: Market, owner: Owner, done: Install) {
  const title = listed(market, done).title
  if (done.required_by.length) {
    const by = done.required_by.map((name) => owner.installs.find((install) => install.name === name)).filter((install) => !!install)
    const reasons = [...new Set(by.map((install) => install.requires[done.name]).filter(Boolean))]
    const reason = reasons.length === 1 ? ` ${reasons[0]}` : ""
    const titles = by.map((install) => listed(market, install).title)
    const text = titles.length === 1 ? `${titles[0]} uses ${title}${reason}. It can't work without it, so it'll be uninstalled too.` : `${and(titles)} use ${title}${reason}. They can't work without it, so they'll be uninstalled too.`
    if (!(await confirm({ heading: `Uninstall ${title}?`, text, action: "Uninstall", destructive: true }))) return
  }
  act(owner, done.app, "uninstall", () => call("uninstall", { name: done.name, confirm: done.required_by.length > 0 }, { subject: owner.subject }))
}

async function trust(market: Market, owner: Owner, done: Install) {
  const title = listed(market, done).title
  if (!done.trusted && !(await confirm({ heading: `Trust ${title}?`, text: "It runs on your servers, with everything they can reach, for everyone who has it.", action: "Make Trusted" }))) return
  act(owner, done.app, "trust", () => call("apps_trust", { name: done.name, trusted: !done.trusted }, { subject: owner.subject }))
}

/// Where this page loads an icon, from its address, `ui://icons/<sha256>/<file>`: beside its app's own files, at that hash, where the client serves every app's files by version (`<app>@<version>/`), so it's asked for once.
const src = (icon: string) => icon.replace(/^ui:\/\/([^/]+)\/([^/]+)\//, "../../$1@$2/")

/// An app's icon and its name under it, the size it is on a Home Screen: a long name wraps to a second line, as the App Store's and the Home Screen's do, never cut to a few letters.
function Tile(props: { listed: { title?: string; name?: string; icon: string | null }; onPress?: () => void; fills?: boolean }) {
  const name = () => props.listed.title ?? props.listed.name
  return (
    <Pressable role={props.onPress ? "button" : undefined} aria-label={props.onPress ? name() : undefined} onPress={props.onPress} style={[look.tile, props.fills && look.fills]}>
      <Show when={props.listed.icon} fallback={<View style={[look.icon, look.blank]} />}>
        <Image src={src(props.listed.icon!)} alt="" style={look.icon} />
      </Show>
      <Text aria-hidden={props.onPress ? "true" : undefined} style={look.name}>{name()}</Text>
    </Pressable>
  )
}

/// A category's apps in one row, sideways, with See All once more are there than a phone shows.
function CategoryShelf(props: { category: string; apps: Listed[] }) {
  return (
    <View style={look.shelf}>
      <View style={look.shelfHeading}>
        <Text role="heading" aria-level={2} style={look.heading}>{props.category}</Text>
        <Show when={props.apps.length > 4}>
          <Pressable role="button" onPress={() => setCategory(props.category)}>
            <Text style={look.more}>See All</Text>
          </Pressable>
        </Show>
      </View>
      <Shelf aria-label={props.category} style={look.shelfApps}>
        <For each={props.apps} keyed={(listed) => listed.app ?? listed.name}>
          {(listed) => <Tile listed={listed()} onPress={() => to(listed())} />}
        </For>
      </Shelf>
    </View>
  )
}

/// Apps as a grid of tiles: a category's every one, or what a search found.
function Grid(props: { apps: Listed[] }) {
  return (
    <View style={look.grid}>
      <For each={props.apps} keyed={(listed) => listed.app ?? listed.name}>
        {(listed) => <Tile fills listed={listed()} onPress={() => to(listed())} />}
      </For>
    </View>
  )
}

function Marketplace(props: { market: Market }) {
  const [query, setQuery] = createSignal("")
  const found = () => {
    const words = query().trim().toLowerCase()
    return props.market.apps.filter((listed) => `${listed.title} ${listed.subtitle ?? ""} ${listed.category ?? ""}`.toLowerCase().includes(words))
  }
  const categories = () => props.market.categories.map((category) => ({ category, apps: props.market.apps.filter((listed) => listed.category === category) })).filter(({ apps }) => apps.length)
  const chosen = category
  const choose = setCategory
  return (
    <>
      <Search placeholder="Search" aria-label="Search apps" value={query()} onChangeText={setQuery} />
      <Show when={!query()}>
        <Shelf role="toolbar" aria-label="Categories" style={look.chips}>
          <Chip chosen={!chosen()} onPress={() => choose()}>All</Chip>
          <For each={categories()} keyed={({ category }) => category}>
            {(shelf) => <Chip chosen={chosen() === shelf().category} onPress={() => choose(shelf().category)}>{shelf().category}</Chip>}
          </For>
        </Shelf>
      </Show>
      <Show
        when={query()}
        fallback={
          <Show when={chosen()} fallback={<View style={look.shelves}><For each={categories()} keyed={({ category }) => category}>{(shelf) => <CategoryShelf category={shelf().category} apps={shelf().apps} />}</For></View>}>
            <Grid apps={props.market.apps.filter((listed) => listed.category === chosen())} />
          </Show>
        }
      >
        <Show when={found().length} fallback={<Empty>No apps match.</Empty>}>
          <Grid apps={found()} />
        </Show>
      </Show>
    </>
  )
}

/// A category to choose, a pill: the one chosen is dark.
function Chip(props: { chosen: boolean; onPress: () => void; children: Element }) {
  return (
    <Pressable role="button" aria-pressed={props.chosen ? "true" : "false"} onPress={props.onPress} style={[look.chip, props.chosen && look.chosen]}>
      <Text style={look.heading}>{props.children}</Text>
    </Pressable>
  )
}

/// Add to, on an app's page: it puts the app on any Home Screen this person may arrange where it opens, and isn't on
/// already, as the App Library's long press does: theirs, a group's they edit, and everyone's if they own the network.
/// Where it opens for them, Open is beside it.
function AddTo(props: { listed: Listed }) {
  const named = (home: Home) => home.apps.find((app) => app.app === props.listed.app)?.name
  const where = () => homes().filter((home) => home.arranges && named(home) && !home.pages.some((page) => page.items.some((item) => item.entrypoint?.startsWith(`${named(home)}/`))))
  const opens = () => (props.listed.entrypoints.length ? homes().find((home) => named(home)) : undefined)
  const add = (home: Home) =>
    call("home-screen_add", { entrypoint: named(home) }, { subject: home.subject }).then(
      () => (toast(`Added to ${home.subject ? `${home.name}'s ` : ""}Home Screen`), refresh(homes)),
      (error) => toast(error as Error),
    )
  return (
    <View style={look.busy}>
      <Show when={opens()}>{(home) => <Button onPress={() => open(named(home())!, { subject: home().subject })}>Open</Button>}</Show>
      <Show when={props.listed.entrypoints.length && where().length}>
        <Menu.Root onSelect={(value) => add(where().find((home) => (home.subject ?? "") === value)!)}>
          <Menu.Trigger variant="secondary">Add to</Menu.Trigger>
          <Menu.Positioner>
            <Menu.Content>
              <For each={where()} keyed={(home) => home.subject ?? ""}>
                {(home) => <Menu.Item value={home().subject ?? ""}>{home().subject ? `${home().name}'s Home Screen` : "Home Screen"}</Menu.Item>}
              </For>
            </Menu.Content>
          </Menu.Positioner>
        </Menu.Root>
      </Show>
    </View>
  )
}

/// Words that are only so, in grey.
const Quiet = (props: { children: Element }) => <Text style={look.quiet}>{props.children}</Text>

/// What's under way, with its spinner.
const Busy = (props: { children: Element }) => (
  <View style={look.busy}>
    <Spinner />
    <Quiet>{props.children}</Quiet>
  </View>
)

/// An app's place for one owner: where its install is for them, and what to do about it.
function Where(props: { market: Market; all: Owners; owner: Owner; listed: Listed }) {
  const done = () => props.owner.installs.find((install) => install.app === props.listed.app)
  const busy = (what: string) => working() === `${props.owner.who}|${props.listed.app}|${what}`
  const state = () => done()?.state ?? null
  // Each state's controls stay as they are while what's listed is asked for again, so an open menu stays open.
  const now = () => done()!
  const may = () => !only(props.all, props.owner)
  // Drawn where the row asks for it, so a menu in it is the row's (a right-click, a long press, a swipe).
  const end = () => (
    <Switch>
      <Match when={state() === "installing"}>
        <Busy>Installing</Busy>
      </Match>
      {/* Restoring is Recently Deleted's, as for everything deleted: one place, as iOS has it. */}
      <Match when={state() === "recently_deleted" && may()}>
        <Button variant="secondary" onPress={() => open("settings#section&app=soft-delete&section=deleted", { subject: props.owner.subject })}>Recently Deleted</Button>
      </Match>
      <Match when={state() === "installed"}>
        <View style={look.busy}>
          <Show when={now().trusted === false}>
            <Quiet>Untrusted</Quiet>
          </Show>
          <Switch fallback={<Quiet>Ready for your AI</Quiet>}>
            <Match when={props.listed.entrypoints.length}>
              <Button variant="secondary" onPress={() => open(now().name, { subject: props.owner.subject })}>Open</Button>
            </Match>
          </Switch>
          <Show when={may()}>
          <Menu.Root onSelect={(value) => (value === "uninstall" ? uninstall(props.market, props.owner, now()) : trust(props.market, props.owner, now()))}>
            <Menu.Trigger />
            <Menu.Positioner>
              <Menu.Content>
                <Menu.Item value="trust">{now().trusted === false ? "Make Trusted" : "Make Untrusted"}</Menu.Item>
                <Menu.Separator />
                <Menu.Item value="uninstall" destructive>Uninstall</Menu.Item>
              </Menu.Content>
            </Menu.Positioner>
          </Menu.Root>
          </Show>
        </View>
      </Match>
    </Switch>
  )
  // Version numbers are the App Store's alone (DESIGN.md).
  const text = () => (state() === "not_installed" ? "Couldn't install" : state() === "recently_deleted" ? "Uninstalled" : state() === "installed" && now().version ? `Version ${now().version}` : !state() ? (only(props.all, props.owner) ?? "Not installed") : undefined)
  return <Row heading={props.owner.name} text={text()} end={end()} />
}

/// What's failed of an app for an owner, on the app's page: installing it. Why is for the network's telemetry and the agents (`apps`), not a person.
function Failed(props: { all: Owners; owner: Owner; listed: Listed }) {
  const done = () => props.owner.installs.find((install) => install.app === props.listed.app)
  const busy = () => working() === `${props.owner.who}|${props.listed.app}|retry`
  return (
    <Show when={done()?.state === "not_installed"}>
      <Problem
        heading={`Couldn't install for ${props.owner.name}`}
        text="This can't be installed yet"
        action={<Show when={!only(props.all, props.owner)}><Button loading={busy()} onPress={() => retry(props.owner, done()!)}>Try Again</Button></Show>}
      />
    </Show>
  )
}

/// An app's page: what it is, a row for each owner, then what it gives, what it requires and why, and See All.
function Page(props: { market: Market; all: Owners; listed: Listed }) {
  // The apps that need it, wherever it's installed, by their names.
  const requiredBy = () => [
    ...new Set(
      props.all.owners.flatMap((owner) => {
        const done = owner.installs.find((install) => install.app === props.listed.app)
        return (done?.required_by ?? []).map((name) => listed(props.market, owner.installs.find((install) => install.name === name) ?? { ...done!, name, app: null }).title)
      }),
    ),
  ]
  return (
    <View style={look.page}>
      <View style={look.top}>
        <Show when={props.listed.icon} fallback={<View style={[look.largeIcon, look.blank]} />}>
          <Image src={src(props.listed.icon!)} alt="" style={look.largeIcon} />
        </Show>
        <View style={look.about}>
          <View style={look.titles}>
            <Text role="heading" aria-level={2} style={look.title}>{props.listed.title}</Text>
            <Show when={props.listed.subtitle}>
              <Quiet>{props.listed.subtitle!}</Quiet>
            </Show>
          </View>
          <Show when={props.listed.app}>
            <View style={look.row}>
              <AddTo listed={props.listed} />
            </View>
          </Show>
        </View>
      </View>
      <Show when={props.listed.app} fallback={<Quiet>Ask your AI to check it and install it.</Quiet>}>
        <List each={props.all.owners} keyed={(owner) => owner.who}>
          {(owner) => <Where market={props.market} all={props.all} owner={owner()} listed={props.listed} />}
        </List>
        <For each={props.all.owners} keyed={(owner) => owner.who}>
          {(owner) => <Failed all={props.all} owner={owner()} listed={props.listed} />}
        </For>
      </Show>
      <Show when={props.listed.about}>
        <Text>{props.listed.about}</Text>
      </Show>
      <Show when={props.listed.entrypoints.length}>
        <Section heading="On the Home Screen">
          <View style={look.requires}>
            <For each={props.listed.entrypoints}>{(entrypoint) => <Tile fills listed={entrypoint} />}</For>
          </View>
        </Section>
      </Show>
      <Show when={props.listed.widgets.length}>
        <Section heading="Widgets">
          <Text>{and(props.listed.widgets.map((widget) => widget.name))}</Text>
        </Section>
      </Show>
      <Show when={props.listed.requires.length}>
        <Section heading="Requires">
          <For each={props.listed.requires}>
            {(requirement) => (
              <Text>
                {requirement.title}
                <Show when={requirement.why}>
                  <Text style={look.quiet}> {requirement.why}</Text>
                </Show>
              </Text>
            )}
          </For>
        </Section>
      </Show>
      <Show when={requiredBy().length}>
        <Section heading="Required by">
          <Text>{and(requiredBy())}</Text>
        </Section>
      </Show>
      <Show when={props.listed.forks.length}>
        <Section heading={props.listed.forks.length === 1 ? "1 fork" : `${props.listed.forks.length} forks`}>
          <Text>{and(props.listed.forks.map((fork) => fork.name))}</Text>
        </Section>
      </Show>
      <Show when={props.listed.source}>
        <Section heading="Source">
          <Text>{props.listed.source!}</Text>
        </Section>
      </Show>
      <Show when={props.listed.tools.length}>
        <List>
          <Row heading="See All" onPress={() => to(props.listed, true)} end={<Icon name="caret-right" along />} />
        </List>
      </Show>
    </View>
  )
}

/// A tool as a person reads it: `notes_add_to_list` of notes is "Add to list".
const said = (app: string, tool: string) => {
  const words = tool.replace(`${app}_`, "").replaceAll("_", " ")
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/// See All: everything else an app is made of.
function Details(props: { listed: Listed }) {
  return (
    <Screen heading={props.listed.title} back onBack={out}>
      <Section heading="What agents can do">
        <View style={look.tools}>
          <For each={props.listed.tools}>{(tool) => <Text style={look.quiet}>{said(props.listed.name, tool)}</Text>}</For>
        </View>
      </Section>
      <Show when={props.listed.trusted !== null}>
        <Section heading="Runs">
          <Text>{props.listed.trusted ? "Trusted, on your servers" : "Untrusted, in a sandbox"}</Text>
        </Section>
      </Show>
    </Screen>
  )
}

function AppStore(props: { market: Market; all: Owners }) {
  // An app the Marketplace doesn't list, as an installed one may not be, still has its page, as a link opens it.
  const opened = () => props.market.apps.find((listed) => listed.name === screen().app) ?? (screen().app ? installed(props.market, props.all, screen().app!) : undefined)
  const covered = () => !!(screen().app && opened())
  // The Marketplace stays mounted, hidden, under an app's page, so going back shows it as it was, scroll and all, as
  // a navigation stack keeps the screen before.
  return (
    <>
      <View style={[look.grows, covered() && look.hidden]}>
        <Screen heading="App Store">
          <Marketplace market={props.market} />
        </Screen>
      </View>
      <Show when={covered()}>
        <Show when={screen().details} fallback={<Screen back onBack={out} heading={opened()!.title} largeTitle><Page market={props.market} all={props.all} listed={opened()!} /></Screen>}>
          <Details listed={opened()!} />
        </Show>
      </Show>
    </>
  )
}

/// An app that's installed as the Marketplace doesn't list it, by its name.
const installed = (market: Market, all: Owners, name: string) => {
  const install = all.owners.flatMap((owner) => owner.installs).find((one) => one.name === name)
  return install && listed(market, install)
}

/// The App Store.
export default function Store() {
  return (
    <Errored heading="Can't show apps" screen={{ heading: "App Store" }}>
      {/* An app's page, linked to, has its own title, which it waits for, not the Marketplace's. */}
      <Loading fallback={<Screen heading={screen().app ? undefined : "App Store"} back={!!screen().app} onBack={out}><Spinner delay /></Screen>}>
        <AppStore market={market} all={owners()} />
      </Loading>
    </Errored>
  )
}
