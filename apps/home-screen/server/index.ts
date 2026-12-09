// Home Screen: each owner's pages of apps and widgets (kept in `env.DB`), their App Library across narrower-to-broader
// scopes, group Home Screen ordering, and once-only onboarding tips.
import {
  CATEGORIES,
  defineApp,
  mutation,
  query,
  RefusedError,
  type AppEntrypoint,
  type AppWidget,
  type CallContext,
  type Env,
  type InstalledApp,
  type Subject,
} from "one";

const CATEGORY_SET = new Set<string>(CATEGORIES);
const TIPS = ["connect-ai", "get-app", "pull-home", "shortcut", "vault", "vault-unlock", "welcome"] as const;

export const app = defineApp({
  name: "home-screen",
  title: "Home Screen",
  subtitle: "Your pages of apps",
  about:
    "Your Home Screen, everyone's and your groups': pages of apps and widgets, arranged your way, and an App Library of the apps you've added, by category.",
  category: "Utilities",
  icon: "client/home.svg",
  migrations: ["create table kv (key text primary key, value text not null)"],
  settings: [
    { in: "settings", name: "Appearance", component: "appearance", icon: "client/colour-mode.svg", group: "general", order: 2 },
    { in: "settings", name: "General", component: "general", icon: "client/general.svg", group: "general", order: 4, needs: "login" },
  ],
});

interface StoredItem {
  readonly entrypoint?: string;
  readonly widget?: string;
  readonly size?: "2x2" | "4x2" | "4x4";
}

interface StoredPage {
  readonly items: readonly StoredItem[];
  readonly hidden?: boolean;
}

interface Entry {
  readonly entrypoint: string;
  readonly app: string;
  readonly name: string;
  readonly icon: string | null;
  readonly category: string;
  readonly subject?: string;
  readonly badge?: string;
}

interface ListedEntry extends Omit<Entry, "entrypoint"> {
  readonly entrypoint: string | null;
  readonly title: string;
  readonly settings: { readonly for: string; readonly name: string };
  readonly added: boolean;
  readonly store: boolean;
}

interface WidgetEntry {
  readonly widget: string;
  readonly name: string;
  readonly tool: string;
  readonly sizes: readonly ("2x2" | "4x2" | "4x4")[];
  readonly app: string;
  readonly subject?: string;
  readonly opens: Entry | null;
}

const orderSchema = {
  type: "array",
  items: { type: "string" },
  description: "Your groups, as `permissions_groups` names them (groups/family), in the order their Home Screens come in",
} as const;

const seenSchema = {
  type: "object",
  required: ["seen"],
  properties: { seen: { type: "array", items: { type: "string" }, description: "The tips you've seen" } },
} as const;

const entrypointSchema = {
  type: "object",
  required: ["entrypoint", "app", "name", "icon", "category"],
  properties: {
    entrypoint: { type: "string", description: "Its app's name and its page: notes/client/index.html" },
    app: { type: "string" },
    name: { type: "string" },
    icon: { type: ["string", "null"], description: "Where a client reads it, named for what's in it: ui://icons/<sha256>/icon.svg, or null for an app with no icon" },
    category: { type: "string", description: "Its category in the App Library: its own, or else its app's" },
    subject: { type: "string", description: "The group it's opened for, where it's the group's own app; else it opens for whoever opens it" },
    badge: { type: "string", description: "The tool whose answer's `count` is the red count on its icon" },
  },
} as const;

const listedSchema = {
  type: "object",
  required: ["entrypoint", "app", "name", "icon", "category", "title", "settings", "added", "store"],
  properties: {
    ...entrypointSchema.properties,
    entrypoint: { type: ["string", "null"], description: "Its app's name and its page: notes/client/index.html, or null for an app with none" },
    title: { type: "string", description: "Its app's name, as a person reads it" },
    settings: {
      type: "object",
      description: "Where its section is in Settings: whose its app is, and by what name",
      required: ["for", "name"],
      properties: { for: { type: "string" }, name: { type: "string" } },
    },
    added: { type: "boolean", description: "Whether it was added to this App Library from the App Store, so `library_remove` takes it out, rather than deployed for whose it is" },
    store: { type: "boolean", description: "Whether it was added to the App Store from outside the network: untrusted, with no screens until an owner trusts it, so it opens its App Store page" },
  },
} as const;

