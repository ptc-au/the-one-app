// The apps the network has deployed, as the edge knows them (all-Workers step 5): a Durable Object named `network`, whose SQLite
// holds what an app's deploy leaves for reading without its code: its skills (`SKILL.md` and `skills/`, from the source its deploy
// kept, `deploy/code.ts`). It follows the network's listings (`network/deployed/<owner>/<name>`), which `ship.ts` writes, reading an
// app's source again only where its listing names another build than the one it holds. Every listing is an app of its own, held by its
// `idOf` (its name where the network owns it), so two owners' apps of a name never meet.
import { DurableObject } from "cloudflare:workers";
import { unzipSync } from "fflate";
import { bumpAccessStamp } from "../access.ts";
import { pushAgentFiles } from "../agent-files.ts";
import { notifyDevices } from "../notices.ts";
import { clearDeployCache } from "../platform.ts";
import CORE_TOOLS from "../mcp/tools.json";
import { list, read as readBucket } from "../bucket.ts";
import { build, idOf, kept, listing, nameOf, type Listing } from "./code.ts";
import { describe } from "../actor/actor.ts";
import type { Route } from "../mcp/shape.ts";
import { CORE } from "../skills/core.ts";
import * as skills from "../skills/skills.ts";
import { Refused } from "./build.ts";
import { core, deploy, deployBuilt, repoOf, type CoreApps, type CoreListed, type Deploy as Ask, type Source } from "./ship.ts";

const PREFIX = "network/deployed/";
/** Namespaces owned by One Core (`core/runtime/src/serve/listed.rs`'s `owns_namespace`): never served from `network/deployed/`. */
const CORE_NAMESPACES = new Set((CORE_TOOLS as { _meta?: { app?: string } }[]).map((t) => t._meta?.app).filter((a): a is string => typeof a === "string"));
/** How long the bucket listing is trusted without an explicit `changed()` call, in milliseconds. */
const FRESH = 60 * 60_000;
const encoder = new TextEncoder();

/** The repo the core's apps are deployed from. */
const CORE_REPO = "https://github.com/ptc-au/the-one-app";

/** The skill files of the source `owner`'s app `name` was deployed from at `code`. */
async function sourceSkills(env: Env, owner: string, name: string, code: string) {
  const zip = await readBucket(env, `${kept(owner, name, code)}source.zip`);
  return zip ? unzipSync(zip, { filter: (f) => skillFile(f.name) }) : {};
}

/** What an app says of itself: its manifest, tools and triggers (`describe` in `core/runtime/js/one.js`). */
export type Described = { app: Record<string, any>; tools: import("../mcp/shape.ts").Tool[]; triggers: Record<string, any>[] };

/** What the index holds of an app. */
export type Indexed = { id: string; owner: string; code: string };

/**
 * What an app's build says of it, as the front door needs it (`mcp/front.ts`): its tools as its code lists them, its screens and the
 * bindings each function names (`build.json`), `ui`, what a client keeps its files by (`ui://<app>/<ui>/…`), and where it came from.
 * `error` is why the code couldn't say, in which case a server does (`described` is `null`).
 */
export type Built = {
  /** What the network keys the app by (`idOf`): its name where the network owns it. */
  id: string;
  name: string;
  owner: string;
  /** The build `network/deployed/` names: `<commit>.<generation>`. */
  code: string;
  ui: string;
  described: Described | null;
  routes: Route[];
  bindings: Record<string, string[]>;
  trusted: boolean;
  from: Record<string, unknown> | null;
  icon: string | null;
  error: string | null;
};

/** `built` as the table holds it, which has no `id` where it was indexed before there was one. */
const withId = (built: Built): Built => ({ ...built, id: idOf(built.owner, built.name) });

/** The files of `skills` the source of an app has: its root's `SKILL.md`, and each folder of `skills/`. */
const skillFile = (path: string) => path === "SKILL.md" || path.startsWith("skills/");

export class Deploy extends DurableObject<Env> {
  #refreshing?: Promise<Indexed[]>;
  /** How many times the listings changed in this instance, so a read that began before a change isn't believed. */
  #changes = 0;
  /** Serializes sandbox builds inside this Durable Object instead of module scope. */
  #turn: Promise<unknown> = Promise.resolve();

