// App Store: every app this person sees, in two sections, the apps of the network's repos and those an owner added from
// outside it, a row of each category in each. An app's page has Open, and Add to, which puts it on a Home Screen. An
// app's page is a screen of its own, `app-store_app { app }` at /app-store/network%2Fapps%2Fnotes, as GitHub's repos
// are, which a link, reload and Back open; an app and a fork of it each have one.
import { createMemo, createProjection, createSignal, For, refresh, Show } from "solid-js"
import type { Element } from "solid-js"
import { Button, call, changed, Empty, Errored, go, Icon, Image, List, Loading, Menu, navigate, open, Pressable, Row, Screen, Search, Section, Shelf, Spinner, styles, Text, toast, tokens, toolInput, View } from "ui"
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
  /// A section, the apps of the network's repos or those added from outside it, under its heading.
  section: { gap: tokens.grid[5] },
  sectionHeading: { font: tokens.type.headline, fontWeight: tokens.weight.medium },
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
  app: string
  added: boolean
  fork_of: string | null
  title: string
  forks: { app: string; name: string }[]
  icon: string | null
  subtitle: string | null
  about: string | null
  category: string | null
  entrypoints: { name: string; icon: string | null }[]
  widgets: { name: string; sizes: string[] }[]
  tools: string[]
  trusted: boolean
  requires: { name: string; title: string; why: string | null }[]
}

const json = <T,>(tool: string, inputs?: object, subject?: string): Promise<T> => call(tool, inputs, { subject }).then(JSON.parse)

const market = createProjection(() => json<{ categories: string[]; apps: Listed[] }>("app-store_marketplace"))

/// What this network calls itself, which the sections are named for: its name, or "your network" where it has none.
const network = createProjection(() => json<{ name: string | null }>("sign-in_network"))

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
changed(() => (refresh(market), refresh(homes)))

type Market = typeof market

/// Where the app is, as the screen shown says it (`toolInput`): the Marketplace, an app's page (`app-store_app { app }`) and
/// its See All (`app-store_details { name }`), each a step in that the Back button and the device's back take out again.
/// The category chosen is a filter of the Marketplace, which changes it in place.
const [category, setCategory] = createSignal<string>()
const screen = () => {
  const { name, arguments: inputs } = toolInput("app-store_marketplace")
  return { app: name === "app-store_app" || name === "app-store_details" ? String(inputs.app) : undefined, details: name === "app-store_details" }
}
/// Opens an app's page, or its See All.
const to = (listed: { app: string }, details = false) => go(() => navigate(details ? "app-store_details" : "app-store_app", { app: listed.app }))
/// One step out: See All to the app's page, an app's page to the Marketplace as it was.
const out = () => go(() => (screen().details ? navigate("app-store_app", { app: screen().app }) : navigate("app-store_marketplace")), { back: true })

const and = (words: string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(words)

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
        <Text role="heading" aria-level={3} style={look.heading}>{props.category}</Text>
        <Show when={props.apps.length > 4}>
          <Pressable role="button" onPress={() => setCategory(props.category)}>
            <Text style={look.more}>See All</Text>
          </Pressable>
        </Show>
      </View>
      <Shelf aria-label={props.category} style={look.shelfApps}>
        <For each={props.apps} keyed={(listed) => listed.app}>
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
      <For each={props.apps} keyed={(listed) => listed.app}>
        {(listed) => <Tile fills listed={listed()} onPress={() => to(listed())} />}
      </For>
    </View>
  )
}

