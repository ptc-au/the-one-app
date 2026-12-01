// A D1 database for the model checker, kept in SQLite in memory, as D1 keeps it in SQLite. Each statement is one step
// (`explore.ts`): SQLite runs one atomically, and D1 sends every write to one primary, which runs them one at a time
// (https://www.sqlite.org/lang_transaction.html, https://developers.cloudflare.com/d1/best-practices/read-replication/).
// A batch is one step too, as D1 runs it as one transaction (https://developers.cloudflare.com/d1/worker-api/d1-database/#batch).
// A statement's answer is what D1's says: its rows, and in `meta.changes` how many rows it changed
// (https://developers.cloudflare.com/d1/worker-api/return-object/). A statement is sent to D1 across the network, so
// the model checker's network may lose it, lose its answer, hold it up or send it twice (`ask`), which the Worker hears as
// D1's error.
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { actor, alive, ask, Unanswered, type Touches } from "./explore.ts";

const table = (sql: string) => /\b(?:from|into|update)\s+"?(\w+)"?/i.exec(sql)?.[1] ?? "?";
const verb = (sql: string) => sql.trim().split(/\s+/)[0].toLowerCase();
/** A statement as a step is named: what it does to which table, `update deviceCode`. */
export const label = (sql: string) => `${verb(sql)} ${table(sql)}`;

/**
 * A D1 database with every migration in `migrations` applied. A statement on a table in `contended` is a step; the
 * rest run without one, as statements on tables no other request writes give the same answers in any order.
 * `log` is every statement run, by request.
 */
/** An ask of D1, failing as D1's binding does where the network lost it or its answer. */
async function sent<T>(label: string, answer: () => T, reads: boolean, touches: Touches) {
  try {
    return await ask(label, answer, reads, touches);
  } catch (error) {
    throw error instanceof Unanswered ? new Error("D1_ERROR: Network connection lost.") : error;
  }
}

export function d1(migrations: string, contended: Iterable<string>) {
  const sqlite = new Database(":memory:");
  for (const name of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) sqlite.exec(readFileSync(join(migrations, name), "utf8"));
  // D1 enforces foreign keys (https://developers.cloudflare.com/d1/sql-api/foreign-keys/); SQLite only when asked.
  sqlite.exec("PRAGMA foreign_keys = ON");
  const steps = new Set(contended);
  // What a statement touches: each table it names, and each table a foreign key or a trigger ties to one of those, as
  // SQLite checks a key, cascades a delete and runs a trigger in the same statement
  // (https://www.sqlite.org/foreignkeys.html, https://www.sqlite.org/lang_createtrigger.html).
  const named = (sql: string) => [...sql.matchAll(/\b(?:from|join|into|update)\s+"?(\w+)"?/gi)].map(([, name]) => name);
  const tied = new Map<string, Set<string>>();
  const tie = (a: string, b: string) => {
    for (const [one, other] of [[a, b], [b, a]]) tied.set(one, (tied.get(one) ?? new Set([one])).add(other));
  };
  for (const { name, type, sql: made } of sqlite.query("select name, type, tbl_name, sql from sqlite_master where type in ('table', 'trigger')").all() as Record<string, string>[]) {
    if (type === "table") for (const { table } of sqlite.query(`select "table" from pragma_foreign_key_list(?)`).all(name) as { table: string }[]) tie(name, table);
    else for (const other of named(made)) tie((sqlite.query("select tbl_name from sqlite_master where name = ?").get(name) as { tbl_name: string }).tbl_name, other);
  }
  const touches = (statements: string[]): Touches => {
    const tables = [...new Set(statements.flatMap((sql) => named(sql).flatMap((name) => [...(tied.get(name) ?? [name])])))];
    return statements.every((sql) => verb(sql) === "select") ? { reads: tables } : { writes: tables };
  };
  const log: { who: string; sql: string; changes: number }[] = [];
  const value = (v: unknown) => (v instanceof Date ? v.toISOString() : typeof v === "boolean" ? Number(v) : v);
  const execute = (sql: string, params: unknown[]) => {
    alive(label(sql));
    const query = sqlite.query(sql);
    const results = query.all(...(params.map(value) as never[])) as Record<string, unknown>[];
    const changes = verb(sql) === "select" ? 0 : (sqlite.query("select changes() as n").get() as { n: number }).n;
    log.push({ who: actor.getStore() ?? "", sql, changes });
    return { results, success: true, meta: { changes, last_row_id: 0, duration: 0, rows_read: 0, rows_written: changes } };
  };
  const statement = (sql: string, params: unknown[] = []) => {
    const ran = async () => (steps.has(table(sql)) ? sent(label(sql), () => execute(sql, params), verb(sql) === "select", touches([sql])) : execute(sql, params));
    return {
      sql,
      params,
      bind: (...values: unknown[]) => statement(sql, values),
      all: ran,
      run: ran,
      first: async (column?: string) => {
        const [row] = (await ran()).results;
        return row ? (column ? row[column] : row) : null;
      },
      raw: async () => (await ran()).results.map((row) => Object.values(row)),
    };
  };
  type Statement = ReturnType<typeof statement>;
  return {
    log,
    /** Rows, read with no step: for an invariant to look at what's there once the requests have ended. */
    query: (sql: string) => sqlite.query(sql).all() as Record<string, any>[],
    prepare: (sql: string) => statement(sql),
    batch: async (statements: Statement[]) => {
      const run = () => sqlite.transaction(() => statements.map((s) => execute(s.sql, s.params)))();
      if (!statements.some((s) => steps.has(table(s.sql)))) return run();
      return sent(`batch ${statements.map((s) => label(s.sql)).join(", ")}`, run, statements.every((s) => verb(s.sql) === "select"), touches(statements.map((s) => s.sql)));
    },
    exec: async (sql: string) => (sqlite.exec(sql), { count: 1, duration: 0 }),
  };
}
