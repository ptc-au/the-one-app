// The apps the network has deployed, as the edge knows them (all-Workers step 5): a Durable Object named `network`, whose SQLite
// holds what an app's deploy leaves for reading without its code: its skills (`SKILL.md` and `skills/`, from the source its deploy
// kept, `deploy/code.ts`). It follows the network's listings (`network/deployed/<owner>/<name>`), which the Rust deploy writes
// and this writes too (`ship.ts`), reading an app's source again only where its listing names another build than the one it holds. Where more
// than one owner lists a name, the broadest is the one: the network's, a group's, then a user's (`listed.rs`).
import { DurableObject } from "cloudflare:workers";
import { unzipSync } from "fflate";
import { list, read } from "../bucket.ts";
import { kept, listing, type Listing } from "./code.ts";
import { CORE } from "../skills/core.ts";
import * as skills from "../skills/skills.ts";
import { Refused } from "./build.ts";
import { core, deploy, repoOf, type CoreListed, type Deploy as Ask } from "./ship.ts";

const PREFIX = "network/deployed/";
const RANK: Record<string, number> = { network: 0, groups: 1, users: 2 };
const encoder = new TextEncoder();

/** The repo the core's apps are deployed from. */
const CORE_REPO = "https://github.com/ptc-au/the-one-app";

/** What the index holds of an app. */
export type Indexed = { name: string; owner: string; code: string };

/** The files of `skills` the source of an app has: its root's `SKILL.md`, and each folder of `skills/`. */
const skillFile = (path: string) => path === "SKILL.md" || path.startsWith("skills/");

export class Deploy extends DurableObject<Env> {
  #refreshing?: Promise<Indexed[]>;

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
      ];
      if (ran >= all.length) return;
      ctx.storage.transactionSync(() => {
        for (const migration of all.slice(ran)) sql.exec(migration);
        sql.exec("delete from migrations_ran");
        sql.exec("insert into migrations_ran values (?)", all.length);
      });
    });
  }

  /** The apps the network lists, with their source's skills read again for those whose listing names another build than the
   * one held, and those no listing names any more gone. */
  refresh(): Promise<Indexed[]> {
    return (this.#refreshing ??= this.#follow().finally(() => (this.#refreshing = undefined)));
  }

  async #follow(): Promise<Indexed[]> {
    const chosen = new Map<string, { owner: string; listing: Listing }>();
    const owners = new Map<string, string[]>();
    for (const key of await list(this.env, PREFIX)) {
      const at = key.lastIndexOf("/");
      const [owner, name] = [key.slice(PREFIX.length, at), key.slice(at + 1)];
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
    for (const name of held.keys()) if (!chosen.has(name)) this.#forget(name);
    for (const [name, { owner, listing: read }] of chosen) {
      const was = held.get(name);
      if (was?.owner === owner && was.code === read.code) continue;
      await this.#index(name, owner, read.code);
    }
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
      const value = await deploy(this.env, await this.refresh(), await this.#tools(), call);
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
        const { deployed, failed } = await core(this.env, listed, await this.#tools(), short, known);
        for (const name of deployed) console.log(`${name} is deployed for the network at the core's ${short}`);
        for (const [name, why] of Object.entries(failed)) console.log(`${name} wasn't deployed for the network at the core's ${short}: ${why}`);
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
      this.ctx.storage.sql.exec("delete from app where name = ?", name);
    });
  }

  /** Reads the source `owner`'s app `name` was deployed from at `code`, and holds its skills. */
  async #index(name: string, owner: string, code: string) {
    const zip = await read(this.env, `${kept(owner, name, code)}source.zip`);
    const files = zip ? unzipSync(zip, { filter: (f) => skillFile(f.name) }) : {};
    this.ctx.storage.transactionSync(() => {
      const { sql } = this.ctx.storage;
      sql.exec("delete from skill_file where app = ?", name);
      for (const [path, bytes] of Object.entries(files)) sql.exec("insert into skill_file values (?, ?, ?)", name, path, bytes);
      sql.exec("insert or replace into app values (?, ?, ?)", name, owner, code);
    });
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

  /** This network's skills as a skill set for devices (`agent_files`). */
  async agentSkills(address: string | undefined, seen: string[]) {
    return skills.networkSkills(address, await this.#found(seen));
  }
}
