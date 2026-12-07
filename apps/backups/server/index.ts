// Backups: copies of the whole bucket, every person's and group's blobs as they are, to the network's own S3-compatible
// storage (`storage.ts`). A blob that's encrypted in the bucket is encrypted in a backup too. Whoever can reach the
// storage restores, with `one restore` and no network running. How a backup is made, checked and restored is `run.ts`;
// this is when, and what the network's owners see and hear of it. Backups are the network's: only its owners see and
// change them.
import { Actor, defineApp, mutation, query, RefusedError, schedule, type CallContext, type Database, type Env, type ObjectSchema } from "one";
import { check as checked, type Made, MIGRATIONS, restore as restored, Run } from "./run.ts";
import { ENVIRONMENT, storage } from "./storage.ts";

// How often each schedule backs up, in ms.
const SCHEDULES: Record<string, number | null> = { hour: 3_600_000, day: 86_400_000, week: 7 * 86_400_000, never: null };
// How long past its schedule the last backup may be before it needs someone: as Time Machine says it couldn't complete
// the backup after a missed day.
const OVERDUE = 86_400_000;
// How long backups must have kept failing, from the first failure, before it needs someone. A failed backup is tried
// again every minute, and a server's restart fails one for a minute or two, so one the next try mends is told to no one.
const FAILING = 600_000;
// How often the Actor's alarm asks again while a backup is under way, cut short or failed.
const AGAIN = 60_000;
const RETENTION = "Every backup is kept for a day, then one a day for a week, one a week for a month and one a month for a year.";

type Bound = Env<"ARTIFACTS" | "FETCH" | "ENVIRONMENT" | "HOOKS" | "NETWORK" | "NOTIFY" | "TELEMETRY" | "BLOBS">;

/** The network's one database of Backups, where backups are made, one at a time (`run.ts`). */
export class Backups extends Actor<Bound> {
  readonly run: Run;

  constructor(...args: ConstructorParameters<typeof Actor<Bound>>) {
    super(...args);
    const env = this.env;
    this.run = new Run({
      sql: this.ctx.storage.sql,
      artifacts: env.ARTIFACTS,
      storage: () => storage(env),
      // What an app is changing a blob at a time, as Recently Deleted's items move. One that can't say fails the backup,
      // which can't know what of the bucket it would hold only part of.
      changing: async () => Object.values(await env.HOOKS.collect<string[]>("changing", {})).flat(),
      own: `${env.BLOBS.name}/`,
      server: env.NETWORK.self ?? "workers",
      progress: (message) => console.info(message),
      split,
    });
  }

  /** Backs up now, the alarm set first, so one that fails or is cut short is tried again by it. */
  async backUp(): Promise<(Made & { gone: number; orphans: number }) | "running"> {
    this.#added();
    await this.ctx.storage.setAlarm(Date.now() + AGAIN);
    let continuing = false;
    try {
      const done = await this.run.now();
      if (done === "continuing") {
        continuing = true;
        await this.ctx.storage.setAlarm(Date.now() + 1_000);
        return "running";
      }
      return done;
    } finally {
      // Skip telemetry on intermediate continuation hops so a near-limit invocation never throws in finally.
      if (!continuing) await this.#stand();
    }
  }

  running() {
    return this.run.running();
  }

  /** How backups stand: the same rule the page and the badge use. */
  standing() {
    const sql = this.ctx.storage.sql;
    const every = SCHEDULES[this.run.setting("every") ?? "day"];
    const now = Date.now();
    const last = sql.exec<{ at: number | null }>("select max(at) as at from backups").one().at;
    const problem = sql.exec<{ at: number; kind: "backup" | "check"; text: string }>("select at, kind, text from problem").toArray()[0] ?? null;
    const run = sql.exec<{ server: string; at: number; listed: number }>("select server, at, listed from run").toArray()[0] ?? null;
    const added = this.run.setting("added");
    const since = last ?? (added ? Number(added) : null);
    const overdue = every !== null && since !== null && now - since > every + OVERDUE;
    const state =
      run ? (this.run.running() || now - run.at < AGAIN ? "backing_up" : "interrupted")
      : problem?.kind === "check" ? "changed"
      : problem ? "failed"
      : last === null ? "never"
      : "backed_up";
    const lasting = problem?.kind === "backup" && now - problem.at >= FAILING;
    return { last, since, every, overdue, state, problem, run, needs: state === "changed" || lasting || (overdue && state !== "backing_up") } as const;
  }