  #alone<T>(work: () => Promise<T>): Promise<T> {
    const mine = this.#turn.then(work, work);
    const done = mine.catch(() => {});
    this.ctx.waitUntil(done);
    this.#turn = done;
    return mine;
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Migrations counted in `migrations_ran`, as an Actor's are (`actor/facet.dynamic.js`), so `data move` can fill it.
    ctx.blockConcurrencyWhile(async () => {
      const { sql } = ctx.storage;
      sql.exec("create table if not exists migrations_ran (ran integer not null)");
      const ran = (sql.exec("select ran from migrations_ran").toArray()[0]?.ran as number | undefined) ?? 0;
      const all = [
        "create table app (name text primary key, owner text not null, code text not null)",
        "create table skill_file (app text not null, path text not null, bytes blob not null, primary key (app, path))",
        "create table built (name text primary key, built text not null, version text not null)",
        "alter table app rename column name to id",
        "alter table built rename column name to id",
      ];
      if (ran >= all.length) return;
      ctx.storage.transactionSync(() => {
        for (const migration of all.slice(ran)) sql.exec(migration);
        sql.exec("delete from migrations_ran");
        sql.exec("insert into migrations_ran values (?)", all.length);
      });
    });
  }

  /**
   * The apps the network lists, with their source's skills read again for those whose listing names another build than the
   * one held, and those no listing names any more gone. What was read within `FRESH` is believed, where a deploy hasn't said it
   * changed (`changed`): each read is a list of the bucket and a read of each listing. When it was read is kept in storage, since
   * Cloudflare evicts an idle Durable Object within seconds, and each cold start would read every listing again. Past `FRESH`,
   * what's held is answered while the listings are read again: every change made through Deploy marks them stale at once, so
   * that read only finds what changed in the bucket some other way, and bumps the access stamp if it did.
   */
  async refresh(): Promise<Indexed[]> {
    const read = await this.ctx.storage.get<{ at: number; version: string }>("refreshed");
    const known = read?.version === this.env.VERSION;
    if (known && Date.now() - read!.at < FRESH) return this.#held();
    if (!this.#refreshing) {
      this.#refreshing = this.#reading();
      this.ctx.waitUntil(this.#refreshing.catch(() => {}));
    }
    return known ? this.#held() : this.#refreshing;
  }

  /** Reads the listings, again where they changed while it read, so what it gives (and stamps fresh) is after every change. */
  async #reading(): Promise<Indexed[]> {
    try {
      for (;;) {
        const began = this.#changes;
        const rows = await this.#follow();
        if (this.#changes !== began) continue;
        await this.ctx.storage.put("refreshed", { at: Date.now(), version: this.env.VERSION });
        return rows;
      }
    } finally {
      this.#refreshing = undefined;
    }
  }

  /** The listings changed: the next `refresh` reads them again, and one reading now reads them again before it answers. */
  async #stale() {
    this.#changes++;
    await this.ctx.storage.delete("refreshed");
  }

  #held(): Indexed[] {
    return this.ctx.storage.sql.exec("select id, owner, code from app order by id").toArray() as unknown as Indexed[];
  }

  /** The bucket's listings changed, as a removal does: they're read again, and every client is told. */
  async changed() {
    await this.#stale();
    this.ctx.waitUntil(this.#announce());
  }

  /**
   * Has every isolate's cache of the deployed apps go (the access stamp, `access.ts`), then tells the network's connected
   * devices that what's listed changed, and when each app in `began` started deploying. The stamp comes first, so
   * the list a device then asks for is the new one.
   */
  async #announce(began?: Record<string, number>) {
    try {
      await bumpAccessStamp(this.env);
      await notifyDevices(this.env, { all: true }, { deployed: began });
    } catch (error) {
      console.error(`The network's devices weren't told its apps changed: ${(error as Error).message}`);
    }
  }

  async #follow(): Promise<Indexed[]> {
    const chosen = new Map<string, { owner: string; name: string; listing: Listing }>();
    for (const key of await list(this.env, PREFIX)) {
      const at = key.lastIndexOf("/");
      const [owner, name] = [key.slice(PREFIX.length, at), key.slice(at + 1)];
      if (CORE_NAMESPACES.has(name)) continue;
      // A listing with no version is no app here.
      const read = await listing(this.env, owner, name);
      if (typeof read?.generation === "number") chosen.set(idOf(owner, name), { owner, name, listing: read });
    }
    const { sql } = this.ctx.storage;
    const held = new Map(sql.exec("select id, owner, code from app").toArray().map((r) => [r.id as string, r as unknown as Indexed]));
    const described = new Map(sql.exec("select id, built, version from built").toArray().map((r) => [r.id as string, { built: JSON.parse(r.built as string) as Built, version: r.version as string }]));
    const gone = [...held.keys()].filter((id) => !chosen.has(id));
    for (const id of gone) this.#forget(id);
    const indexed = await Promise.all(
      [...chosen].map(async ([id, { owner, name, listing: read }]) => {
        const was = held.get(id);
        const said = described.get(id);
        // Its code is read again where it couldn't say what it is and this edge is another build (which may), or where it was never asked.
        const stale = !said || said.built.code !== read.code || said.built.owner !== owner || !("icon" in said.built) || (said.built.error !== null && said.version !== this.env.VERSION);
        if (was?.owner === owner && was.code === read.code && !stale) return false;
        await this.#index(name, owner, read, was?.owner === owner && was.code === read.code);
        return true;
      }),
    );
    // Every isolate keeps the deployed apps until the access stamp changes (`cachedDeployedApps`).
    if (gone.length > 0 || indexed.includes(true)) await bumpAccessStamp(this.env);
    return this.#held();
  }

  /** The tools an app is built with, as `edge.js` packed them. */
  async #tools(): Promise<Uint8Array> {
    const got = await this.env.ASSETS.fetch("https://assets.invalid/deploy-tools.tgz");
    if (!got.ok) throw new Error("This edge has no tools to build an app with");
    return new Uint8Array(await got.arrayBuffer());
  }

  /** `deploy` and `apps_update`, as a server decided them: builds the app in the sandbox and lists it, or says `refused` why not. */
  async ship(call: Ask): Promise<{ value: unknown } | { refused: string }> {
    const began = Date.now();
    try {
      const value = await this.#alone(async () => deploy(this.env, await this.#tools(), call));
      await this.#stale();
      await this.refresh();
      clearDeployCache();
      await this.#announce({ [call.name]: began });
      this.ctx.waitUntil(pushAgentFiles(this.env, { all: true }).catch(() => {}));
      return { value };
    } catch (error) {
      if (error instanceof Refused) return { refused: error.message };
      throw error;
    }
  }

  /** `deploy` of an app built on the deploying machine: lists `build` of `source`, or says `refused` why not. */
  async shipBuilt(call: Ask, source: Source, build: Uint8Array): Promise<{ value: unknown } | { refused: string }> {
    const began = Date.now();
    try {
      const value = await this.#alone(async () => deployBuilt(this.env, await this.#tools(), call, source, build));
      await this.#stale();
      await this.refresh();
      clearDeployCache();
      await this.#announce({ [call.name]: began });
      this.ctx.waitUntil(pushAgentFiles(this.env, { all: true }).catch(() => {}));
      return { value };
    } catch (error) {
      if (error instanceof Refused) return { refused: error.message };
      throw error;
    }
  }

  /** The edge is on a build whose core apps haven't been taken to it: they will be, once this isn't asked again (`alarm`). */
  async catchUp(): Promise<void> {
    if ((await this.ctx.storage.get("core")) === this.env.VERSION) return;
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now());
  }

  /**
   * Takes the network's core apps to the commit this edge was built from, as a release of the core is a release of its apps
   * to every network: each app `edge.js` built for this edge that's behind it is listed for the network. The edge is deployed
   * after the servers are on that build, so the apps are never ahead of what runs them. The build is recorded as done only
   * when every app got there: where one failed, or the index couldn't be read, this throws (an error log the alert rules read;
   * Cloudflare retries the alarm, then the cron's `catchUp` does), and the next run lists only the apps still behind.
   */
  async alarm(): Promise<void> {
    const version = this.env.VERSION;
    if ((await this.ctx.storage.get("core")) === version) return;
    const got = await this.env.ASSETS.fetch("https://assets.invalid/core-apps/index.json");
    // A local network's edge has no core apps built for it, only a release does: that's nothing to do, anything else is a failure.
    if (!got.ok && got.status !== 404) throw new Error(`The core's apps weren't taken to the network: its index answered ${got.status}`);
    if (got.ok) {
      const index = (await got.json()) as CoreApps;
      const listed = await this.refresh();
      const known: Record<string, CoreListed> = {};
      for (const { id: name, owner } of listed) {
        if (owner !== "network") continue;
        const from = (await listing(this.env, owner, name))?.from;
        const repo = repoOf(from);
        known[name] = !repo || !from?.commit ? { kind: "nocommit" } : repo === repoOf({ source: CORE_REPO }) ? { kind: "core", commit: from.commit, tree: from.tree, at: from.at } : { kind: "other" };
      }
      const short = index.commit.slice(0, 12);
      const began = Date.now();
      const { deployed, failed } = await this.#alone(() => core(this.env, index, known));
      for (const name of deployed) console.log(`${name} is deployed for the network at the core's ${short}`);
      await this.#stale();
      await this.refresh();
      if (deployed.length > 0) {
        clearDeployCache();
        await this.#announce(Object.fromEntries(deployed.map((name) => [name, began])));
        this.ctx.waitUntil(pushAgentFiles(this.env, { all: true }).catch(() => {}));
      }
      const left = Object.entries(failed);
      if (left.length > 0) throw new Error(`${left.length} of the core's apps weren't deployed for the network at the core's ${short}: ${left.map(([name, why]) => `${name} (${why})`).join("; ")}`);
    }
    await this.ctx.storage.put("core", version);
  }

  #forget(id: string) {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("delete from skill_file where app = ?", id);
      this.ctx.storage.sql.exec("delete from built where id = ?", id);
      this.ctx.storage.sql.exec("delete from app where id = ?", id);
    });
  }

  /** Reads the source `owner`'s app `name` was deployed from at `read.code`, and holds its skills, and what its build says of it. */
  async #index(name: string, owner: string, read: Listing, skillsHeld: boolean) {
    const code = read.code;
    const files = skillsHeld ? null : await sourceSkills(this.env, owner, name, code);
    const said = await this.#built(name, owner, read);
    const id = said.id;
    this.ctx.storage.transactionSync(() => {
      const { sql } = this.ctx.storage;
      if (files) {
        sql.exec("delete from skill_file where app = ?", id);
        for (const [path, bytes] of Object.entries(files)) sql.exec("insert into skill_file values (?, ?, ?)", id, path, bytes);
      }
      sql.exec("insert or replace into built values (?, ?, ?)", id, JSON.stringify(said), this.env.VERSION);
      sql.exec("insert or replace into app values (?, ?, ?)", id, owner, code);
    });
  }

  /** What its build says of the app: its code run once to list what it has, which a build never changes. */
  async #built(name: string, owner: string, read: Listing): Promise<Built> {
    const code = read.code;
    const base = { id: idOf(owner, name), name, owner, code, ui: "", described: null, routes: [] as Route[], bindings: {} as Record<string, string[]>, trusted: read.trusted !== false, from: (read.from as Record<string, unknown> | null) ?? null, icon: null as string | null };
    try {
      const files = await build(this.env, owner, name, code);
      if (!files) return { ...base, error: "its build isn't kept" };
      const { entry, routes, bindings } = JSON.parse(new TextDecoder().decode(files["build.json"])) as { entry: string; routes: Route[]; bindings: Record<string, string[]> };
      // What a client keeps its files by: a hash of its server's entry and its page's files (`Server::load`).
      const parts: Uint8Array[] = [files[entry] ?? new Uint8Array()];
      for (const path of Object.keys(files).filter((p) => p.startsWith("client/")).sort()) parts.push(encoder.encode(path.slice("client/".length)), files[path]!);
      const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      parts.reduce((at, p) => (bytes.set(p, at), at + p.length), 0);
      const ui = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
      const described = (await describe(this.env, idOf(owner, name), code, files)) as Described;
      const iconPath = typeof described?.app?.icon === "string" && !described.app.icon.includes("..") ? described.app.icon : null;
      let icon: string | null = null;
      if (iconPath) {
        const zip = await readBucket(this.env, `${kept(owner, name, code)}source.zip`);
        const data = zip ? unzipSync(zip, { filter: (f) => f.name === iconPath })[iconPath] : undefined;
        if (data) {
          const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map((b) => b.toString(16).padStart(2, "0")).join("");
          icon = `ui://icons/${hash}/icon.${iconPath.split(".").pop() ?? "svg"}`;
        }
      }
      return { ...base, ui, described, routes, bindings, icon, error: null };
    } catch (e) {
      return { ...base, error: String((e as Error)?.message ?? e) };
    }
  }

  /** Returns every deployed app's metadata. All apps run on Workers. */
  async apps(): Promise<{ apps: Built[]; workers: string[] }> {
    await this.refresh();
    const apps = this.ctx.storage.sql.exec("select built from built order by id").toArray().map((r) => withId(JSON.parse(r.built as string) as Built));
    return { apps, workers: apps.map((a) => a.id) };
  }

  /** What the app `id`'s build says of it, or null where no such app is deployed. */
  async app(id: string): Promise<Built | null> {
    await this.refresh();
    const row = this.ctx.storage.sql.exec("select built from built where id = ?", id).toArray()[0];
    return row ? withId(JSON.parse(row.built as string) as Built) : null;
  }

  /** The app a tool's name is of, and the rest of its name: the longest app id it starts with. */
  async of(name: string): Promise<{ app: Built; tool: string; workers: boolean } | null> {
    const { apps } = await this.apps();
    const app = apps.filter((a) => name.length > a.id.length + 1 && name.startsWith(a.id) && name[a.id.length] === "_").sort((a, b) => b.id.length - a.id.length)[0];
    return app ? { app, tool: name.slice(app.id.length + 1), workers: true } : null;
  }

  /** An app's source's skill files, as its source has them. */
  #folder(app: string): skills.Folder {
    return Object.fromEntries(this.ctx.storage.sql.exec("select path, bytes from skill_file where app = ?", app).toArray().map((r) => [r.path as string, new Uint8Array(r.bytes as ArrayBuffer)]));
  }

  /** The UI library's skills, as the edge's build has them (`edge.js`). */
  async #ui(): Promise<skills.Folder> {
    const got = await this.env.ASSETS.fetch("https://assets.invalid/ui/skills.json");
    if (!got.ok) return {};
    return Object.fromEntries(Object.entries((await got.json()) as Record<string, string>).map(([path, text]) => [path, encoder.encode(text)]));
  }

  /** Every skill there is among the apps `seen` (those whoever asks sees): One Core's own first, then each app's in the order of
   * their names, each with the files of its folder. */
  async #found(seen: string[]): Promise<{ skill: skills.Skill; folder: skills.Folder }[]> {
    const found: { skill: skills.Skill; folder: skills.Folder }[] = [];
    for (const [name, text] of Object.entries(CORE)) {
      const folder = { "SKILL.md": encoder.encode(text) };
      for (const skill of skills.inFolder(folder, name, name, null)) found.push({ skill, folder });
    }
    const ui = await this.#ui();
    for (const skill of skills.inFolder(ui, "ui", "ui", null)) found.push({ skill, folder: ui });
    for (const app of await this.refresh()) {
      if (!seen.includes(app.id)) continue;
      const folder = this.#folder(app.id);
      for (const skill of skills.inFolder(folder, nameOf(app.owner, app.id), `${app.id}/${nameOf(app.owner, app.id)}`, app.id)) found.push({ skill, folder });
    }
    return found;
  }

  /** `skills`: the skills there are, or one app's, or one skill's file. Gives its answer, or `{ refused }` why it can't. */
  async skills(inputs: { app?: string; name?: string; file?: string }, seen: string[]): Promise<{ value: unknown } | { refused: string }> {
    try {
      return { value: skills.run(inputs, await this.#found(seen)) };
    } catch (e) {
      return { refused: (e as Error).message };
    }
  }

  /** An app's own skill, or One Core's own subsystem skill of that name, for `search`: its text and its description. */
  async skill(app: string): Promise<{ text: string; description: string } | undefined> {
    const text = CORE[app];
    if (text !== undefined && app !== "building-apps" && app !== "adding-apps") return { text, description: skills.read(app, text).description };
    await this.refresh();
    const bytes = this.#folder(app)["SKILL.md"];
    if (!bytes) return undefined;
    try {
      const text = new TextDecoder().decode(bytes);
      return { text, description: skills.read(app, text).description };
    } catch {
      return undefined;
    }
  }

  /** Every skill there is among the apps `seen`, each as MCP's Skills extension lists one (`skills/list`): its address
   * `skill://<path>/SKILL.md`, its frontmatter, and every file of its folder with its digest and size. */
  async skillListing(seen: string[]): Promise<{ uri: string; frontmatter: skills.Skill["frontmatter"]; resources: { uri: string; digest: string; size: number }[] }[]> {
    return (await this.#found(seen)).map(({ skill }) => {
      const uri = `skill://${skill.path}/SKILL.md`;
      return {
        uri,
        frontmatter: skill.frontmatter,
        resources: [{ uri, digest: skill.digest, size: skill.size }, ...skill.others.map((o) => ({ uri: `skill://${skill.path}/${o.file}`, digest: o.digest, size: o.size }))],
      };
    });
  }

  /** One file of a skill among the apps `seen`, by its `skill://<path>/<file>` address, or `null` where there's none. */
  async skillFile(seen: string[], uri: string): Promise<string | null> {
    for (const { skill, folder } of await this.#found(seen)) {
      const at = `skill://${skill.path}/`;
      if (!uri.startsWith(at)) continue;
      const text = skills.file(skill, folder, uri.slice(at.length));
      if (text !== undefined) return text;
    }
    return null;
  }

  /** This network's skills as a skill set for devices (`agent_files`). */
  async agentSkills(address: string | undefined, seen: string[]) {
    return skills.networkSkills(address, await this.#found(seen));
  }
}
