// What the Vault's checks share: its own code, run for real, over the runtime's contract (`one`) faked as
// `assumptions` says: its database is SQLite, held by one runtime, and a call's writes before an `await` are kept
// together, so another call goes only at a binding's answer, each a step of the model checker's (`ask`). The alarm is
// set in the turn that writes what it's for. Every binding the Vault uses is an ask of another part, which the
// environment may answer, lose or never let finish.
import { plugin } from "bun";
import { Database } from "bun:sqlite";
import { ask } from "../../../../tooling/explore/explore.ts";

export class RefusedError extends Error {
  override readonly name = "RefusedError";
}
export class StatusError extends Error {
  override readonly name = "StatusError";
  readonly code: string;
  readonly reason: string;
  constructor(o: { code: string; reason: string; message: string }) {
    super(o.message);
    this.code = o.code;
    this.reason = o.reason;
  }
}
class Actor {
  constructor(
    protected readonly ctx: unknown,
    protected readonly env: unknown,
  ) {}
}
const same = <T>(definition: T) => definition;
plugin({
  name: "one",
  setup(build) {
    build.module("one", () => ({
      loader: "object",
      exports: { RefusedError, StatusError, Actor, query: same, mutation: same, onHook: same, schedule: same, defineApp: same },
    }));
  },
});

export const vault = await import("../server/index.ts");

export const ALICE = "users/alice" as const;

export interface World {
  sql: Database;
  alarm: number | null;
  notified: string[];
  /** Whether Alice allowed her apps to use her items while she's away (`vault_use`). */
  granted: boolean;
  /** Codes the service gave tokens for, each once (RFC 6749 4.1.2). */
  spent: Set<string>;
  /** What each use of a secret while nobody asked answered, in the order the code heard it. */
  used: ("used" | "refused")[];
}

export function world(): World {
  const sql = new Database(":memory:");
  for (const migration of vault.app.migrations ?? []) sql.run(migration);
  return { sql, alarm: null, notified: [], granted: false, spent: new Set(), used: [] };
}

/** The bindings, for a call its person's device asked for (`asked`) or not, which is how the edge tells. */
export function env(w: World, asked = false) {
  const exec = (query: string, ...bindings: (string | number | null)[]) => {
    const rows = w.sql.query(query).all(...bindings) as Record<string, string | number | null>[];
    return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
  };
  const away = () => {
    if (!asked && !w.granted) throw new StatusError({ code: "permission_denied", reason: "VAULT_AWAY", message: "nobody asked, and nothing allows it" });
  };
  return {
    DB: {
      sql: { exec, databaseSize: 0 },
      transactionSync: <T>(f: () => T) => f(),
      // Set in the turn that wrote what it's for, so kept with it (`assumptions`).
      setAlarm: async (at: number) => void (w.alarm = at),
      deleteAlarm: async () => void (w.alarm = null),
      getAlarm: async () => w.alarm,
    },
    SECRETS: {
      seal: (item: string, fields: Record<string, unknown>) =>
        ask("seal", () =>
          Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, { sealed: `sealed:${item}:${name}:${JSON.stringify(value)}`, length: 8, sha256: "00000000" }])),
        ),
      token: (item: string, request: { form: Record<string, string> }) =>
        ask("token", () => {
          const code = request.form.code ?? "";
          if (w.spent.has(code)) return { status: 400, error: "invalid_grant" };
          w.spent.add(code);
          return { status: 200, sealed: { access_token: { sealed: `at:${code}:${item}`, length: 8, sha256: "00000000" } }, expiresIn: 3600, claims: {} };
        }),
      jwt: async () => ask("jwt", () => (away(), "jwt")),
      handOver: async () => ask("handOver", () => "sealed"),
      crypt: async () => ask("crypt", () => new ArrayBuffer(0)),
    },
    FETCH: async () => {
      try {
        const answered = await ask("fetch", () => (away(), new Response("ok")));
        if (!asked) w.used.push("used");
        return answered;
      } catch (why) {
        if (!asked && why instanceof StatusError) w.used.push("refused");
        throw why;
      }
    },
    APPS: {
      list: async () => [{ name: "gmail", app: "gmail", for: ALICE, title: "Gmail", category: "Connectors", icon: null, code: "c", trusted: true }],
      deployed: async () => [],
      call: (app: string, tool: string, args: Record<string, unknown>) =>
        ask(`${app}_${tool}`, () => {
          if (app === "notifications" && tool === "send") w.notified.push(String(args.title));
          if (tool === "oauth_client") return { client_id: "client" };
          return {};
        }),
    },
    HOOKS: { collect: () => ask("types", () => ({}), true) },
    NETWORK: { address: "https://one.example" },
  };
}

export function ctx(caller: Record<string, unknown> = { kind: "person", user: ALICE }) {
  return { subject: ALICE, caller, changed() {}, progress() {}, waitUntil() {}, owns: async () => false, signal: new AbortController().signal };
}

type Handler = { handler: (args: unknown, env: unknown, ctx: unknown) => unknown };

/** Calls one of the Vault's tools for real, as `caller` asks. */
export async function call(w: World, tool: string, args: Record<string, unknown>, caller?: Record<string, unknown>) {
  try {
    return await (vault as unknown as Record<string, Handler>)[tool]!.handler(args, env(w, caller?.device !== undefined), ctx(caller));
  } catch (why) {
    if (why instanceof RefusedError) return { refused: why.message };
    throw why;
  }
}
