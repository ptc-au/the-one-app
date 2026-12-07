// App Store: lists every app in the caller's App Store in two sections (the network's and those added from outside),
// deduplicated to the broadest copy, with forks, disambiguated titles, and requirements.
import { CATEGORIES, defineApp, query, RefusedError, type DeployedApp, type Env, type Subject } from "one";

const requirementSchema = {
  type: "object",
  required: ["name", "title", "why"],
  properties: {
    name: { type: "string", description: "The app it requires, by name" },
    title: { type: "string", description: "Its name, as a person reads it" },
    why: { type: ["string", "null"], description: "Why it's required: to reach your mail" },
  },
} as const;

const listedSchema = {
  type: "object",
  required: [
    "name",
    "app",
    "store",
    "fork_of",
    "title",
    "forks",
    "icon",
    "subtitle",
    "about",
    "category",
    "entrypoints",
    "widgets",
    "tools",
    "trusted",
    "runs_for",
    "requires",
  ],
  properties: {
    name: { type: "string", description: "Its own name" },
    app: { type: "string", description: "Its artifact: network/apps/notes, which tells apart two apps with a name" },
    store: {
      type: "boolean",
      description: "Whether a network owner added it to the App Store from a git URL outside the network (`deploy`'s `store`): runs in a sandbox, only for whoever adds it to an App Library (`library_add`)",
    },
    fork_of: { type: ["string", "null"], description: "The artifact of the app its repo was forked from, which lists it in `forks`" },
    title: { type: "string", description: "Its name, with whose it is where another app listed has the same: ClickUp (James)" },
    forks: {
      type: "array",
      description: "The apps of repos forked from its repo, each with a page of its own, `fork_of` this one",
      items: {
        type: "object",
        required: ["app", "name"],
        properties: {
          app: { type: "string", description: "The fork's artifact" },
          name: { type: "string", description: "Whose it is and its name, as GitHub names a fork: james/clickup" },
        },
      },
    },
    icon: { type: ["string", "null"], description: "Where a client reads it, named for what's in it: ui://icons/<sha256>/icon.svg" },
    subtitle: { type: ["string", "null"] },
    about: { type: ["string", "null"] },
    category: { type: ["string", "null"] },
    entrypoints: { type: "array", items: { type: "object" }, description: "Each one's name, icon and App Library category" },
    widgets: { type: "array", items: { type: "object" }, description: "Each one's name and sizes" },
    tools: { type: "array", items: { type: "string" }, description: "Its tools' names" },
    trusted: { type: "boolean", description: "Whether it's trusted, or runs in a sandbox" },
    runs_for: { type: "array", items: { type: "string" }, description: "Who it runs for on this server: users, groups and the network" },
    requires: { type: "array", items: requirementSchema, description: "The apps it requires, each with why" },
  },
} as const;

const onlyAppArgs = {
  type: "object",
  required: ["app"],
  properties: { app: { type: "string", description: "Its artifact, as `marketplace` lists it: network/apps/notes" } },
} as const;

const basename = (p: string) => p.split("/").pop() ?? p;
const ownerOf = (artifact: string): Subject => (artifact.split("/apps/")[0] ?? "network") as Subject;
const reach = (s: string) => (s === "network" ? 2 : s.startsWith("groups/") ? 1 : 0);
const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

function breadth(d: DeployedApp): [number, number] {
  const owner = ownerOf(d.app);
  const maxReach = Math.max(reach(owner), ...d.runsFor.map(reach));
  return [maxReach, reach(owner)];
}

function whoseLabel(owner: string, owners: readonly string[]): string {
  if (owner === "network") return "Everyone";
  if (owner.startsWith("groups/")) return owner.slice("groups/".length);
  const user = owner.slice("users/".length);
  const parts = user.split(".");
  const first = parts[0]!;
  const clash = owners.some((o) => o.startsWith("users/") && o !== owner && o.slice("users/".length).split(".")[0] === first);
  return clash ? parts.map(cap).join(" ") : cap(first);
}

