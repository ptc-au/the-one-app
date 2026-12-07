// The apps the network has deployed, as the edge knows them (all-Workers step 5): a Durable Object named `network`, whose SQLite
// holds what an app's deploy leaves for reading without its code: its skills (`SKILL.md` and `skills/`, from the source its deploy
// kept, `deploy/code.ts`). It follows the network's listings (`network/deployed/<owner>/<name>`), which the Rust deploy writes
// and this writes too (`ship.ts`), reading an app's source again only where its listing names another build than the one it holds. Where more
// than one owner lists a name, the broadest is the one: the network's, a group's, then a user's (`listed.rs`).
import { DurableObject } from "cloudflare:workers";
import { unzipSync } from "fflate";
import CORE_TOOLS from "../../runtime/src/serve/tools.json";
import { list, read as readBucket } from "../bucket.ts";
import { readBlob } from "../network.ts";
import { build, kept, listing, type Listing } from "./code.ts";
import { describe } from "../actor/actor.ts";
import type { Route } from "../mcp/shape.ts";
import { CORE } from "../skills/core.ts";
import * as skills from "../skills/skills.ts";
import { Refused } from "./build.ts";
import { core, deploy, repoOf, type CoreListed, type Deploy as Ask } from "./ship.ts";

const PREFIX = "network/deployed/";
/** Namespaces owned by One Core (`core/runtime/src/serve/listed.rs`'s `owns_namespace`): never served from `network/deployed/`. */
const CORE_NAMESPACES = new Set((CORE_TOOLS as { _meta?: { app?: string } }[]).map((t) => t._meta?.app).filter((a): a is string => typeof a === "string"));
/** How long what the bucket lists is believed, in milliseconds, where nothing says it changed. */
const FRESH = 30_000;
const RANK: Record<string, number> = { network: 0, groups: 1, users: 2 };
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
export type Indexed = { name: string; owner: string; code: string };

/**
 * What an app's build says of it, as the front door needs it (`mcp/front.ts`): its tools as its code lists them, its screens and the
 * bindings each function names (`build.json`), `ui`, what a client keeps its files by (`ui://<app>/<ui>/…`), and where it came from.
 * `error` is why the code couldn't say, in which case a server does (`described` is `null`).
 */
