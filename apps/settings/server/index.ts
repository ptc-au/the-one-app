// Settings: every app's settings in one place. Collects `settings` declarations from installed trusted apps,
// aggregates their badge counts, lists installed apps, and proxies device wake-ups.
import { defineApp, mutation, query, RefusedError, type CallContext, type Env, type InstalledApp, type SettingsDeclaration } from "one";

const wakeUpsSchema = {
  type: "object",
  required: ["off", "subscriptions"],
  properties: {
    off: { type: "boolean", description: "Whether they're all switched off" },
    subscriptions: {
      type: "array",
      items: {
        type: "object",
        required: ["name", "to"],
        properties: {
          name: { type: "string", description: "The event, <app>.<event>" },
          arguments: { type: "object", description: "What it's filtered by" },
          for: { type: ["string", "null"], description: "The group or the network it's followed for, or its person" },
          to: { type: "string", description: "What's woken, without its address: a command's program or a URL's host" },
        },
      },
    },
  },
} as const;

interface SectionItem {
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
  readonly kinds: readonly string[] | null;
  readonly service: boolean;
  readonly needs: string | null;
  readonly count: number | null;
}

type DeclaredSection = Omit<SectionItem, "count"> & { readonly badge?: string };

const GROUPS = new Set(["you", "network", "general", "system"]);
const PLACES = new Set(["device", "app"]);

function validSection(s: SettingsDeclaration): boolean {
  if (!s.component) return false;
  if (s.in === "settings") return typeof s.name === "string" && typeof s.group === "string" && GROUPS.has(s.group);
  return PLACES.has(s.in);
}

async function declared(env: Env<"APPS">, ctx: CallContext): Promise<DeclaredSection[]> {
  const running = await env.APPS.list();
  const needsOwner = running.some((a) => a.trusted && a.settings?.some((s) => s.owner === true));
  const ownsNetwork = needsOwner ? await ctx.owns("network") : false;
  const out: DeclaredSection[] = [];
  for (const a of [...running].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))) {
    if (!a.trusted || !a.settings) continue;
    for (const s of a.settings) {
      if (s.owner && !ownsNetwork) continue;
      if (!validSection(s)) continue;
      out.push({
        id: `${a.name}/${s.component}`,
        app: a.name,
        title: a.title || a.name,
        icon: s.icon ? `ui://${a.name}/${a.code}/${s.icon}` : null,
        app_icon: a.icon,
        component: s.component,
        in: s.in,
        name: s.name ?? null,
        group: s.group ?? null,
        order: s.order ?? 0,
        kinds: s.kinds ?? null,
        service: s.service === true,
        needs: s.needs ?? null,
        badge: s.badge,
      });
    }
  }
  return out.sort((a, b) => (a.app < b.app ? -1 : a.app > b.app ? 1 : a.order - b.order || (a.component < b.component ? -1 : a.component > b.component ? 1 : 0)));
}

// How long each app's badge has to answer, in ms: one that's slow or stuck counts
// nothing, and the rest still show.
const DEADLINE = 8_000;

