// Moves an Actor's database between the server and its facet's SQLite (`apps_move_data`, `core/runtime/src/database/export.rs`),
// as messages: `begin` (what the database is), `rows` (a table's statements), `finish` (verify it, byte for byte).
// `takeMove` takes them in. `dump` gives them out, as a snapshot is made of them (`actor.ts`): the same messages, so a
// snapshot restores through `takeMove` and is read by the server as a move is.
//
// An Actor's facet's `move(message)` is `takeMove(...)`. It answers for a message sent twice and for a move cut off and
// begun again, and a move in replaces whatever the database held.


/** The rows a table's hashed block holds: `BLOCK` in `export.rs`. */
const BLOCK = 1024;

const STATE = "create table if not exists data_move (key text primary key, value text not null)";

export async function takeMove(storage, message) {
  const { sql } = storage;
  sql.exec(STATE);
  const get = (key) => sql.exec("select value from data_move where key = ?", key).toArray()[0]?.value;
  const set = (key, value) =>
    sql.exec("insert into data_move (key, value) values (?, ?) on conflict (key) do update set value = excluded.value", key, value);

  if (message.op === "begin") {
    const { from, manifest } = message;
    if (get("done") === from) return { done: true };
    return storage.transactionSync(() => {
      if (get("from") !== from) {
        // What's here is an earlier copy, or the Actor's own data being restored over: this one replaces it.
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
  else await storage.deleteAlarm();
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

/** The most a statement of a snapshot holds: a Durable Object's SQL takes at most 100 KB a statement. */
const STATEMENT = 60_000;
/** The rows of one message. */
const MESSAGE = 512_000;

const quoteName = (name) => `"${String(name).replaceAll('"', '""')}"`;
/** The SQL text of a value, exact: integers and blobs by `quote`, reals to 17 digits (`value_sql` in `export.rs`). */
const valueSql = (column) => {
  const c = quoteName(column);
  return `case typeof(${c}) when 'integer' then cast(${c} as text) when 'real' then printf('%!.17g', ${c}) else quote(${c}) end`;
};
const base64 = (buffer) => {
  let text = "";
  const bytes = new Uint8Array(buffer);
  for (let at = 0; at < bytes.length; at += 8192) text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return btoa(text);
};
/** What the move itself keeps in the database, which isn't the app's. */
const OWN = ["data_move", "migrations_ran"];

/**
 * The database as the messages of a move: its `manifest` (what `manifest` in `export.rs` says of a SQLite file) and the
 * `messages` of every table's rows, in the order `takeMove` takes them. `alarm` is the app's own alarm, or null.
 */
export async function dumpMove({ sql }, alarm) {
  const objects = sql
    .exec("select type, name, tbl_name, sql from sqlite_schema where sql is not null and name not like 'sqlite_%' and name not like '_cf_%' order by rowid")
    .toArray()
    .filter((o) => !OWN.includes(o.name) && !OWN.includes(o.tbl_name));
  const tables = [];
  const after = [];
  for (const o of objects) {
    if (o.type === "table") tables.push(o);
    else after.push(o.sql);
  }
  const manifest = {
    user_version: sql.exec("select ran from migrations_ran").toArray()[0]?.ran ?? 0,
    tables: [],
    after,
    alarm,
    schema_sha256: await sha256(new TextEncoder().encode(objects.map((o) => `${o.sql}\0`).sort().join(""))),
  };
  for (const { name, sql: create } of tables) {
    const columns = sql.exec("select name from pragma_table_xinfo(?) where hidden = 0", name).toArray().map((c) => c.name);
    let order;
    try {
      sql.exec(`select rowid from ${quoteName(name)} limit 0`).toArray();
      order = "rowid";
    } catch {
      order = sql.exec("select name from pragma_table_info(?) where pk > 0 order by pk", name).toArray().map((c) => quoteName(c.name)).join(", ");
    }
    const table = {
      name,
      create,
      select: `select '(' || ${columns.map(valueSql).join(" || ',' || ")} || ')' from ${quoteName(name)} order by ${order}`,
      insert: `insert into ${quoteName(name)}(${columns.map(quoteName).join(", ")}) values `,
    };
    Object.assign(table, await digest(sql, table));
    manifest.tables.push(table);
  }
  const messages = [];
  for (const table of manifest.tables) messages.push(...rowsOf(sql, table));
  return { manifest, messages };
}

/** A table's rows as messages of statements, as `rows` in `export.rs` makes them. */
function rowsOf(sql, table) {
  const out = [];
  let statements = [];
  let tuples = [];
  let tupleSize = 0;
  let first = 0;
  let count = 0;
  let size = 0;
  const flush = () => {
    if (tuples.length > 0) statements.push({ sql: `${table.insert}${tuples.join(",")}` });
    tuples = [];
    tupleSize = 0;
  };
  let index = 0;
  for (const row of sql.exec(table.select)) {
    const tuple = Object.values(row)[0];
    index++;
    if (tuple.length > STATEMENT) {
      flush();
      statements.push(bigRow(sql, table, index - 1));
    } else {
      if (tupleSize + tuple.length > STATEMENT) flush();
      tupleSize += tuple.length + 1;
      tuples.push(tuple);
    }
    size += tuple.length;
    count++;
    if (size > MESSAGE) {
      flush();
      out.push({ table: table.name, first, count, statements });
      first += count;
      [count, size, statements] = [0, 0, []];
    }
  }
  flush();
  if (count > 0) out.push({ table: table.name, first, count, statements });
  return out;
}

/** A row too long for a statement: its values as parameters, a blob in base64. An integer beyond 2^53 can't be one. */
function bigRow(sql, table, at) {
  const columns = [...table.insert.slice(table.insert.indexOf("(") + 1, table.insert.lastIndexOf(")")).matchAll(/"((?:[^"]|"")*)"/g)].map((m) => m[1].replaceAll('""', '"'));
  const order = table.select.split(" order by ").at(-1);
  const from = table.select.split(" from ").at(-1).split(" order by ")[0];
  const cells = columns.map((c) => `typeof(${quoteName(c)}) as "t${columns.indexOf(c)}", ${quoteName(c)} as "v${columns.indexOf(c)}"`).join(", ");
  const row = sql.exec(`select ${cells} from ${from} order by ${order} limit 1 offset ${at}`).toArray()[0];
  const params = columns.map((_, i) => {
    const [type, value] = [row[`t${i}`], row[`v${i}`]];
    if (type === "integer" && !Number.isSafeInteger(value)) throw new Error("a long row holds an integer beyond 2^53");
    return type === "blob" ? { blob: base64(value) } : value;
  });
  return { sql: `${table.insert}(${columns.map(() => "?").join(",")})`, params };
}
