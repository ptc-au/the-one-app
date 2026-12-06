// Settings shell: sidebar with search, person row, grouped app sections, and every installed app A-Z, beside the open
// section or app page.
import { action, createMemo, createOptimisticStore, createProjection, createSignal, For, refresh, Show } from "solid-js";
import { Avatar, Badge, Button, call, changed, client, component, Empty, Errored, History, Image, List, ListStyle, Loading, navigate, Row, Screen, Search, Section, Spinner, Split, styles, Switch, Text, toast, tokens, View, viewport } from "ui";
import { apps as fetchApps, sections as fetchSections } from "../server/index.ts";

interface Added {
  readonly id: string;
  readonly app: string;
  readonly title: string;
  readonly icon: string | null;
  readonly app_icon: string | null;
  readonly component: string;
  readonly in: "settings" | "device" | "app";
  readonly name: string | null;
  readonly group: "you" | "network" | "general" | "system" | null;
  readonly order: number;
  readonly count: number | null;
  readonly kinds: readonly string[] | null;
  readonly service: boolean;
  readonly needs: string | null;
}

interface AppRow {
  readonly name: string;
  readonly app: string;
  readonly for: string;
  readonly title: string;
  readonly icon: string | null;
  readonly state?: string;
  readonly trusted?: boolean | null;
  readonly from?: { readonly source: string } | null;
}

interface Serving {
  readonly names: Record<string, string | null>;
  readonly services: readonly { readonly app: string; readonly service: string; readonly called: string; readonly servers: readonly string[]; readonly lacks: Record<string, string> }[];
}

