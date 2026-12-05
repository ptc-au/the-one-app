// Home Screen: each owner's pages of apps and widgets (kept in `env.DB`), their App Library across narrower-to-broader
// scopes, group Home Screen ordering, and once-only onboarding tips.
import {
  defineApp,
  mutation,
  query,
  RefusedError,
  type AppCategory,
  type AppEntrypoint,
  type CallContext,
  type Env,
  type InstalledApp,
  type Subject,
} from "one";

const CATEGORIES: readonly AppCategory[] = [
  "Connectors",
  "Privacy & Security",
  "Data",
  "AI",
  "Agent tools",
  "Devices",
  "Developer tools",
  "Utilities",
  "Admin",
];
const CATEGORY_SET = new Set<string>(CATEGORIES);
const TIPS = ["connect-ai", "get-app", "pull-home", "shortcut", "vault", "vault-unlock", "welcome"] as const;

export const app = defineApp({
  name: "home-screen",
  title: "Home Screen",
  subtitle: "Your pages of apps",
  about:
    "Your Home Screen, everyone's and your groups': pages of apps and widgets, arranged your way, and an App Library of every app you can reach, by category.",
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
}

interface WidgetEntry {
  readonly widget: string;
  readonly name: string;
  readonly tool: string;
  readonly sizes: readonly ("2x2" | "4x2" | "4x4")[];
  readonly opens: Entry | null;
}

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
    ...(a.for.startsWith("groups/") ? { subject: a.for } : {}),
    ...(ep.badge ? { badge: `${a.name}_${ep.badge}` } : {}),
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
  for (const a of apps) {
    const eps = (a.entrypoints ?? []).filter((ep) => ep.category !== "launcher");
    const exact = eps.find((ep) => `${a.name}/${ep.page}` === id);
    if (exact) return { app: a, ep: exact };
    if ((id === a.name || id === a.app) && eps.length > 0) return { app: a, ep: eps[0]! };
  }
  return null;
}

function unopenable(apps: readonly InstalledApp[], id: string, subject: Subject): string {
  const head = id.split("/")[0];
  const found = apps.find((a) => head === a.name || head === a.app);
  if (found && (found.entrypoints ?? []).length === 0) {
    return `${found.title} is a background app, with no screen of its own, so it can't go on a page: it's only in the App Library, under Background Apps.`;
  }
  return `${id} isn't deployed for ${subject}, nor in use for the network, so it can't go on a page. Deploy it first.`;
}

async function userGroups(env: Env<"APPS">): Promise<Subject[]> {
  try {
    const res = await env.APPS.call<{ groups?: readonly { group: string }[] }>("permissions", "groups", {});
    return (res?.groups ?? []).map((g) => g.group as Subject);
  } catch {
    return [];
  }
}