export type Built = {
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

/** The files of `skills` the source of an app has: its root's `SKILL.md`, and each folder of `skills/`. */
const skillFile = (path: string) => path === "SKILL.md" || path.startsWith("skills/");

export class Deploy extends DurableObject<Env> {
  #refreshing?: Promise<Indexed[]>;
  #fresh?: { at: number; rows: Indexed[] };
  #onWorkers?: { at: number; names: string[] };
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
   * changed (`changed`): each read is a list of the bucket and a read of each listing.
   */
  refresh(): Promise<Indexed[]> {
    if (this.#fresh && Date.now() - this.#fresh.at < FRESH) return Promise.resolve(this.#fresh.rows);
    if (!this.#refreshing) {
      const next = this.#follow()
        .then((rows) => ((this.#fresh = { at: Date.now(), rows }), rows))
        .finally(() => {
          if (this.#refreshing === next) this.#refreshing = undefined;
        });
      this.ctx.waitUntil(next.catch(() => {}));
      this.#refreshing = next;
    }
    return this.#refreshing;
  }

  /** A deploy, or a move to Workers, changed what the bucket lists: it's read again at the next ask. */
  changed() {
    this.#fresh = undefined;
    this.#onWorkers = undefined;
  }

  async #follow(): Promise<Indexed[]> {
    const chosen = new Map<string, { owner: string; listing: Listing }>();
    const owners = new Map<string, string[]>();
    for (const key of await list(this.env, PREFIX)) {
      const at = key.lastIndexOf("/");
      const [owner, name] = [key.slice(PREFIX.length, at), key.slice(at + 1)];
      if (CORE_NAMESPACES.has(name)) continue;
      owners.set(name, [...(owners.get(name) ?? []), owner]);
    }
    for (const [name, of] of owners) {
      for (const owner of of.sort((a, b) => (RANK[a.split("/")[0]!] ?? 2) - (RANK[b.split("/")[0]!] ?? 2))) {
        // A listing with no version is no app here (`Server::found`), and doesn't hide the network's of the name.
        const read = await listing(this.env, owner, name);
        if (typeof read?.generation === "number") {
          chosen.set(name, { owner, listing: read });
          break;
        }
      }
    }
    const { sql } = this.ctx.storage;
    const held = new Map(sql.exec("select name, owner, code from app").toArray().map((r) => [r.name as string, r as unknown as Indexed]));
    const described = new Map(sql.exec("select name, built, version from built").toArray().map((r) => [r.name as string, { built: JSON.parse(r.built as string) as Built, version: r.version as string }]));
    for (const name of held.keys()) if (!chosen.has(name)) this.#forget(name);
    await Promise.all(
      [...chosen].map(async ([name, { owner, listing: read }]) => {
        const was = held.get(name);
        const said = described.get(name);
        // Its code is read again where it couldn't say what it is and this edge is another build (which may), or where it was never asked.
        const stale = !said || said.built.code !== read.code || said.built.owner !== owner || !("icon" in said.built) || (said.built.error !== null && said.version !== this.env.VERSION);
        if (was?.owner === owner && was.code === read.code && !stale) return;
        await this.#index(name, owner, read, was?.owner === owner && was.code === read.code);
      }),
    );
    return sql.exec("select name, owner, code from app order by name").toArray() as unknown as Indexed[];
  }

  /** The tools an app is built with, as `edge.js` packed them. */
  async #tools(): Promise<Uint8Array> {
    const got = await this.env.ASSETS.fetch("https://assets.invalid/deploy-tools.tgz");
    if (!got.ok) throw new Error("This edge has no tools to build an app with");
    return new Uint8Array(await got.arrayBuffer());
  }

  /** `deploy` and `apps_update`, as a server decided them: builds the app in the sandbox and lists it, or says `refused` why not. */
  async ship(call: Ask): Promise<{ value: unknown } | { refused: string }> {
    try {
      const value = await this.#alone(async () => deploy(this.env, await this.refresh(), await this.#tools(), call));
      this.changed();
      await this.refresh();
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
   * to every network: each app of the core's repo at it that's behind it is deployed for the network. The edge is deployed
   * after the servers are on that build, so the apps are never ahead of what runs them. Retried by Cloudflare where the repo
   * couldn't be read.
   */
  async alarm(): Promise<void> {
    const version = this.env.VERSION;
    if ((await this.ctx.storage.get("core")) === version) return;
    // A build with no commit of the core's (a local network's) has none to take them to.
    const short = version.split("+")[1]?.split(".")[1];
    if (short) {
      const listed = await this.refresh();
      const known: Record<string, CoreListed> = {};
      for (const { name, owner } of listed) {
        if (owner !== "network") continue;
        const from = (await listing(this.env, owner, name))?.from;
        const repo = repoOf(from);
        known[name] = !repo || !from?.commit ? { kind: "nocommit" } : repo === repoOf({ source: CORE_REPO }) ? { kind: "core", commit: from.commit } : { kind: "other" };
      }
      try {
        const { deployed, failed } = await this.#alone(async () => core(this.env, listed, await this.#tools(), short, known));
        for (const name of deployed) console.log(`${name} is deployed for the network at the core's ${short}`);
        for (const [name, why] of Object.entries(failed)) console.log(`${name} wasn't deployed for the network at the core's ${short}: ${why}`);
        this.changed();
        await this.refresh();
      } catch (error) {
        // What's wrong with the repo, as a commit it hasn't, is tried again when the edge is on another build.
        if (!(error instanceof Refused)) throw error;
        console.log(error.message);
      }
    }
    await this.ctx.storage.put("core", version);
  }

  #forget(name: string) {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("delete from skill_file where app = ?", name);
      this.ctx.storage.sql.exec("delete from built where name = ?", name);
      this.ctx.storage.sql.exec("delete from app where name = ?", name);
    });
  }

  /** Reads the source `owner`'s app `name` was deployed from at `read.code`, and holds its skills, and what its build says of it. */
  async #index(name: string, owner: string, read: Listing, skillsHeld: boolean) {
    const code = read.code;
    const files = skillsHeld ? null : await sourceSkills(this.env, owner, name, code);
    const said = await this.#built(name, owner, read);
    this.ctx.storage.transactionSync(() => {
      const { sql } = this.ctx.storage;
      if (files) {
        sql.exec("delete from skill_file where app = ?", name);
        for (const [path, bytes] of Object.entries(files)) sql.exec("insert into skill_file values (?, ?, ?)", name, path, bytes);
      }
      sql.exec("insert or replace into built values (?, ?, ?)", name, JSON.stringify(said), this.env.VERSION);
      sql.exec("insert or replace into app values (?, ?, ?)", name, owner, code);
    });
  }

  /** What its build says of the app: its code run once to list what it has, which a build never changes. */
  async #built(name: string, owner: string, read: Listing): Promise<Built> {
    const code = read.code;
    const base = { name, owner, code, ui: "", described: null, routes: [] as Route[], bindings: {} as Record<string, string[]>, trusted: read.trusted !== false, from: (read.from as Record<string, unknown> | null) ?? null, icon: null as string | null };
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
      const described = (await describe(this.env, name, code, files)) as Described;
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

  /** What the app's build says of it, for each app the network has deployed, as `refresh` has them, and which of them run on Workers. */
  async apps(): Promise<{ apps: Built[]; workers: string[] }> {
    await this.refresh();
    const apps = this.ctx.storage.sql.exec("select built from built order by name").toArray().map((r) => JSON.parse(r.built as string) as Built);
    return { apps, workers: await this.#workers() };
  }

  /** What `name`'s build says of it, or null where no such app is deployed. */
  async app(name: string): Promise<Built | null> {
    await this.refresh();
    const row = this.ctx.storage.sql.exec("select built from built where name = ?", name).toArray()[0];
    return row ? (JSON.parse(row.built as string) as Built) : null;
  }

  /** The app a tool's name is of, and the rest of its name: the longest app name it starts with. */
  async of(name: string): Promise<{ app: Built; tool: string; workers: boolean } | null> {
    const { apps, workers } = await this.apps();
    const app = apps.filter((a) => name.length > a.name.length + 1 && name.startsWith(a.name) && name[a.name.length] === "_").sort((a, b) => b.name.length - a.name.length)[0];
    return app ? { app, tool: name.slice(app.name.length + 1), workers: workers.includes(app.name) } : null;
  }

  /** The apps whose Actors run on Workers (`network/workers`, which a server's `apps_move_data` writes), as read lately. */
  async #workers(): Promise<string[]> {
    if (this.#onWorkers && Date.now() - this.#onWorkers.at < FRESH) return this.#onWorkers.names;
    const kept = await readBlob(this.env, "network/workers");
    const listed = kept ? (JSON.parse(kept.text) as string[] | Record<string, unknown>) : [];
    const names = Array.isArray(listed) ? listed : Object.keys(listed);
    this.#onWorkers = { at: Date.now(), names };
    return names;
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
      if (!seen.includes(app.name)) continue;
      const folder = this.#folder(app.name);
      for (const skill of skills.inFolder(folder, app.name, `${app.name}/${app.name}`, app.name)) found.push({ skill, folder });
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

  /** Which apps in `seen` have a `SKILL.md` file (`env.APPS.skills()`). */
  async skillApps(seen: string[]): Promise<string[]> {
    await this.refresh();
    const have = new Set(this.ctx.storage.sql.exec("select app from skill_file where path = 'SKILL.md'").toArray().map((r) => r.app as string));
    return seen.filter((name) => have.has(name));
  }

  /** One file of `app`'s skill folder (`env.APPS.readSkill()`), or `null` where it has none. */
  async readSkill(app: string, path: string): Promise<string | null> {
    await this.refresh();
    const bytes = this.#folder(app)[path];
    return bytes ? new TextDecoder().decode(bytes) : null;
  }

  /** This network's skills as a skill set for devices (`agent_files`). */
  async agentSkills(address: string | undefined, seen: string[]) {
    return skills.networkSkills(address, await this.#found(seen));
  }
}