const widgetSchema = {
  type: "object",
  required: ["widget", "name", "tool", "sizes", "app", "opens"],
  properties: {
    widget: { type: "string", description: "Its app's name and its tool: notes/glance" },
    name: { type: "string" },
    tool: { type: "string" },
    sizes: { type: "array", items: { type: "string", enum: ["2x2", "4x2", "4x4"] } },
    size: { type: "string", enum: ["2x2", "4x2", "4x4"], description: "Its size on the page" },
    app: { type: "string", description: "Its app, by its artifact: users/alice/apps/notes" },
    subject: { type: "string", description: "The group it's drawn for, where it's its own app's; else it's drawn for whoever sees it" },
    opens: { anyOf: [entrypointSchema, { type: "null" }], description: "The app pressing it opens" },
  },
} as const;

const arrangedSchema = {
  type: "object",
  properties: {
    entrypoint: { type: "string", description: "An app, as its app's name and its page: notes/client/index.html" },
    widget: { type: "string", description: "A widget, as its app's name and its tool: notes/glance" },
    size: { type: "string", enum: ["2x2", "4x2", "4x4"], description: "The widget's size" },
  },
} as const;

const addingSchema = {
  type: "object",
  required: ["entrypoint"],
  properties: {
    entrypoint: {
      type: "string",
      description:
        "An app, as `pages` gives it (notes/client/index.html), or an app, by its name or as `app-store_marketplace` lists it, for its first app",
    },
  },
} as const;

function readJson<T>(env: Env<"DB">, key: string, fallback: T): T {
  const row = env.DB.sql.exec<{ value: string }>("select value from kv where key = ?", key).toArray()[0];
  return row ? (JSON.parse(row.value) as T) : fallback;
}

function writeJson(env: Env<"DB">, key: string, value: unknown): void {
  env.DB.sql.exec(
    "insert into kv (key, value) values (?, ?) on conflict(key) do update set value = excluded.value",
    key,
    JSON.stringify(value),
  );
}

function requireSubject(ctx: CallContext): Subject {
  if (!ctx.subject) throw new RefusedError("Home Screen needs a subject.");
  return ctx.subject;
}

async function requireOwner(ctx: CallContext): Promise<Subject> {
  const subject = requireSubject(ctx);
  if (!(await ctx.owns(subject))) throw new RefusedError(`${subject}'s Home Screen is arranged by their owners.`);
  return subject;
}

const isPerson = (subject: Subject) => subject.startsWith("users/");

function entryOf(a: InstalledApp, ep: AppEntrypoint): Entry {
  return {
    entrypoint: `${a.name}/${ep.page}`,
    app: a.app,
    name: ep.name,
    icon: ep.icon,
    category: ep.category && CATEGORY_SET.has(ep.category) ? ep.category : a.category,
    // A group's own app runs for the group; any other, one added to its App Library too, for whoever opens it.
    ...(a.for.startsWith("groups/") && a.app.startsWith(`${a.for}/apps/`) ? { subject: a.for } : {}),
    ...(ep.badge ? { badge: `${a.name}_${ep.badge}` } : {}),
  };
}

/** The app `of` names, by the id a page keeps (`groups_ptc-systems_systems-dashboard`) or, where that one is gone, by
 * the name it kept when it moved to another owner (`systems-dashboard`): an app that moves to a group keeps its place on
 * people's pages and its widget's. A name two apps of the person's share names none of them. */
