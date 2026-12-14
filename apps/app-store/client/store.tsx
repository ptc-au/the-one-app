// App Store UI: marketplace shelves and grids, app detail page with Open and Add to, and See All details.
import { action, createMemo, createProjection, createSignal, For, refresh, Show } from "solid-js";
import type { Element } from "solid-js";
import { Button, call, changed, defineVars, Empty, Errored, Field, go, Icon, Image, Input, List, Loading, Menu, navigate, open, Pressable, Row, Screen, Search, Section, Sheet, Shelf, Spinner, styles, Text, toast, tokens, View } from "ui";
import { marketplace as fetchMarketplace } from "../server/index.ts";

const sizes = defineVars({ icon: 60, tile: 68, largeIcon: 120 });

const look = styles({
  tile: { alignItems: "center", gap: tokens.grid[1.5], width: sizes.tile, flexShrink: 0, borderRadius: tokens.radius.medium },
  fills: { width: "100%" },
  icon: { width: sizes.icon, height: sizes.icon, borderRadius: tokens.radius.icon },
  largeIcon: { width: sizes.largeIcon, height: sizes.largeIcon, borderRadius: tokens.radius.icon },
  blank: { backgroundColor: tokens.colour.quinaryLabel },
  name: { font: tokens.type.caption, textAlign: "center", lineClamp: 2, width: "100%" },
  shelf: { gap: tokens.grid[3] },
  shelfHeading: { flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", minHeight: tokens.length.control },
  heading: { fontWeight: tokens.weight.medium },
  more: { font: tokens.type.caption },
  shelfApps: { gap: tokens.grid[3] },
  shelves: { gap: tokens.grid[7] },
  section: { gap: tokens.grid[5] },
  sectionHeading: { font: tokens.type.headline, fontWeight: tokens.weight.medium },
  grid: { display: "grid", gridTemplateColumns: { fill: tokens.grid[20] }, rowGap: tokens.grid[6], columnGap: tokens.grid[3] },
  chips: { gap: tokens.grid[2] },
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
  adding: { gap: tokens.grid[4] },
});

type Listed = Awaited<ReturnType<typeof fetchMarketplace>>["apps"][number];

interface Home {
  readonly subject?: string;
  readonly name: string;
  readonly arranges: boolean;
  readonly pages: readonly { readonly items: readonly { readonly entrypoint?: string }[] }[];
  readonly apps: readonly { readonly app: string; readonly name: string; readonly library: boolean }[];
}

const json = <T,>(tool: string, inputs?: object, subject?: string): Promise<T> => call(tool, inputs, { subject }).then(JSON.parse);
const and = (words: string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(words);
const said = (app: string, tool: string) => {
  const words = tool.replace(`${app}_`, "").replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const market = createProjection(() => fetchMarketplace({}));
const network = createProjection(() => json<{ name: string | null }>("sign-in_network"));
const ownerCheck = createProjection(async () => {
  try {
    const res = await json<{ may: boolean }>("permissions_check", { artifact: "network", relation: "owner" });
    return { may: res.may };
  } catch {
    return { may: false };
  }
});
const homes = createMemo(async () => {
  const { groups } = await json<{ groups: { group: string; called: string }[] }>("permissions_groups");
  const whose: { subject?: string; name: string }[] = [
    { name: "You" },
    ...groups.map(({ group, called }) => ({ subject: group, name: called })),
    { subject: "network", name: "Everyone" },
  ];
  const all = await Promise.all(whose.map((h) => json<Home>("home-screen_pages", {}, h.subject).then((p) => ({ ...p, ...h }), () => undefined)));
  return all.filter((h): h is Home => !!h);
});
changed(() => (refresh(market), refresh(homes), refresh(ownerCheck)));

const [category, setCategory] = createSignal<string>();
const to = (listed: { app: string }, details = false) => go(() => navigate(`/${encodeURIComponent(listed.app)}${details ? "/details" : ""}`));

function Tile(props: { listed: { readonly title?: string; readonly name?: string; readonly icon: string | null }; onPress?: () => void; fills?: boolean }) {
  const name = () => props.listed.title ?? props.listed.name;
  return (
    <Pressable role={props.onPress ? "button" : undefined} aria-label={props.onPress ? name() : undefined} onPress={props.onPress} style={[look.tile, props.fills && look.fills]}>
      <Show when={props.listed.icon} fallback={<View style={[look.icon, look.blank]} />}>
        <Image src={props.listed.icon!} alt="" style={look.icon} />
      </Show>
      <Text aria-hidden={props.onPress ? "true" : undefined} style={look.name}>{name()}</Text>
    </Pressable>
  );
}

function Grid(props: { apps: readonly Listed[] }) {
  return (
    <View style={look.grid}>
      <For each={props.apps} keyed={(listed) => listed.app}>
        {(listed) => <Tile fills listed={listed()} onPress={() => to(listed())} />}
      </For>
    </View>
  );
}

function CategoryShelf(props: { category: string; apps: readonly Listed[] }) {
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
  );
}

function Chip(props: { chosen: boolean; onPress: () => void; children: Element }) {
  return (
    <Pressable role="button" aria-pressed={props.chosen ? "true" : "false"} onPress={props.onPress} style={[look.chip, props.chosen && look.chosen]}>
      <Text style={look.heading}>{props.children}</Text>
    </Pressable>
  );
}

/// What a person does with an app on its page, as an iPhone's App Store has it: Add to App Library, at once, where it isn't
/// in theirs, and Open where it is; then Add to: the App Library of a group they own or everyone's, where it isn't in it,
/// and the Home Screen of whoever's App Library has it, where it isn't on it.
function Get(props: { listed: Listed }) {
  const named = (home: Home) => home.apps.find((a) => a.app === props.listed.app)?.name;
  const kept = (home: Home) => home.apps.some((a) => a.app === props.listed.app && a.library);
  const whose = (home: Home) => (home.subject ? `${home.name}'s ` : "");
  const yours = () => homes().find((h) => !h.subject);
  // In your App Library where it's in yours, a group's of yours or everyone's, which yours shows.
  const reachable = () => homes().some(kept);
  const libraries = () => homes().filter((h) => h.arranges && !kept(h) && (h.subject || !reachable()));
  const screens = () =>
    props.listed.entrypoints.length
      ? homes().filter((h) => h.arranges && kept(h) && named(h) && !h.pages.some((p) => p.items.some((i) => i.entrypoint?.startsWith(`${named(h)}/`))))
      : [];
  const opens = () => (props.listed.entrypoints.length && reachable() ? homes().find((h) => named(h)) : undefined);
  const added = action(async function* (kind: "library" | "home", home: Home) {
    try {
      if (kind === "library") await call("library_add", { app: props.listed.app }, { subject: home.subject });
      else await call("home-screen_add", { entrypoint: named(home) }, { subject: home.subject });
      toast(`Added to ${whose(home)}${kind === "library" ? "App Library" : "Home Screen"}`);
      yield;
      refresh(homes);
    } catch (error) {
      toast(error as Error);
    }
  });
  const more = () => [
    ...libraries().filter((h) => h !== yours()).map((h) => ({ kind: "library" as const, home: h })),
    ...screens().map((h) => ({ kind: "home" as const, home: h })),
  ];
  const groups = () =>
    (["library", "home"] as const)
      .map((kind) => ({ kind, label: kind === "library" ? "Add to App Library" : "Add to Home Screen", items: more().filter((m) => m.kind === kind) }))
      .filter((g) => g.items.length);
  return (
    <View style={look.busy}>
      <Show
        when={opens()}
        fallback={
          <Show when={yours() && libraries().includes(yours()!)}>
            <Button onPress={() => added("library", yours()!)}>Add to App Library</Button>
          </Show>
        }
      >
        {(home) => <Button onPress={() => open(named(home())!, { subject: home().subject })}>Open</Button>}
      </Show>
      <Show when={more().length}>
        <Menu.Root onSelect={(value) => { const one = more().find((m) => `${m.kind}:${m.home.subject ?? ""}` === value)!; added(one.kind, one.home); }}>
          <Menu.Trigger variant="secondary" size="icon" aria-label="Add to">
            <Icon name="dots-three" />
          </Menu.Trigger>
          <Menu.Positioner>
            <Menu.Content>
              <For each={groups()} keyed={(g) => g.kind}>
                {(g) => (
                  <Menu.Group label={g().label}>
                    <For each={g().items} keyed={(m) => m.home.subject ?? ""}>
                      {(m) => <Menu.Item value={`${m().kind}:${m().home.subject ?? ""}`}>{m().home.subject ? m().home.name : "Yours"}</Menu.Item>}
                    </For>
                  </Menu.Group>
                )}
              </For>
            </Menu.Content>
          </Menu.Positioner>
        </Menu.Root>
      </Show>
    </View>
  );
}

/// An app's name from its git URL, as the App Store adds it: its repo's, lowercase letters, digits and hyphens.
const nameOf = (url: string) =>
  (url.trim().replace(/\.git$/, "").replace(/\/+$/, "").split("/").pop() ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^[^a-z]+|-+$/g, "");

/// Add App: any app at a git URL outside the network, such as GitHub's, into the App Store, built once for everyone and
/// untrusted, walled off in a sandbox, then into your App Library and onto its page.
function AddApp(props: { open: boolean; onClose: () => void }) {
  const [url, setUrl] = createSignal("");
  const [problem, setProblem] = createSignal<string>();
  const [busy, setBusy] = createSignal(false);
  const add = async () => {
    const name = nameOf(url());
    if (!name) {
      setProblem("Paste the address of a git repo, like https://github.com/owner/repo.");
      return;
    }
    setBusy(true);
    setProblem();
    try {
      await call("deploy", { name, from: { source: url().trim() }, store: true });
      await call("library_add", { app: `network/apps/${name}` });
      toast("Added to App Library");
      refresh(market);
      refresh(homes);
      setUrl("");
      props.onClose();
      go(() => navigate(`/${encodeURIComponent(`network/apps/${name}`)}`));
    } catch (error) {
      setProblem((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet heading="Add App" open={props.open} onClose={props.onClose}>
      <View style={look.adding}>
        <Field label="Git URL" hint="Only owners of the network can add an app from outside. It runs in a sandbox, walled off from other people's data." error={problem()}>
          <Input value={url()} onChangeText={setUrl} onSubmitEditing={add} inputMode="url" autoCapitalize="none" autoCorrect={false} spellCheck={false} placeholder="https://github.com/owner/repo" autoFocus />
        </Field>
        <Button onPress={add} disabled={busy() || !url().trim()}>{busy() ? "Adding…" : "Add"}</Button>
      </View>
    </Sheet>
  );
}

function Marketplace() {
  const [words, setWords] = createSignal("");
  const shelved = () => market.apps.filter((listed) => !listed.fork_of);
  const found = () => {
    const q = words().trim().toLowerCase();
    return shelved().filter((listed) => `${listed.title} ${listed.subtitle ?? ""} ${listed.category ?? ""}`.toLowerCase().includes(q));
  };
  const categories = () => market.categories.filter((c) => shelved().some((listed) => listed.category === c));
  const sections = () => {
    const called = network.name ?? "your network";
    return [
      { heading: `In ${called}`, apps: shelved().filter((listed) => !listed.store) },
      { heading: `Added from outside ${called}`, apps: shelved().filter((listed) => listed.store) },
    ].filter(({ apps }) => apps.length && (!category() || apps.some((listed) => listed.category === category())));
  };
  const shelves = (apps: readonly Listed[]) =>
    categories().map((c) => ({ category: c, apps: apps.filter((listed) => listed.category === c) })).filter(({ apps }) => apps.length);

  return (
    <>
      <Search placeholder="Search" aria-label="Search apps" value={words()} onChangeText={setWords} />
      <Show when={!words()}>
        <Shelf role="toolbar" aria-label="Categories" style={look.chips}>
          <Chip chosen={!category()} onPress={() => setCategory()}>All</Chip>
          <For each={categories()} keyed={(c) => c}>
            {(c) => <Chip chosen={category() === c()} onPress={() => setCategory(c())}>{c()}</Chip>}
          </For>
        </Shelf>
      </Show>
      <Show
        when={words()}
        fallback={
          <View style={look.shelves}>
            <For each={sections()} keyed={({ heading }) => heading}>
              {(section) => (
                <View style={look.section}>
                  <Text role="heading" aria-level={2} style={look.sectionHeading}>{section().heading}</Text>
                  <Show
                    when={category()}
                    fallback={
                      <View style={look.shelves}>
                        <For each={shelves(section().apps)} keyed={({ category }) => category}>
                          {(shelf) => <CategoryShelf category={shelf().category} apps={shelf().apps} />}
                        </For>
                      </View>
                    }
                  >
                    <Grid apps={section().apps.filter((listed) => listed.category === category())} />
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
  );
}

function Page(props: { listed: Listed }) {
  const original = () => (props.listed.fork_of ? market.apps.find((listed) => listed.app === props.listed.fork_of) : undefined);
  return (
    <View style={look.page}>
      <View style={look.top}>
        <Show when={props.listed.icon} fallback={<View style={[look.largeIcon, look.blank]} />}>
          <Image src={props.listed.icon!} alt="" style={look.largeIcon} />
        </Show>
        <View style={look.about}>
          <View style={look.titles}>
            <Text role="heading" aria-level={2} style={look.title}>{props.listed.title}</Text>
            <Show when={props.listed.subtitle}><Text style={look.quiet}>{props.listed.subtitle!}</Text></Show>
          </View>
          <View style={look.row}><Get listed={props.listed} /></View>
        </View>
      </View>
      <Show when={props.listed.store}>
        <Text style={look.quiet}>Added from outside {network.name ?? "your network"}. It runs in a sandbox, walled off from other people's data.</Text>
      </Show>
      <Show when={props.listed.about}><Text>{props.listed.about}</Text></Show>
      <Show when={props.listed.entrypoints.length}>
        <Section heading="On the Home Screen">
          <View style={look.requires}>
            <For each={props.listed.entrypoints}>{(ep) => <Tile fills listed={ep} />}</For>
          </View>
        </Section>
      </Show>
      <Show when={props.listed.widgets.length}>
        <Section heading="Widgets"><Text>{and(props.listed.widgets.map((w) => w.name))}</Text></Section>
      </Show>
      <Show when={props.listed.requires.length}>
        <Section heading="Requires">
          <For each={props.listed.requires}>
            {(req) => (
              <Text>
                {req.title}
                <Show when={req.why}><Text style={look.quiet}> {req.why}</Text></Show>
              </Text>
            )}
          </For>
        </Section>
      </Show>
      <Show when={original()}>
        <Section heading="Fork of">
          <List><Row heading={original()!.title} onPress={() => to(original()!)} end={<Icon name="caret-right" along />} /></List>
        </Section>
      </Show>
      <Show when={props.listed.forks.length}>
        <Section heading={props.listed.forks.length === 1 ? "1 fork" : `${props.listed.forks.length} forks`}>
          <List each={props.listed.forks} keyed={(f) => f.app}>
            {(f) => <Row heading={f().name} onPress={() => to(f())} end={<Icon name="caret-right" along />} />}
          </List>
        </Section>
      </Show>
      <Show when={props.listed.tools.length}>
        <List><Row heading="See All" onPress={() => to(props.listed, true)} end={<Icon name="caret-right" along />} /></List>
      </Show>
    </View>
  );
}

export function StoreShell(props: { app?: string; details?: boolean }) {
  const out = () => go(() => navigate(props.details ? `/${encodeURIComponent(props.app!)}` : "/"), { back: true });
  const opened = () => market.apps.find((listed) => listed.app === props.app);
  const covered = () => !!(props.app && opened());
  const [adding, setAdding] = createSignal(false);
  return (
    <Errored heading="Can't show apps" screen={{ heading: "App Store" }}>
      <Loading fallback={<Screen heading={props.app ? undefined : "App Store"} back={!!props.app} onBack={out}><Spinner delay /></Screen>}>
        <View style={[look.grows, covered() && look.hidden]}>
          <Screen
            heading="App Store"
            action={ownerCheck.may ? <Button variant="secondary" onPress={() => setAdding(true)}>Add App</Button> : undefined}
          >
            <Marketplace />
          </Screen>
          <Show when={ownerCheck.may}>
            <AddApp open={adding()} onClose={() => setAdding(false)} />
          </Show>
        </View>
        <Show when={covered()}>
          <Show
            when={props.details}
            fallback={<Screen back onBack={out} heading={opened()!.title} largeTitle><Page listed={opened()!} /></Screen>}
          >
            <Screen heading={opened()!.title} back onBack={out}>
              <Section heading="What agents can do">
                <View style={look.tools}>
                  <For each={opened()!.tools}>{(tool) => <Text style={look.quiet}>{said(opened()!.name, tool)}</Text>}</For>
                </View>
              </Section>
              <Section heading="Runs">
                <Text>{opened()!.trusted ? "Trusted, on your servers" : opened()!.store ? "Untrusted, in a sandbox, for whoever adds it to an App Library" : "Untrusted, in a sandbox"}</Text>
              </Section>
            </Screen>
          </Show>
        </Show>
      </Loading>
    </Errored>
  );
}
