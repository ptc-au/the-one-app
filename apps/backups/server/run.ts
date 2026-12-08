// Backing up the network's bucket to its storage, checking what's there, and restoring from it.
//
// A backup is made in Backups' Actor, the one database for the network, so one is under way at a time: `#running`, in
// its memory, says whether this holder of it is making one, and the row of `run` that one is under way at all. A row
// with nothing running is a backup cut short, as by its holder stopping, which the next carries on from where it got
// to: the Actor's alarm asks every minute while there's one (`index.ts`).
//
// `blobs` is the bucket as the newest backup listed it: each blob's key, its tag (R2's etag, the same while the blob
// is), and the object of the storage that holds it. A backup lists the bucket a page at a time, in order, and reads only
// the blobs whose tag isn't the one `blobs` has, as restic reads only files whose metadata changed. It sends each it
// reads that the storage hasn't been sent before, by what's in it, as an object of its own (`objects/<random>`), and
// keeps what each page changed in one turn, with how far the walk got, so one cut short reads and lists only the rest.
// Then it sends the backup's list of blobs, `backups/<at>`, as `one restore` reads it.
//
// A database is a snapshot and a log after it, where a snapshot is written whole and the log only added to, entries
// before the older of the newest two snapshots removed (`core/runtime/src/database/storage.rs`). So the logs and the
// snapshots are listed in a pass of their own, after everything else: the backup holds each database as it was at some
// moment, whatever was written meanwhile. It leaves out what the servers make again when it's missing (`remade`), this
// app's own data (which the storage holds itself, in its lists: `recover`).
//
// Old backups go by the rule `index.ts` says, and with them the objects no kept backup holds, which `held` says with
// no list read (`hold`): runs of backups in a row that hold each object. An object sent but not yet kept here as a
// backup was cut short or failed stays in the storage, held by none, until it's older than any backup that could still
// keep it, and the next prune lists the storage's objects for it (`orphans`).
import { type Artifacts, RefusedError, type SqlStorage } from "one";
import { digest, hashed, type Storage } from "./storage.ts";

export const MIGRATIONS = [
  "create table settings (name text primary key, value text not null)",
  `create table backups (name text primary key, at integer not null, took integer not null, blobs integer not null, bytes integer not null,
     sent integer not null, sent_bytes integer not null, stored integer not null, digest text not null)`,
  "create index backups_by_at on backups (at)",
  "create table objects (object text primary key, sha256 text not null, stored integer not null)",
  "create index objects_by_content on objects (sha256)",
  "create table held (object text not null, first integer not null, last integer)",
  "create index held_by_object on held (object)",
  "create table problem (id integer primary key check (id = 1), at integer not null, kind text not null, text text not null)",
  "create table told (id integer primary key check (id = 1), at integer not null)",
  // The backup under way: where, when it began, whether it has made its list (then it's only pruned), and, from when
  // the first of those that carried on from each other began, how many blobs it has listed and sent.
  `create table run (id integer primary key check (id = 1), server text not null, at integer not null, made integer not null default 0,
     first integer not null, listed integer not null default 0, sent integer not null default 0, sent_bytes integer not null default 0)`,
  "create table blobs (key text primary key, tag text not null, object text not null, size integer not null, sha256 text not null, pass text not null)",
  "create table checked (backup text not null, object text primary key, bytes integer not null, digest text, began integer not null)",
  "create index blobs_by_object on blobs (object)",
  // How many blobs a backup holds under each group of keys (`group`), as a JSON object: what `fell` compares.
  "alter table backups add column groups text",
];

// How many blobs a page of the bucket's listing holds, and how many of those are read from the bucket at once: it's
// the round trips that cost. Whatever goes over every blob goes a page at a time too, each in a turn of its own: the
// runtime stops a step that runs 50 ms without an `await`, which SQLite takes for some 10,000 rows.
const PAGE = 1000;
// How many changed blobs are read, hashed, uploaded, and committed to SQLite at once, and how many changed blobs a
// single Worker invocation reads before yielding cleanly to a 1-second alarm with a fresh subrequest budget.
const READ_BATCH = 200;
const STEP_BLOBS = 2_000;
const READS = 8;
// How many objects are sent to the storage at once, and how big a blob is that's read again to send, rather than held
// whole, so a Durable Object's memory stays bounded.
const UPLOADS = 4;
const WHOLE = 2_000_000;
// How often a walk keeps how far it got when no page changed anything, so a cut-short one lists little again.
const FLUSH = 60_000;
// How much older than the backup that's pruning an object nothing keeps has to be, to be an orphan of one that's over.
const ORPHANED = 3_600_000;
// How many objects that no backup holds are removed from the storage at once, before they're forgotten here.
const FORGOTTEN = 10_000;
const STORAGE = "The network's storage";