  /** Backs up if its time has come, carries on one cut short, and tries again one that failed. */
  async due() {
    const standing = this.standing();
    let made: Awaited<ReturnType<Backups["backUp"]>> | null = null;
    let failed = false;
    // The clock calls every hour on the hour, and a backup that took a while finished after it: ten minutes' grace.
    if (standing.run || standing.state === "failed" || (standing.every !== null && Date.now() - (standing.last ?? 0) >= standing.every - 600_000)) {
      try {
        made = await this.backUp();
      } catch {
        failed = true;
      }
    }
    // Its alarm goes once nothing's under way or to be tried again.
    const settled = this.standing();
    if (!settled.run && settled.state !== "failed") await this.ctx.storage.deleteAlarm();
    if (made !== "running") await this.#stand();
    return { backup: made === "running" ? null : made, failed, running: made === "running" };
  }

  override async alarm() {
    await this.due();
  }

  // When the network's storage was first there, kept once a server's environment has its bucket.
  #added() {
    if (this.run.setting("added") === null) this.run.set("added", Date.now());
  }

  /**
   * Says how backups stand: in a record of the network's telemetry, and to its owners, told once when it starts to need
   * them, and again only after it's backed up.
   */
  async #stand() {
    const standing = this.standing();
    const sql = this.ctx.storage.sql;
    // Told once, taken before any await, as another `#stand` (the alarm's beside a backup's) may run at one.
    const tell = standing.needs && sql.exec("select at from told").toArray().length === 0;
    if (tell) sql.exec("insert or replace into told (id, at) values (1, ?)", Date.now());
    else if (!standing.needs) sql.exec("delete from told");
    // A backup that holds far less than the one before (the alert rule "backup holds far less") left out what a person made.
    const [newest, before] = sql.exec<{ blobs: number; bytes: number }>("select blobs, bytes from backups order by at desc limit 2").toArray();
    const attributes = Object.fromEntries(
      Object.entries({
        "one.backup.blobs": newest?.blobs,
        "one.backup.bytes": newest?.bytes,
        "one.backup.blobs_before": before?.blobs,
        "one.backup.bytes_before": before?.bytes,
        "one.backup.last": standing.since,
        "one.backup.every": (standing.every ?? 0) / 1000,
        "one.outcome": standing.needs ? "failed" : "ok",
        "one.problem": standing.problem?.text,
      }).filter((pair): pair is [string, string | number] => pair[1] !== undefined && pair[1] !== null),
    );
    try {
      await this.env.TELEMETRY.record([{ name: "one.backup", attributes }]);
      if (!tell) return;
      const ago = standing.last === null ? "The network hasn't been backed up yet." : `The last backup was ${since(Date.now() - standing.last)}.`;
      // To the network's first owner: a call the clock makes as nobody can't list who else owns it.
      const to = await this.env.NETWORK.firstOwner();
      if (to) await this.env.NOTIFY.send({ title: standing.problem ? "Backups couldn't complete the backup" : "Backup overdue", body: ago, subject: to, tag: "backups" });
    } catch (e) {
      // Not told after all: the next `#stand` tries again.
      if (tell) sql.exec("delete from told");
      throw e;
    }
  }
}