function appNamed(apps: readonly InstalledApp[], of: string): InstalledApp | undefined {
  const exact = apps.find((a) => a.name === of);
  if (exact) return exact;
  const named = apps.filter((a) => {
    const name = a.app.slice(a.app.lastIndexOf("/") + 1);
    return of === name || of.endsWith(`_${name}`);
  });
  return named.length === 1 ? named[0] : undefined;
}

/** What a page's entrypoint `id` names, as it is now, wherever its app's owner moved it to. */
function entryShown(apps: readonly InstalledApp[], id: string): Entry | undefined {
  const slash = id.indexOf("/");
  if (slash < 0) return undefined;
  const app = appNamed(apps, id.slice(0, slash));
  const page = id.slice(slash + 1);
  const ep = (app?.entrypoints ?? []).find((one) => one.category !== "launcher" && one.page === page);
  return app && ep ? entryOf(app, ep) : undefined;
}

/** What a page's widget `id` (`notes/glance`) names, as it is now. */
function widgetShown(apps: readonly InstalledApp[], id: string): WidgetEntry | undefined {
  const slash = id.indexOf("/");
  if (slash < 0) return undefined;
  const app = appNamed(apps, id.slice(0, slash));
  const tool = id.slice(slash + 1);
  const w = (app?.widgets ?? []).find((one) => one.tool.slice(app!.name.length + 1) === tool);
  return app && w ? widgetEntry(app, w) : undefined;
}

/** A widget on a page: its id as the app writes it, who it runs for, and the app pressing it opens. */
function widgetEntry(a: InstalledApp, w: AppWidget): WidgetEntry {
  const first = (a.entrypoints ?? []).find((ep) => ep.category !== "launcher");
  return {
    name: w.name ?? a.title,
    tool: w.tool,
    sizes: w.sizes,
    // Its id names the app and the tool as the app wrote it (`notes/glance`), as pages keep it; `tool` is the MCP name.
    widget: `${a.name}/${w.tool.slice(a.name.length + 1)}`,
    // The app it's its own widget of, which keeps its name when it moves to another owner.
    app: a.app,
    // A group's own app runs for the group, on anyone's page, so its widget asks for the group's, not theirs.
    ...(a.for.startsWith("groups/") && a.app.startsWith(`${a.for}/apps/`) ? { subject: a.for } : {}),
    opens: first ? entryOf(a, first) : null,
  };
}

function openableMap(apps: readonly InstalledApp[]): Map<string, Entry> {
  const map = new Map<string, Entry>();
  for (const a of apps) {
    for (const ep of a.entrypoints ?? []) {
      if (ep.category !== "launcher") map.set(`${a.name}/${ep.page}`, entryOf(a, ep));
    }
  }
  return map;
}

function namedEntry(apps: readonly InstalledApp[], id: string): { app: InstalledApp; ep: AppEntrypoint } | null {
  const app = apps.find((a) => a.name === id || a.app === id) ?? appNamed(apps, id.split("/")[0]!);
  const eps = (app?.entrypoints ?? []).filter((ep) => ep.category !== "launcher");
  const exact = eps.find((ep) => `${app!.name}/${ep.page}` === id);
  if (app && exact) return { app, ep: exact };
  return app && eps.length > 0 ? { app, ep: eps[0]! } : null;
}

function unopenable(apps: readonly InstalledApp[], id: string, subject: Subject): string {
  const found = appNamed(apps, id.split("/")[0]!);
  if (found && (found.entrypoints ?? []).length === 0) {
    return `${found.title} is a background app, with no screen of its own, so it can't go on a page: it's only in the App Library, under Background Apps.`;
  }
  if (found) return `${id} isn't a screen of ${found.title}, so it can't go on a page: \`pages\` gives each as it is.`;
  return `${id} isn't in ${subject}'s App Library, so it can't go on a page. Add it from the App Store first (\`library_add\`).`;
}

