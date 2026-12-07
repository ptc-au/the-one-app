// Takes an Actor's database in from `data-move` (`core/runtime/src/bin/data_move.rs`) into a Durable Object's SQLite,
// as messages: `begin` (what the database is), `rows` (a table's statements), `finish` (verify it, byte for byte).
//
// A Durable Object's `move(message)` is `takeMove(this.ctx.storage, message)`. It answers for a message sent twice and
// for a move cut off and begun again, and a database that `live` says the switch has made is never touched.

type Value = null | number | string | ArrayBuffer;
type Rows = Iterable<Record<string, unknown>> & { toArray(): Record<string, unknown>[] };

/** The part of a Durable Object's storage a move uses. */
export interface Storage {
  sql: { exec(query: string, ...params: Value[]): Rows };
  transactionSync<T>(closure: () => T): T;
  setAlarm(at: number): Promise<void>;
}

interface Table {
  name: string;
  create: string;
  select: string;
  rows: number;
  sha256: string;
}
interface Manifest {
  user_version: number;
  tables: Table[];
  after: string[];
  alarm: number | null;
  schema_sha256: string;
}
type Statement = { sql: string; params?: (null | number | string | { blob: string })[] };
type Message =
  | { op: "begin"; from: string; manifest: Manifest }
  | { op: "rows"; from: string; message: { table: string; first: number; count: number; statements: Statement[] } }
  | { op: "finish"; from: string };

/** The rows a table's hashed block holds: `BLOCK` in `export.rs`. */
const BLOCK = 1024;

const STATE = "create table if not exists data_move (key text primary key, value text not null)";

export async function takeMove(storage: Storage, message: Message): Promise<Record<string, unknown>> {
  const { sql } = storage;
  sql.exec(STATE);
  const get = (key: string) => sql.exec("select value from data_move where key = ?", key).toArray()[0]?.value as string | undefined;
  const set = (key: string, value: string) =>
    sql.exec("insert into data_move (key, value) values (?, ?) on conflict (key) do update set value = excluded.value", key, value);

  if (get("live")) throw new Error("this database is live: a move never changes it");
  if (message.op === "begin") {
    const { from, manifest } = message;
    if (get("done") === from) return { done: true };
    return storage.transactionSync(() => {
      if (get("from") !== from) {
        // Not live, so what's here is an earlier copy: this one replaces it.
        for (const { name } of sql.exec("select name from sqlite_schema where type = 'table' and name not like 'sqlite_%' and name not like '_cf_%'").toArray()) {
          if (name !== "data_move") sql.exec(`drop table "${String(name).replaceAll('"', '""')}"`);
        }
        sql.exec("delete from data_move");
        for (const table of manifest.tables) sql.exec(table.create);
        set("from", from);
        set("manifest", JSON.stringify(manifest));
        for (const table of manifest.tables) set(`next:${table.name}`, "0");
      }
      const next: Record<string, number> = {};
      for (const table of manifest.tables) next[table.name] = Number(get(`next:${table.name}`));
      return { next };
    });
  }
  if (get("from") !== message.from) throw new Error("this isn't the move that began");
  if (message.op === "rows") {
    const { table, first, count, statements } = message.message;
    const next = Number(get(`next:${table}`));
    if (first < next) return { next }; // taken already
    if (first > next) throw new Error(`${table} is at row ${next}, not ${first}`);
    storage.transactionSync(() => {
      for (const { sql: query, params = [] } of statements) {
        sql.exec(query, ...params.map((p) => (p !== null && typeof p === "object" ? bytes(p.blob) : p)));
      }
      set(`next:${table}`, String(first + count));
    });
    return { next: first + count };
  }
  const manifest: Manifest = JSON.parse(get("manifest")!);
  const problems: string[] = [];
  storage.transactionSync(() => {
    if (!get("after")) {
      for (const statement of manifest.after) sql.exec(statement);
      sql.exec(`pragma user_version = ${manifest.user_version}`);
      set("after", "1");
    }
  });
  const found: Record<string, { rows: number; sha256: string }> = {};
  for (const table of manifest.tables) {
    found[table.name] = await digest(sql, table);
    if (found[table.name].rows !== table.rows || found[table.name].sha256 !== table.sha256) problems.push(table.name);
  }
  const created = sql
    .exec("select sql from sqlite_schema where sql is not null and name not like 'sqlite_%' and name not like '_cf_%' and name <> 'data_move' order by rowid")
    .toArray();
  if ((await sha256(new TextEncoder().encode(created.map((r) => `${r.sql}\0`).sort().join("")))) !== manifest.schema_sha256) problems.push("schema");
  if (problems.length > 0) return { ok: false, problems, found };
  if (manifest.alarm !== null) await storage.setAlarm(manifest.alarm);
  set("done", message.from);
  return { ok: true, found };
}

/** A table's rows and hash, as `export.rs` makes them. */
async function digest(sql: Storage["sql"], table: Table) {
  const encoder = new TextEncoder();
  const blocks: Uint8Array[] = [];
  let rows = 0;
  let block: string[] = [];
  const close = async () => blocks.push(await digestBytes(encoder.encode(block.join(""))));
  for (const row of sql.exec(table.select)) {
    block.push(`${Object.values(row)[0]}\n`);
    rows++;
    if (rows % BLOCK === 0) {
      await close();
      block = [];
    }
  }
  if (rows % BLOCK !== 0) await close();
  const all = new Uint8Array(blocks.length * 32);
  blocks.forEach((b, i) => all.set(b, i * 32));
  return { rows, sha256: hex(await digestBytes(all)) };
}

const digestBytes = async (data: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (data: Uint8Array) => hex(await digestBytes(data));
const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)).buffer;
