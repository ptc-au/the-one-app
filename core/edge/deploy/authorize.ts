// Deciding and running `deploy` and `apps_update` on the edge (all-Workers step 5): whose app it is, whether it runs
// trusted, and whether the person may (checked against `env.PERMISSIONS`), then `Deploy.ship` builds and lists it.
// Replaces `core/runtime/src/serve/deploy.rs`.
import { unzipSync } from "fflate";
import mime from "mime";
import { durable } from "../durable.ts";
import { list, read } from "../bucket.ts";
import { readBlob } from "../network.ts";
import { kept, listing } from "./code.ts";
import type { Built } from "./deploy.ts";
import type { Deploy as ShipCall, From } from "./ship.ts";
import { entrypointsOf, firstOwner, hooksRun, ownsNamespace, reaches, type Whose } from "../platform.ts";

type Json = any;

const refused = (why: string) => new Error(JSON.stringify({ name: "RefusedError", message: why }));

/** The repo of this network's Git Repos a source names, `<owner>/made/git-repos/<name>`, as `<transport>::<address>`. */
const NETWORK_REPO = /^[a-z][a-z0-9+.-]*::((?:users\/[^/]+|groups\/[^/]+|network)\/made\/git-repos\/[^/]+)$/;

type DeployDo = {
  apps(): Promise<{ apps: Built[]; workers: string[] }>;
  ship(call: ShipCall): Promise<{ value: unknown } | { refused: string }>;
};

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

/** Calls `Deploy.ship` after checking no other owner serves `name` and resolving any internal `source` hook. */
async function ship(env: Env, subject: string, name: string, from: From, source: string, trusted: boolean, newer: boolean, who: Whose): Promise<void> {
  const { apps } = await deployDo(env, (d) => d.apps());
  const other = apps.find((a) => a.name === name && a.owner !== subject);
  if (other) {
    throw refused(`${name} wasn't deployed: this network already serves a ${name} of ${other.owner}'s, and doesn't serve two of a name yet.`);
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
async function deployedAnswer(env: Env, name: string, trusted: boolean): Promise<Json> {
  const { apps } = await deployDo(env, (d) => d.apps());
  const app = apps.find((a) => a.name === name);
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
  const from = (inputs?.from ?? {}) as From & { dirty?: boolean };
  if (from.dirty === true) {
    throw refused(`${name} wasn't deployed: its files have changes not committed. Commit them, push, then deploy.`);
  }
  if (inputs?.files !== undefined && inputs?.files !== null) {
    throw refused(`${name} wasn't deployed: what's live is a commit. Commit its files, push, then deploy from the repo.`);
  }
  const actor = who.actor;
  if (!actor) throw refused("A deploy is for a person");
  const source = typeof from.source === "string" ? from.source : undefined;
  const repo = await networkRepo(env, source);
  const store = inputs?.store === true;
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
  if (store && (existing !== null || apps.some((a) => a.name === name))) {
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
  await ship(env, subject, name, from, source, trusted, false, who);
  return deployedAnswer(env, name, trusted);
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
  const app = apps.find((a) => a.name === name);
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
