import { DurableObject } from "cloudflare:workers";

/** How long a write's key is kept, in milliseconds: as long as its server keeps what it answered (`KEPT` in `core/runtime/src/serve/writes.rs`). */
const KEPT = 24 * 60 * 60 * 1000;

/**
 * Who claimed each write's idempotency key, for one subject (`users/<name>`, `groups/<name>` or `network`): a server
 * claims a key just before it runs the write (`core/runtime/src/serve/writes.rs`), and is told it's its own, or who
 * claimed it first, `{actor, asked}`. A claim is a step of its own, as each request to a Durable Object runs alone and
 * what it wrote is durable before it answers (`do-one-instance` in `checks/assumptions.ts`), so of two servers asked
 * the same key, one runs it. A key is `<milliseconds since 1970 when it was made>-<random>`, so what's past its day is
 * removed by its name, as the next claim comes.
 */
export class Writes extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("create table if not exists claims (key text primary key, actor text not null, asked text not null)");
  }

  /** Claims `key` for `actor`'s call `asked`: `null` where it's this call's, or who claimed it first. */
  claim(key: string, actor: string, asked: string): { actor: string; asked: string } | null {
    const sql = this.ctx.storage.sql;
    sql.exec("delete from claims where key < ?", String(Date.now() - KEPT).padStart(13, "0"));
    const [found] = sql.exec<{ actor: string; asked: string }>("select actor, asked from claims where key = ?", key).toArray();
    if (found) return { actor: found.actor, asked: found.asked };
    sql.exec("insert into claims (key, actor, asked) values (?, ?, ?)", key, actor, asked);
    return null;
  }
}