/** What a backup reaches, which a check fakes. */
export interface Reach {
  readonly sql: SqlStorage;
  readonly artifacts: Pick<Artifacts, "list" | "get" | "head" | "put" | "remade">;
  /** The network's storage, opened as a backup begins: its keys may be missing. */
  storage(): Storage;
  /** This app's own data, which a backup leaves out. */
  readonly own: string;
  /** This server, where a backup runs. */
  readonly server: string;
  progress(message: string): void;
  /** A backup's list of blobs (its bytes) as pages of `page` blobs in JSON, how many and their size. */
  split(data: Uint8Array, page: number): Promise<{ pages: string[]; blobs: number; bytes: number }>;
}

export interface Made {
  name: string;
  at: number;
  took: number;
  blobs: number;
  bytes: number;
  sent: number;
  sent_bytes: number;
}

type Blob = { key: string; tag: string; object: string; size: number; sha256: string };

/** The part of a key a backup counts its blobs by: `users/<name>/made/<app>`, `network/own/<app>`, that is four parts under a person or a group and three elsewhere. */
export const group = (key: string) => key.split("/").slice(0, /^(users|groups)\//.test(key) ? 4 : 3).join("/");

/** How many blobs a group holds to be kept in a backup's counts, and how many it loses between backups to be named in `fell`. */
const FALL = 100;
const NAMED = 5;

/** The groups that fell most from backup `before` to backup `now` (JSON objects of group to blobs), as `<group> <before> → <now>`, or `null` where none fell by `FALL` blobs. */
export function fell(before: string | null, now: string | null): string | null {
  if (!before || !now) return null;
  const was = JSON.parse(before) as Record<string, number>;
  const is = JSON.parse(now) as Record<string, number>;
  const lost = Object.entries(was)
    .map(([name, count]) => ({ name, count, now: is[name] ?? 0 }))
    .filter((one) => one.count - one.now >= FALL)
    .sort((a, b) => b.count - b.now - (a.count - a.now))
    .slice(0, NAMED);
  return lost.length ? lost.map((one) => `${one.name} ${one.count} → ${one.now}`).join("; ") : null;
}

/** Whether a key is an Actor's R2 snapshot (`workers/snapshot`, which points at its versions, `workers/snapshots/<time>`) or a database's log/snapshot, which are listed last. */
const logged = (key: string) => /\/(log|snapshot)\/\d+$|\/workers\/snapshot$|\/workers\/snapshots\/\d+$/.test(key);
const marks = (values: readonly unknown[]) => JSON.stringify(values);
// The highest a key or an object's name sorts.
const END = "\u{10FFFF}";
/** Waits for a turn of its own, so what comes next is a step of its own. */
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Runs `work` over `items`, `at` at once, keeping their order. */
async function pool<T, R>(items: readonly T[], at: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(at, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i]);
    }
  }));
  return out;
}

