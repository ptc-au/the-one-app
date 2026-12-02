// What a request said to sign-in's database, in its telemetry line, so a day of requests can be run again through the
// checks' world in the order they ran (`checks/trace-validation.ts`): each statement's SQL, never what was bound to it, so never a
// token or a code; how many rows it gave and changed; and when it was sent and answered. A Worker's clock moves only on
// I/O (https://developers.cloudflare.com/workers/runtime-apis/performance/), so those are when D1 was asked and answered.
// Which request a statement is of is the request's async context (`nodejs_als`).
import { AsyncLocalStorage } from "node:async_hooks";

/** One statement, or a batch's statements together, as a request ran it. */
export type Said = { sql: string | string[]; rows: number; changes: number | number[]; start: number; end: number };

const request = new AsyncLocalStorage<Said[]>();

/**
 * Runs `handle`, then says each statement it ran in its telemetry line as `one.statements`. What isn't a request, a call
 * from another Worker or a cron trigger, is `name`d, as the edge's telemetry keeps only a request's span or a named one where
 * nothing failed (`apps/greptimedb/edge/worker.ts`).
 */
export async function said<T>(handle: () => Promise<T>, name?: string): Promise<T> {
  const statements: Said[] = [];
  try {
    return await request.run(statements, handle);
  } finally {
    if (statements.length) console.log(JSON.stringify({ telemetry: { ...(name && { name }), attributes: { "one.statements": JSON.stringify(statements) } } }));
  }
}

/**
 * `change`, run in the request's context wherever it's called from, so the statements it runs are said with the
 * request's. A function handed to another Worker over RPC, as `OWN.update` takes one, is called back as a call into
 * this Worker, not within the request that handed it (https://developers.cloudflare.com/workers/runtime-apis/rpc/#send-functions-as-parameters-of-rpc-methods).
 */
export const bound = <F extends (...args: never[]) => unknown>(change: F): F => AsyncLocalStorage.bind(change);

const compact = (sql: string) => sql.replace(/\s+/g, " ").trim();

/** The database `database()` gives as each statement runs, with each a request runs kept for its telemetry line. */
export function traced(database: () => D1Database): D1Database {
  const kept = async <R>(sql: string | string[], ran: () => Promise<R>, counts: (result: R) => Pick<Said, "rows" | "changes">) => {
    const start = Date.now();
    const result = await ran();
    request.getStore()?.push({ sql, ...counts(result), start, end: Date.now() });
    return result;
  };
  type Statement = D1PreparedStatement & { sql: string; bound: D1PreparedStatement };
  const statement = (sql: string, bound: D1PreparedStatement): Statement =>
    ({
      sql,
      bound,
      bind: (...values: unknown[]) => statement(sql, bound.bind(...values)),
      all: () => kept(compact(sql), () => bound.all(), (r) => ({ rows: r.results.length, changes: r.meta.changes })),
      run: () => kept(compact(sql), () => bound.run(), (r) => ({ rows: r.results.length, changes: r.meta.changes })),
      raw: (options?: { columnNames?: boolean }) => kept(compact(sql), () => bound.raw(options as never), (r) => ({ rows: r.length, changes: 0 })),
      first: (column?: string) => kept(compact(sql), () => (column ? bound.first(column) : bound.first()), (r) => ({ rows: r === null ? 0 : 1, changes: 0 })),
    }) as never;
  return {
    prepare: (sql: string) => statement(sql, database().prepare(sql)),
    batch: (statements: Statement[]) =>
      kept(
        statements.map((s) => compact(s.sql)),
        () => database().batch(statements.map((s) => s.bound)),
        (results) => ({ rows: results.reduce((n, r) => n + r.results.length, 0), changes: results.map((r) => r.meta.changes) }),
      ),
    exec: (sql: string) => database().exec(sql),
    dump: () => database().dump(),
    withSession: (...args: Parameters<D1Database["withSession"]>) => database().withSession(...args),
  } as D1Database;
}