/// The Marketplace: two sections, "In <network>", the apps of repos it has that this person may see, and "Added by
/// <network>", those an owner added from outside it, each a row of each category. A fork is on its original's page.
function Marketplace(props: { market: Market }) {
  const [query, setQuery] = createSignal("")
  const shelved = () => props.market.apps.filter((listed) => !listed.fork_of)
  const found = () => {
    const words = query().trim().toLowerCase()
    return shelved().filter((listed) => `${listed.title} ${listed.subtitle ?? ""} ${listed.category ?? ""}`.toLowerCase().includes(words))
  }
  const categories = () => props.market.categories.filter((category) => shelved().some((listed) => listed.category === category))
  const chosen = category
  const choose = setCategory
  const sections = () => {
    const called = network.name ?? "your network"
    return [
      { heading: `In ${called}`, apps: shelved().filter((listed) => !listed.added) },
      { heading: `Added by ${called}`, apps: shelved().filter((listed) => listed.added) },
    ].filter(({ apps }) => apps.length && (!chosen() || apps.some((listed) => listed.category === chosen())))
  }
  const shelves = (apps: Listed[]) => categories().map((category) => ({ category, apps: apps.filter((listed) => listed.category === category) })).filter(({ apps }) => apps.length)
  return (
    <>
      <Search placeholder="Search" aria-label="Search apps" value={query()} onChangeText={setQuery} />
      <Show when={!query()}>
        <Shelf role="toolbar" aria-label="Categories" style={look.chips}>
          <Chip chosen={!chosen()} onPress={() => choose()}>All</Chip>
          <For each={categories()} keyed={(category) => category}>
            {(category) => <Chip chosen={chosen() === category()} onPress={() => choose(category())}>{category()}</Chip>}
          </For>
        </Shelf>
      </Show>
      <Show
        when={query()}
        fallback={
          <View style={look.shelves}>
            <For each={sections()} keyed={({ heading }) => heading}>
              {(section) => (
                <View style={look.section}>
                  <Text role="heading" aria-level={2} style={look.sectionHeading}>{section().heading}</Text>
                  <Show when={chosen()} fallback={<View style={look.shelves}><For each={shelves(section().apps)} keyed={({ category }) => category}>{(shelf) => <CategoryShelf category={shelf().category} apps={shelf().apps} />}</For></View>}>
                    <Grid apps={section().apps.filter((listed) => listed.category === chosen())} />
                  </Show>
                </View>
              )}
            </For>
          </View>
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

/// An app's page: what it is, Open and Add to, then what it gives, what it requires and why, and See All.
function Page(props: { listed: Listed }) {
  const original = () => (props.listed.fork_of ? market.apps.find((listed) => listed.app === props.listed.fork_of) : undefined)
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
          <View style={look.row}>
            <AddTo listed={props.listed} />
          </View>
        </View>
      </View>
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
      <Show when={original()}>
        <Section heading="Fork of">
          <List>
            <Row heading={original()!.title} onPress={() => to(original()!)} end={<Icon name="caret-right" along />} />
          </List>
        </Section>
      </Show>
      <Show when={props.listed.forks.length}>
        <Section heading={props.listed.forks.length === 1 ? "1 fork" : `${props.listed.forks.length} forks`}>
          <List each={props.listed.forks} keyed={(fork) => fork.app}>
            {(fork) => <Row heading={fork().name} onPress={() => to(fork())} end={<Icon name="caret-right" along />} />}
          </List>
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
      <Section heading="Runs">
        <Text>{props.listed.trusted ? "Trusted, on your servers" : "Untrusted, in a sandbox"}</Text>
      </Section>
    </Screen>
  )
}

function AppStore(props: { market: Market }) {
  const opened = () => props.market.apps.find((listed) => listed.app === screen().app)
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
        <Show when={screen().details} fallback={<Screen back onBack={out} heading={opened()!.title} largeTitle><Page listed={opened()!} /></Screen>}>
          <Details listed={opened()!} />
        </Show>
      </Show>
    </>
  )
}

/// The App Store.
export default function Store() {
  return (
    <Errored heading="Can't show apps" screen={{ heading: "App Store" }}>
      {/* An app's page, linked to, has its own title, which it waits for, not the Marketplace's. */}
      <Loading fallback={<Screen heading={screen().app ? undefined : "App Store"} back={!!screen().app} onBack={out}><Spinner delay /></Screen>}>
        <AppStore market={market} />
      </Loading>
    </Errored>
  )
}