const since = (ms: number) => (ms < 2 * 3_600_000 ? `${Math.floor(ms / 60_000)} minutes ago` : ms < 2 * 86_400_000 ? `${Math.floor(ms / 3_600_000)} hours ago` : `${Math.floor(ms / 86_400_000)} days ago`);

/** `data`, a backup's list, as pages of `page` blobs each in JSON, how many blobs it has and their size. */
async function split(data: Uint8Array, page: number) {
  const blobs = (JSON.parse(new TextDecoder().decode(data)) as { blobs: { size: number }[] }).blobs;
  const pages: string[] = [];
  let bytes = 0;
  for (let at = 0; at < blobs.length; at += page) {
    const slice = blobs.slice(at, at + page);
    pages.push(JSON.stringify(slice));
    for (const blob of slice) bytes += blob.size;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return { pages, blobs: blobs.length, bytes };
}

export const app = defineApp({
  name: "backups",
  title: "Backups",
  subtitle: "Copies of everything, kept safe",
  about: "Backs up your whole network, everyone's, to the network's cloud storage. Bring back anything you lost, or everything at once.",
  category: "Admin",
  icon: "client/icon.svg",
  // Its data is the network's backups: one schedule for everyone.
  own: "network",
  migrations: MIGRATIONS,
  database: Backups,
  environment: ENVIRONMENT,
  requires: { notifications: "to tell you when a backup couldn't be made" },
  hooks: [
    {
      name: "changing",
      kind: "collect",
      description:
        "What of the bucket an app may be changing as a backup reads it, a blob at a time, as soft-delete erases " +
        "what was deleted: key prefixes, each ending in `/`. A backup leaves out every prefix named as it begins " +
        "or as it ends, so it never holds part of one.",
    },
  ],
  // Backups is a section of Settings, for the network's owners, who alone see and change them.
  settings: [{ in: "settings", name: "Backups", component: "backups", icon: "client/icon.svg", group: "system", order: 1, badge: "badge", owner: true }],
});

type Db = Env<"DB" | "ENVIRONMENT" | "FETCH" | "ARTIFACTS">;
/** `env.DB` with Backups' own methods: a handler's `env` type doesn't carry its `Actor` class through `query` and `mutation`. */
const actor = (env: Env<"DB">) => env.DB as Database<Backups>;

async function owner(ctx: CallContext) {
  // Whoever asks stays who they are; Backups' data is the network's whoever asks (`own: "network"`), so what's checked is that they own it.
  if (!(await ctx.owns("network"))) throw new RefusedError("Only the network's owners can see and change its backups.");
}

const backup = {
  type: "object",
  properties: {
    name: { type: "string", description: "What restore's backup takes" },
    at: { type: "integer", description: "When it began, in milliseconds since 1970" },
    took: { type: "integer", description: "In milliseconds" },
    blobs: { type: "integer" },
    bytes: { type: "integer" },
    sent: { type: "integer", description: "How many objects it sent, new" },
    sent_bytes: { type: "integer" },
  },
  required: ["name", "at", "took", "blobs", "bytes", "sent", "sent_bytes"],
} as const;

// A backup just made, how many older ones went by the rule of what's kept, and how many objects that no backup holds
// were removed, from a backup that was cut short.
const made = {
  type: "object",
  properties: { ...backup.properties, gone: { type: "integer" }, orphans: { type: "integer" } },
  required: [...backup.required, "gone", "orphans"],
} as const satisfies ObjectSchema;

export const status = query({
  description:
    "How backups stand: when the last finished, how big they are, how long it took, the backups and what's wrong if anything is; how often they're made; and which are kept",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      every: { type: "string", enum: ["hour", "day", "week", "never"], description: "How often backups are made" },
      retention: { type: "string", description: "Which backups are kept" },
      where: { type: "string", description: "Its storage and bucket" },
      size: { type: "integer", description: "How much it holds, in bytes" },
      snapshots: {
        type: "object",
        description: "The Actors' R2 snapshots (`*/workers/snapshot`, and the versions it points at) held in the newest backup",
        properties: { count: { type: "integer" }, bytes: { type: "integer" } },
        required: ["count", "bytes"],
      },
      last: { anyOf: [backup, { type: "null" }], description: "The newest backup" },
      backups: { type: "array", items: backup, description: "Newest first" },
      overdue: { type: "boolean", description: "No backup has finished within its schedule and a day" },
      state: {
        type: "string",
        enum: ["never", "backing_up", "backed_up", "failed", "changed", "interrupted"],
        description:
          "never backed up; backing up now; backed up; the last backup failed; what's there was changed since it was sent; or the last backup was cut short, as by its server restarting",
      },
      running: {
        anyOf: [{ type: "object", properties: { at: { type: "integer" }, machine: { type: ["string", "null"] } } }, { type: "null" }],
        description: "The backup under way, or the one cut short: when it began, and the machine running it",
      },
      problem: {
        anyOf: [{ type: "object", properties: { at: { type: "integer" }, kind: { type: "string", enum: ["backup", "check"] }, text: { type: "string" } } }, { type: "null" }],
        description: "What's wrong, if anything: for a backup that failed, when it first failed, as each try fails the same way",
      },
    },
    required: ["every", "retention", "where", "size", "last", "backups", "overdue", "state", "running", "problem"],
  },
  async handler(_args, env: Db, ctx) {
    await owner(ctx);
    const sql = env.DB.sql;
    const standing = await actor(env).standing();
    const backups = sql.exec<{ name: string; at: number; took: number; blobs: number; bytes: number; sent: number; sent_bytes: number }>(
      "select name, at, took, blobs, bytes, sent, sent_bytes from backups order by at desc",
    ).toArray();
    const size = sql.exec<{ size: number }>("select (select coalesce(sum(stored), 0) from objects) + (select coalesce(sum(stored), 0) from backups) as size").one().size;
    const snapshots = sql.exec<{ count: number; bytes: number }>("select coalesce(sum(key like '%/workers/snapshot'), 0) as count, coalesce(sum(size), 0) as bytes from blobs where key like '%/workers/snapshot' or key like '%/workers/snapshots/%'").one();
    return {
      every: (sql.exec<{ value: string }>("select value from settings where name = 'every'").toArray()[0]?.value ?? "day") as "hour" | "day" | "week" | "never",
      retention: RETENTION,
      where: storage(env).where,
      size,
      snapshots,
      last: backups[0] ?? null,
      backups,
      overdue: standing.overdue,
      state: standing.state,
      running: standing.run && { at: standing.run.at, machine: standing.run.server },
      problem: standing.problem,
    };
  },
});

