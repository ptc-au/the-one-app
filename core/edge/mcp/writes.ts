// A write asked more than once is done once, by its idempotency key, as Stripe's API and the IETF's `Idempotency-Key` header have one.
// A client says a key in the `_meta` of a `tools/call` (`idempotencyKey`), and the same key each time it asks that call again: a page asks again
// after an error. A key is kept with the write, per whoever made it, and claimed just before the write runs, so a call that never began holds
// nothing, and what it answered is kept before the answer goes out, for a day. Asked again, it answers what was kept, or, while it runs,
// `WRITE_NOT_RUN`, which a page asks again after. An Actor that was reset as it ran one holds its claim as another starts: the write may have been
// done, so it isn't done again, as Stripe's isn't. A key is `<milliseconds since 1970 when it was made>-<random>`, so what's past its day goes by its
// name alone.
import { DurableObject } from "cloudflare:workers";

/** How long what a write answered is kept, in milliseconds. */
const KEPT = 24 * 60 * 60 * 1000;

type Json = any;

/** What the front door does with a write whose key it tried to claim. */
export type Claim =
  /** Run it: the key is this call's. */
  | { kind: "run" }
  /** Answer what was kept: a JSON-RPC response's `result` or `error`. */
  | { kind: "answer"; answered: Json }
  /** Answer it the `_meta.sealed` of a result, which only the device that asked opens. */
  | { kind: "sealed"; sealed: string }
  /** Run nothing, and answer an error: its code (`google.rpc.Code`), its reason and why. */
  | { kind: "not_run"; code: number; reason: string; why: string };

/** A write a `tools/call` is, where its request says a key. */
export type Write = {
  key: string;
  actor: string;
  name: string;
  args: unknown;
  /** Whether what it answers is a secret, kept only encrypted to the device that asked. */
  secret: boolean;
  /** The device that asked and its X-Wing key, where it opens what's kept sealed (not a browser). */
  to: { device: string; xWing: string | null } | null;
};

/** When a key was made, in milliseconds since 1970, where it's one: 13 digits, a `-`, then 16 to 64 of base64url. */
export const made = (key: string): number | null => (/^(\d{13})-[A-Za-z0-9_-]{16,64}$/.exec(key) ? Number(key.slice(0, 13)) : null);

/** What a call asks, hashed: a key said again for another call isn't its own. */
export async function asked(name: string, args: unknown): Promise<string> {
  const sorted = (value: Json): Json =>
    Array.isArray(value) ? value.map(sorted) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, sorted(value[k])])) : value;
  const bytes = new TextEncoder().encode(JSON.stringify([name, sorted(args ?? null)]));
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The keys of one person's (or group's, or the network's) writes. */
export class Writes extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => void ctx.storage.sql.exec("create table if not exists writes (key text primary key, record text not null)"));
  }

  /** Claims `key` for `actor`'s call `asked`: what the front door does with it. */
  claim(key: string, actor: string, asked: string): Claim {
    const { sql } = this.ctx.storage;
    sql.exec("delete from writes where key < ?", String(Math.max(0, Date.now() - KEPT)).padStart(13, "0"));
    const row = sql.exec("select record from writes where key = ?", key).toArray()[0];
    if (!row) {
      sql.exec("insert or replace into writes values (?, ?)", key, JSON.stringify({ actor, asked, status: "running" }));
      return { kind: "run" };
    }
    const record = JSON.parse(row.record as string);
    if (record.actor !== actor || record.asked !== asked) return { kind: "not_run", code: 3, reason: "IDEMPOTENCY_KEY_REUSED", why: "This idempotency key was said for another call: say a new one for each call." };
    if (record.status !== "done") return { kind: "not_run", code: 10, reason: "WRITE_NOT_RUN", why: "This is taking longer than usual. It's done only once, so look again in a moment rather than doing it again." };
    if (typeof record.sealed === "string") return { kind: "sealed", sealed: record.sealed };
    if (record.answered && typeof record.answered === "object") return { kind: "answer", answered: record.answered };
    return { kind: "not_run", code: 9, reason: "WRITE_DONE", why: "This was done already. Look again to see it." };
  }

  /** Keeps what a write answered: the response's `result` or `error`, or where it's a secret, that encrypted to the device that asked, or nothing more than that it's done. */
  keep(key: string, actor: string, asked: string, answered: Json | null, sealed: string | null) {
    const record = { actor, asked, status: "done", ...(answered && { answered }), ...(sealed && { sealed }) };
    this.ctx.storage.sql.exec("update writes set record = ? where key = ?", JSON.stringify(record), key);
  }

  /** Releases an in-flight claim when a write was handed off to execute directly on a peer device. */
  release(key: string, actor: string) {
    const row = this.ctx.storage.sql.exec("select record from writes where key = ?", key).toArray()[0];
    if (row && JSON.parse(row.record as string).actor === actor) {
      this.ctx.storage.sql.exec("delete from writes where key = ?", key);
    }
  }
}
