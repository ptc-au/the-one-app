// Moves an Actor's database as messages (`apps_snapshot`, `apps_restore`): `begin` (what the database is), `rows` (a
// table's statements), `finish` (swap it in). `takeMove` takes them in. `dumpMove` gives them out as a stream of lines,
// one JSON message each, which a snapshot keeps (`snapshots.ts`) and which restores through `takeMove`.
//
// An Actor's facet's `move(message)` is `takeMove(...)`. It answers for a message sent twice and for a move cut off and
// begun again. A move in loads its rows into staging tables, and `finish` swaps them for the database in one
// transaction, so a move that fails part way leaves the database as it was.

/** The staging tables' name prefix, and the move's own state table, which the database's snapshots leave out. */
const OWN = "data_move";

const STATE = `create table if not exists ${OWN} (key text primary key, value text not null)`;

const quoteName = (name) => `"${String(name).replaceAll('"', '""')}"`;
const staging = (name) => quoteName(`${OWN}_${name}`);

const NAME = '"(?:[^"]|"")+"|`[^`]+`|\\[[^\\]]+\\]|\\w+';
const unquote = (name) => (/^["`[]/.test(name) ? name.slice(1, -1).replaceAll('""', '"') : name);

/**
 * A table's `create` statement, for a staging table of its own: its name, and the names of the tables its foreign keys
 * refer to, are the staging tables', as SQLite or an app wrote them. `names` are all the tables'.
 */
function stagedCreate(name, create, names) {
  const found = new RegExp(`^\\s*create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?(${NAME})`, "i").exec(create);
  if (!found) throw new Error(`can't find the name of ${name} in its create statement`);
  const end = found.index + found[0].length;
  const renamed = `${create.slice(0, end - found[1].length)}${staging(name)}${create.slice(end)}`;
  return renamed.replace(new RegExp(`\\breferences\\s+(${NAME})`, "gi"), (all, to) => {
    const table = names.find((n) => n.toLowerCase() === unquote(to).toLowerCase());
    return table === undefined ? all : `references ${staging(table)}`;
  });
}

/**
 * Drops `tables` in foreign-key-safe order (children before parents) so `DROP TABLE` never fails with
 * "no such table" while SQLite validates child references under `pragma defer_foreign_keys = on`.
 */
function dropTables(sql, tables) {
  const remaining = new Set(tables);
  while (remaining.size > 0) {
    const referenced = new Set();
    for (const table of remaining) {
      for (const fk of sql.exec("select \"table\" from pragma_foreign_key_list(?)", table).toArray()) {
        if (fk.table !== table && remaining.has(fk.table)) referenced.add(fk.table);
      }
    }
    const batch = [...remaining].filter((table) => !referenced.has(table));
    if (batch.length === 0) batch.push([...remaining][0]);
    for (const table of batch) {
      sql.exec(`drop table ${quoteName(table)}`);
      remaining.delete(table);
    }
  }
}

export async function takeMove(storage, message) {
  const { sql } = storage;
  sql.exec(STATE);
  // Foreign keys are checked at the end of the transaction, so the order rows and tables come in doesn't matter within it.
  const deferred = (work) =>
    storage.transactionSync(() => {
      sql.exec("pragma defer_foreign_keys = on");
      return work();
    });
  const get = (key) => sql.exec(`select value from ${OWN} where key = ?`, key).toArray()[0]?.value;
  const set = (key, value) =>
    sql.exec(`insert into ${OWN} (key, value) values (?, ?) on conflict (key) do update set value = excluded.value`, key, value);

  if (message.op === "inspect") {
    const tables = [];
    for (const { name } of sql
      .exec("select name from sqlite_schema where type = 'table' and name not like 'sqlite_%' and name not like '_cf_%' and name not like ? and name != 'migrations_ran' order by name", `${OWN}%`)
      .toArray()) {
      const rows = Number(sql.exec(`select count(*) as n from ${quoteName(name)}`).toArray()[0]?.n ?? 0);
      tables.push(message.hash === true ? { name, rows, sha256: await tableHash(sql, String(name)) } : { name, rows });
    }
    return { tables };
  }
  if (message.op === "begin") {
    const { from, manifest } = message;
    if (get("done") === from) return { done: true };
    return storage.transactionSync(() => {
      if (get("from") !== from) {
        // What's staged is an earlier copy: this one replaces it. The database itself isn't touched until `finish`.
        sql.exec("pragma defer_foreign_keys = on");
        const stale = sql.exec("select name from sqlite_schema where type = 'table' and substr(name, 1, 10) = ?", `${OWN}_`).toArray().map(({ name }) => name);
        dropTables(sql, stale);
        sql.exec(`delete from ${OWN}`);
        const names = manifest.tables.map((table) => table.name);
        for (const table of manifest.tables) sql.exec(stagedCreate(table.name, table.create, names));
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
    const prefix = `insert into ${quoteName(table)}`;
    deferred(() => {
      for (const { sql: query, params = [] } of statements) {
        if (!query.startsWith(prefix)) throw new Error(`a statement of ${table} doesn't start with "${prefix}"`);
        sql.exec(`insert into ${staging(table)}${query.slice(prefix.length)}`, ...params.map((p) => (p !== null && typeof p === "object" ? bytes(p.blob) : p)));
      }
      set(`next:${table}`, String(first + count));
    });
    return { next: first + count };
  }

  // finish: `rows` is how many rows each table holds.
  if (get("done") === message.from) return { ok: true, found: JSON.parse(get("found")) };
  const manifest = JSON.parse(get("manifest"));
  const found = {};
  const problems = [];
  for (const table of manifest.tables) {
    found[table.name] = Number(sql.exec(`select count(*) as n from ${staging(table.name)}`).toArray()[0].n);
    if (found[table.name] !== message.rows[table.name]) problems.push(table.name);
  }
  if (problems.length > 0) return { ok: false, problems, found };
  deferred(() => {
    const live = sql
      .exec("select type, name from sqlite_schema where type in ('table', 'view') and name not like 'sqlite_%' and name not like '_cf_%'")
      .toArray()
      .filter(({ name }) => !String(name).startsWith(OWN));
    for (const { name } of live.filter(({ type }) => type === "view")) sql.exec(`drop view ${quoteName(name)}`);
    dropTables(sql, live.filter(({ type }) => type === "table").map(({ name }) => name));
    for (const table of manifest.tables) sql.exec(`alter table ${staging(table.name)} rename to ${quoteName(table.name)}`);
    for (const statement of manifest.after) sql.exec(statement);
    // A Durable Object's SQL takes no `pragma user_version`: how many migrations ran is in `migrations_ran`
    // (`facet.dynamic.js`), which also keeps a facet that starts meanwhile from running them over what's here.
    sql.exec("create table migrations_ran (ran integer not null)");
    sql.exec("insert into migrations_ran values (?)", manifest.user_version);
    set("found", JSON.stringify(found));
    set("done", message.from);
  });
  if (manifest.alarm !== null) await storage.setAlarm(manifest.alarm);
  else await storage.deleteAlarm();
  return { ok: true, found };
}

/** A table's rows as one SHA-256, in its key's order, each value as `quote` writes it exactly (a blob as hex). */
async function tableHash(sql, name) {
  const columns = sql.exec("select name from pragma_table_xinfo(?) where hidden = 0", name).toArray().map((c) => c.name);
  const quoted = (column) => quoteName(column);
  const tuple = columns.map((column) => `case typeof(${quoted(column)}) when 'blob' then 'b:' || hex(${quoted(column)}) else quote(${quoted(column)}) end`).join(" || '|' || ");
  let key;
  try {
    sql.exec(`select rowid from ${quoted(name)} limit 0`).toArray();
    key = ["rowid"];
  } catch {
    key = sql.exec("select name from pragma_table_info(?) where pk > 0 order by pk", name).toArray().map((c) => quoted(c.name));
  }
  const text = sql.exec(`select ${tuple} as "__t" from ${quoted(name)} order by ${key.join(", ")}`).toArray().map((row) => row.__t).join("\n");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const bytes = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)).buffer;

/** The most a statement of a snapshot holds: a Durable Object's SQL takes at most 100 KB a statement. */
const STATEMENT = 60_000;
/** The rows of one message. */
const MESSAGE = 512_000;

/** The SQL text of a value, exact: integers and blobs by `quote`, reals to 17 digits. */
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

/**
 * The database as a stream of lines, each a JSON message and a newline: a header with the `manifest` (its tables'
 * `create` statements, the other schema objects to create after, `alarm`, the app's own alarm or null), a `rows` message
 * for each batch of a table's rows, in the order `takeMove` takes them, and last how many rows each table had.
 *
 * Rows are read a batch at a time, by the table's key, as the stream is read, so the database is never held in memory.
 * A write between two batches shows in the later ones: a table's rows are from one moment each, the tables
 * from slightly different moments.
 */
export async function dumpMove(storage, alarm) {
  const lines = dumpLines(storage, alarm);
  const encoder = new TextEncoder();
  return new ReadableStream({
    pull(controller) {
      const next = lines.next();
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(`${next.value}\n`));
    },
  });
}

/** The lines of `dumpMove` as they're read, for a caller that takes them a call at a time. */
export function dumpLines({ sql }, alarm) {
  const objects = sql
    .exec("select type, name, tbl_name, sql from sqlite_schema where sql is not null and name not like 'sqlite_%' and name not like '_cf_%' order by rowid")
    .toArray()
    .filter((o) => o.name !== "migrations_ran" && o.tbl_name !== "migrations_ran" && !o.name.startsWith(OWN) && !o.tbl_name.startsWith(OWN));
  const tables = objects.filter((o) => o.type === "table").map((o) => tableOf(sql, o));
  const manifest = {
    user_version: sql.exec("select ran from migrations_ran").toArray()[0]?.ran ?? 0,
    tables: tables.map(({ name, create }) => ({ name, create })),
    after: objects.filter((o) => o.type !== "table").map((o) => o.sql),
    alarm,
  };
  return linesOf(sql, tables, manifest);
}

/** What reading a table by its key takes: its columns, and the key to order and page by (`rowid`, or its primary key). */
function tableOf(sql, { name, sql: create }) {
  const columns = sql.exec("select name from pragma_table_xinfo(?) where hidden = 0", name).toArray().map((c) => c.name);
  let key;
  try {
    sql.exec(`select rowid from ${quoteName(name)} limit 0`).toArray();
    key = ["rowid"];
  } catch {
    key = sql.exec("select name from pragma_table_info(?) where pk > 0 order by pk", name).toArray().map((c) => quoteName(c.name));
  }
  return { name, create, columns, key, insert: `insert into ${quoteName(name)}(${columns.map(quoteName).join(", ")}) values ` };
}

/** The lines of the dump: header, messages, row counts. */
function* linesOf(sql, tables, manifest) {
  yield JSON.stringify({ v: 2, manifest });
  const rows = {};
  for (const table of tables) {
    const keys = table.key.map((_, i) => `${table.key[i]} as "__k${i}"`).join(", ");
    const tuple = `'(' || ${table.columns.map(valueSql).join(" || ',' || ")} || ')' as "__t"`;
    const list = table.key.join(", ");
    let after = null;
    let limit = 100;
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
    for (;;) {
      const where = after === null ? "" : `where (${list}) > (${after.map(() => "?").join(", ")})`;
      const batch = sql.exec(`select ${keys}, ${tuple} from ${quoteName(table.name)} ${where} order by ${list} limit ${limit}`, ...(after ?? [])).toArray();
      if (batch.length === 0) break;
      let batchSize = 0;
      for (const row of batch) {
        const text = row.__t;
        const key = table.key.map((_, i) => row[`__k${i}`]);
        if (text.length > STATEMENT) {
          flush();
          statements.push(bigRow(sql, table, key));
        } else {
          if (tupleSize + text.length > STATEMENT) flush();
          tupleSize += text.length + 1;
          tuples.push(text);
        }
        size += text.length;
        batchSize += text.length;
        count++;
        if (size > MESSAGE) {
          flush();
          yield JSON.stringify({ table: table.name, first, count, statements });
          first += count;
          [count, size, statements] = [0, 0, []];
        }
      }
      after = table.key.map((_, i) => batch[batch.length - 1][`__k${i}`]);
      limit = Math.max(1, Math.min(1000, Math.floor((MESSAGE * batch.length) / Math.max(batchSize, 1))));
    }
    flush();
    if (count > 0) yield JSON.stringify({ table: table.name, first, count, statements });
    rows[table.name] = first + count;
  }
  yield JSON.stringify({ rows });
}

/** A row too long for a statement: its values as parameters, a blob in base64. An integer beyond 2^53 can't be one. */
function bigRow(sql, table, key) {
  const cells = table.columns.map((c, i) => `typeof(${quoteName(c)}) as "t${i}", ${quoteName(c)} as "v${i}"`).join(", ");
  const list = table.key.join(", ");
  const row = sql.exec(`select ${cells} from ${quoteName(table.name)} where (${list}) = (${key.map(() => "?").join(", ")})`, ...key).toArray()[0];
  const params = table.columns.map((_, i) => {
    const [type, value] = [row[`t${i}`], row[`v${i}`]];
    if (type === "integer" && !Number.isSafeInteger(value)) throw new Error("a long row holds an integer beyond 2^53");
    return type === "blob" ? { blob: base64(value) } : value;
  });
  return { sql: `${table.insert}(${table.columns.map(() => "?").join(",")})`, params };
}