const random = () => [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** Whether an error is Cloudflare Workers' per-invocation subrequest limit, which continues cleanly in the next alarm. */
const isSubrequestLimit = (error: unknown) => /too many subrequests/i.test((error as Error)?.message ?? String(error));

export class Run {
  readonly reach: Reach;
  /** The backup this holder is making, if any: gone with it, as the row of `run` isn't. */
  #running: Promise<(Made & { gone: number; orphans: number }) | "continuing"> | null = null;

  constructor(reach: Reach) {
    this.reach = reach;
  }

  get sql() {
    return this.reach.sql;
  }

  running() {
    return this.#running !== null;
  }

  setting(name: string): string | null {
    return this.sql.exec<{ value: string }>("select value from settings where name = ?", name).toArray()[0]?.value ?? null;
  }

  set(name: string, value: string | number) {
    this.sql.exec("insert into settings (name, value) values (?, ?) on conflict (name) do update set value = excluded.value", name, String(value));
  }

  /** Backs up now, and says what was sent, `"running"` where this holder is making one already, or `"continuing"` when it yielded for the next alarm. A failure is kept as the problem. */
  now(): Promise<(Made & { gone: number; orphans: number }) | "running" | "continuing"> {
    if (this.#running) return Promise.resolve("running");
    this.#running = this.#backUp().finally(() => (this.#running = null));
    return this.#running;
  }

  /** Keeps a failure as the problem: its time stays that of the first of the tries that failed in a row; a check's is replaced. */
  failed(began: number, text: string) {
    this.sql.exec(
      `insert into problem (id, at, kind, text) values (1, ?, 'backup', ?)
       on conflict (id) do update set kind = 'backup', text = excluded.text, at = case when problem.kind = 'backup' then problem.at else excluded.at end`,
      began,
      text,
    );
  }

  async #backUp() {
    const began = Date.now();
    let opened: Storage;
    try {
      opened = this.reach.storage();
    } catch (error) {
      this.failed(began, (error as Error).message);
      throw new Error(`Couldn't back up: ${(error as Error).message}`);
    }
    // One there already was cut short: it's carried on, and one that made its list is only pruned.
    const was = this.sql.exec<{ made: number }>("select made from run").toArray()[0];
    if (was) this.sql.exec("update run set server = ?, at = ?", this.reach.server, began), this.set("cut", began);
    else this.sql.exec("insert into run (id, server, at, first) values (1, ?, ?, ?)", this.reach.server, began, began);
    try {
      const made = was?.made ? this.latest() : await this.make(opened, began);
      if (made === "continuing") {
        this.sql.exec("update run set at = ?", Date.now());
        return "continuing";
      }
      const [gone, orphans] = await this.prune(opened, began);
      this.sql.exec("delete from run");
      return { ...made, gone, orphans };
    } catch (error) {
      if (isSubrequestLimit(error)) {
        // Carry on in the next Worker invocation (alarm) with a fresh subrequest budget; keep `run` and progress intact.
        this.sql.exec("update run set at = ?", Date.now());
        return "continuing";
      }
      const text = (error as Error).message;
      this.failed(began, text);
      this.set("cut", began);
      this.sql.exec("delete from run where made = 0");
      throw new Error(`Couldn't back up: ${text}`);
    }
  }

  /** The newest backup. */
  latest(): Made {
    const row = this.sql.exec("select name, at, took, blobs, bytes, sent, sent_bytes from backups order by at desc limit 1").one();
    return row as unknown as Made;
  }

  /** Makes a backup of the bucket as it is: its list, sent to the storage, and kept here. */
  async make(opened: Storage, began: number): Promise<Made | "continuing"> {
    await this.recover(opened);
    const budget = { read: 0 };
    if ((await this.walk(opened, "other", budget)) === "continuing") return "continuing";
    if ((await this.walk(opened, "log", budget)) === "continuing") return "continuing";
    const parts: string[] = [];
    let blobs = 0;
    let bytes = 0;
    const groups = new Map<string, number>();
    for (let after = ""; after !== END; await turn()) {
      const end = this.nth("select key as at from blobs where key > ? order by key", after);
      const page = this.sql
        .exec<{ part: string; n: number; bytes: number }>(
          `select json_group_array(json_object('key', key, 'tag', tag, 'object', object, 'size', size, 'sha256', sha256)) as part,
             count(*) as n, coalesce(sum(size), 0) as bytes
           from (select * from blobs where key > ? and key <= ? order by key)`,
          after, end,
        )
        .one();
      if (page.n) parts.push(page.part.slice(1, -1));
      for (const { key } of this.sql.exec<{ key: string }>("select key from blobs where key > ? and key <= ? order by key", after, end).toArray()) {
        groups.set(group(key), (groups.get(group(key)) ?? 0) + 1);
      }
      blobs += page.n;
      bytes += page.bytes;
      after = end;
    }
    const list = new TextEncoder().encode(`{"at":${began},"blobs":[${parts.join(",")}]}`);
    const name = String(began).padStart(16, "0");
    await opened.put(`backups/${name}`, list, list.length);
    const sum = await digest(list);
    await this.hold(began);
    const run = this.sql.exec<{ first: number; sent: number; sent_bytes: number }>("select first, sent, sent_bytes from run").one();
    const made = { name, at: began, took: Date.now() - run.first, blobs, bytes, sent: run.sent, sent_bytes: run.sent_bytes };
    this.sql.exec(
      "insert into backups (name, at, took, blobs, bytes, sent, sent_bytes, stored, digest, groups) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      name, began, made.took, made.blobs, made.bytes, made.sent, made.sent_bytes, list.length, sum,
      JSON.stringify(Object.fromEntries([...groups].filter(([, count]) => count >= FALL))),
    );
    this.set("held", began);
    this.sql.exec("delete from problem");
    this.sql.exec("delete from settings where name like 'walked:%'");
    this.sql.exec("update run set made = 1");
    return made;
  }

  /**
   * Lists the bucket from where this pass last got to, a page at a time, and backs up the blobs of `pass` it lists: what
   * `blobs` has with the same tag, and an object the storage still holds, isn't read again. What each page changed is
   * kept in one turn, with how far it got: rows for what's new or changed, and none for what's gone from the page's range.
   */
  async walk(opened: Storage, pass: "log" | "other", budget = { read: 0 }): Promise<"done" | "continuing"> {
    if (this.setting(`walked:${pass}`) === END) return "done";
    const skip = [this.reach.own, ...this.reach.artifacts.remade];
    let after = this.setting(`walked:${pass}`) ?? "";
    let kept = Date.now();
    for (;;) {
      const page = await this.reach.artifacts.list({ startAfter: after || undefined, limit: PAGE });
      const listed = page.objects.map((one) => one.key);
      const mine = page.objects.filter((one) => logged(one.key) === (pass === "log") && !skip.some((prefix) => one.key.startsWith(prefix)));
      const known = new Map(
        this.sql
          .exec<{ key: string; tag: string }>(
            "select b.key, b.tag from blobs b join objects o on o.object = b.object and o.sha256 = b.sha256 where b.key in (select value from json_each(?))",
            marks(mine.map((one) => one.key)),
          )
          .toArray()
          .map((row) => [row.key, row.tag]),
      );
      const changed = mine.filter((one) => known.get(one.key) !== one.etag);
      const run = this.sql.exec<{ listed: number }>("select listed from run").one();
      this.reach.progress(`Backing up: ${run.listed + mine.length} blobs listed`);
      let readCount = 0;
      for (let at = 0; at < changed.length; at += READ_BATCH) {
        const batch = changed.slice(at, at + READ_BATCH);
        const [read, sent] = await this.read(opened, batch);
        readCount += read.length;
        budget.read += batch.length;
        if (sent.length) {
          this.sql.exec("insert or ignore into objects (object, sha256, stored) select value->>'object', value->>'sha256', value->>'size' from json_each(?)", marks(sent));
          this.sql.exec("update run set sent = sent + ?, sent_bytes = sent_bytes + ?", sent.length, sent.reduce((all, one) => all + one.size, 0));
        }
        if (read.length) {
          this.sql.exec(
            "insert or replace into blobs (key, tag, object, size, sha256, pass) select value->>'key', value->>'tag', value->>'object', value->>'size', value->>'sha256', ? from json_each(?)",
            pass, marks(read),
          );
        }
        // Yield cleanly before approaching Workers' per-invocation subrequest limit so progress stays saved and status stays responsive.
        if (budget.read >= STEP_BLOBS && at + READ_BATCH < changed.length) return "continuing";
      }

      const last = listed.at(-1);
      const end = page.truncated ? last! : "\u{10FFFF}";
      // What's gone: rows of this pass in the page's range that it doesn't list.
      const gone = this.sql.exec<{ n: number }>(
        "select count(*) as n from blobs where pass = ? and key > ? and key <= ? and key not in (select value from json_each(?))",
        pass, after, end, marks(listed),
      ).one().n;
      if (readCount || gone || Date.now() - kept >= FLUSH || !page.truncated) {
        if (gone) this.sql.exec("delete from blobs where pass = ? and key > ? and key <= ? and key not in (select value from json_each(?))", pass, after, end, marks(listed));
        this.sql.exec("update run set listed = listed + ?", mine.length);
        this.set(`walked:${pass}`, page.truncated ? last! : END);
        kept = Date.now();
      } else this.sql.exec("update run set listed = listed + ?", mine.length);
      if (!page.truncated) return "done";
      if (budget.read >= STEP_BLOBS) return "continuing";
      after = last!;
    }
  }

  /** Reads each of `blobs` from the bucket, hashes it, and sends what the storage doesn't have: the blobs read, and the objects sent. */
  async read(opened: Storage, blobs: readonly { key: string; etag: string; size: number }[]): Promise<[Blob[], { object: string; sha256: string; size: number }[]]> {
    const got = await pool(blobs, READS, async (one) => {
      const blob = await this.reach.artifacts.get(one.key);
      // One removed since it was listed isn't there to back up.
      if (!blob) return null;
      // One that fits is read whole and hashed by WebCrypto, off the JavaScript thread. A big one is hashed a part at a
      // time, each in a turn of its own: reading it whole copies it into the isolate in one step, which the runtime stops
      // past 50 ms (PTC, 6 Dec: one blob that size ended every backup).
      if (blob.size > WHOLE) return { key: one.key, tag: blob.etag, size: blob.size, sha256: (await hashed(blob.body!)).sha256, data: null };
      const data = await blob.arrayBuffer();
      return { key: one.key, tag: blob.etag, size: blob.size, sha256: await digest(data), data };
    });
    const present = got.filter((one) => one !== null);
    const known = new Map(
      this.sql
        .exec<{ sha256: string; object: string }>("select sha256, object from objects where sha256 in (select value from json_each(?))", marks(present.map((one) => one.sha256)))
        .toArray()
        .map((row) => [row.sha256, row.object]),
    );
    const sending: (typeof present[number] & { object: string })[] = [];
    const read = present.map((one) => {
      let object = known.get(one.sha256);
      if (!object) known.set(one.sha256, (object = random())), sending.push({ ...one, object });
      return { key: one.key, tag: one.tag, object, size: one.size, sha256: one.sha256 };
    });
    await pool(sending, UPLOADS, async (one) => {
      // A big one is read again, its bytes passed from the bucket to the storage without coming here.
      const body = one.data ?? (await this.reach.artifacts.get(one.key))?.body;
      if (!body) throw new Error(`${one.key} was removed as it was backed up`);
      await opened.put(`objects/${one.object}`, body, one.size);
    });
    return [read, sending.map((one) => ({ object: one.object, sha256: one.sha256, size: one.size }))];
  }

  /**
   * What this app keeps of the storage, the storage holds itself, in its backups' lists and `settings/every`. Where none
   * of it is here, as after a restore of the network, it's read back from there first, so a backup sends nothing again
   * and prunes nothing a backup holds: which backups there are and the objects they hold, and `blobs` from the newest.
   * Where only `blobs` is missing, it's read from the newest list.
   */
  async recover(opened: Storage) {
    const backups = this.sql.exec<{ name: string; digest: string }>("select name, digest from backups order by at").toArray();
    const empty = this.sql.exec<{ n: number }>("select count(*) as n from blobs").one().n === 0;
    if (backups.length && !empty) return;
    const lists = async (name: string, sum?: string) => {
      const answer = await opened.get(`backups/${name}`);
      if (!answer) throw new Error(`${STORAGE} doesn't have backup ${name}'s list of blobs`);
      const data = new Uint8Array(await answer.arrayBuffer());
      const got = await digest(data);
      if (sum && got !== sum) throw new Error(`${STORAGE} doesn't have backup ${name}'s list of blobs as it was sent`);
      return { data, sum: got, ...(await this.reach.split(data, PAGE)) };
    };
    // `blobs` as a list has them, a page a turn. A database's log entry or snapshot (`logged`) is its key's last part,
    // all digits, after `log/` or `snapshot/`. A tag is the bucket's `etag`, without the quotes One Core's lists kept
    // S3's ETag in, or every blob would look changed.
    const fill = async (list: string[]) => {
      this.sql.exec("delete from blobs");
      for (const page of list) {
        await turn();
        this.sql.exec(
          `insert or replace into blobs (key, tag, object, size, sha256, pass)
           select value->>'key', trim(value->>'tag', '"'), value->>'object', value->>'size', value->>'sha256',
             case when value->>'key' like '%/workers/snapshot' or value->>'key' like '%/workers/snapshots/%' or (rtrim(value->>'key', '0123456789') != value->>'key'
               and (rtrim(value->>'key', '0123456789') glob '*/log/' or rtrim(value->>'key', '0123456789') glob '*/snapshot/')) then 'log' else 'other' end
           from json_each(?)`,
          page,
        );
      }
    };
    if (backups.length) return fill((await lists(backups.at(-1)!.name, backups.at(-1)!.digest)).pages);
    else {
      const every = await opened.get("settings/every");
      if (every) this.set("every", await every.text());
      const names: string[] = [];
      for await (const one of opened.list("backups/")) names.push(one.name.slice("backups/".length));
      // What was sent before may have orphans beside it, which nothing here says were looked for.
      if (names.length) this.set("cut", Date.now());
      for (const [n, name] of names.entries()) {
        this.reach.progress(`Reading backup ${n + 1} of ${names.length} back from the network's storage`);
        const list = await lists(name);
        for (const page of list.pages) {
          await turn();
          this.sql.exec("insert or ignore into objects (object, sha256, stored) select value->>'object', value->>'sha256', value->>'size' from json_each(?)", page);
        }
        // What each holds is kept from `blobs`, as the list has them, then the backup, the last for each.
        await fill(list.pages);
        await this.hold(Number(name), []);
        this.set("held", Number(name));
        this.sql.exec(
          "insert or ignore into backups (name, at, took, blobs, bytes, sent, sent_bytes, stored, digest) values (?, ?, 0, ?, ?, 0, 0, ?, ?)",
          name, Number(name), list.blobs, list.bytes, list.data.length, list.sum,
        );
      }
    }
  }

  /** The `PAGE`th of what `query` (its rows' `at`, in order, after `?`) gives, or `END` where it gives fewer. */
  nth(query: string, after: string): string {
    return this.sql.exec<{ at: string }>(`${query} limit 1 offset ?`, after, PAGE - 1).toArray()[0]?.at ?? END;
  }

  /**
   * Keeps that the backup that began `at` holds the objects of `blobs`, as the next after
   * the one `held` names, which the caller sets to `at` in the turn this ends in: a run of backups that hold it begins
   * for each object the one before didn't hold, and ends with that one for each it held that this doesn't. It goes a
   * range of objects a turn; one cut short is done again whole by the next, which finds what it did done.
   */
  async hold(at: number) {
    const before = this.setting("held");
    for (let after = ""; after !== END; ) {
      const end = [
        this.nth("select object as at from held where last is null and object > ? order by object", after),
        this.nth("select object as at from blobs where object > ? order by object", after),
      ].sort()[0]!;
      const holds = `select object from blobs where object > ?2 and object <= ?3`;
      if (before) this.sql.exec(`update held set last = ?1 where last is null and object > ?2 and object <= ?3 and object not in (${holds})`, Number(before), after, end);
      this.sql.exec(
        `insert into held (object, first) select distinct object, ?1 from (${holds})
         where object not in (select object from held where last is null and object > ?2 and object <= ?3)`,
        at, after, end,
      );
      after = end;
      if (after !== END) await turn();
    }
  }

  /**
   * Removes the backups the rule doesn't keep, and any list in the storage of none it keeps, then the objects no kept
   * backup holds, as `held` says. Then, once a backup cut short or failed is older than any that could still keep what
   * it sent, the objects nothing keeps. An object is removed from the storage before it's forgotten here, so one cut
   * short in between is removed again by the next. Gives how many backups went, and how many orphans.
   */
  async prune(opened: Storage, began: number): Promise<[number, number]> {
    const backups = this.sql.exec<{ name: string; at: number }>("select name, at from backups order by at desc").toArray();
    const kept = new Set(retained(backups, Date.now()).map((one) => one.name));
    const gone = backups.filter((one) => !kept.has(one.name));
    const lists: string[] = [];
    for await (const one of opened.list("backups/")) if (!kept.has(one.name.slice("backups/".length))) lists.push(one.name);
    await opened.remove(lists);
    this.reach.progress("Pruning: removing what no backup holds");
    const holds = "select 1 from backups where backups.at >= held.first and (held.last is null or backups.at <= held.last)";
    for (const one of gone) this.sql.exec("delete from backups where name = ?", one.name);
    const unheld = this.sql.exec<{ object: string }>(`select object from objects where not exists (select 1 from held where held.object = objects.object and exists (${holds}))`).toArray().map((row) => row.object);
    for (let at = 0; at < unheld.length; at += FORGOTTEN) {
      const some = unheld.slice(at, at + FORGOTTEN);
      await opened.remove(some.map((object) => `objects/${object}`));
      this.sql.exec("delete from objects where object in (select value from json_each(?))", marks(some));
    }
    this.sql.exec(`delete from held where not exists (${holds})`);
    const cut = this.setting("cut");
    const orphans = cut && Number(cut) < began - ORPHANED ? await this.orphans(opened, began, cut) : 0;
    return [gone.length, orphans];
  }

  /** Removes the storage's objects older than `ORPHANED` before the backup that `began` that nothing keeps. Gives how many. */
  async orphans(opened: Storage, began: number, cut: string) {
    this.reach.progress("Pruning: looking for objects nothing records");
    let orphans = 0;
    const page: string[] = [];
    const sweep = async () => {
      const recorded = new Set(this.sql.exec<{ object: string }>("select object from objects where object in (select value from json_each(?))", marks(page)).toArray().map((row) => row.object));
      const orphaned = page.filter((object) => !recorded.has(object));
      await opened.remove(orphaned.map((object) => `objects/${object}`));
      orphans += orphaned.length;
      page.length = 0;
    };
    for await (const one of opened.list("objects/")) {
      if (one.modified >= began - ORPHANED) continue;
      page.push(one.name.slice("objects/".length));
      if (page.length === PAGE) await sweep();
    }
    await sweep();
    this.sql.exec("delete from settings where name = 'cut' and value = ?", cut);
    return orphans;
  }
}

/**
 * The backups kept, of `backups` newest first, at `now`: every one for a day, then the newest of each day for a week,
 * of each ISO week for a month, and of each month for a year. The newest is always kept.
 */
export function retained<T extends { at: number }>(backups: readonly T[], now: number): T[] {
  const day = 86_400_000;
  const seen = new Set<string>();
  const kept = backups.filter((backup) => {
    const date = new Date(backup.at);
    const age = now - backup.at;
    const group =
      age < day ? `each ${backup.at}`
      : age < 7 * day ? `day ${date.toISOString().slice(0, 10)}`
      : age < 31 * day ? `week ${isoWeek(date)}`
      : age < 365 * day ? `month ${date.toISOString().slice(0, 7)}`
      : null;
    if (!group || seen.has(group)) return false;
    seen.add(group);
    return true;
  });
  return backups.length ? [...new Set([backups[0], ...kept])] : [];
}

/** A day's ISO 8601 week, as `<year>-<week>`. */
function isoWeek(date: Date) {
  const thursday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 3 - ((date.getUTCDay() + 6) % 7)));
  const first = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
  return `${thursday.getUTCFullYear()}-${1 + Math.round((thursday.getTime() - first.getTime()) / 86_400_000 / 7 - ((first.getUTCDay() + 6) % 7 - 3) / 7)}`;
}