const json = <T,>(tool: string, inputs?: object, subject?: string): Promise<T> => call(tool, inputs, { subject }).then(JSON.parse);
const GROUPS = ["you", "network", "general", "system"] as const;
const src = (icon: string) => icon.replace(/^ui:\/\/([^/]+)\/([^/]+)\//, "../../$1@$2/");
const beside = () => viewport().width >= 768;

const look = styles({
  icon: { width: tokens.length.sidebarIcon, height: tokens.length.sidebarIcon, borderRadius: tokens.radius.icon },
  heading: { flexDirection: "row", alignItems: "center", gap: tokens.grid[2] },
  small: { width: tokens.grid[4], height: tokens.grid[4], borderRadius: tokens.radius.icon },
  muted: { color: tokens.colour.secondaryLabel },
  personName: { fontWeight: tokens.weight.semibold },
});

const tips = [
  { title: "Find a setting fast", body: "Type a few letters in Search to find a setting or an app." },
  { title: "Every app has a page", body: "Open an app under Apps to see whose it is, or update it." },
  { title: "Updates in one place", body: "Updates shows when this device has a new version ready." },
];

const added = createProjection(async () => {
  const [{ sections: all }, here] = await Promise.all([fetchSections({}), client()]);
  const list = all.filter((one) => !one.needs || (here as Record<string, unknown>)[one.needs] != null);
  const sidebar = list.filter((one) => one.in === "settings").toSorted((a, b) => GROUPS.indexOf(a.group!) - GROUPS.indexOf(b.group!) || a.order - b.order);
  return { sections: list, sidebar };
});

const installed = createProjection(async () => {
  const [{ apps: listed }, { apps: meta }] = await Promise.all([fetchApps({}), json<{ apps: AppRow[] }>("apps")]);
  return { apps: listed.map((a) => ({ ...meta.find((m) => m.name === a.name && m.for === a.for), ...a })) };
});

const me = createProjection(() => json<{ people: { who: string; called: string | null }[] }>("sign-in_people"));

const serving = createProjection(() =>
  Promise.all([json<Serving>("services"), json<Serving>("services", {}, "network")]).then(
    ([mine, network]) => ({ mine, network }),
    (): { mine: Serving; network: Serving } => ({ mine: { names: {}, services: [] }, network: { names: {}, services: [] } }),
  ),
);

const [notifying, setNotifying] = createOptimisticStore(
  () => json<{ apps: { app: string; allowed: boolean }[] }>("notifications_apps"),
  { apps: [] },
);

changed(() => [added, installed, me, serving, notifying].forEach(refresh));

const allow = action(async function* (app: string, on: boolean) {
  setNotifying((all) => {
    const entry = all.apps.find((one) => one.app === app);
    if (entry) entry.allowed = on;
  });
  try {
    await call("notifications_allow", { app, allow: on });
    yield;
    refresh(notifying);
  } catch (error) {
    toast(error as Error);
    refresh(notifying);
  }
});

function setOpen(id?: string) {
  if (!id) return navigate("/");
  if (id.startsWith("app:")) {
    const [, owner, name] = id.split(":");
    return navigate(`/apps/${encodeURIComponent(name!)}`, { for: owner });
  }
  const [app, ...rest] = id.split("/");
  navigate(`/${encodeURIComponent(app!)}/${encodeURIComponent(rest.join("/"))}`);
}

function Tile(props: { icon: string | null; small?: boolean }) {
  return <Show when={props.icon}>{(icon) => <Image src={src(icon())} alt="" style={props.small ? look.small : look.icon} />}</Show>;
}

function Groups(props: { in: Added["in"]; device?: string; kind?: string; server?: string; services?: string[]; app?: string; inputs?: object; show?: (inputs?: object) => void }) {
  const fits = (one: Added) =>
    props.in === "app" ? one.app === props.app : (!one.kinds || one.kinds.includes(props.kind!)) && (!one.service || !!props.services?.includes(one.app));
  const here = () => added.sections.filter((one) => one.in === props.in && fits(one));
  return (
    <For each={here()} keyed={(one) => one.id}>
      {(one) => (
        <Section heading={<View style={look.heading}><Tile icon={one().icon ?? one().app_icon} small /><Text>{one().name ?? one().title}</Text></View>}>
          <Group added={one()} device={props.device} server={props.server} inputs={props.inputs} show={props.show} />
        </Section>
      )}
    </For>
  );
}

function Group(props: { added: Added; device?: string; server?: string; inputs?: object; show?: (inputs?: object) => void }) {
  const app = createMemo(() => props.added.app);
  const comp = createMemo(() => props.added.component);
  const drawn = createMemo(() => component(app(), comp()).then((m) => m.default));
  return (
    <Errored heading={`Can't show ${props.added.name ?? props.added.title}`}>
      <Loading fallback={<Spinner delay />}>
        <Show when={drawn()} keyed>
          {(Drawn) => <Drawn device={props.device} server={props.server} inputs={props.inputs} show={props.show} />}
        </Show>
      </Loading>
    </Errored>
  );
}

function Drawn(props: { section: Added; inputs: object }) {
  const drawn = createMemo(() => component(props.section.app, props.section.component).then((m) => m.default));
  const heading = () => props.section.name ?? props.section.title;
  return (
    <Errored heading={`Can't show ${heading()}`} screen={{ heading: heading(), back: true }}>
      <Loading fallback={<Screen heading={heading()} back><Spinner delay /></Screen>}>
        <Show when={drawn()} keyed>
          {(Comp) => (
            <Comp
              groups={Groups}
              inputs={props.inputs}
              show={(inputs?: object, options?: { replace?: boolean }) =>
                navigate(`/${encodeURIComponent(props.section.app)}/${encodeURIComponent(props.section.component)}`, inputs as Record<string, unknown> | undefined, options)
              }
            />
          )}
        </Show>
      </Loading>
    </Errored>
  );
}

function AppPage(props: { identity: string; inputs: object }) {
  const found = () => installed.apps.find((one) => `${one.for}:${one.name}` === props.identity);
  let last = found()!;
  const app = () => (last = found() ?? last);
  const [updating, setUpdating] = createSignal(false);
  const allowed = () => notifying.apps.find((one) => one.app === app().app);
  const whose = (owner: string) => (owner === "network" ? "Everyone" : owner === me.people[0]?.who ? "You" : owner.split("/").pop()!);
  const services = () => {
    const of = app().for === "network" ? serving.network : serving.mine;
    return (of?.services ?? [])
      .filter((one) => one.app === app().name && (one.servers.length || Object.keys(one.lacks).length))
      .map((one) => ({
        called: one.called,
        key: one.service,
        machines: [
          ...one.servers.map((key) => ({ key, machine: of?.names[key] ?? key, why: undefined as string | undefined })),
          ...Object.entries(one.lacks).map(([key, why]) => ({ key, machine: of?.names[key] ?? key, why })),
        ],
      }));
  };
  const update = action(async function* () {
    setUpdating(true);
    try {
      await call("apps_update", { name: app().name }, { subject: app().for });
      yield;
      [added, installed].forEach(refresh);
    } catch (error) {
      toast(error as Error);
    } finally {
      setUpdating(false);
    }
  });
  return (
    <Screen heading={app().title} back>
      <List>
        <Row heading="Owner" end={<Text>{whose(app().for)}</Text>} />
        <Show when={app().trusted != null}>
          <Row heading="Trusted" text={app().trusted ? "Runs on your servers, with everything you can reach." : "Runs in a sandbox, with only what it's given."} />
        </Show>
        <Show when={allowed()}>
          {(a) => <Row heading="Notifications" end={<Switch aria-label="Notifications" value={a().allowed} onValueChange={(on) => allow(app().app, on)} />} />}
        </Show>
        <Show when={app().from}>
          {(from) => (
            <Row
              heading="From"
              text={from().source.replace(/^https?:\/\//, "").replace(/\.git$/, "")}
              action={<Button variant="outline" loading={updating()} onPress={() => update()}>Update</Button>}
            />
          )}
        </Show>
      </List>
      <For each={services()} keyed={(one) => one.key}>
        {(svc) => (
          <Section heading={svc().called}>
            <List each={svc().machines} keyed={(m) => m.key}>
              {(m) => <Row heading={m().machine} text={m().why} end={<Text style={look.muted}>{m().why ? "Can't run it" : "Running"}</Text>} />}
            </List>
          </Section>
        )}
      </For>
      <Groups in="app" app={app().name} inputs={props.inputs} show={(inputs?: object) => navigate(`/apps/${encodeURIComponent(app().name)}`, { for: app().for, ...inputs })} />
    </Screen>
  );
}

export function SettingsShell(props: { opened?: { readonly kind: "section"; readonly app: string; readonly section?: string } | { readonly kind: "app"; readonly name: string; readonly for?: string }; inputs?: object }) {
  const [words, setWords] = createSignal("");
  const [past, setPast] = createSignal<string[]>([]);
  const [future, setFuture] = createSignal<string[]>([]);
  const openedId = createMemo(() => {
    const o = props.opened;
    if (!o) return undefined;
    if (o.kind === "app") {
      const a = installed.apps.find((one) => one.name === o.name && (o.for === undefined || one.for === o.for));
      return a ? `app:${a.for}:${a.name}` : undefined;
    }
    if (o.section) return `${o.app}/${o.section}`;
    const theirs = added.sidebar.filter((one) => one.app === o.app);
    return (theirs.find((one) => one.group !== "you") ?? theirs[0])?.id;
  });
  const shown = createMemo(() => openedId() ?? (beside() ? added.sidebar.find((one) => one.group !== "you")?.id : undefined));
  const choose = (id: string) => {
    if (id === shown()) return;
    if (beside() && shown()) setPast([...past(), shown()!]);
    setFuture([]);
    setOpen(id);
  };
  const history = () => ({
    back: past().length ? () => (setFuture([shown()!, ...future()]), setOpen(past().at(-1)), setPast(past().slice(0, -1))) : undefined,
    forward: future().length ? () => (setPast([...past(), shown()!]), setOpen(future()[0]), setFuture(future().slice(1))) : undefined,
  });
  const wanted = (name: string) => name.toLowerCase().includes(words().trim().toLowerCase());
  const of = (group: Added["group"]) => added.sidebar.filter((one) => one.group === group && wanted(one.name!));
  const person = () => added.sidebar.find((one) => one.group === "you");
  let lastPerson: Added | undefined;
  const shownPerson = () => (lastPerson = person() ?? lastPerson)!;
  const matchedApps = () => installed.apps.filter((a) => wanted(a.title));
  const found = () => GROUPS.slice(1).some((g) => of(g).length) || matchedApps().length > 0;

  const section = createMemo(() => added.sections.find((one) => one.id === shown() && one.in === "settings"), {
    equals: (a, b) => a?.id === b?.id && a?.app === b?.app && a?.component === b?.component && a?.name === b?.name && a?.title === b?.title,
  });
  const appId = createMemo(() => {
    const one = installed.apps.find((a) => shown() === `app:${a.for}:${a.name}`);
    return one && `${one.for}:${one.name}`;
  });

  return (
    <Errored heading="Can't show Settings" screen={{ heading: "Settings" }}>
      <Loading fallback={<Screen heading="Settings"><Spinner delay /></Screen>}>
        <ListStyle value="sidebar">
          <Split
            open={!!openedId()}
            onClose={() => setOpen()}
            pick="Choose a section."
            detail={
              <ListStyle value="insetGrouped">
                <History value={beside() ? history() : null}>
                  <Show when={section()} keyed fallback={<Show when={appId()} keyed>{(id) => <AppPage identity={id} inputs={props.inputs ?? {}} />}</Show>}>
                    {(s) => <Drawn section={s} inputs={props.inputs ?? {}} />}
                  </Show>
                </History>
              </ListStyle>
            }
          >
            <Screen heading="Settings" tips={tips}>
              <Search placeholder="Search settings…" aria-label="Search Settings" value={words()} onChangeText={setWords} />
              <Show when={person() && !words()}>
                <List>
                  <Row
                    start={<Show when={me.people[0]}>{(p) => <Avatar subject={p().who} name={p().called ?? undefined} />}</Show>}
                    heading={<Text style={look.personName}>{me.people[0]?.called ?? "You"}</Text>}
                    text={shownPerson().name!}
                    current={shown() === shownPerson().id}
                    onPress={() => choose(shownPerson().id)}
                  />
                </List>
              </Show>
              <For each={GROUPS.slice(1)}>
                {(group) => (
                  <Show when={of(group).length}>
                    <List each={of(group)} keyed={(one) => one.id}>
                      {(one) => (
                        <Row
                          start={<Tile icon={one().icon ?? one().app_icon} />}
                          heading={one().name!}
                          text={words() ? "Settings" : undefined}
                          end={<Show when={one().count}><Badge variant="destructive">{one().count}</Badge></Show>}
                          current={shown() === one().id}
                          onPress={() => choose(one().id)}
                        />
                      )}
                    </List>
                  </Show>
                )}
              </For>
              <Show when={words().trim() && !found()}>
                <Empty>{`No Results for "${words().trim()}"`}</Empty>
              </Show>
              <Show when={matchedApps().length}>
                <Section heading="Apps">
                  <List each={matchedApps()} keyed={(a) => `${a.for}:${a.name}`}>
                    {(a) => (
                      <Row
                        start={<Tile icon={a().icon} />}
                        heading={a().title}
                        text={words() ? "App" : undefined}
                        current={shown() === `app:${a().for}:${a().name}`}
                        onPress={() => choose(`app:${a().for}:${a().name}`)}
                      />
                    )}
                  </List>
                </Section>
              </Show>
            </Screen>
          </Split>
        </ListStyle>
      </Loading>
    </Errored>
  );
}