async function buildLibrary(env: Env<"APPS">, ctx: CallContext, subject: Subject) {
  const admins = await ctx.owns("network");
  const scopes: Subject[] =
    subject === "network"
      ? ["network"]
      : isPerson(subject)
        ? [subject, ...(await userGroups(env)), "network"]
        : [subject, "network"];

  const seen = new Set<string>();
  const entries: ListedEntry[] = [];
  for (const scope of scopes) {
    const scopedApps = await env.APPS.list({ subject: scope });
    for (const a of scopedApps) {
      if (a.for !== scope) continue;
      const eps = a.entrypoints ?? [];
      const shown: (Omit<Entry, "entrypoint"> & { entrypoint: string | null })[] =
        eps.length === 0
          ? a.settings?.some((s) => s.in !== "device" && (!s.owner || admins))
            ? [{ entrypoint: null, app: a.app, name: a.title, icon: a.icon, category: a.category }]
            : []
          : eps.filter((ep) => ep.category !== "launcher").map((ep) => entryOf(a, ep));
      for (const e of shown) {
        const key = `${a.app}\0${e.entrypoint ?? ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push({ ...e, title: a.title, settings: { for: scope, name: a.name } });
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
    "Your App Library: every app that runs for you, yours, your groups' and everyone's, by category, as `pages` gives it: the Home Screen's App Library, at /home-screen/library.",
  args: { type: "object" },
  async handler(_args, env: Env<"APPS">, ctx) {
    return { library: await buildLibrary(env, ctx, requireSubject(ctx)) };
  },
});

export const pages = query({
  description:
    "Gives your Home Screen: its pages, in order, each what's on it and whether it's hidden (`pages`), its App Library (`library`), the widgets that could be put on a page (`widgets`), the apps that open on its pages (`apps`), whether you may arrange it, and the order you put your groups' Home Screens in (`order`).",
  args: { type: "object" },
  async handler(_args, env: Env<"DB" | "APPS">, ctx) {
    const subject = requireSubject(ctx);
    const [installed, lib, arranges] = await Promise.all([env.APPS.list(), buildLibrary(env, ctx, subject), ctx.owns(subject)]);
    const stored = readJson<StoredPage[]>(env, "pages", []);
    const order = readJson<string[]>(env, "order", []);
    const openable = openableMap(installed);
    const inLibrary = new Set(lib.flatMap((g) => g.entrypoints.map((e) => e.app)));
    const onPages = new Set(stored.flatMap((p) => p.items.flatMap((i) => (i.entrypoint ? [openable.get(i.entrypoint)?.app] : []))));

    const widgets: WidgetEntry[] = [];
    for (const a of installed) {
      if (a.for !== subject && !inLibrary.has(a.app) && !onPages.has(a.app)) continue;
      const firstEp = (a.entrypoints ?? []).find((ep) => ep.category !== "launcher");
      const opens = firstEp ? entryOf(a, firstEp) : null;
      for (const w of a.widgets ?? []) {
        widgets.push({ ...w, widget: `${a.name}/${w.tool}`, opens });
      }
    }

    const resolvedPages = stored
      .map((p) => {
        const items = p.items.flatMap<Entry | (WidgetEntry & { readonly size: "2x2" | "4x2" | "4x4" })>((i) => {
          if (i.entrypoint) {
            const found = openable.get(i.entrypoint);
            return found ? [found] : [];
          }
          if (i.widget) {
            const w = widgets.find((one) => one.widget === i.widget);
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
      apps: installed.map((a) => ({ app: a.app, name: a.name })),
      ...(isPerson(subject) ? { order } : {}),
    };
  },
});

export const reorder = mutation({
  description:
    "Puts your groups' Home Screens in an order, by the groups (`permissions_groups`), as you move between them: yours is always first and everyone's last.",
  args: {
    type: "object",
    required: ["order"],
    properties: {
      order: {
        type: "array",
        items: { type: "string" },
        description: "Your groups, as `permissions_groups` names them (groups/family), in the order their Home Screens come in",
      },
    },
  },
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
  description: "The tips a client shows each person once, on whichever device they're on, that you've seen.",
  args: { type: "object" },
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
    "Arranges your Home Screen's pages: each page's apps and widgets, in order, and whether it's hidden (`pages`), or the apps and widgets alone (`items`).",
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
            items: { type: "array", items: arrangedSchema },
            hidden: { type: "boolean" },
          },
        },
      },
      items: { type: "array", items: arrangedSchema },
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
    for (const p of draft) {
      for (const i of p.items) {
        if (i.entrypoint && !openable.has(i.entrypoint)) skipped.push({ entrypoint: i.entrypoint, why: unopenable(installed, i.entrypoint, subject) });
      }
    }
    const gone = new Set(skipped.map((s) => s.entrypoint));
    const kept = draft
      .map((p) => ({ ...p, items: p.items.filter((i) => !i.entrypoint || !gone.has(i.entrypoint)) }))
      .filter((p) => p.items.length > 0);

    writeJson(env, "pages", kept);
    return { pages: kept, skipped };
  },
});

export const add = mutation({
  description: "Puts an app on your Home Screen, last on its last page: one that runs for you, which is in your App Library.",
  args: addingSchema,
  changes: ["pages"],
  async handler(args, env: Env<"DB" | "APPS">, ctx) {
    const subject = await requireOwner(ctx);
    const installed = await env.APPS.list();
    const found = namedEntry(installed, args.entrypoint);
    if (!found) throw new RefusedError(unopenable(installed, args.entrypoint, subject));

    const id = `${found.app.name}/${found.ep.page}`;
    const stored = readJson<StoredPage[]>(env, "pages", []);
    const already = stored.some((p) => p.items.some((i) => i.entrypoint === id));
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
  description: "Takes an app off your Home Screen's pages. It stays in the App Library.",
  args: addingSchema,
  changes: ["pages"],
  async handler(args, env: Env<"DB" | "APPS">, ctx) {
    const subject = await requireOwner(ctx);
    const found = namedEntry(await env.APPS.list(), args.entrypoint);
    if (!found) throw new RefusedError(`${args.entrypoint} isn't on ${subject}'s pages.`);

    const id = `${found.app.name}/${found.ep.page}`;
    const stored = readJson<StoredPage[]>(env, "pages", []);
    const next = stored
      .map((p) => ({ ...p, items: p.items.filter((i) => i.entrypoint !== id) }))
      .filter((p) => p.items.length > 0);
    writeJson(env, "pages", next);
    return { entrypoint: id };
  },
});