/** `promise`, or a failure once `ms` have gone by. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms)));
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function badgeCounts(env: Env<"APPS">, list: readonly DeclaredSection[]): Promise<Map<string, number>> {
  const keys = [...new Set(list.flatMap((s) => (s.badge ? [`${s.app}\0${s.badge}`] : [])))];
  const results = await Promise.allSettled(
    keys.map(async (k) => {
      const [appName, tool] = k.split("\0");
      const res = await within(env.APPS.call<{ count?: unknown }>(appName!, tool!, {}), DEADLINE);
      return [k, typeof res?.count === "number" ? res.count : null] as const;
    }),
  );
  const map = new Map<string, number>();
  for (const r of results) {
    if (r.status === "fulfilled" && r.value[1] !== null) map.set(r.value[0], r.value[1]);
  }
  return map;
}

const stripBadge = (s: DeclaredSection, count: number | null): SectionItem => {
  const { badge: _, ...rest } = s;
  return { ...rest, count };
};

async function callDeviceEvents(env: Env<"DEVICES">, deviceId: string, tool: string, args: { readonly off?: boolean }) {
  const mine = await env.DEVICES.list();
  if (!mine.some((d) => d.id === deviceId)) throw new RefusedError("That device isn't yours.");
  return env.DEVICES.call<{
    readonly off: boolean;
    readonly subscriptions: readonly { readonly name: string; readonly arguments?: Record<string, unknown>; readonly for?: string | null; readonly to: string }[];
  }>(deviceId, tool, args, { direct: true });
}

const listApps = (installed: readonly InstalledApp[]) =>
  installed
    .map((a) => ({
      name: a.name,
      app: a.app,
      for: a.for,
      title: a.title || a.name,
      icon: a.icon,
      category: a.category,
    }))
    .sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()));

export const sections = query({
  description:
    "What the apps you have add to Settings (`settings/0`): each with the app that adds it and its title and icon, and a section's red count where it says one. It's Settings' first screen, its sidebar.",
  args: { type: "object" },
  returns: {
    type: "object",
    required: ["sections"],
    properties: {
      sections: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "app", "title", "component", "in", "order"],
          properties: {
            id: { type: "string", description: "<app>/<component>" },
            app: { type: "string", description: "The name the app goes by" },
            title: { type: "string", description: "What a person calls the app" },
            icon: { type: ["string", "null"], description: "Where a client reads it: ui://<app>/<code>/<path>" },
            app_icon: { type: ["string", "null"], description: "The app's own icon, as Home Screen gives it" },
            component: { type: "string" },
            in: { type: "string" },
            name: { type: ["string", "null"] },
            group: { type: ["string", "null"] },
            order: { type: "integer" },
            kinds: { anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }], description: "The kinds of device a device's group is for" },
            service: { type: "boolean", description: "Whether a device's group is only where the app's service runs" },
            needs: { type: ["string", "null"], description: "What a client must say of itself (a `one/client` field that isn't null) for a section to be listed there" },
            count: { type: ["integer", "null"], description: "Its red count, where it has a badge" },
          },
        },
      },
    },
  },
  async handler(_args, env: Env<"APPS">, ctx) {
    const list = await declared(env, ctx);
    const counts = await badgeCounts(env, list);
    return { sections: list.map((s) => stripBadge(s, s.badge ? (counts.get(`${s.app}\0${s.badge}`) ?? null) : null)) };
  },
});

export const section = query({
  description:
    "One section of Settings' sidebar, as `sections` lists it, by the app that adds it and its component: Settings' screen of it, /settings/settings/accounts. Without `section`, the app's first. Its other inputs are the section's own, which its component reads for its screens: a device or a group open in it, a form (`/settings/sign-in/devices?device=mac`).",
  args: {
    type: "object",
    required: ["app"],
    properties: {
      app: { type: "string", description: "The app that adds it, like vault" },
      section: { type: "string", description: "Its component, like accounts" },
    },
  },
  returns: { type: "object", required: ["section"], properties: { section: { type: "object" } } },
  async handler(args, env: Env<"APPS">, ctx) {
    const theirs = (await declared(env, ctx)).filter((s) => s.in === "settings" && s.app === args.app);
    const found = args.section ? theirs.find((s) => s.component === args.section) : theirs[0];
    if (!found) throw new RefusedError(`${args.app} adds no section ${args.section ?? ""} to Settings.`);
    return { section: stripBadge(found, null) };
  },
});

export const badge = query({
  description: "The red count on Settings' icon: what waits in its sections, together",
  args: { type: "object" },
  returns: { type: "object", required: ["count"], properties: { count: { type: "integer" } } },
  async handler(_args, env: Env<"APPS">, ctx) {
    const counts = await badgeCounts(env, await declared(env, ctx));
    let total = 0;
    for (const c of counts.values()) total += c;
    return { count: total };
  },
});

export const apps = query({
  description:
    "The apps you have, as Settings lists them: each one's name, who it's deployed for, its title and icon, and whether you may remove it. `apps` says the rest: its state, whether it's trusted, where it's from.",
  args: { type: "object" },
  returns: {
    type: "object",
    required: ["apps"],
    properties: {
      apps: {
        type: "array",
        items: {
          type: "object",
          required: ["name", "app", "for", "title"],
          properties: {
            name: { type: "string", description: "The name it goes by" },
            app: { type: "string", description: "Its artifact" },
            for: { type: "string", description: "Who it's deployed for" },
            title: { type: "string" },
            icon: { type: ["string", "null"], description: "ui://icons/<sha256>/icon.<ext>" },
            category: { type: ["string", "null"] },
          },
        },
      },
    },
  },
  async handler(_args, env: Env<"APPS">) {
    return { apps: listApps(await env.APPS.list()) };
  },
});

export const appInfo = query({
  name: "app",
  description: "One app you have, as `apps` lists it: Settings' page of it, whose it is and Update, at /settings/apps/notes.",
  args: {
    type: "object",
    required: ["name"],
    properties: {
      name: { type: "string", description: "The name it goes by" },
      for: { type: "string", description: "Who it's deployed for, where more than one has it: users/sam, groups/family or network" },
    },
  },
  returns: { type: "object", required: ["app"], properties: { app: { type: "object" } } },
  async handler(args, env: Env<"APPS">) {
    const found = listApps(await env.APPS.list()).find((a) => a.name === args.name && (args.for === undefined || a.for === args.for));
    if (!found) throw new RefusedError(`You have no app ${args.name}.`);
    return { app: found };
  },
});

export const wake_ups = query({
  description:
    "The events a device of yours wakes an agent on it about (`one events subscribe --device` there), each with what's woken but not its address, and whether they're switched off. Only the device's person adds or changes one, on the device itself.",
  direct: { arg: "device", required: true, tool: "events_subscriptions" },
  args: { type: "object", required: ["device"], properties: { device: { type: "string", description: "The device's key" } } },
  returns: wakeUpsSchema,
  handler(args, env: Env<"DEVICES">) {
    return callDeviceEvents(env, args.device, "events_subscriptions", {});
  },
});

export const switch_wake_ups = mutation({
  description: "Switches all of a device's wake-ups off, or on again.",
  direct: { arg: "device", required: true, tool: "events_switch" },
  args: {
    type: "object",
    required: ["device", "off"],
    properties: { device: { type: "string", description: "The device's key" }, off: { type: "boolean" } },
  },
  returns: wakeUpsSchema,
  changes: ["wake_ups"],
  handler(args, env: Env<"DEVICES">) {
    return callDeviceEvents(env, args.device, "events_switch", { off: args.off });
  },
});

export const vault_badge = query({
  internal: true,
  description: "The red count on Vault in Settings: how many Vault requests are waiting.",
  args: { type: "object" },
  returns: { type: "object", required: ["count"], properties: { count: { type: "integer" } } },
  handler(_args, env: Env<"APPS">) {
    return env.APPS.call<{ count: number }>("vault", "badge", {});
  },
});

export const app = defineApp({
  name: "settings",
  title: "Settings",
  subtitle: "Every app's settings, in one place",
  about: "Your devices, people, accounts, notifications, look and updates, and every app you have, in one place. Each app brings its own settings here.",
  category: "Utilities",
  icon: "client/icon.svg",
  badge,
  settings: [
    { in: "settings", name: "Vault", component: "accounts", icon: "client/vault.svg", group: "network", order: 3, badge: "vault_badge" },
    { in: "settings", name: "Recently Deleted", component: "deleted", icon: "client/deleted.svg", group: "system", order: 2 },
    { in: "device", name: "Encryption", icon: "client/encryption.svg", component: "encryption", kinds: ["app"] },
    { in: "device", component: "wake-ups", kinds: ["app", "server"] },
  ],
});