/** The blobs a backup holds, as its list in the storage says, read back as it was sent, by its digest, or throws. */
export async function listed(opened: Storage, name: string, sum: string): Promise<Blob[]> {
  const answer = await opened.get(`backups/${name}`);
  const data = new Uint8Array(answer ? await answer.arrayBuffer() : new ArrayBuffer(0));
  if ((await digest(data)) !== sum) throw new Error(`${STORAGE} doesn't have backup ${name}'s list of blobs as it was sent`);
  return JSON.parse(new TextDecoder().decode(data)).blobs;
}

/**
 * Reads the newest backup back whole, its list and every object it holds, and compares each with what was sent. What
 * an earlier check of it read is kept (`checked`), so one cut short is carried on. What isn't as it was sent goes, here
 * and in the storage, so the next backup sends it again, and the check fails saying so.
 */
export async function check(reach: Pick<Reach, "sql" | "progress">, opened: Storage) {
  const sql = reach.sql;
  const began = Date.now();
  const backup = sql.exec<{ name: string; digest: string }>("select name, digest from backups order by at desc limit 1").toArray()[0];
  if (!backup) return { backup: null };
  let blobs: Blob[] = [];
  let listedOk = true;
  try {
    blobs = await listed(opened, backup.name, backup.digest);
  } catch {
    listedOk = false;
  }
  const held = [...new Set(blobs.map((blob) => blob.object))];
  reach.progress(`Checking: ${held.length} objects to read back`);
  sql.exec("delete from checked where backup != ?", backup.name);
  const done = sql.exec<{ object: string; bytes: number; digest: string | null; began: number }>("select object, bytes, digest, began from checked").toArray();
  const first = Math.min(began, ...done.map((one) => one.began));
  const already = new Set(done.map((one) => one.object));
  const read = [...done];
  const rest = held.filter((object) => !already.has(object));
  for (let at = 0; at < rest.length; at += 500) {
    const some = await pool(rest.slice(at, at + 500), 32, async (object) => {
      const answer = await opened.get(`objects/${object}`);
      const got = answer?.body ? await hashed(answer.body) : null;
      return { object, bytes: got?.bytes ?? 0, digest: got?.sha256 ?? null, began: first };
    });
    sql.exec(
      "insert or replace into checked (backup, object, bytes, digest, began) select ?, value->>'object', value->>'bytes', value->>'digest', ? from json_each(?)",
      backup.name, first, marks(some),
    );
    read.push(...some);
    reach.progress(`Checking: ${Math.min(at + 500 + already.size, held.length)} of ${held.length} objects read back`);
  }
  sql.exec("delete from checked");
  // Compared a page at a time, so no stretch of work runs long without a turn of its own.
  const wrong = new Set<string>();
  for (let at = 0; at < read.length; at += 500) {
    const some = read.slice(at, at + 500);
    const sent = new Map(
      sql.exec<{ object: string; sha256: string }>("select object, sha256 from objects where object in (select value from json_each(?))", marks(some.map((one) => one.object))).toArray()
        .map((row) => [row.object, row.sha256]),
    );
    for (const one of some) if (one.digest !== sent.get(one.object)) wrong.add(one.object);
    await turn();
  }
  const bytes = read.reduce((all, one) => all + one.bytes, 0);
  const took = Date.now() - first;
  const keys = blobs.filter((blob) => wrong.has(blob.object)).map((blob) => blob.key);
  if (listedOk && !keys.length) return { backup: backup.name, objects: held.length, bytes, took };
  const notAsSent =
    (listedOk ? "" : " Its list of blobs isn't as it was sent.") + (keys.length ? ` Not as sent: ${keys.slice(0, 10).join(", ")}${keys.length > 10 ? " and more" : ""}.` : "");
  await opened.remove([...wrong].map((object) => `objects/${object}`));
  for (const object of wrong) sql.exec("delete from objects where object = ?", object);
  sql.exec("insert or replace into problem (id, at, kind, text) values (1, ?, 'check', ?)", first, `${notAsSent.trim()} The next backup sends it again.`);
  throw new Error(`${STORAGE}: read back backup ${backup.name}, ${held.length} objects, ${size(bytes)}, in ${seconds(took)}.${notAsSent}`);
}

