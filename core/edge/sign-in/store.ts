// Sign-In Durable Object: owns the network's single SQLite database for Better Auth, devices,
// passkeys, owners, grants, and settings, backed up by the shared streaming R2 snapshots (`core/edge/snapshots.ts`).
import { DurableObject } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";
import { dumpMove } from "../../../core/edge/actor/move.js";
import { moved, Snapshots } from "../../../core/edge/snapshots.ts";
import { Code, problem, status } from "../../../core/edge/status.ts";
import {
  asked,
  assistant,
  at,
  backupEdgeSecret,
  browserDevice,
  clearAuths,
  DB,
  ensureEdgeSecretBackup,
  expire,
  network,
  useDatabase,
  useLocalSecret,
  who,
  type Ask,
  type Auth,
} from "./auth.ts";
import { SCHEMA } from "./schema.ts";
import {
  attest,
  environmentOpened,
  environmentSealed,
  keysOpened,
  machine,
  mine,
  owners,
  peerGrant,
  sealedTo,
  secretInfo,
  secretOpened,
  signMembers,
  spent,
  token,
  typedOpened,
  vaultOpened,
  vaultSealed,
  vaultToCloud,
  type Signed as SignedCall,
} from "./signed.ts";
import { said } from "./traced.ts";

/** Who a request is from, as the network's MCP endpoint expects (`core/edge/mcp/mcp.ts`). */
export interface Signed {
  device: string;
  who: string;
  challenge?: string;
  session?: string;
  apps?: string;
  cookies?: string[];
}

/** Serializable HTTP refusal returned across DO RPC so `Who` can reconstruct a `Response`. */
export interface RefusedResponse {
  status: number;
  body: string;
  headers: [string, string][];
}

const param = (v: unknown): SqlStorageValue =>
  v === undefined ? null : v instanceof Date ? v.toISOString() : typeof v === "boolean" ? (v ? 1 : 0) : (v as SqlStorageValue);

/**
 * Wraps a Durable Object's synchronous `SqlStorage` in the `D1Database` shape expected by
 * Better Auth's `D1SqliteDialect` and `auth.ts` / `signed.ts`, preserving exact `meta.changes`
 * via `SELECT changes()` and atomic `batch()` via `storage.transactionSync`.
 */
export function sqliteDatabase(storage: DurableObjectStorage, onWrite: () => void): D1Database {
  const { sql } = storage;

  const runOne = (query: string, params: unknown[]) => {
    const cursor = sql.exec(query, ...params.map(param));
    const results = cursor.toArray();
    const wrote = cursor.rowsWritten > 0;
    if (wrote) onWrite();
    const changes = wrote ? Number(sql.exec("select changes() as n").one().n) : 0;
    return {
      results,
      success: true,
      meta: {
        changes,
        last_row_id: 0,
        duration: 0,
        rows_read: cursor.rowsRead,
        rows_written: cursor.rowsWritten,
      },
    };
  };

  type Statement = D1PreparedStatement & { sql: string; params: unknown[] };
  const statement = (query: string, params: unknown[] = []): Statement =>
    ({
      sql: query,
      params,
      bind: (...values: unknown[]) => statement(query, values),
      all: async () => runOne(query, params),
      run: async () => runOne(query, params),
      first: async (column?: string) => {
        const [row] = runOne(query, params).results;
        if (!row) return null;
        return column !== undefined ? row[column] : row;
      },
      raw: async (options?: { columnNames?: boolean }) => {
        const cursor = sql.exec(query, ...params.map(param));
        const rows = [...cursor.raw()];
        if (cursor.rowsWritten > 0) onWrite();
        return options?.columnNames ? [cursor.columnNames, ...rows] : rows;
      },
    }) as unknown as Statement;

  return {
    prepare: (query: string) => statement(query),
    batch: async (statements: Statement[]) => storage.transactionSync(() => statements.map((s) => runOne(s.sql, s.params))),
    exec: async (query: string) => {
      sql.exec(query);
      onWrite();
      return { count: 1, duration: 0 };
    },
    dump: async () => {
      throw new Error("D1 dump() is not used on Durable Object SQLite; use streaming snapshots");
    },
    withSession: () => {
      throw new Error("D1 withSession() is not used on Durable Object SQLite");
    },
  } as unknown as D1Database;
}

/** How long a device's `/apps/` signed session URL lasts, in ms. */
const DEVICE_PAGE = 24 * 60 * 60 * 1000;
const ASSISTANT = "assistant-";

interface Shown {
  device: string;
  who: string;
  until: number;
}

let hmacKey: CryptoKey | undefined;
const signingKey = async (secret: string) =>
  (hmacKey ??= await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]));
const signs = (session: string) => new TextEncoder().encode(`apps/${session}`);

