// Deciding and running `deploy` and `apps_update` on the edge: whose app it is, whether it runs trusted, and whether the
// person may (checked against `env.PERMISSIONS`), then `Deploy.ship` builds and lists it in the sandbox, or `Deploy.shipBuilt`
// lists what the person built where they deploy from (`built`), except for an app that isn't trusted, which is built again there.
// Replaces `core/runtime/src/serve/deploy.rs`.
import { unzipSync } from "fflate";
import mime from "mime";
import { durable } from "../durable.ts";
import { list, read } from "../bucket.ts";
import { readBlob } from "../network.ts";
import { idOf, kept, listing } from "./code.ts";
import type { Built } from "./deploy.ts";
import type { Deploy as ShipCall, From, Source } from "./ship.ts";
import { entrypointsOf, firstOwner, hooksRun, ownsNamespace, reaches, type Whose } from "../platform.ts";

type Json = any;

const refused = (why: string) => new Error(JSON.stringify({ name: "RefusedError", message: why }));

/** The repo of this network's Git Repos a source names, `<owner>/made/git-repos/<name>`, as `<transport>::<address>`. */
const NETWORK_REPO = /^[a-z][a-z0-9+.-]*::((?:users\/[^/]+|groups\/[^/]+|network)\/made\/git-repos\/[^/]+)$/;

type DeployDo = {
  apps(): Promise<{ apps: Built[]; workers: string[] }>;
  ship(call: ShipCall): Promise<{ value: unknown } | { refused: string }>;
  shipBuilt(call: ShipCall, source: Source, build: Uint8Array): Promise<{ value: unknown } | { refused: string }>;
};

/** An app the person built where they deploy from: its source as a zip, and its build, as `job.ts` makes them, base64. */
type Zips = { source: string; build: string };

const deployDo = <R>(env: Env, fn: (d: DeployDo) => Promise<R>) =>
  durable(env.DEPLOY, "network", (d) => fn(d as unknown as DeployDo), { repeat: false });

/** Whose app `name` is, of those `actor` finds here (`Server::found` in `serve/deploy.rs`). */
async function foundOwner(env: Env, actor: string, subject: string, name: string): Promise<string | null> {
  const keys = await list(env, "network/deployed/");
  const candidates: string[] = [];
  for (const key of keys) {
    const rest = key.slice("network/deployed/".length);
    const at = rest.lastIndexOf("/");
    if (at <= 0 || rest.slice(at + 1) !== name) continue;
    const owner = rest.slice(0, at);
    const listed = await listing(env, owner, name);
    if (typeof listed?.generation === "number") candidates.push(owner);
  }
  if (candidates.includes(subject)) return subject;
  for (const owner of candidates) {
    if (owner === "network" || owner === actor || (owner.startsWith("groups/") && (await reaches(env, actor, "member", owner)) === null)) {
      return owner;
    }
  }
  return null;
}

/** Whether `actor` owns the network (`network/owner` first owner, or `owner` tuple on `network`). */
async function ownsNetwork(env: Env, actor: string): Promise<string | null> {
  if ((await firstOwner(env)) === actor) return null;
  return reaches(env, actor, "owner", "network");
}

/** Whether `source` is a repo of this network that exists in the bucket. */
async function networkRepo(env: Env, source: string | undefined): Promise<string | null> {
  const repo = source ? NETWORK_REPO.exec(source)?.[1] : undefined;
  if (!repo) return null;
  return (await readBlob(env, `${repo}/repo.json`)) ? repo : null;
}

/** Calls `Deploy.ship` after resolving any internal `source` hook. */
async function ship(env: Env, subject: string, name: string, from: From, source: string, trusted: boolean, newer: boolean, who: Whose, built?: Zips): Promise<void> {
  if (built) {
    const commit = from.commit;
    if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) throw refused(`${name} wasn't deployed: a build says the commit it's of.`);
    const zip = Uint8Array.fromBase64(built.source);
    const done = await deployDo(env, (d) => d.shipBuilt({ name, subject, from, trusted, newer, remote: null, token: null }, { zip, from, commit }, Uint8Array.fromBase64(built.build)));
    if ("refused" in done) throw refused(done.refused);
    return;
  }
  let remote: string | null = null;
  let token: string | null = null;
  if (source.includes("::") && !source.startsWith("::")) {
    let given: Record<string, Json>;
    try {
      given = (await hooksRun(env, "collect", "source", { source }, who)) ?? {};
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      let why = msg;
      try {
        why = (JSON.parse(msg) as { message?: string }).message ?? msg;
      } catch {}
      throw refused(`${name} wasn't deployed: ${why}`);
    }
    for (const answer of Object.values(given)) {
      if (typeof answer?.remote === "string" && typeof answer?.token === "string") {
        remote = answer.remote;
        token = answer.token;
        break;
      }
    }
    if (!remote || !token) throw refused(`${name} wasn't deployed: Nothing here gives ${source}`);
  }
  const shipped = await deployDo(env, (d) => d.ship({ name, subject, from, trusted, newer, remote, token }));
  if ("refused" in shipped) throw refused(shipped.refused);
}

/** An icon, the file `path` of an app's kept source, as a `data:` address. */
async function iconData(env: Env, app: Built, path: unknown): Promise<string | null> {
  if (typeof path !== "string" || !path || path.includes("..")) return null;
  const zip = await read(env, `${kept(app.owner, app.name, app.code)}source.zip`);
  const bytes = zip ? unzipSync(zip, { filter: (f) => f.name === path })[path] : undefined;
  if (!bytes) return null;
  const kind = mime.getType(path) ?? "application/octet-stream";
  return `data:${kind};base64,${bytes.toBase64()}`;
}