export const badge = query({
  description:
    "1 when backups need you, the red count on Backups in Settings: backups have kept failing for 10 minutes, or none finished within its schedule and a day",
  args: { type: "object", properties: {} },
  returns: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] },
  // Settings asks for whoever opens it: the count is for the network's owners, who alone see Backups.
  async handler(_args, env: Db, ctx) {
    return { count: (await ctx.owns("network")) && (await actor(env).standing()).needs ? 1 : 0 };
  },
});

export const now = mutation({
  description:
    "Backs up now, and answers when it's done with what was sent. A backup that's under way already isn't made again: it's said under `running`, with its progress",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      backup: { anyOf: [made, { type: "null" }], description: "The backup made, or null where one is under way" },
      running: {
        anyOf: [
          {
            type: "object",
            properties: {
              at: { type: "integer", description: "When it began" },
              machine: { type: ["string", "null"], description: "The machine running it" },
              blobs: { type: "integer", description: "How many blobs it has listed so far" },
            },
            required: ["at", "machine", "blobs"],
          },
          { type: "null" },
        ],
        description: "The backup under way, begun before this call, which carries on",
      },
    },
    required: ["backup", "running"],
  },
  changes: ["status", "badge"],
  taskSupport: "optional",
  async handler(_args, env: Db, ctx) {
    await owner(ctx);
    const done = await actor(env).backUp();
    if (done !== "running") return { backup: done, running: null };
    const run = (await actor(env).standing()).run!;
    return { backup: null, running: { at: run.at, machine: run.server, blobs: run.listed } };
  },
});