/** Brings back what backup `name` (the newest if not given) holds under `prefix` that's gone from the bucket. Changes nothing that's there. */
export async function restore(artifacts: Pick<Artifacts, "head" | "put">, opened: Storage, name: string | undefined, prefix: string) {
  const began = Date.now();
  let backup = name?.replace(/^backups\//, "");
  if (!backup) for await (const one of opened.list("backups/")) backup = one.name.slice("backups/".length);
  if (!backup) throw new RefusedError(`${STORAGE} has no backup yet.`);
  const answer = await opened.get(`backups/${backup}`);
  if (!answer) throw new RefusedError(`${STORAGE} has no backup ${backup}.`);
  const blobs = ((await answer.json()) as { blobs: Blob[] }).blobs.filter((blob) => blob.key.startsWith(prefix));
  const there = await pool(blobs, READS, async (blob) => (await artifacts.head(blob.key)) !== null);
  const gone = blobs.filter((_, n) => !there[n]);
  for (const blob of gone) {
    const object = await opened.get(`objects/${blob.object}`);
    if (!object) throw new Error(`${blob.key} is missing from the backup.`);
    if (blob.size > WHOLE && object.body) {
      if ((await hashed(object.body)).sha256 !== blob.sha256) throw new Error(`${blob.key} isn't what was backed up: the backup was changed.`);
      const again = await opened.get(`objects/${blob.object}`);
      if (!again?.body) throw new Error(`${blob.key} is missing from the backup.`);
      await artifacts.put(blob.key, again.body);
    } else {
      const data = await object.arrayBuffer();
      if ((await digest(data)) !== blob.sha256) throw new Error(`${blob.key} isn't what was backed up: the backup was changed.`);
      await artifacts.put(blob.key, data);
    }
  }
  return { backup, restored: gone.map((blob) => blob.key), bytes: gone.reduce((all, blob) => all + blob.size, 0), there: there.filter(Boolean).length, took: Date.now() - began };
}

function size(bytes: number) {
  if (bytes < 1e3) return `${bytes} bytes`;
  if (bytes < 1e6) return `${(bytes / 1e3).toFixed(1)} KB`;
  if (bytes < 1e9) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${(bytes / 1e9).toFixed(2)} GB`;
}

const seconds = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