/** What `deploy` answers: the app as it's indexed now (`Server::deployed_answer`). */
async function deployedAnswer(env: Env, subject: string, name: string, trusted: boolean): Promise<Json> {
  const { apps } = await deployDo(env, (d) => d.apps());
  const app = apps.find((a) => a.id === idOf(subject, name));
  if (!app?.described) return null;
  const m = app.described.app;
  const icon = await iconData(env, app, m.icon);
  const entrypoints = entrypointsOf(app).map((e) => ({ name: e.name, icon, category: e.category ?? null }));
  const widgets = ((m.widgets as Json[] | undefined) ?? []).map((w) => ({ name: w.name ?? m.title, sizes: w.sizes }));
  const commit = app.code.includes(".") ? app.code.slice(0, app.code.lastIndexOf(".")) : app.code;
  return {
    name,
    commit,
    trusted,
    requires: m.requires && typeof m.requires === "object" ? m.requires : {},
    warnings: null,
    listing: {
      title: m.title,
      icon,
      subtitle: m.subtitle,
      about: m.about,
      category: m.category,
      entrypoints,
      widgets,
    },
  };
}

/** `deploy`: decides who may deploy `name`, builds it in the sandbox, lists it, and returns its listing. */
export async function deployTool(env: Env, name: string, inputs: Json, who: Whose): Promise<Json> {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) {
    throw refused("An app's name is lowercase letters, digits and hyphens, starting with a letter");
  }
  if (ownsNamespace(name)) throw refused(`${name} is part of One Core, not an app to deploy.`);
  const from = (inputs?.from ?? {}) as From;
  const built = (inputs?.built ?? undefined) as Zips | undefined;
  if (from.dirty === true && !built) {
    throw refused(`${name} wasn't deployed: its files have changes not committed, which only a build made where you deploy from takes. Commit them and push, or build it there.`);
  }
  const actor = who.actor;
  if (!actor) throw refused("A deploy is for a person");
  const source = typeof from.source === "string" ? from.source : undefined;
  const repo = await networkRepo(env, source);
  const store = inputs?.store === true;
  if (store && built) throw refused(`${name} wasn't added: the App Store builds an app itself, for everyone.`);
  if (store && (repo !== null || source === undefined)) {
    throw refused(`${name} wasn't added: the App Store takes an app from a git URL outside the network. One from a repo here is in it already.`);
  }
  const asked = who.subject ?? "network";
  const subject = repo
    ? repo.split("/made/")[0]!
    : store
      ? "network"
      : inputs?.new === true
        ? asked
        : ((await foundOwner(env, actor, asked, name)) ?? asked);
  const existing = await listing(env, subject, name);
  const { apps } = await deployDo(env, (d) => d.apps());
  if (store && (existing !== null || apps.some((a) => a.id === name))) {
    throw refused(`There's an app named ${name} here already. Add it from the App Store, or give this one another name.`);
  }
  const trusted = store ? false : source !== undefined ? repo !== null || subject === "network" || subject.startsWith("groups/") : existing?.trusted !== false;
  // External git URLs (App Store adds and any repo outside the network's own Git Repos) require a network owner.
  const external = repo === null;
  let why: string | null = external ? await ownsNetwork(env, actor) : null;
  if (!why && !store) {
    why = repo
      ? await reaches(env, actor, "editor", repo)
      : existing === null
        ? await reaches(env, actor, "owner", subject)
        : await reaches(env, actor, "editor", `${subject}/apps/${name}`);
  }
  if (why) throw refused(why);
  if (!source) throw refused(`${name} wasn't deployed: give the git repo and commit it's at (from).`);
  await ship(env, subject, name, from, source, trusted, false, who, built);
  return deployedAnswer(env, subject, name, trusted);
}

/** `apps_update`: updates `name` to the latest commit of the repo it was deployed from. */
export async function updateTool(env: Env, name: string, who: Whose): Promise<Json> {
  const actor = who.actor;
  if (!actor) throw refused("An update is for a person");
  const asked = who.subject ?? "network";
  const subject = (await foundOwner(env, actor, asked, name)) ?? asked;
  const listed = await listing(env, subject, name);
  if (!listed || typeof listed.generation !== "number") throw refused(`There's no app named ${name} here.`);
  const from: From = { ...(listed.from ?? {}) };
  if (typeof from.source !== "string" || !from.source) {
    throw refused(`${name} wasn't deployed from a git repo, so it has nothing to update from.`);
  }
  if ((await networkRepo(env, from.source)) === null) {
    const why = await ownsNetwork(env, actor);
    if (why) throw refused(why);
  }
  if ((await reaches(env, actor, "owner", subject)) !== null) {
    const why = await reaches(env, actor, "editor", `${subject}/apps/${name}`);
    if (why) throw refused(why);
  }
  const trusted = listed.trusted !== false;
  from.commit = null;
  await ship(env, subject, name, from, from.source, trusted, true, who);
  const { apps } = await deployDo(env, (d) => d.apps());
  const app = apps.find((a) => a.id === idOf(subject, name));
  if (!app?.described) throw refused(`${name} isn't running`);
  const commit = app.code.includes(".") ? app.code.slice(0, app.code.lastIndexOf(".")) : app.code;
  const requires = app.described.app.requires;
  return {
    name,
    for: subject,
    app: `${app.owner}/apps/${name}`,
    commit,
    trusted,
    requires: requires && typeof requires === "object" ? requires : {},
    platform: { state: "runs", why: null },
  };
}