async function buildMarketplace(env: Env<"APPS">) {
  // The App Store has the apps that run for whoever asks, and every one added to it from outside the network.
  const [deployedApps, runs] = await Promise.all([env.APPS.deployed(), env.APPS.list()]);
  const theirs = new Set(runs.map((a) => a.app));
  const visible = deployedApps.filter((d) => d.icon && (d.store || theirs.has(d.app)));

  const grouped = new Map<string, DeployedApp[]>();
  for (const d of visible) {
    const key = `${basename(d.app)}\0${d.repo || d.app}`;
    const bucket = grouped.get(key);
    if (bucket) bucket.push(d);
    else grouped.set(key, [d]);
  }
  const deployed = [...grouped.values()].map((copies) =>
    copies.reduce((best, cur) => {
      const [b0, b1] = breadth(best);
      const [c0, c1] = breadth(cur);
      return c0 > b0 || (c0 === b0 && c1 > b1) ? cur : best;
    }),
  );

  const artifacts = new Set(deployed.map((d) => d.app));
  const forks = new Map<string, { readonly app: string; readonly name: string }[]>();
  for (const d of deployed) {
    if (!d.fork || !artifacts.has(d.fork)) continue;
    const entry = { app: d.app, name: `${basename(ownerOf(d.app))}/${basename(d.app)}` };
    const list = forks.get(d.fork);
    if (list) list.push(entry);
    else forks.set(d.fork, [entry]);
  }

  const titleOwners = new Map<string, Set<string>>();
  for (const d of deployed) {
    const set = titleOwners.get(d.title) ?? new Set<string>();
    set.add(ownerOf(d.app));
    titleOwners.set(d.title, set);
  }
  const titles = new Map(deployed.map((d) => [basename(d.app), d.title]));

  const apps = deployed
    .map((d) => {
      const owners = titleOwners.get(d.title);
      const title = owners && owners.size > 1 ? `${d.title} (${whoseLabel(ownerOf(d.app), [...owners])})` : d.title;
      return {
        name: basename(d.app),
        app: d.app,
        store: d.store,
        fork_of: d.fork && artifacts.has(d.fork) ? d.fork : null,
        title,
        forks: forks.get(d.app) ?? [],
        icon: d.icon,
        subtitle: d.subtitle ?? null,
        about: d.about ?? null,
        category: d.category ?? null,
        entrypoints: d.entrypoints,
        widgets: d.widgets,
        tools: d.tools,
        trusted: d.trusted,
        runs_for: d.runsFor,
        requires: Object.entries(d.requires)
          .filter(([k]) => k !== "core")
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([name, why]) => ({ name, title: titles.get(name) ?? name, why: why ?? null })),
      };
    })
    .sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()));

  return { categories: CATEGORIES, apps };
}

export const marketplace = query({
  description:
    "Lists every app in the App Store for the person, as its Marketplace shows them in two sections: the apps that run for them, the network's and those of repos in it that they may see, and those a network owner added from a git URL outside it (`store`), which run only for whoever adds them to an App Library (`library_add`). Each is by its artifact (`app`) once, as its broadest copy, the one that runs for the most, with who it runs for (`runs_for`). A fork of an app (`fork_of`) has a page of its own and is on its original's, not on a shelf. Each with what a person reads of it, its `category`, one of `categories`, and what it `requires`, each with why.",
  args: { type: "object" },
  returns: {
    type: "object",
    required: ["categories", "apps"],
    properties: {
      categories: { type: "array", items: { type: "string" }, description: "What an app may be for, in order" },
      apps: { type: "array", items: listedSchema },
    },
  },
  handler(_args, env: Env<"APPS">) {
    return buildMarketplace(env);
  },
});

async function findApp(env: Env<"APPS">, artifact: string) {
  const found = (await buildMarketplace(env)).apps.find((a) => a.app === artifact);
  if (!found) throw new RefusedError(`${artifact} isn't in the Marketplace. \`marketplace\` lists what is.`);
  return { app: found };
}

export const appPage = query({
  name: "app",
  description:
    "An app's page in the Marketplace, by its artifact, as `marketplace` lists it: what it is, who it runs for and what it requires. It's the App Store's screen of it, at /app-store/network%2Fapps%2Fnotes.",
  args: onlyAppArgs,
  returns: { type: "object", required: ["app"], properties: { app: listedSchema } },
  handler: (args, env: Env<"APPS">) => findApp(env, args.app),
});

export const details = query({
  description:
    "Everything else an app is made of, as `app` gives it, which its tools and whether it's trusted say: the App Store's See All, at /app-store/network%2Fapps%2Fnotes/details.",
  args: onlyAppArgs,
  returns: { type: "object", required: ["app"], properties: { app: listedSchema } },
  handler: (args, env: Env<"APPS">) => findApp(env, args.app),
});

export const app = defineApp({
  name: "app-store",
  title: "App Store",
  subtitle: "Find apps and add them to your App Library",
  about: "Every app in your network, and any you add from GitHub, by what it's for: add one to your App Library, a group's or everyone's, then to a Home Screen.",
  category: "Utilities",
  icon: "client/icon.svg",
});
