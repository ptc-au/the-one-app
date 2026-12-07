// Takes an Actor's database in from the server (`apps_move_data`, `core/runtime/src/database/export.rs`) into its facet's SQLite,
// as messages: `begin` (what the database is), `rows` (a table's statements), `finish` (verify it, byte for byte).
//
// An Actor's facet's `move(message)` is `takeMove(this.ctx.storage, message)`. It answers for a message sent twice and
// for a move cut off and begun again, and a database that `live` says the switch has made is never touched.


/** The rows a table's hashed block holds: `BLOCK` in `export.rs`. */
const BLOCK = 1024;

const STATE = "create table if not exists data_move (key text primary key, value text not null)";

export async function takeMove(storage, message) {
  const { sql } = storage;
  sql.exec(STATE);
  const get = (key) => sql.exec("select value from data_move where key = ?", key).toArray()[0]?.value;
  const set = (key, value) =>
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
        // A Durable Object's SQL takes no `pragma user_version`: how many migrations ran is in `migrations_ran`
        // (`facet.dynamic.js`), which also keeps a facet that starts meanwhile from running them over what's here.
        sql.exec("create table migrations_ran (ran integer not null)");
        sql.exec("insert into migrations_ran values (?)", manifest.user_version);
        set("from", from);
        set("manifest", JSON.stringify(manifest));
        for (const table of manifest.tables) set(`next:${table.name}`, "0");
      }
      const next = {};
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
  const manifest = JSON.parse(get("manifest"));
  const problems = [];
  storage.transactionSync(() => {
    if (!get("after")) {
      for (const statement of manifest.after) sql.exec(statement);
      set("after", "1");
    }
  });
  const found = {};
  for (const table of manifest.tables) {
    found[table.name] = await digest(sql, table);
    if (found[table.name].rows !== table.rows || found[table.name].sha256 !== table.sha256) problems.push(table.name);
  }
  const created = sql
    .exec("select sql from sqlite_schema where sql is not null and name not like 'sqlite_%' and name not like '_cf_%' and name not in ('data_move', 'migrations_ran') order by rowid")
    .toArray();
  if ((await sha256(new TextEncoder().encode(created.map((r) => `${r.sql}\0`).sort().join("")))) !== manifest.schema_sha256) problems.push("schema");
  if (problems.length > 0) return { ok: false, problems, found };
  if (manifest.alarm !== null) await storage.setAlarm(manifest.alarm);
  set("done", message.from);
  return { ok: true, found };
}

/** A table's rows and hash, as `export.rs` makes them. */
async function digest(sql, table) {
  const encoder = new TextEncoder();
  const blocks = [];
  let rows = 0;
  let block = [];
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

const digestBytes = async (data) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (data) => hex(await digestBytes(data));
const bytes = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)).buffer;