async function userGroups(env: Env<"APPS">): Promise<Subject[]> {
  try {
    const res = await env.APPS.call<{ groups?: readonly { group: string }[] }>("permissions", "groups", {});
    return (res?.groups ?? []).map((g) => g.group as Subject);
  } catch {
    return [];
  }
}

/** `installed` is `subject`'s own `APPS.list()`, which its scope of the library is too. */
async function buildLibrary(env: Env<"APPS">, ctx: CallContext, subject: Subject, installed: Promise<readonly InstalledApp[]>) {
  const [admins, groups] = await Promise.all([ctx.owns("network"), isPerson(subject) ? userGroups(env) : []]);
  const scopes: Subject[] = subject === "network" ? ["network"] : isPerson(subject) ? [subject, ...groups, "network"] : [subject, "network"];
  const lists = await Promise.all(scopes.map((scope) => (scope === subject ? installed : env.APPS.list({ subject: scope }))));

  const seen = new Set<string>();
  const entries: ListedEntry[] = [];
  for (const [at, scope] of scopes.entries()) {
    for (const a of lists[at]!) {
      if (!a.library) continue;
      const eps = a.entrypoints ?? [];
      const shown: (Omit<Entry, "entrypoint"> & { entrypoint: string | null })[] =
        eps.length === 0
          ? a.store || a.settings?.some((s) => s.in !== "device" && (!s.owner || admins))
            ? [{ entrypoint: null, app: a.app, name: a.title, icon: a.icon, category: a.category }]
            : []
          : eps.filter((ep) => ep.category !== "launcher").map((ep) => entryOf(a, ep));
      for (const e of shown) {
        const key = `${a.app}\0${e.entrypoint ?? ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push({ ...e, title: a.title, settings: { for: scope, name: a.name }, added: a.store || !a.app.startsWith(`${scope}/apps/`), store: a.store });
      }
    }
  }

  return CATEGORIES.filter((c) => c !== "Admin" || admins)
    .map((category) => ({
      category,
      entrypoints: entries
        .filter((e) => e.category === category)
        .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())),
    }))
    .filter((group) => group.entrypoints.length > 0);
}

const paged = (items: readonly StoredItem[], hidden: boolean): StoredPage => {
  const clean = items
    .filter((i) => typeof i.entrypoint === "string" || typeof i.widget === "string")
    .map((i) => ({
      ...(typeof i.entrypoint === "string" ? { entrypoint: i.entrypoint } : {}),
      ...(typeof i.widget === "string" ? { widget: i.widget } : {}),
      ...(i.size ? { size: i.size } : {}),
    }));
  return hidden ? { items: clean, hidden: true } : { items: clean };
};

export const library = query({
  description:
    "Your App Library: every app deployed for you or added from the App Store (`library_add`), yours, your groups' and everyone's, by category, as `pages` gives it: the Home Screen's App Library, at /home-screen/library.",
  args: { type: "object" },
  returns: { type: "object", required: ["library"], properties: { library: { type: "array", items: { type: "object" } } } },
  async handler(_args, env: Env<"APPS">, ctx) {
    return { library: await buildLibrary(env, ctx, requireSubject(ctx), env.APPS.list()) };
  },
});

export const pages = query({
  description:
    "Gives your Home Screen: its pages, in order, each what's on it and whether it's hidden (`pages`), its App Library, every app deployed for you or added from the App Store by category, yours, your groups' and everyone's (`library`), the widgets that could be put on a page (`widgets`), the apps that open on its pages (`apps`), whether you may arrange it, and the order you put your groups' Home Screens in (`order`). Asked for a group or for the network, it's theirs, with no order.",
  args: { type: "object" },
  returns: {
    type: "object",
    required: ["who", "arranges", "pages", "library", "widgets", "apps"],
    properties: {
      who: { type: "string", description: "Whose Home Screen" },
      arranges: { type: "boolean", description: "Whether you may arrange it" },
      pages: {
        type: "array",
        description: "Its pages, in order",
        items: {
          type: "object",
          required: ["items", "hidden"],
          properties: {
            items: {
              type: "array",
              description: "What's on it, in order: each an app or a widget",
              items: { anyOf: [entrypointSchema, { ...widgetSchema, required: ["widget", "name", "tool", "sizes", "opens", "size"] }] },
            },
            hidden: { type: "boolean", description: "Whether it's hidden, kept but not shown" },
          },
        },
      },
      library: {
        type: "array",
        description: "Its App Library: each category with an app, in order, and its apps by name",
        items: {
          type: "object",
          required: ["category", "entrypoints"],
          properties: {
            category: { type: "string", description: "One of an app's categories (the skill building-apps)" },
            entrypoints: { type: "array", items: listedSchema },
          },
        },
      },
      widgets: { type: "array", items: widgetSchema, description: "The widgets that could be put on a page" },
      apps: {
        type: "array",
        description: "The apps that open on its pages: theirs and the network's, each by its artifact, its name and whether it's in its App Library",
        items: { type: "object", required: ["app", "name", "library"], properties: { app: { type: "string" }, name: { type: "string" }, library: { type: "boolean" } } },
      },
      order: orderSchema,
    },
  },
  async handler(_args, env: Env<"DB" | "APPS">, ctx) {
    const subject = requireSubject(ctx);
    const listed = env.APPS.list();
    const [installed, lib, arranges] = await Promise.all([listed, buildLibrary(env, ctx, subject, listed), ctx.owns(subject)]);
    const stored = readJson<StoredPage[]>(env, "pages", []);
    const order = readJson<string[]>(env, "order", []);
    const openable = openableMap(installed);
    const entryOfId = (id: string) => openable.get(id) ?? entryShown(installed, id);
    const inLibrary = new Set(lib.flatMap((g) => g.entrypoints.map((e) => e.app)));
    const onPages = new Set<string>();
    for (const p of stored) {
      for (const i of p.items) {
        const found = i.entrypoint ? entryOfId(i.entrypoint) : undefined;
        if (found) onPages.add(found.app);
      }
    }

    const widgets: WidgetEntry[] = [];
    for (const a of installed) {
      if (a.for !== subject && !inLibrary.has(a.app) && !onPages.has(a.app)) continue;
      for (const w of a.widgets ?? []) widgets.push(widgetEntry(a, w));
    }

    const resolvedPages = stored
      .map((p) => {
        const items = p.items.flatMap<Entry | (WidgetEntry & { readonly size: "2x2" | "4x2" | "4x4" })>((i) => {
          if (i.entrypoint) {
            const found = entryOfId(i.entrypoint);
            return found ? [found] : [];
          }
          if (i.widget) {
            // An app that moved to another owner keeps its widget here, under the id it has now.
            const w = widgets.find((one) => one.widget === i.widget) ?? widgetShown(installed, i.widget);
            if (!w) return [];
            const size = i.size && w.sizes.includes(i.size) ? i.size : w.sizes[0]!;
            return [{ ...w, size }];
          }
          return [];
        });
        return { items, hidden: p.hidden === true };
      })
      .filter((p) => p.items.length > 0);

    return {
      who: subject,
      arranges,
      pages: resolvedPages,
      library: lib,
      widgets,
      apps: installed.map((a) => ({ app: a.app, name: a.name, library: a.library })),
      ...(isPerson(subject) ? { order } : {}),
    };
  },
});

export const reorder = mutation({
  description:
    "Puts your groups' Home Screens in an order, by the groups (`permissions_groups`), as you move between them: yours is always first and everyone's last. A group left out, or one you join later, comes after those given.",
  args: { type: "object", required: ["order"], properties: { order: orderSchema } },
  returns: { type: "object", required: ["order"], properties: { order: orderSchema } },
  changes: ["pages"],
  handler(args, env: Env<"DB">, ctx) {
    const subject = requireSubject(ctx);
    if (!isPerson(subject)) throw new RefusedError(`Only a person puts their groups in an order, not ${subject}.`);
    const unique = [...new Set(args.order)];
    writeJson(env, "order", unique);
    return { order: unique };
  },
});

export const tips = query({
  description:
    "The tips a client shows each person once, on whichever device they're on, that you've seen: `welcome`, the Welcome the Home Screen opens on first, before your pages; `get-app`, Get the App after it, in a browser only, for the computer and phone it's open on; `connect-ai`, Connect your AI after that, unless an AI already uses the network as you; `shortcut`, onboarding's Open from anywhere after that, on a computer's app, where its launcher's shortcut is chosen; `vault` and `vault-unlock`, onboarding's last, Set Up Your Vault where they've no key yet and Unlock Your Vault on the first device that can't open it; and `pull-home`, the rail's \"Pull to go home\", shown the first time an app opens on a phone, a tablet or the mobile web.",
  args: { type: "object" },
  returns: seenSchema,
  handler(_args, env: Env<"DB">) {
    return { seen: readJson<string[]>(env, "tips", []) };
  },
});

export const tip = mutation({
  description: "Says whether you've seen a tip (`tips`): `true` once you have, and `false` to see it again.",
  args: {
    type: "object",
    required: ["name", "seen"],
    properties: {
      name: { type: "string", enum: TIPS },
      seen: { type: "boolean" },
    },
  },
  returns: seenSchema,
  changes: ["tips"],
  handler(args, env: Env<"DB">) {
    const current = readJson<string[]>(env, "tips", []);
    const next = args.seen ? [...new Set([args.name, ...current])] : current.filter((t) => t !== args.name);
    writeJson(env, "tips", next);
    return { seen: next };
  },
});

export const arrange = mutation({
  description:
    "Arranges your Home Screen's pages: each page's apps and widgets, in order, and whether it's hidden (`pages`), or the apps and widgets alone (`items`), which fill each page before the next. One not given is taken off, and stays in the App Library; a page with nothing on it goes. An app that isn't one whoever it's for can open, such as a background app, with no screen of its own, isn't put there, and `skipped` says why. Asked for a group or for the network, it arranges theirs, for everyone who sees it, which their owners do.",
  args: {
    type: "object",
    properties: {
      pages: {
        type: "array",
        description: "Each page, in order",
        items: {
          type: "object",
          required: ["items"],
          properties: {
            items: { type: "array", items: arrangedSchema, description: "Each an app or a widget, as `pages` gives them" },
            hidden: { type: "boolean", description: "Whether it's hidden, kept but not shown" },
          },
        },
      },
      items: { type: "array", items: arrangedSchema, description: "Each an app or a widget, as `pages` gives them" },
    },
  },
  returns: {
    type: "object",
    required: ["pages", "skipped"],
    properties: {
      pages: { type: "array", items: { type: "object" }, description: "The pages now, each its `items` and, if it's hidden, `hidden`" },
      skipped: {
        type: "array",
        description: "The apps given that weren't put on a page, and why",
        items: { type: "object", required: ["entrypoint", "why"], properties: { entrypoint: { type: "string" }, why: { type: "string" } } },
      },
    },
  },
  changes: ["pages"],
  async handler(args, env: Env<"DB" | "APPS">, ctx) {
    const subject = await requireOwner(ctx);
    const installed = await env.APPS.list();
    const openable = openableMap(installed);

    let draft: StoredPage[];
    if (Array.isArray(args.pages)) {
      draft = args.pages.map((p) => paged(p.items, p.hidden === true));
    } else if (Array.isArray(args.items)) {
      draft = [paged(args.items, false)];
    } else {
      throw new RefusedError("Arranging takes the pages, each with its items (pages), or the items alone (items).");
    }

    const skipped: { entrypoint: string; why: string }[] = [];
    const settled = draft.map((p) => ({
      ...p,
      items: p.items.flatMap((i) => {
        if (i.widget) {
          // An app that moved to another owner is kept under the id it has now.
          const shown = widgetShown(installed, i.widget);
          return shown ? [{ ...i, widget: shown.widget }] : [i];
        }
        if (!i.entrypoint) return [i];
        const shown = openable.get(i.entrypoint) ?? entryShown(installed, i.entrypoint);
        if (!shown) {
          skipped.push({ entrypoint: i.entrypoint, why: unopenable(installed, i.entrypoint, subject) });
          return [];
        }
        return [{ ...i, entrypoint: shown.entrypoint }];
      }),
    }));
    const kept = settled.filter((p) => p.items.length > 0);

    writeJson(env, "pages", kept);
    return { pages: kept, skipped };
  },
});

export const add = mutation({
  description:
    "Puts an app on your Home Screen, last on its last page: one that runs for you, as one in your App Library does (`library_add` adds one from the App Store). A background app, with no screen of its own, can't go on a page. Asked for a group or for the network, on theirs.",
  args: addingSchema,
  returns: {
    type: "object",
    required: ["entrypoint", "for"],
    properties: {
      entrypoint: { type: "string", description: "The app, on a page now" },
      for: { type: "string", description: "Whose its app is" },
    },
  },
  changes: ["pages"],
  async handler(args, env: Env<"DB" | "APPS">, ctx) {
    const subject = await requireOwner(ctx);
    const installed = await env.APPS.list();
    const openable = openableMap(installed);
    const found = namedEntry(installed, args.entrypoint);
    if (!found) throw new RefusedError(unopenable(installed, args.entrypoint, subject));

    const id = `${found.app.name}/${found.ep.page}`;
    const stored = readJson<StoredPage[]>(env, "pages", []);
    // An app that moved to another owner is on a page under the id it had then.
    const already = stored.some((p) => p.items.some((i) => (i.entrypoint ? (openable.get(i.entrypoint) ?? entryShown(installed, i.entrypoint))?.entrypoint === id : false)));
    if (!already) {
      const shownIdx = stored.map((p, idx) => (p.hidden ? -1 : idx)).filter((idx) => idx >= 0).at(-1);
      const next =
        shownIdx !== undefined
          ? stored.map((p, idx) => (idx === shownIdx ? { ...p, items: [...p.items, { entrypoint: id }] } : p))
          : [...stored, { items: [{ entrypoint: id }] }];
      writeJson(env, "pages", next);
    }
    return { entrypoint: id, for: found.app.for };
  },
});

export const remove = mutation({
  description: "Takes an app off your Home Screen's pages. It stays in the App Library, and deleting it (`soft-delete delete`) stops it running.",
  args: addingSchema,
  returns: {
    type: "object",
    required: ["entrypoint"],
    properties: { entrypoint: { type: "string", description: "The app, off the pages" } },
  },
  changes: ["pages"],
  async handler(args, env: Env<"DB" | "APPS">, ctx) {
    const subject = await requireOwner(ctx);
    const installed = await env.APPS.list();
    const openable = openableMap(installed);
    const found = namedEntry(installed, args.entrypoint);
    if (!found) throw new RefusedError(`${args.entrypoint} isn't on ${subject}'s pages.`);

    const id = `${found.app.name}/${found.ep.page}`;
    const stored = readJson<StoredPage[]>(env, "pages", []);
    // An app that moved to another owner is on a page under the id it had then.
    const next = stored
      .map((p) => ({
        ...p,
        items: p.items.filter((i) => !i.entrypoint || (openable.get(i.entrypoint) ?? entryShown(installed, i.entrypoint))?.entrypoint !== id),
      }))
      .filter((p) => p.items.length > 0);
    writeJson(env, "pages", next);
    return { entrypoint: id };
  },
});