export const schedule_ = mutation({
  name: "schedule",
  description: "Sets how often backups are made: every hour, day or week, or never but when asked",
  args: { type: "object", properties: { every: { type: "string", enum: ["hour", "day", "week", "never"] } }, required: ["every"] },
  returns: { type: "object", properties: { every: { type: "string" } }, required: ["every"] },
  changes: ["status", "badge"],
  // How often is kept in the storage too, where a restore of the network, which brings back none of this app's own
  // database, has it read back (`run.ts`, `recover`).
  async handler(args, env: Db, ctx) {
    await owner(ctx);
    await storage(env).put("settings/every", args.every);
    env.DB.sql.exec("insert or replace into settings (name, value) values ('every', ?)", args.every);
    return { every: args.every };
  },
});

export const check = mutation({
  description: "Reads the newest backup back whole and compares every object with what was sent",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    description: "A backup that isn't as it was sent fails the call",
    properties: {
      backup: { type: ["string", "null"], description: "The backup read back, or null where there's none yet" },
      objects: { type: "integer" },
      bytes: { type: "integer" },
      took: { type: "integer", description: "In milliseconds" },
    },
    required: ["backup"],
  },
  changes: ["status", "badge"],
  taskSupport: "optional",
  async handler(_args, env: Db, ctx) {
    await owner(ctx);
    return checked({ sql: env.DB.sql, progress: (message) => ctx.progress(message) }, storage(env));
  },
});

export const restore = mutation({
  description:
    "Brings back what a backup holds under `blobs` that's gone from the network, such as one person's or one app's data, or a file. It changes nothing that's there",
  args: {
    type: "object",
    properties: {
      backup: { type: "string", description: "Which backup, as `status` lists them. The newest if left out" },
      blobs: {
        type: "string",
        description: "What to bring back, by how its blobs' names start: users/alice/ for a person, users/alice/own/notes/ for what one app keeps for them, or one blob's whole name",
      },
    },
    required: ["blobs"],
  },
  returns: {
    type: "object",
    properties: {
      backup: { type: "string", description: "The backup it came from" },
      restored: { type: "array", items: { type: "string" }, description: "The blobs brought back" },
      bytes: { type: "integer", description: "How much was brought back" },
      there: { type: "integer", description: "How many were there already, unchanged" },
      took: { type: "integer", description: "In milliseconds" },
    },
    required: ["backup", "restored", "bytes", "there", "took"],
  },
  changes: [],
  taskSupport: "optional",
  async handler(args, env: Db, ctx) {
    await owner(ctx);
    return restored(env.ARTIFACTS, storage(env), args.backup, args.blobs);
  },
});

export const due = mutation({
  description:
    "Backs up if its time has come, carries on a backup cut short, and tries again one that failed. The clock calls it every hour, and every minute while a backup is under way or has failed",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      backup: { anyOf: [made, { type: "null" }], description: "The backup made, or null where none was due, or it failed or is under way" },
      failed: { type: "boolean", description: "It couldn't back up, which status says why" },
      running: { type: "boolean", description: "A backup is under way already" },
    },
    required: ["backup", "failed", "running"],
  },
  changes: ["status", "badge"],
  async handler(_args, env: Db, ctx) {
    if (ctx.caller.kind !== "housekeeping") await owner(ctx);
    return actor(env).due();
  },
});

export const hourly = schedule({ cron: "0 * * * *", description: "Backs up when it's due", handler: async (env: Env<"DB">) => void (await actor(env).due()) });