async function appsAddress(auth: Auth, session: string) {
  const { secret } = await auth.$context;
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await signingKey(secret), signs(session)));
  return `/apps/${session}.${bytesToHex(sig)}`;
}

const shownAs = (shown: Shown) => `${ASSISTANT}${btoa(JSON.stringify(shown)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;

async function appsSession(auth: Auth, url: URL): Promise<Signed | null> {
  const [session, hex = ""] = url.pathname.slice("/apps/".length).split("/")[0].split(".");
  const { adapter, internalAdapter, secret } = await auth.$context;
  const signature = Uint8Array.from(hex.match(/../g) ?? [], (byte) => parseInt(byte, 16));
  if (!(await crypto.subtle.verify("HMAC", await signingKey(secret), signature, signs(session)))) return null;
  const now = Date.now();
  if (session.startsWith(ASSISTANT)) {
    const { device, who: userWho, until } = JSON.parse(atob(session.slice(ASSISTANT.length).replace(/-/g, "+").replace(/_/g, "/"))) as Shown;
    if (!(until > now)) return null;
    const active = await DB.prepare("select 1 from device where id = ?").bind(device).first();
    return active ? { device, who: userWho } : null;
  }
  const stored = await adapter.findOne<{ userId: string; expiresAt: Date }>({ model: "session", where: [{ field: "id", value: session }] });
  if (!stored || stored.expiresAt.getTime() < now) return null;
  const user = (await internalAdapter.findUserById(stored.userId))!;
  return { device: await browserDevice(session), who: who(user) };
}

async function toRefused(response: Response): Promise<{ refused: RefusedResponse }> {
  return {
    refused: {
      status: response.status,
      body: await response.text(),
      headers: [...response.headers.entries()],
    },
  };
}

export class SignIn extends DurableObject<Cloudflare.Env> {
  #snapshots = new Snapshots(this.ctx.storage);
  #dirty = false;
  #db: D1Database;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.#db = sqliteDatabase(ctx.storage, () => {
      this.#dirty = true;
    });
    useDatabase(() => this.#db);
    useLocalSecret(() => this.#localSecret());
    ctx.blockConcurrencyWhile(async () => {
      this.#migrate();
      await this.#snapshots.remember({ prefix: "", name: "network", app: "sign-in" });
    });
  }

  #migrate() {
    const { sql } = this.ctx.storage;
    sql.exec("create table if not exists migrations_ran (ran integer not null)");
    const ran = Number(sql.exec("select ran from migrations_ran").toArray()[0]?.ran ?? 0);
    if (ran >= SCHEMA.length) return;
    this.ctx.storage.transactionSync(() => {
      for (const migration of SCHEMA.slice(ran)) {
        for (const statement of migration) sql.exec(statement);
      }
      sql.exec("delete from migrations_ran");
      sql.exec("insert into migrations_ran values (?)", SCHEMA.length);
    });
  }

  /** Local dev fallback secret stored in DO KV (never in SQLite, so never dumped to R2 snapshots). */
  async #localSecret(): Promise<string> {
    const stored = await this.ctx.storage.get<string>("local_secret");
    if (stored) return stored;
    const generated = bytesToHex(randomBytes(32));
    await this.ctx.storage.put("local_secret", generated);
    return generated;
  }

  async #in<T>(fn: () => Promise<T>, traceName?: string): Promise<T> {
    useDatabase(() => this.#db);
    useLocalSecret(() => this.#localSecret());
    try {
      return await said(fn, traceName);
    } finally {
      if (this.#dirty) {
        this.#dirty = false;
        await this.#snapshots.changed();
      }
    }
  }

  override fetch(request: Request): Promise<Response> {
    return this.#in(async () => {
      const url = new URL(request.url);
      if (url.pathname === "/sign-in/mine") {
        const device = await this.env.NETWORK.verifiedKey(request.url, Object.fromEntries(request.headers), "");
        if (!device) return this.env.NETWORK.unsigned(request.url, Object.fromEntries(request.headers));
        const found = await mine(device);
        return found ? Response.json(found, { headers: { "cache-control": "no-store" } }) : problem(403, "Only a device that's someone's asks this");
      }
      const auth = await at(url.origin);
      if (url.pathname === "/sign-in/ask") {
        if (request.headers.get("one-internal-edge") !== "1" && this.env.BUILDING !== true) {
          return problem(403, "Only the network's edge asks this");
        }
        const body = await request.text();
        let what: Ask;
        try {
          what = JSON.parse(body);
        } catch {
          return problem(400, "An ask is JSON");
        }
        return Response.json(await asked(auth, url.origin, what));
      }
      if (url.pathname === "/sign-in/logo") {
        const askedParams = Object.fromEntries(url.searchParams);
        const prelogin = new Request(new URL("/sign-in/auth/oauth2/public-client-prelogin", url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ client_id: askedParams.client_id, oauth_query: askedParams.oauth_query }),
        });
        const { logo_uri } = await (await auth.handler(prelogin)).json<{ logo_uri?: string }>().catch(() => ({ logo_uri: undefined }));
        const image = logo_uri?.startsWith("https://") ? await fetch(logo_uri).catch(() => null) : null;
        const kind = image?.ok ? image.headers.get("content-type") ?? "" : "";
        if (!image || !kind.startsWith("image/")) return new Response(null, { status: 404 });
        return new Response(image.body, { headers: { "content-type": kind, "cache-control": "private, max-age=3600" } });
      }
      return auth.handler(request);
    });
  }

  network() {
    return this.#in(() => network(), "SignIn/network");
  }

  sleepAfter() {
    return this.#in(async () => (await network()).sleep_after, "Who/sleepAfter");
  }

  who(urlStr: string, method: string, headers: Record<string, string>): Promise<Signed | { refused: RefusedResponse }> {
    return this.#in(async () => {
      const request = new Request(urlStr, { method, headers });
      const url = new URL(urlStr);
      const metadata = `${url.origin}/.well-known/oauth-protected-resource/mcp`;
      const auth = await at(url.origin);
      const resource = `${url.origin}/mcp`;
      if (url.pathname.startsWith("/apps/")) {
        const found = await appsSession(auth, url);
        return found ?? toRefused(new Response("Sign in again", { status: 401 }));
      }
      if (!request.headers.has("authorization")) {
        const answer = await auth.handler(new Request(`${url.origin}/sign-in/auth/get-session`, { headers: request.headers }));
        if (answer.status >= 500) {
          const why = "Signing in is busy. Try again in a moment.";
          return toRefused(Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: why, data: status(Code.UNAVAILABLE, "SIGN_IN_UNAVAILABLE", why) } }, { status: 503 }));
        }
        const signedIn = await answer.json<{ session?: { id: string }; user?: { name: string } } | null>();
        if (signedIn?.session && signedIn.user) {
          return {
            device: await browserDevice(signedIn.session.id),
            who: who(signedIn.user),
            session: signedIn.session.id,
            apps: await appsAddress(auth, signedIn.session.id),
            cookies: answer.headers.getSetCookie(),
          };
        }
      }
      let claims: Record<string, unknown> | undefined;
      const refused = await requireMcpAuth(auth, async (_, verified) => ((claims = verified), new Response()), { resource })(request);
      if (!claims) return toRefused(refused);
      const device = await assistant(claims.azp as string, claims.sub as string);
      const challenge = `Bearer error="invalid_token", resource_metadata="${metadata}"`;
      const active = await DB.prepare("select 1 from device where id = ? and kind = 'assistant'").bind(device).first();
      if (!active) return toRefused(new Response(null, { status: 401, headers: { "www-authenticate": challenge } }));
      const shown: Shown = { device, who: claims.who as string, until: (claims.exp as number) * 1000 };
      return {
        device,
        who: shown.who,
        apps: await appsAddress(auth, shownAs(shown)),
        challenge,
      };
    }, "Who/who");
  }

  owners(): Promise<string[]> {
    return this.#in(() => owners(), "Who/owners");
  }

  devices(user?: string): Promise<{ id: string; who: string; name: string; command: string | null }[]> {
    return this.#in(async () => {
      const name = user?.replace(/^users\//, "");
      const query = name
        ? DB.prepare(`select device.id, user.name as who, device.name, device.command from device join user on user.id = device."userId" where user.name = ? and device.kind = 'app'`).bind(name)
        : DB.prepare(`select device.id, user.name as who, device.name, device.command from device join user on user.id = device."userId" where device.kind = 'app'`);
      const { results } = await query.all<{ id: string; who: string; name: string; command: string | null }>();
      return results.map((r) => ({ id: r.id, who: `users/${r.who}`, name: r.name, command: r.command ?? null }));
    }, "Who/devices");
  }

  /** Returns all active app devices, network owners, and standing device grants in one SQLite round trip. */
  memberData(): Promise<{
    devices: { id: string; who: string; name: string; command: string | null }[];
    owners: string[];
    grants: { who: string; id: string; device: string; tool: string; arguments: Record<string, unknown> }[];
  }> {
    return this.#in(async () => {
      const [devices, ownerRows, grantRows] = await Promise.all([
        DB.prepare(`select device.id, user.name as who, device.name, device.command from device join user on user.id = device."userId" where device.kind = 'app'`).all<{
          id: string;
          who: string;
          name: string;
          command: string | null;
        }>(),
        DB.prepare(`select "user".name from owner join "user" on "user".id = owner."userId"`).all<{ name: string }>(),
        DB.prepare(`select "user".name as who, "grant".id, "grant".device, "grant".tool, "grant".arguments from "grant" join "user" on "user".id = "grant"."userId"`).all<{
          who: string;
          id: string;
          device: string;
          tool: string;
          arguments: string;
        }>(),
      ]);
      return {
        devices: devices.results.map((r) => ({ id: r.id, who: `users/${r.who}`, name: r.name, command: r.command ?? null })),
        owners: ownerRows.results.map((r) => `users/${r.name}`),
        grants: grantRows.results.map((r) => ({
          who: `users/${r.who}`,
          id: r.id,
          device: r.device,
          tool: r.tool,
          arguments: JSON.parse(r.arguments || "{}"),
        })),
      };
    }, "Who/memberData");
  }

  device(origin: string, device: string): Promise<Signed | null> {
    return this.#in(async () => {
      const owner = await DB.prepare('select user.name from device join user on user.id = device."userId" where device.id = ?').bind(device).first<{ name: string }>();
      if (!owner) return null;
      const shown: Shown = { device, who: who(owner), until: Date.now() + DEVICE_PAGE };
      return { device, who: shown.who, apps: await appsAddress(await at(origin), shownAs(shown)) };
    }, "Who/device");
  }

  vaultOpened(artifact: string, field: string, sealed: string, signed: unknown, moving?: boolean) {
    return this.#in(() => vaultOpened(artifact, field, sealed, signed, moving), "Who/vaultOpened");
  }

  vaultToCloud(artifact: string, field: string, transferSealed: string, signed: unknown) {
    return this.#in(() => vaultToCloud(artifact, field, transferSealed, signed), "Who/vaultToCloud");
  }

  spent(key: string) {
    return this.#in(() => spent(key), "Who/spent");
  }

  typedOpened(sealed: string, signed: unknown, owner: string) {
    return this.#in(() => typedOpened(sealed, signed, owner), "Who/typedOpened");
  }

  keysOpened(keyed: string, slot: string, server: string, published: string, signed: unknown) {
    return this.#in(() => keysOpened(keyed, slot, server, published, signed), "Who/keysOpened");
  }

  secretOpened(sealed: string, server: string, published: string, signed: unknown, owner: string) {
    return this.#in(() => secretOpened(sealed, server, published, signed, owner), "Who/secretOpened");
  }

  wrapEdgeSecret(xWing: string, signer: string, check: string) {
    return this.#in(() => backupEdgeSecret(xWing, signer, check), "Who/wrapEdgeSecret");
  }

  // Pure crypto helpers exposed on the DO for local dev when `EDGE_SECRET` Worker secret isn't set.
  attest(userWho: string, device: string, name: string, args: Record<string, unknown>): Promise<SignedCall> {
    return this.#in(() => attest(userWho, device, name, args), "Who/attest");
  }

  peerGrant(caller: string, target: string, userWho: string, stamp: string): Promise<SignedCall> {
    return this.#in(() => peerGrant(caller, target, userWho, stamp), "Who/peerGrant");
  }

  signMembers(payload: string): Promise<SignedCall> {
    return this.#in(() => signMembers(payload), "Who/signMembers");
  }

  vaultSealed(artifact: string, field: string, value: string, hosts: string[], made?: number) {
    return this.#in(() => vaultSealed(artifact, field, value, hosts, made), "Who/vaultSealed");
  }

  environmentSealed(name: string, value: string) {
    return this.#in(() => environmentSealed(name, value), "Who/environmentSealed");
  }

  environmentOpened(name: string, sealed: string) {
    return this.#in(() => environmentOpened(name, sealed), "Who/environmentOpened");
  }

  sealedTo(device: string, xWing: string, about: string, data: string) {
    return this.#in(() => sealedTo(device, xWing, about, data), "Who/sealedTo");
  }

  token(device: string) {
    return this.#in(() => token(device), "Who/token");
  }

  machine() {
    return this.#in(() => machine(), "Who/machine");
  }

  secretInfo() {
    return this.#in(() => secretInfo(), "Who/secretInfo");
  }

  expire() {
    return this.#in(async () => {
      const done = await Promise.allSettled([expire(), ensureEdgeSecretBackup()]);
      const failed = done.filter((one) => one.status === "rejected");
      if (failed.length) throw new AggregateError(failed.map((one) => one.reason), `${failed.length} of the sign-in cron jobs failed`);
    }, "cron sign-in");
  }

  async move(message: { op: string } & Record<string, unknown>): Promise<Record<string, unknown>> {
    const result = await moved(this.env, this.ctx.storage, this.#snapshots, "sign-in", message);
    if (message.op !== "snapshot" && typeof result.failed !== "string") {
      clearAuths();
      await this.env.NETWORK?.accessChanged?.();
    }
    return result;
  }

  override async alarm(): Promise<void> {
    await this.#snapshots.run(this.env, async () => dumpMove(this.ctx.storage, await this.#snapshots.own()));
  }
}
