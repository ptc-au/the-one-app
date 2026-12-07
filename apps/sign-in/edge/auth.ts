// Who signs in to a network, and what they let act as them: Better Auth, kept in this Worker's own database. A
// person signs in with a passkey. Where the network has a Google client (`GOOGLE_CLIENT_ID`), Google is only how
// someone sets up: an invitation for one Google account, or a Google Workspace domain the network's owner named
// (`domains`), proves who they are, and they go straight on to make a passkey (`/passkey/setup`). An assistant becomes theirs when they answer that one question
// for it, and a new device when they also say the code it shows matches the one they're shown, as Better Auth's
// device authorization has it, or when a device or assistant of theirs lets it in by that code. Whose each device is,
// a server keeps a copy of, which it copies from here (`whose`), so a call asks nothing here. What a person goes by
// is a line in this app's own artifact, `people/<name>`: the name they chose as they joined, and their email where
// how they signed in has one, which a server tells apps of by `people`.
import { env, waitUntil } from "cloudflare:workers";
import { betterAuth, getCurrentAdapter } from "better-auth";
import { APIError, createAuthEndpoint, createAuthMiddleware, getAuthoritativeSessionFromCtx, getOAuthState, getSessionFromCtx } from "better-auth/api";
import { deleteSessionCookie, parseCookies, setSessionCookie } from "better-auth/cookies";
import { jwt, testUtils } from "better-auth/plugins";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { DEVICE_CODE_GRANT_TYPE, getIssuer, oauthDeviceAuthorization, verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { passkey } from "@better-auth/passkey";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";
import Bowser from "bowser";
import * as z from "zod";
import { keepGoogle, keepNetwork, MOST, removeAll, setOwn } from "./pictures.ts";
import { bound, traced } from "./traced.ts";
import { addOwner, edgeKey, holders, opened, owners, proves, sealedWith, signSnapshot, verifySnapshot, wrapEdgeSecret } from "./signed.ts";
import type { AuthContext, BetterAuthOptions, BetterAuthPlugin, DBAdapter, GenericEndpointContext, User as AuthUser } from "better-auth";

declare global {
  namespace Cloudflare {
    /** Its bindings: its database and page, and what the edge gives every app's part (`core/edge/edge.js`). */
    interface Env {
      DB: D1Database;
      ASSETS: Fetcher;
      /** Which deployed version of this Worker this is (`version_metadata` in `wrangler.jsonc`). */
      VERSION: WorkerVersionMetadata;
      OWN: {
        write(name: string, data: string): Promise<boolean>;
        update(name: string, change: (was: string | null) => string | null | Promise<string | null>): Promise<string | null>;
        remove(name: string): Promise<void>;
      };
      NETWORK: {
        verifiedKey(url: string, headers: Record<string, string>, body: string): Promise<string | null>;
        unsigned(url: string, headers: Record<string, string>): Promise<Response>;
        admits(key: string, token: string | null): Promise<{ until?: number } | null>;
        forward(message: string): Promise<{ answer: string } | null>;
        presence(keys: string[]): Promise<Record<string, { connected: boolean; last_seen?: number } | null>>;
        accessChanged?(revoked?: { devices?: string[] }): Promise<void>;
      };
      /** The apps that use this network's passkeys and open its links (`vars` in `wrangler.jsonc`). */
      APPLE_APPS: string[];
      ANDROID_APPS: string[];
      ANDROID_KEYS: string[];
      /** Set only where the network is being built, on this machine (`core/edge/edge.js`). */
      BUILDING?: boolean;
      /**
       * The network's Google OAuth client, a web application's, whose redirect URI is
       * `<address>/sign-in/auth/callback/google`: secrets the network's own deploy sets, if it signs people in with
       * Google. Without them nobody does.
       */
      GOOGLE_CLIENT_ID?: string;
      GOOGLE_CLIENT_SECRET?: string;
      /**
       * Edge root wrapping secret (64 hex chars): derives `edgeKey()` and `edgeXWing()` and signs Better Auth sessions.
       * Stored as a Worker secret so losing D1 never bricks Vault items; falls back to D1 `secret` table only when unset
       * (local dev or before initial secret migration).
       */
      EDGE_SECRET?: string;
    }
  }
}

/** Its database, with each statement a request runs said in its telemetry line (`traced.ts`). */
export const DB = traced(() => env.DB);

/** What of Better Auth's database adapter is used here, whatever options it was made with. */
type Adapter = Pick<DBAdapter, "findMany" | "findOne" | "create" | "update" | "delete" | "deleteMany" | "incrementOne">;

/** Someone, as Better Auth keeps them here: `users/<name>`, and the name they go by. */
/**
 * Someone, as Better Auth keeps them here: `users/<name>`, the name they go by, every username they had before
 * (`was`, a JSON list, oldest first), and the username their key was made under where it was another (`keyed`).
 */
type User = AuthUser & { called?: string | null; was?: string | null; keyed?: string | null; googleSince?: Date | null };

/** Someone's account at this network, as a passkey of theirs is named: what they go by, and the network's address. */
const account = (user: User, origin: string) => `${user.called || user.name} · ${new URL(origin).host}`;

/** A device or an assistant someone let act as them. */
interface Device {
  id: string;
  userId: string;
  kind: "app" | "assistant";
  name: string;
  /** The command a person types to run the program that was let in, if it's one run from a terminal: `ptc`. */
  command?: string | null;
  createdAt: Date;
}

/** A grant, as it's kept (`grant`). */
interface Grant {
  id: string;
  device: string;
  tool: string;
  arguments: string;
  name: string;
  createdAt: string;
}

/** A device's code, as Better Auth's device authorization keeps it, with what the device calls itself. */
interface DeviceCode {
  id: string;
  deviceCode: string;
  userCode: string;
  clientId: string;
  userId?: string | null;
  status: "pending" | "approved" | "denied";
  expiresAt: Date;
  name: string;
  /** What `Device` says of the command. */
  command?: string | null;
  /** The X-Wing key an app published with its code, signed by its key, which its person's key is encrypted to. */
  xWing?: string | null;
  /**
   * `server` for a server's key, which its approval puts on the network's list, rather than making it a device;
   * `browser` for a browser's sign-in page, which is signed in as whoever lets it in (`/browser/token`).
   */
  scope?: string | null;
  /** Roughly where it asked from, as Cloudflare places its address: "Brisbane, Queensland". */
  where?: string | null;
  /** The device that scanned its code, by the name its person knows it by, and by its id (`scanned`). */
  scannedBy?: string | null;
  letInBy?: string | null;
  /** For a browser's code that was approved, the token of the one session it signs that browser in with (`/browser/token`). */
  session?: string | null;
}

/**
 * Where a new device's code is: waiting until someone signed in says it matches, or lets it in by it (`approve`), and
 * then approved; denied when they stop it; expired when its time passes with neither. Approved, denied and expired
 * are ends: the device learns which as it next asks (`/device/token`), and Better Auth forgets its code. A browser's
 * code stays until it ends (`/browser/token`), so a browser whose answer was lost is told again.
 */
type RequestState = "waiting" | "approved" | "denied" | "expired";

/**
 * An invitation: the hash of its link, whose it is once there's someone it's for, and when it ends; the email of the
 * Google account it's only for, if it names one; the device that asked for it, if one did; and the passkey made with
 * it, by its credential ID, once one was, when it ended. A link to join as someone new is for nobody until they join:
 * their username is made then, of the name they typed or the email they signed in with.
 */
interface Invite {
  id: string;
  userId?: string | null;
  email?: string | null;
  expiresAt: Date;
  device?: string | null;
  credential?: string | null;
}

/** How long ago someone may have answered the passkey question for it to count as them saying yes now, in seconds. */
const FRESH = 5 * 60;
/** The only paths a session Google alone made is good for: making a link to set a passkey up by, and ending itself. */
const SETUP_ONLY = ["/sign-in/auth/passkey/setup", "/sign-in/auth/sign-out"];
/**
 * How long a browser's session lasts without being used, in seconds, as Google's and GitHub's do: Better Auth moves
 * its end on each day it's used, and one not used for this long ends and leaves the list of devices.
 */
const UNUSED = 30 * 24 * 60 * 60;
/** How long the code a signed-in device shows for another to scan lasts, in minutes. */
const PHONE_CODE = 2;
/** How long a new device's code lasts, in milliseconds, which Better Auth's device authorization is told. */
const DEVICE_CODE_LASTS = 30 * 60 * 1000;
/**
 * How long a browser that was let in may ask again for the session it was given, in milliseconds: an answer lost on
 * the way (a poll that timed out) is given again, the same session, rather than a new code.
 */
const DELIVERED = 60 * 1000;
/** A browser's sign-in page asks for a code as `browser-<32 hex>`, a name nobody's key has. */
const BROWSER_CLIENT = /^browser-[0-9a-f]{32}$/;
/** Google's token endpoint, where a refresh token a person gave as they joined is checked (`google_check`). */
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
/** How long an invitation lasts, in milliseconds. */
const INVITED_FOR = 7 * 24 * 60 * 60 * 1000;
/**
 * How many codes no device shows a person may look up or let in by, and over how long, in seconds: on the sign-in
 * page (`/device`) and by the `approve` ask alike, counted for the person, never for the address they ask from, which
 * a household or an office shares. A code is one of 32⁸, so this only stops guessing at speed, and a code a device
 * shows is never counted. It's counted in the table Better Auth keeps its own limits in.
 */
const WRONG_CODES = { max: 5, window: 15 * 60 };
/** What `WRONG_CODES` counts for `user`. */
const wrongCodes = (adapter: Adapter, user: { id: string }) => limit(adapter, `wrong-codes/${user.id}`, WRONG_CODES);
/** What a person who tried too many codes no device shows is told. */
const tooManyCodes = (minutes: number) => `That's too many codes no device showed. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
const sha256 = async (text: string) => bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));

/** What a browser is called, from what it says of itself: "Chrome on Linux". */
function browser(agent?: string | null) {
  const { browser, os } = Bowser.parse(agent || " ");
  return [browser.name, os.name].filter(Boolean).join(" on ") || "A browser";
}

/** Roughly where a request came from, as Cloudflare places its address: "Brisbane, Queensland", or its country. */
function whereFrom(request: Request | undefined) {
  const cf = (request as { cf?: { city?: string; region?: string; country?: string } } | undefined)?.cf;
  return [cf?.city, cf?.region].filter(Boolean).join(", ") || cf?.country || null;
}

/** A user as relation tuples name them. Their name here is the part after `users/`. */
export const who = (user: { name: string }) => `users/${user.name}`;

/**
 * The device an assistant somewhere else is, to a server: one for each program a person let in, named by both.
 * It's the size of a key and nobody's key, so it never names a device that connects by one.
 */
export const assistant = (client: string, user: string) => sha256(`${client}\n${user}`);

/**
 * The device a browser that's signed in here is, to a server: one for each of its sessions, the size of a key and
 * nobody's key, as an assistant's is.
 */
export const browserDevice = (session: string) => sha256(`browser\n${session}`);

/**
 * Returns the edge root secret (64 hex chars) used to derive `edgeKey()`, `edgeXWing()`, and Better Auth signing keys.
 * Prefers the `EDGE_SECRET` Worker secret so losing D1 cannot lose the Vault wrapping key; falls back to D1's `secret`
 * table only when `EDGE_SECRET` is unset (e.g. local `wrangler dev` or before migration).
 */
export async function secret() {
  if (env.EDGE_SECRET) return env.EDGE_SECRET;
  const kept = await DB.prepare("select secret from secret").first<{ secret: string }>();
  if (!kept) throw new Error("The sign-in Worker has no EDGE_SECRET and its database has no secret (apply migrations or set EDGE_SECRET)");
  return kept.secret;
}

/**
 * Wraps `secret()` to the network recovery key's verified X-Wing public key and stores the signed ciphertext
 * in R2 (`network/own/sign-in/edge-secret.json`) so backups include it. Also stores the public recovery X-Wing
 * descriptor in `setting` (which `KEPT` snapshots to `accounts.json`) so `keep()` can refresh the backup if needed.
 */
export async function backupEdgeSecret(xWing: string, signer: string, check: string) {
  const envelope = await wrapEdgeSecret(xWing, signer, check);
  const descriptor = JSON.stringify({ xWing, signer: signer.toLowerCase(), check });
  await DB.prepare("insert or replace into setting (name, value) values ('recovery_x_wing', ?)").bind(descriptor).run();
  await env.OWN.update(
    "edge-secret.json",
    bound(async () => JSON.stringify(envelope)),
  );
  return { edge: envelope.edge };
}

/**
 * The tables and non-secret columns that say who's in the network, who owns it, and what lets them in: its people, its
 * owners, their passkeys (with each one's `encryptedKey`, already HPKE-encrypted to the passkey's PRF key), their
 * devices, their grants, its settings (`domains`, `retired`, branding), and Vault items waiting on approval. They're
 * kept in this app's own artifact as `accounts.json` (`keep`), signed with this edge's Ed25519 key (`edgeKey`) so a
 * compromised server holding the bucket's keys cannot forge an owner, device, or passkey, and so Backups copies them
 * with the rest of the bucket.
 *
 * Secret-bearing and ephemeral tables (`secret`, `session`, `account`, `verification`, `jwks`, `oauth*`, `deviceCode`,
 * `invite`, `rateLimit`, `signedNonce`) are never written: after a restore, people sign in again with their passkeys,
 * Google relinks by verified email, and assistants re-authorize. Order matches foreign keys (`user` first).
 */
export const KEPT = {
  user: ["id", "name", "email", "emailVerified", "image", "createdAt", "updatedAt", "called", "was", "keyed", "googleSince"],
  owner: ["userId", "createdAt"],
  passkey: ["id", "name", "publicKey", "userId", "credentialID", "counter", "deviceType", "backedUp", "transports", "createdAt", "aaguid", "prfKey", "encryptedKey", "replaces", "device"],
  device: ["id", "userId", "kind", "name", "createdAt", "command"],
  grant: ["id", "userId", "device", "tool", "arguments", "name", "createdAt"],
  setting: ["name", "value"],
  vaultWaiting: ["artifact", "since"],
} as const;

type KeptTable = keyof typeof KEPT;
const KEPT_TABLES = Object.keys(KEPT) as KeptTable[];

/**
 * Keeps the database's non-secret durable tables (`KEPT`) in the bucket as a signed snapshot (`accounts.json`),
 * writing only when they changed. Because Ed25519 signatures are deterministic, an unchanged database produces the
 * exact same bytes and skips the bucket write.
 *
 * If D1 has no users yet and `accounts.json` exists in the bucket, it restores from `accounts.json` ONLY if its
 * signature verifies under THIS edge's key (`edgeKey`). Any unsigned, tampered, or differently-signed snapshot is
 * refused without touching D1 or clobbering `accounts.json` (a lost D1 with a new secret is restored explicitly with
 * `one restore --d1 ... --edge-key / --recovery-key-from`). The edge calls this every ten minutes (`wrangler.jsonc`).
 */
export async function keep() {
  // Its statements are said with the cron's, as `update` calls it back from the edge's Worker (`bound`).
  await env.OWN.update(
    "accounts.json",
    bound(async (was: string | null) => {
      const rows = await DB.batch(
        KEPT_TABLES.map((table) => DB.prepare(`select ${KEPT[table].map((column) => `"${column}"`).join(", ")} from "${table}" order by rowid`)),
      );
      if (rows[0].results.length === 0) {
        if (!was) return null;
        const kept = await verifySnapshot(was, (await edgeKey()).public);
        if (!kept || !kept.user?.length) {
          console.log(JSON.stringify({ telemetry: { error: "Refused sign-in snapshot in accounts.json: signature did not verify for this edge" } }));
          return was;
        }
        const statements = KEPT_TABLES.flatMap((table) => {
          const allowed = KEPT[table] as readonly string[];
          return (kept[table] ?? []).map((row) => {
            const columns = allowed.filter((column) => column in row);
            const sql = `insert into "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) values (${columns.map(() => "?").join(", ")})`;
            return DB.prepare(sql).bind(...columns.map((column) => row[column]));
          });
        });
        if (statements.length) await DB.batch(statements);
        console.log(`Gave sign-in's database back its ${kept.user.length} people, as kept in the bucket`);
        return was;
      }
      const payload = JSON.stringify(Object.fromEntries(KEPT_TABLES.map((table, at) => [table, rows[at].results])));
      return JSON.stringify(await signSnapshot(payload));
    }),
  );
  // Keep `edge-secret.json` in R2 wrapped to the network's recovery X-Wing key if configured and missing/stale.
  const recoveryRow = await DB.prepare("select value from setting where name = 'recovery_x_wing'").first<{ value: string }>();
  if (recoveryRow?.value) {
    let parsed: { xWing?: string; signer?: string; check?: string } | null = null;
    try {
      parsed = JSON.parse(recoveryRow.value);
    } catch {
      console.log(JSON.stringify({ telemetry: { error: "Invalid recovery_x_wing JSON in sign-in setting table" } }));
    }
    if (parsed?.xWing && parsed?.signer && parsed?.check) {
      const { xWing: rx, signer, check } = parsed;
      await env.OWN.update(
        "edge-secret.json",
        bound(async (was: string | null) => {
          const currentEdge = (await edgeKey()).public;
          if (was) {
            try {
              const existing = JSON.parse(was) as { edge?: string; payload?: string };
              const inner = existing.payload ? (JSON.parse(existing.payload) as { check?: string; signer?: string }) : null;
              if (existing.edge === currentEdge && inner?.check === check && inner?.signer === signer.toLowerCase()) return was;
            } catch {
              // Malformed existing backup; re-wrap cleanly below.
            }
          }
          return JSON.stringify(await wrapEdgeSecret(rx, signer, check));
        }),
      );
    }
  }
}

/**
 * A browser that signs in again, as it does for an approval that needs a new sign-in, replaces the session it had: the
 * one its request carries is deleted, as the cookie for it is replaced.
 */
async function replaced(session: { token: string }, ctx: GenericEndpointContext | null) {
  const old = ctx && (await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret));
  if (old && old !== session.token) await ctx.context.internalAdapter.deleteSession(old);
}

/** Bumps the edge's global access stamp and disconnects active sockets for any removed devices. */
async function gone(devices?: string[]) {
  await env.NETWORK?.accessChanged?.(devices?.length ? { devices } : undefined);
}

/**
 * Deletes the sessions that ended (`UNUSED`), which Better Auth otherwise deletes only as one is used again, and the
 * codes that ended, as every sign-in page a browser opens asks for one (`/browser/token`), which Better Auth otherwise
 * deletes only as its device next asks. The edge calls this every ten minutes.
 */
export async function expire() {
  const now = new Date().toISOString();
  await DB.batch([DB.prepare('delete from session where "expiresAt" <= ?').bind(now), DB.prepare('delete from "deviceCode" where "expiresAt" <= ?').bind(now)]);
}

/** Whose the device `device` is, as a server asks: `{who}`, or nothing for one that's nobody's, as new as what's here. Each browser that's signed in is one, by its key. */
async function whoseDevice(device: string) {
  const [devices, sessions] = await DB.batch<{ id?: string; name: string }>([
    DB.prepare('select user.name from device join user on user.id = device."userId" where device.id = ?').bind(device),
    DB.prepare('select session.id, user.name from session join user on user.id = session."userId" where session."expiresAt" > ?').bind(new Date().toISOString()),
  ]);
  if (devices.results[0]) return { who: who(devices.results[0]) };
  for (const { id, name } of sessions.results) if ((await browserDevice(id!)) === device) return { who: who({ name }) };
  return {};
}

/** Makes `device` the user's, under `name`, from now on, and says which command ran it if it was run from a terminal. */
async function place(adapter: Adapter, device: string, kind: Device["kind"], name: string, user: { id: string; name: string }, command?: string | null) {
  const [was] = await adapter.findMany<Device>({ model: "device", where: [{ field: "id", value: device }] });
  if (was) await adapter.delete({ model: "device", where: [{ field: "id", value: was.id }] });
  await adapter.create({ model: "device", data: { id: device, userId: user.id, kind, name, command: command ?? null, createdAt: new Date() }, forceAllowId: true });
  await gone(was ? [was.id] : undefined);
}

/**
 * Writes what `user` goes by where a server reads it: the name they chose, and their email where it's one they
 * proved. Better Auth keeps an email for everyone, made up for whoever signs in only with a passkey, which isn't one.
 */
async function goesBy(user: User) {
  const person = { called: user.called ?? null, email: user.emailVerified ? user.email : null };
  await env.OWN.update(`people/${user.name}`, () => JSON.stringify(person));
}

/** The picture in a Google ID token's claims (`picture`), whose address Google sizes, or null. The token is Google's own, handed over as Better Auth signed them in. */
function pictureOf(idToken: string | null | undefined) {
  try {
    const claims = JSON.parse(atob(idToken!.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return typeof claims.picture === "string" ? claims.picture : null;
  } catch {
    return null;
  }
}

/**
 * Takes the picture Google has for someone who joins with it, from the ID token Better Auth keeps as their account is
 * made, in the transaction that makes them, whose user only a query in it sees. One Google didn't answer for keeps
 * none until they set their own, as joining doesn't wait for it.
 */
async function fromGoogle(account: { userId: string; providerId: string; idToken?: string | null }, ctx: GenericEndpointContext | null) {
  if (account.providerId !== "google" || !ctx) return;
  const user = await (await getCurrentAdapter(ctx.context.adapter)).findOne<User>({ model: "user", where: [{ field: "id", value: account.userId }] });
  if (user) await keepGoogle(user.name, pictureOf(account.idToken)).catch((error) => console.log(JSON.stringify({ telemetry: { error: `Couldn't take ${user.name}'s picture from Google: ${error.message}` } })));
}

/** Someone made, where they're the network's first, makes its picture too: its icon, or the One App's, which `set_network` changes. */
async function created(user: User) {
  await goesBy(user);
  await keepNetwork((await network()).icon?.png ?? null, false);
}

/** Removes a device from D1, bumps the global access stamp, and drops its open sockets. */
async function remove(adapter: Adapter, device: { id: string }) {
  await adapter.delete({ model: "device", where: [{ field: "id", value: device.id }] });
  await DB.prepare('delete from "grant" where device = ?').bind(device.id).run();
  await gone([device.id]);
}

/**
 * Takes someone out of the network: nothing acts as them from then on, they sign in nowhere, and what they made stays
 * under the names they had, which nobody else is given (`free`), as GitHub retires the name of an account that still
 * has repos. Someone who never joined made nothing. What they go by.
 */
async function removePerson(adapter: Adapter, user: User) {
  const mine = [{ field: "userId", value: user.id }];
  if (await joined(adapter, user)) await retire([user.name, ...JSON.parse(user.was ?? "[]")]);
  const removed = (await adapter.findMany<Device>({ model: "device", where: mine })).map((d) => d.id);
  if (removed.length) await adapter.deleteMany({ model: "device", where: mine });
  for (const model of ["oauthRefreshToken", "oauthAccessToken", "oauthConsent", "session", "passkey", "invite", "account"])
    await adapter.deleteMany({ model, where: mine });
  await adapter.delete({ model: "user", where: [{ field: "id", value: user.id }] });
  await gone(removed);
  await env.OWN.remove(`people/${user.name}`);
  await removeAll(user.name);
  return user.called ?? user.name;
}

/**
 * What Google says of the account a person joined with, by the refresh token it gave then, as Google's token endpoint
 * answers for it (RFC 6749 §5.2): `ok`; `refused` where it says the grant no longer stands (`invalid_grant`: the
 * account was suspended or deleted, or took the network's access away), or where it's no longer at the Workspace
 * domain they joined by; and `unknown` for anything else (Google down or slow, a limit, the network's own client
 * refused), which is never taken as a refusal: it's asked again the next day. It's their own grant, so no admin's
 * is needed.
 */
async function googleSays(refreshToken: string, domain: string | null): Promise<"ok" | "refused" | "unknown"> {
  const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: env.GOOGLE_CLIENT_ID!, client_secret: env.GOOGLE_CLIENT_SECRET! });
  const response = await fetch(GOOGLE_TOKEN, { method: "POST", body, signal: AbortSignal.timeout(10_000) }).catch(() => null);
  if (!response) return "unknown";
  const said = (await response.json().catch(() => ({}))) as { error?: string; id_token?: string };
  if (response.status === 400 && said.error === "invalid_grant") return "refused";
  if (!response.ok) return "unknown";
  if (!domain || !said.id_token) return "ok";
  try {
    const claims = JSON.parse(atob(said.id_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return claims.hd === domain ? "ok" : "refused";
  } catch {
    return "unknown";
  }
}

/** What someone is told whose invitation ended, or was used. */
const expired = () => new APIError("FORBIDDEN", { code: "invitation_expired", message: "That invitation expired. Ask for another." });
/** The invitation a link carries, if it's one that still stands. The link is kept nowhere: only its hash is. */
async function invited(adapter: Adapter, link: string | undefined) {
  const [invite] = await adapter.findMany<Invite>({ model: "invite", where: [{ field: "id", value: await sha256(link ?? "") }] });
  if (!invite || invite.expiresAt < new Date()) throw expired();
  return invite;
}

/**
 * What the sign-in page sends with a passkey it makes (`context`): the invitation's link, and after a colon, for
 * someone joining, the name they typed, which their username is made of.
 */
function carried(context: string | null | undefined) {
  const [link, ...typed] = (context ?? "").split(":");
  return { link, called: typed.join(":").trim().slice(0, 100) };
}

/**
 * Where a device asks for a code and for its answer, as the metadata says (RFC 8628): the device authorization
 * endpoint, and the token endpoint with the device code grant. Each names its key as `client_id`.
 */
const DEVICE_CODE = "/sign-in/auth/device/code";
const TOKEN = "/sign-in/auth/oauth2/token";
/** Where Better Auth answers a device that isn't an OAuth client, with a session the device has no use for. */
const DEVICE_TOKEN = "/sign-in/auth/device/token";
/** Where a person signs in, which the authorization endpoint shows one who comes with nothing to authorize. */
const AUTHORIZE = "/sign-in/auth/oauth2/authorize";
const SIGN_IN = "/sign-in/";

/** A passkey as Better Auth keeps it, with what lets it unlock its person's key. */
interface Passkey {
  id: string;
  userId: string;
  name?: string;
  credentialID: string;
  createdAt: Date;
  prfKey?: string | null;
  encryptedKey?: string | null;
  replaces?: string | null;
  /** The device whose Add Passkey made it. */
  device?: string | null;
}

/**
 * The passkey named by `credential` in what the sign-in page asks, which this browser's session was made with in the
 * last few minutes, and whose it is: what it says of a passkey's PRF output is believed only from that passkey.
 */
async function usedJustNow(ctx: { body?: { credential?: unknown } } & Parameters<typeof getAuthoritativeSessionFromCtx>[0]) {
  const session = await getAuthoritativeSessionFromCtx(ctx);
  const credential = String(ctx.body?.credential ?? "");
  const made = session as { session: { passkey?: string | null; createdAt: Date } } | null;
  if (!session || made!.session.passkey !== credential || Date.now() - new Date(made!.session.createdAt).getTime() >= FRESH * 1000)
    throw new APIError("FORBIDDEN", { message: "Sign in again with that passkey." });
  const [passkey] = await ctx.context.adapter.findMany<Passkey>({ model: "passkey", where: [{ field: "userId", value: session.user.id }, { field: "credentialID", value: credential }] });
  if (!passkey) throw new APIError("FORBIDDEN", { message: "That isn't one of your passkeys." });
  return { passkey, user: session.user as User };
}

/**
 * Throws unless this browser's session was made in the last few minutes, with a passkey or with Google: what lets
 * another device or an app act as its person is approved only by them just now, as WebAuthn's user verification and
 * GitHub's sudo mode have it, whatever a page asked first.
 */
async function signedInJustNow(ctx: Parameters<typeof getAuthoritativeSessionFromCtx>[0]) {
  const session = await getAuthoritativeSessionFromCtx(ctx);
  // A browser signed in by a code (`PHONE_CODE`, `/browser/token`) used neither, so what it was given isn't an approval.
  const made = session as { session: { codeFrom?: string | null } } | null;
  if (!session || made!.session.codeFrom || Date.now() - new Date(session.session.createdAt).getTime() >= FRESH * 1000)
    throw new APIError("FORBIDDEN", { message: "Sign in again to approve this." });
  return session;
}

/** A device's code as Better Auth looks it up: its letters and digits, in capitals. */
const plain = (code: unknown) => String(code).replace(/[^a-zA-Z0-9]/g, "").toUpperCase();

/**
 * A session Google alone made (`setup`) is nobody's but for the two things it's for (`SETUP_ONLY`): every other request
 * is made without its cookies, before any endpoint or hook of Better Auth's or ours asks who it's from, so whatever it
 * is (MCP, consent, a device's code, every sign-in) finds nobody signed in. It ends `FRESH` seconds after it was made.
 */
const setupOnly = {
  id: "setup-only",
  async onRequest(request: Request, ctx: AuthContext) {
    const cookies = request.headers.get("cookie");
    if (!cookies || SETUP_ONLY.includes(new URL(request.url).pathname)) return;
    const { sessionToken, sessionData } = ctx.authCookies;
    const token = parseCookies(cookies).get(sessionToken.name)?.split(".")[0];
    const found = token && (await ctx.internalAdapter.findSession(decodeURIComponent(token)));
    if (!found || !(found.session as { setup?: boolean | null }).setup) return;
    if (Date.now() - found.session.createdAt.getTime() >= FRESH * 1000) await ctx.internalAdapter.deleteSession(found.session.token);
    const headers = new Headers(request.headers);
    headers.set("cookie", cookies.split(/;\s*/).filter((cookie) => ![sessionToken.name, sessionData.name].some((name) => cookie.startsWith(name))).join("; "));
    return { request: new Request(request, { headers }) };
  },
} satisfies BetterAuthPlugin;

/**
 * Devices, the invitations people join by, and what ties a device's code to its key, beside what Better Auth
 * keeps. A device asks for its code with its key as `client_id`, signed with that key, so a code is only ever for
 * the key that asked for it, and the key is that device's once its person says the code matches.
 */
const devices = () => ({
  id: "devices",
  schema: {
    device: {
      fields: {
        userId: { type: "string", references: { model: "user", field: "id" } },
        // `app` connects by its key, and `assistant` comes in over the web with a token.
        kind: { type: "string" },
        name: { type: "string" },
        // `ptc` for the program a terminal ran, which signed it in (`ptc CLI on workspace`); nothing for an app.
        command: { type: "string", required: false },
        createdAt: { type: "date" },
      },
    },
    invite: { fields: { userId: { type: "string", required: false, references: { model: "user", field: "id" } }, email: { type: "string", required: false }, expiresAt: { type: "date" }, device: { type: "string", required: false }, credential: { type: "string", required: false } } },
    // What a device that asked to be let in calls itself, which its person is shown with its code, the command that
    // ran it if a terminal did, roughly where it asked from, the device of theirs that scanned its code, and the X-Wing
    // key an app published with it (`core/encryption/src/cipher.rs`).
    deviceCode: {
      fields: {
        name: { type: "string", required: false },
        xWing: { type: "string", required: false },
        command: { type: "string", required: false },
        where: { type: "string", required: false },
        scannedBy: { type: "string", required: false },
        letInBy: { type: "string", required: false },
        session: { type: "string", required: false },
      },
    },
    // What lets a passkey unlock its person's key on a new device (`client/passkey.ts`): the public key its PRF output
    // derives, empty for a passkey that said it has none, and their key, encrypted to it by a device that holds it.
    // A passkey made to replace one that can't unlock (`replaces`) takes its place once it unlocks the key.
    passkey: { fields: { prfKey: { type: "string", required: false }, encryptedKey: { type: "string", required: false }, replaces: { type: "string", required: false }, device: { type: "string", required: false } } },
    // The passkey a browser's session was made with, by its credential ID, or, for a browser signed in by a code
    // (`PHONE_CODE`, `/browser/token`), the device that let it in: a browser's session ID, or an app's key.
    // `setup`: Google alone made it, so it's good only for making a passkey (`SETUP_ONLY`).
    session: { fields: { passkey: { type: "string", required: false }, codeFrom: { type: "string", required: false }, setup: { type: "boolean", required: false, input: false } } },
  },
  endpoints: {
    /**
     * Where a device's code is (`RequestState`), or `unknown` for one Better Auth has forgotten or never made, so the
     * sign-in page says a code has ended before it asks anyone to sign in for it, and whether it's a server's.
     */
    deviceState: createAuthEndpoint("/device/state", { method: "GET", query: z.object({ user_code: z.string() }) }, async (ctx) => {
      const code = await ctx.context.adapter.findOne<DeviceCode>({ model: "deviceCode", where: [{ field: "userCode", value: plain(ctx.query.user_code) }] });
      // A code that ended on its own, with the one its device shows now, as it asks for another each time: where its
      // person is offered that, not a dead end. A code its person stopped isn't followed: they said no to it.
      const [next] =
        code && state(code) === "expired"
          ? (await ctx.context.adapter.findMany<DeviceCode>({ model: "deviceCode", where: [{ field: "clientId", value: code.clientId }] }))
              .filter((other) => state(other) === "waiting" && !other.userId && (other.scope ?? null) === (code.scope ?? null))
              .toSorted((a, b) => new Date(b.expiresAt).getTime() - new Date(a.expiresAt).getTime())
          : [];
      return ctx.json({ state: code ? state(code) : "unknown", next: next?.userCode ?? null });
    }),
    /** Whether an invitation stands, and the email of the only Google account it's for, if it names one, so the sign-in page offers just that. */
    inviteState: createAuthEndpoint("/invite/state", { method: "GET", query: z.object({ invite: z.string() }) }, async (ctx) =>
      ctx.json({ email: (await invited(ctx.context.adapter, ctx.query.invite)).email ?? null }),
    ),
    /** How someone sets up here, which the sign-in page offers: Google, where it's set up, and the domains whose people may with it. */
    socialProviders: createAuthEndpoint("/social-providers", { method: "GET" }, async (ctx) =>
      ctx.json({ providers: env.GOOGLE_CLIENT_ID ? ["google"] : [], domains: await domains() }),
    ),
    /**
     * What Google's proof, as the browser comes back from it, is made into: a link to make a passkey by, for the person
     * Google just proved, and how many they have. The session Google made ends here, so nobody is signed in by Google alone:
     * they make a passkey, which signs them in, or use one they have.
     */
    passkeySetup: createAuthEndpoint("/passkey/setup", { method: "POST" }, async (ctx) => {
      const session = await getAuthoritativeSessionFromCtx(ctx);
      const made = session as { session: { setup?: boolean | null; createdAt: Date; token: string } } | null;
      if (!session || !made!.session.setup || Date.now() - new Date(session.session.createdAt).getTime() >= FRESH * 1000)
        throw new APIError("FORBIDDEN", { message: "Google didn't just say who you are. Start again." });
      const adapter = await getCurrentAdapter(ctx.context.adapter);
      const passkeys = await adapter.findMany({ model: "passkey", where: [{ field: "userId", value: session.user.id }] });
      const link = await invitation(adapter, session.user, 15 * 60 * 1000);
      await ctx.context.internalAdapter.deleteSession(made!.session.token);
      deleteSessionCookie(ctx);
      return ctx.json({ link, passkeys: passkeys.length });
    }),
    /**
     * What the sign-in page opens a signed-in device's code with (`phone_code`): the code is used up, and this browser is
     * signed in as that device's person, in a session of its own, which says which device let it in (`codeFrom`).
     */
    oneTimeTokenSignIn: createAuthEndpoint("/one-time-token/sign-in", { method: "POST", body: z.object({ token: z.string() }) }, async (ctx) => {
      const { internalAdapter, adapter } = ctx.context;
      const used = await internalAdapter.consumeVerificationValue(`one-time-token:${await sha256(ctx.body.token)}`);
      if (!used || new Date(used.expiresAt) < new Date()) throw new APIError("BAD_REQUEST", { code: "used", message: "This code was already used or has expired. Show a new one on your other device." });
      const { session, device } = JSON.parse(used.value) as { session?: string; device?: string };
      // The device that showed it has to still be its person's.
      const from = session ? await internalAdapter.findSession(session) : null;
      const [app] = device ? await adapter.findMany<Device>({ model: "device", where: [{ field: "id", value: device }] }) : [];
      const user = from && from.session.expiresAt > new Date() ? from.user : app ? await internalAdapter.findUserById(app.userId) : null;
      if (!user) throw new APIError("BAD_REQUEST", { code: "signed_out", message: "The device that showed this code was signed out. Sign in there and show a new one." });
      const made = await internalAdapter.createSession(user.id, false, { codeFrom: from ? from.session.id : app!.id });
      await setSessionCookie(ctx, { session: made, user });
      return ctx.json({});
    }),
    /**
     * Where a browser's sign-in page, which shows its own code for a signed-in device to scan, learns what became of
     * it, every few seconds, as a device polls RFC 8628's token endpoint: still waiting, and whether a device has
     * scanned it; let in, when this browser is signed in as whoever let it in, in a session of its own; not let in
     * (Not Me); or ended. The device code it carries is the secret only this browser was given.
     */
    browserToken: createAuthEndpoint("/browser/token", { method: "POST", body: z.object({ device_code: z.string() }) }, async (ctx) => {
      const { adapter, internalAdapter } = ctx.context;
      const find = () => adapter.findOne<DeviceCode>({ model: "deviceCode", where: [{ field: "deviceCode", value: ctx.body.device_code }] });
      let code = await find();
      if (!code || code.scope !== "browser" || state(code) === "expired" || (code.session && new Date(code.expiresAt) < new Date())) return ctx.json({ state: "expired" });
      const by = code.scannedBy ?? null;
      if (state(code) === "waiting") return ctx.json({ state: "waiting", scanned_by: by });
      // A code that was stopped stays until it ends, so a poll whose answer was lost is told again.
      if (state(code) === "denied") return ctx.json({ state: "denied", by });
      // The one session an approval makes is chosen by its token in one conditional change, and made by whichever
      // poll finds it missing: a session's token is its alone, so of polls at once only one makes it, and every poll
      // until `DELIVERED` ends is given that one. A poll that chose it and couldn't make it, as where D1 lost the
      // statement or its answer, leaves it to the next, where every poll after it waited until the code ended.
      let chose = false;
      if (!code.session) {
        const token = bytesToHex(randomBytes(16));
        const where = [{ field: "id", value: code.id }, { field: "session", operator: "eq" as const, value: null }];
        chose = !!(await adapter.incrementOne({ model: "deviceCode", where, increment: {}, set: { session: token, expiresAt: new Date(Date.now() + DELIVERED) } }));
        code = chose ? { ...code, session: token } : (await find())!;
      }
      const made = (!chose && (await internalAdapter.findSession(code.session!))) || (await delivered(internalAdapter, code));
      if (!made) return ctx.json({ state: "waiting", scanned_by: by });
      await setSessionCookie(ctx, made);
      return ctx.json({ state: "approved", by });
    }),
    // The sign-in page says which key a passkey's PRF output derives, or that it gave none, as it's just been used.
    passkeyPrfKey: createAuthEndpoint("/passkey/prf-key", { method: "POST" }, async (ctx) => {
      const { passkey } = await usedJustNow(ctx);
      const key = ctx.body?.key === null ? "" : String(ctx.body?.key ?? "");
      // An X-Wing key (`client/passkey.ts`): 1216 bytes, in hex.
      if (key && !/^[0-9a-f]{2432}$/.test(key)) throw new APIError("BAD_REQUEST", { message: "That isn't a passkey's key." });
      // One made to replace another of theirs that can't unlock says so, and takes its place once it unlocks the key
      // (`encrypt_for_passkeys`): the other stays until then, so they're never left with no way in.
      const [replaced] = key && ctx.body?.replaces ? await ctx.context.adapter.findMany<Passkey>({ model: "passkey", where: [{ field: "userId", value: passkey.userId }, { field: "id", value: String(ctx.body.replaces) }] }) : [];
      if (replaced && replaced.id !== passkey.id && !replaced.prfKey) await ctx.context.adapter.update({ model: "passkey", where: [{ field: "id", value: passkey.id }], update: { replaces: replaced.id } });
      // Made with the link a device of theirs asked for, it's that device's, which lets it unlock with no code to check.
      const [invite] = passkey.device ? [] : await ctx.context.adapter.findMany<Invite>({ model: "invite", where: [{ field: "credential", value: passkey.credentialID }] });
      if (invite?.device) await ctx.context.adapter.update({ model: "passkey", where: [{ field: "id", value: passkey.id }], update: { device: invite.device } });
      // A passkey that gave no PRF output this time, where a web view or provider didn't pass it on, keeps the key it
      // gave before, and what's encrypted to it.
      if (!key && passkey.prfKey) return ctx.json({});
      // One whose PRF output derived an X25519 key, as before X-Wing, has its person's key encrypted to its X-Wing key
      // instead, by the page that just opened it with that output, in place of the one from before.
      const rewrapped = typeof ctx.body?.encrypted === "string" && passkey.prfKey?.length === 64 && passkey.encryptedKey ? ctx.body.encrypted : null;
      if (passkey.prfKey !== key) await ctx.context.adapter.update({ model: "passkey", where: [{ field: "id", value: passkey.id }], update: { prfKey: key, encryptedKey: rewrapped } });
      return ctx.json({});
    }),
    // Where a passkey just used has no PRF, the sign-in page makes one that has and replaces it, as Sign In & Security's
    // Add Passkey makes one.
    passkeyAnother: createAuthEndpoint("/passkey/another", { method: "POST" }, async (ctx) => {
      const { passkey, user } = await usedJustNow(ctx);
      const replaces = passkey.prfKey ? "" : `&replaces=${passkey.id}`;
      return ctx.json({ link: `/sign-in/?passkey#passkey=${await invitation(ctx.context.adapter, user, 15 * 60 * 1000)}${replaces}` });
    }),
    // What the sign-in page opens with a passkey's PRF output, on a new device: the person's key, encrypted to it.
    passkeyEncryptedKey: createAuthEndpoint("/passkey/encrypted-key", { method: "POST" }, async (ctx) => {
      const { passkey, user } = await usedJustNow(ctx);
      // Their key is sealed to their passkeys by the username it was made under, which a rename doesn't change.
      return ctx.json({ owner: `users/${(user as User).keyed ?? user.name}`, who: who(user), key: passkey.encryptedKey || null, prf_key: passkey.prfKey || null });
    }),
    // The network's servers and this edge, as it lists them, which no server changes (`holders`): the only ones a
    // passkey hands its person's keys to (`hand-over.ts`), whatever a server says is waiting for them.
    passkeyServers: createAuthEndpoint("/passkey/servers", { method: "POST" }, async (ctx) => {
      if (!(await getAuthoritativeSessionFromCtx(ctx))) throw new APIError("FORBIDDEN", { message: "Sign in again with your passkey." });
      return ctx.json({ servers: await holders() });
    }),
  },
  async onRequest(request: Request) {
    const url = new URL(request.url);
    // The web client sends a person who isn't signed in to the authorization endpoint the metadata names, with no
    // OAuth client of its own: what it shows them is the page they sign in on.
    if (url.pathname === AUTHORIZE && request.method === "GET" && !url.searchParams.has("client_id"))
      return { response: Response.redirect(new URL(SIGN_IN + url.search, url.origin).href, 302) };
    if (url.pathname !== DEVICE_CODE && url.pathname !== TOKEN) return;
    // A device asks with a form, as RFC 8628 has it.
    const body = await request.clone().text();
    const form = Object.fromEntries(new URLSearchParams(body));
    if (url.pathname === TOKEN) console.log(JSON.stringify({ telemetry: { attributes: { "oauth.grant_type": form.grant_type ?? "", "oauth.client_id": (form.client_id ?? "").slice(0, 80), "user_agent.name": (request.headers.get("user-agent") ?? "").slice(0, 80) } } }));
    if (url.pathname === TOKEN && form.grant_type !== DEVICE_CODE_GRANT_TYPE) return;
    // A browser's sign-in page asks for a code of its own, with no key: what letting it in gives it is a session, which
    // only its device code fetches (`/browser/token`), never a key's place among its person's devices.
    if (url.pathname === DEVICE_CODE && (form.scope === "browser" || BROWSER_CLIENT.test(form.client_id ?? ""))) {
      if (form.scope === "browser" && BROWSER_CLIENT.test(form.client_id ?? "")) return;
      return { response: Response.json({ error: "invalid_request", error_description: "A browser's code is asked for as `browser-<32 hex>` with the scope `browser`" }, { status: 400 }) };
    }
    // Whatever names a key as `client_id` is signed with it (`core/edge/ask.ts`).
    const key = await env.NETWORK.verifiedKey(request.url, Object.fromEntries(request.headers), body);
    if (!key || key !== form.client_id) {
      const refused = { error: "invalid_client", error_description: "Sign what you ask with the key it names, by a clock within 15 minutes of the right time" };
      return { response: Response.json(refused, { status: 401 }) };
    }
    if (url.pathname !== TOKEN) return;
    // Which device is waiting, so one that asks too often is known by its span.
    console.log(JSON.stringify({ telemetry: { attributes: { "one.device": key } } }));
    // A device is no OAuth client, so it's answered as Better Auth answers a device of its own, which takes JSON.
    return { request: new Request(new URL(DEVICE_TOKEN, url.origin), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(form) }) };
  },
  hooks: {
    before: [
      {
        // Allow on the consent page goes on to the passkey question, so it has to have just been answered. Cancel
        // needs no one signed in: Better Auth asks for a session to say no, so it's answered here, as Better Auth
        // would, at the redirect its own authorization endpoint checked before it signed the query.
        matcher: (ctx) => ctx.path === "/oauth2/consent",
        handler: createAuthMiddleware(async (ctx) => {
          if (ctx.body?.accept !== true) {
            const signed = String(ctx.body?.oauth_query ?? "");
            if (!(await verifyOAuthQueryParams(signed, ctx.context.secret))) throw new APIError("BAD_REQUEST", { error: "invalid_signature" });
            const query = new URLSearchParams(signed);
            const denied = new URLSearchParams({ error: "access_denied", error_description: "User denied access" });
            if (query.get("state")) denied.set("state", query.get("state")!);
            denied.set("iss", getIssuer(ctx, { loginPage: SIGN_IN, consentPage: SIGN_IN }));
            const url = new URL(query.get("redirect_uri")!);
            for (const [name, value] of denied) url.searchParams.set(name, value);
            return ctx.json({ redirect: true, url: url.href });
          }
          await signedInJustNow(ctx);
        }),
      },
      {
        // A device's code is looked up only for someone signed in, and only so many codes no device shows
        // (`WRONG_CODES`), for them: Better Auth's own limit counts every lookup from an address.
        matcher: (ctx) => ctx.path === "/device",
        handler: createAuthMiddleware(async (ctx) => {
          const session = await getSessionFromCtx(ctx);
          if (!session) throw new APIError("UNAUTHORIZED", { message: "Sign in to approve a device." });
          const missed = await wrongCodes(ctx.context.adapter, session.user);
          if (missed.count >= WRONG_CODES.max) throw new APIError("TOO_MANY_REQUESTS", { message: tooManyCodes(missed.minutes) });
        }),
      },
      {
        // Approving a device makes it its person's from then on, so it's asked of a sign-in just now. It's answered
        // here, as the `approve` ask answers one (`answer`): Better Auth approves it, and only then could an app be made
        // its person's, or a browser say which browser let it in, each a change of its own after.
        matcher: (ctx) => ctx.path === "/device/approve",
        handler: createAuthMiddleware(async (ctx) => {
          const code = await ctx.context.adapter.findOne<DeviceCode>({ model: "deviceCode", where: [{ field: "userCode", value: plain(ctx.body?.userCode) }] });
          const { user, session } = await signedInJustNow(ctx);
          // One that can't be approved is answered by Better Auth, which says why.
          if (!code || state(code) !== "waiting" || code.userId !== user.id) return;
          if (!(await answer(ctx.context.adapter, code, user, "approved", session.id)))
            throw new APIError("BAD_REQUEST", { error: "invalid_request", error_description: "Device code already processed" });
          return ctx.json({ success: true });
        }),
      },
    ],
    after: [
      {
        // A browser's session keeps which passkey made it, so only that passkey's page says what unlocks with it.
        matcher: (ctx) => (ctx.path === "/passkey/verify-authentication" || ctx.path === "/passkey/verify-registration") && !!ctx.context.newSession,
        handler: createAuthMiddleware(async (ctx) => {
          await ctx.context.internalAdapter.updateSession(ctx.context.newSession!.session.token, { passkey: String(ctx.body.response.id) });
        }),
      },
      {
        // A device's code keeps what the device calls itself, or for a browser what it says it is, the command that ran
        // it, if a terminal did, and roughly where it asked from, which whoever scans its code is shown, and an app's
        // X-Wing key, which whoever lets it in checks it signed before they encrypt its person's key to it.
        matcher: (ctx) => ctx.path === "/device/code" && !(ctx.context.returned instanceof Error),
        handler: createAuthMiddleware(async (ctx) => {
          const said = ctx.body.scope === "browser" ? browser(ctx.request?.headers.get("user-agent")) : String(ctx.body.name ?? "").trim().slice(0, 100);
          const command = String(ctx.body.command ?? "").trim().slice(0, 100) || null;
          const xWing = /^[A-Za-z0-9+/=]{1,2000}$/.test(String(ctx.body.x_wing ?? "")) ? String(ctx.body.x_wing) : null;
          const update = { name: said || "A device", command, where: whereFrom(ctx.request), xWing };
          await ctx.context.adapter.update({ model: "deviceCode", where: [{ field: "deviceCode", value: (ctx.context.returned as { device_code: string }).device_code }], update });
        }),
      },
      {
        // A code no device shows counts against whoever looked it up (`WRONG_CODES`).
        matcher: (ctx) => ctx.path === "/device" && (ctx.context.returned as { body?: { error?: string } } | undefined)?.body?.error === "invalid_request",
        handler: createAuthMiddleware(async (ctx) => {
          const session = await getSessionFromCtx(ctx);
          if (session) await (await wrongCodes(ctx.context.adapter, session.user)).again();
        }),
      },
      {
        // Whoever the code is shown to is told what it's for.
        matcher: (ctx) => ctx.path === "/device" && !!(ctx.context.returned as { client_id?: string } | undefined)?.client_id,
        handler: createAuthMiddleware(async (ctx) => {
          const code = await ctx.context.adapter.findOne<DeviceCode>({ model: "deviceCode", where: [{ field: "userCode", value: plain(ctx.query?.user_code) }] });
          return ctx.json({ ...(ctx.context.returned as object), name: code!.name, x_wing: code!.xWing ?? null });
        }),
      },
      {
        // The device connects by its key, so the session Better Auth makes for it when it learns its answer would
        // only be listed as a browser that isn't one.
        matcher: (ctx) => ctx.path === "/device/token" && !!ctx.context.newSession,
        handler: createAuthMiddleware(async (ctx) => {
          await ctx.context.internalAdapter.deleteSession(ctx.context.newSession!.session.token);
        }),
      },
      {
        // An assistant that was just let in is one of that person's devices from then on.
        matcher: (ctx) => ctx.path === "/oauth2/consent" && ctx.body?.accept === true && !(ctx.context.returned instanceof Error),
        handler: createAuthMiddleware(async (ctx) => {
          const { adapter } = ctx.context;
          const { user } = (await getSessionFromCtx(ctx))!;
          const client = new URLSearchParams(ctx.body.oauth_query).get("client_id")!;
          const [{ name }] = await adapter.findMany<{ name?: string }>({ model: "oauthClient", where: [{ field: "clientId", value: client }] });
          await place(adapter, await assistant(client, user.id), "assistant", name || "An assistant", user);
        }),
      },
    ],
  },
}) satisfies BetterAuthPlugin;

/**
 * Fetches an assistant's metadata document, or what that names, as Better Auth's CIMD asks: over HTTPS, and never
 * by a redirect. Better Auth refuses an address that's private before asking. A name that resolves to one is
 * refused by Cloudflare itself, which resolves it once and connects to what it resolved: a Worker's fetch reaches
 * only the public internet.
 */
function fetchMetadata(input: RequestInfo | URL, init?: RequestInit) {
  const request = new Request(input, { ...init, redirect: "manual" });
  if (new URL(request.url).protocol !== "https:" || !["GET", "HEAD"].includes(request.method)) throw new TypeError("Only an HTTPS GET or HEAD");
  return fetch(request);
}

/**
 * How Better Auth is set up for the network at `origin`, signing with `secret`, in `database`: the Worker's D1, or
 * the SQLite a migration is worked out against (`generate.ts`).
 */
export function options(origin: string, secret: string, database: BetterAuthOptions["database"] = DB, name = ONE_APP) {
  return {
    baseURL: origin,
    basePath: "/sign-in/auth",
    secret,
    database,
    // The JWT plugin signs the tokens an assistant is given, and hands out none of its own. A device asks for its
    // answer at the token endpoint, which passes it on to `/device/token` once it's checked its signature.
    disabledPaths: ["/token", "/device/token"],
    session: { expiresIn: UNUSED, freshAge: FRESH },
    // The name a person chose as they joined, which they can change: the one they're `users/<name>` by is chosen
    // for them, as they're invited, and never changes.
    user: {
      additionalFields: {
        called: { type: "string", required: false, input: true },
        was: { type: "string", required: false, input: false },
        keyed: { type: "string", required: false, input: false },
        // When Google first gave a refresh token for them, which it's asked with every day (`google_check`): from then
        // on, someone with a passkey signs in with it or a QR code, and Google only says they're still who joined.
        googleSince: { type: "date", required: false, input: false },
      },
      // Someone new joins with Google only by an invitation, or from a Workspace domain the network's owner named.
      validateUserInfo: async ({ source }) => {
        if (source.oauth?.providerId !== "google" || source.action !== "create-user") return;
        if ((await getOAuthState())?.invite || (await admits(source.oauth.profile ?? {}))) return;
        return { error: "not_invited", errorDescription: "This network lets your Google account in only with an invitation. Ask its owner for one." };
      },
    },
    // A network with a Google client sets people up with it, choosing the account each time.
    // It asks for offline access, so Google gives a refresh token the network checks with every day (`google_check`),
    // which Google gives only as it asks for consent.
    socialProviders: env.GOOGLE_CLIENT_ID
      ? { google: { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET!, prompt: "select_account consent" as const, accessType: "offline" as const } }
      : {},
    databaseHooks: {
      user: {
        // Someone joining with Google is `users/<name>` made of their email, and goes by the name they typed on the
        // sign-in page, or Google's. An invitation for an email is only for the Google account with it. One for a user
        // who hasn't joined (the network's first owner) is that user, who's made again as they join, by the same name.
        create: {
          before: async (user, ctx) => {
            if (ctx?.params?.id !== "google") return;
            // Better Auth makes the user in a transaction, which a query outside it would wait for.
            const adapter = await getCurrentAdapter(ctx.context.adapter);
            const invite = await invitedToGoogle(adapter);
            if (invite?.email && !(user.emailVerified && user.email.toLowerCase() === invite.email))
              throw new APIError("FORBIDDEN", { code: "invitation_for_another_email", message: `This invitation is for ${invite.email}. Continue with that Google account.` });
            const invitee = invite?.userId ? await adapter.findOne<User>({ model: "user", where: [{ field: "id", value: invite.userId }] }) : null;
            // Used once: of two sign-ins with it at once, only the one that deletes it goes on.
            if (invite && !(await adapter.deleteMany({ model: "invite", where: [{ field: "id", value: invite.id }] }))) throw expired();
            if (invitee) await adapter.delete({ model: "user", where: [{ field: "id", value: invitee.id }] });
            // The name someone joining typed on the sign-in page, which only says what they go by.
            const typed = String((await getOAuthState())?.called ?? "").trim().slice(0, 100);
            return { data: { ...user, name: invitee?.name ?? (await freeName(adapter, user.email)), called: typed || invitee?.called || user.name } };
          },
          after: created,
        },
        update: { after: goesBy },
      },
      // Better Auth keeps Google's ID token as someone joins with it, which has their picture.
      account: { create: { after: fromGoogle } },
      // A browser that's signed in is one of its person's devices for as long as it is: the web client asks as its
      // session (`worker.ts`).
      session: {
        create: {
          // The session Google makes is for setting up a passkey only, and lasts as long as that takes (`SETUP_ONLY`).
          before: async (session, ctx) => (ctx?.params?.id === "google" ? { data: { ...session, setup: true, expiresAt: new Date(Date.now() + FRESH * 1000) } } : undefined),
          after: async (session, ctx) => {
            await replaced(session, ctx);
            if (ctx?.params?.id !== "google") return;
            const adapter = await getCurrentAdapter(ctx.context.adapter);
            const [account] = await adapter.findMany<{ refreshToken?: string | null }>({ model: "account", where: [{ field: "userId", value: session.userId }, { field: "providerId", value: "google" }] });
            const user = await adapter.findOne<User>({ model: "user", where: [{ field: "id", value: session.userId }] });
            if (account?.refreshToken && !user?.googleSince) await adapter.update({ model: "user", where: [{ field: "id", value: session.userId }], update: { googleSince: new Date() } });
          },
        },
        // After, as a device is removed (`remove`): what servers copy is what's here.
        delete: { after: async () => gone() },
      },
    },
    // Better Auth limits how often an address asks only where NODE_ENV says production, which a Worker's doesn't,
    // and counts in memory, which each copy of a Worker has its own of.
    // Better Auth's own limit on looking up a device's code counts every lookup from an address, which a household
    // or an office shares: that one is counted for the person instead (`WRONG_CODES`). Its limit on a token, 20 a
    // minute from an address, isn't kept: a token is only given for a refresh token or a code, which can't be guessed,
    // and every server and device behind one address asks for theirs at once as they start (PTC's three servers and
    // Andre's devices, 429 each time its machine restarted, 23 Nov).
    // A browser's sign-in page asks for a code of its own as it opens (`/device/code`, `browser`), so that's counted for
    // its address, as Better Auth counts a sign-in.
    rateLimit: { enabled: true, storage: "database", customRules: { "/device": false, "/oauth2/token": false, "/device/code": { window: 60, max: 20 } } },
    // Cloudflare says where a request came from in a header of its own. Its cookies are named the One App's, since a
    // browser sends a parent domain's cookies too, and another Better Auth there names its own `better-auth.*`,
    // which it would send first: a network at a subdomain wasn't signed in by its own after another's on its parent domain.
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] }, cookiePrefix: "one" },
    plugins: [
      setupOnly,
      jwt({ disableSettingJwtHeader: true }),
      passkey({
        // Where a passkey is asked for: the network's pages, and its Android apps, which Credential Manager names by
        // their signing certificate (`android:apk-key-hash:`), those assetlinks.json trusts with its passkeys. An
        // iPhone's app is named by the network's own address.
        origin: [origin, ...androidOrigins()],
        // What a password manager names the passkey (WebAuthn's `rp.name`): the network's name (`network`), where it
        // named it after the host ("Ptcau").
        rpName: name,
        registration: {
          // Whoever holds an invitation makes their first passkey with it, signed in as nobody yet.
          requireSession: false,
          // A passkey is its person's account at this network, wherever it syncs to, so that's its name, in the
          // password manager that keeps it and in Sign In & Security: "André van Tonder · one.example.com".
          // Someone joining by a link for nobody yet has no user until their passkey is made: it's made then (below), by
          // the ID chosen here.
          resolveUser: async ({ ctx, context }) => {
            const { link, called } = carried(context);
            const invite = await invited(ctx.context.adapter, link);
            if (invite.email) throw new APIError("BAD_REQUEST", { message: `This invitation is for ${invite.email}. Continue with that Google account.` });
            if (invite.userId) {
              const user = (await ctx.context.internalAdapter.findUserById(invite.userId))! as User;
              return { id: user.id, name: account(user, origin), displayName: account(user, origin) };
            }
            if (!called) throw new APIError("BAD_REQUEST", { message: "Say your name first." });
            return { id: bytesToHex(randomBytes(16)), name: `${called} · ${new URL(origin).host}`, displayName: `${called} · ${new URL(origin).host}` };
          },
          // An invitation is used once. It's kept, ended, with the passkey made by it, which is the device's that asked
          // for it from when its key is first said (`/passkey/prf-key`). For someone new, their user is made here, in the
          // transaction that makes their passkey: their username is made of the name they typed.
          afterVerification: async ({ ctx, user, context, verification }) => {
            const { link, called } = carried(context);
            const adapter = await getCurrentAdapter(ctx.context.adapter);
            const invite = await invited(adapter, link);
            const credential = verification.registrationInfo?.credential.id;
            // Ended by one conditional change, before anyone is made: of two passkeys made by it at once, only one is.
            const unused = [{ field: "id", value: invite.id }, { field: "credential", operator: "eq" as const, value: null }];
            if (!(await adapter.incrementOne({ model: "invite", where: unused, increment: {}, set: { expiresAt: new Date(), credential } }))) throw expired();
            if (!invite.userId) {
              await made(adapter, origin, await freeName(adapter, called), called, user.id);
              await adapter.update({ model: "invite", where: [{ field: "id", value: invite.id }], update: { userId: user.id } });
            }
            return { name: user.name };
          },
        },
      }),
      // What lets an assistant somewhere else in at /mcp, as MCP's authorization says. Its consent page is the sign-in
      // page, whose Allow goes on to the passkey.
      mcp({
        loginPage: SIGN_IN,
        consentPage: SIGN_IN,
        resource: `${origin}/mcp`,
        scopes: ["openid", "profile", "offline_access"],
        allowPublicClientPrelogin: true,
        // Most assistants still register themselves, which MCP keeps for them.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        // Who the token's holder acts as, so that asking for their servers asks nothing of the database.
        customAccessTokenClaims: ({ user }) => ({ who: who(user!) }),
      }),
      // An assistant may instead name itself by the address of its metadata document, which MCP recommends and
      // Claude asks for first. Better Auth checks the address, fetches it within 5 seconds and 5 KB, checks it names
      // that address and the redirect it asks for, and keeps it as its cache headers say.
      cimd({ fetchClientMetadataResource: fetchMetadata, metadataProfile: "mcp-2026-07-28" }),
      // A new device shows a code, and its link carries it. Its person opens that where they sign in, and says
      // whether the code they're shown matches. The metadata names where it asks (RFC 8628).
      // A device's `client_id` is its key, which it signed what it asked with (`onRequest` in `devices`).
      oauthDeviceAuthorization({ verificationUri: SIGN_IN, validateClient: async () => true, expiresIn: `${DEVICE_CODE_LASTS / 1000}s` }),
      devices(),
    ],
  } satisfies BetterAuthOptions;
}

/** Better Auth, as this Worker sets it up. */
/**
 * The origin Android's Credential Manager says a passkey was asked for by an app signed with each certificate in
 * `ANDROID_KEYS`: its SHA-256 in base64url, with no padding (https://developer.android.com/identity/sign-in/credential-manager#verify-origin).
 */
const androidOrigins = () =>
  env.ANDROID_KEYS.map((fingerprint) => {
    const bytes = fingerprint.split(":").map((byte) => parseInt(byte, 16));
    return `android:apk-key-hash:${btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
  });

const authFor = (origin: string, secret: string, name?: string) => betterAuth(options(origin, secret, DB, name));
export type Auth = ReturnType<typeof authFor>;
const auths = new Map<string, Auth>();

/**
 * Better Auth for the network at `origin`, made once for as long as this Worker stays loaded. A promise made in one
 * request settles only in that request, and Better Auth makes what it needs (`$context`) in the request that first
 * asks: so that request waits for it, and Better Auth is kept for others only once it's made. Requests that come
 * before that each read the secret and make it.
 */
export async function at(origin: string): Promise<Auth> {
  const kept = auths.get(origin);
  if (kept) return kept;
  const auth = authFor(origin, await secret(), (await network()).name ?? ONE_APP);
  await auth.$context;
  auths.set(origin, auth);
  return auth;
}

/**
 * How many times `key` was counted within `window` seconds of the last, in the table Better Auth keeps its own limits
 * in: how many, the minutes until it may be counted again, and `again()`, which counts one more.
 */
async function limit(adapter: Adapter, key: string, { window }: { window: number }) {
  const [row] = await adapter.findMany<{ count: number; lastRequest: number | string }>({ model: "rateLimit", where: [{ field: "key", value: key }] });
  const lastRequest = Number(row?.lastRequest ?? 0);
  const count = row && Date.now() - lastRequest < window * 1000 ? row.count : 0;
  const again = () => {
    const data = { key, count: count + 1, lastRequest: Date.now() };
    return row ? adapter.update({ model: "rateLimit", where: [{ field: "key", value: key }], update: data }) : adapter.create({ model: "rateLimit", data });
  };
  return { count, minutes: Math.ceil((lastRequest + window * 1000 - Date.now()) / 60_000), again };
}

/**
 * The session a browser's approved code chose by its token (`browserToken`), made now, or, where another poll made it
 * at once, that one; none where it couldn't be made.
 */
async function delivered(internalAdapter: Awaited<Auth["$context"]>["internalAdapter"], code: DeviceCode) {
  const user = (await internalAdapter.findUserById(code.userId!))!;
  try {
    return { session: await internalAdapter.createSession(user.id, false, { codeFrom: code.letInBy, token: code.session! }, true), user };
  } catch {
    return internalAdapter.findSession(code.session!);
  }
}

/** Where a request to sign in is (`RequestState`). */
function state(code: DeviceCode): RequestState {
  if (code.status !== "pending") return code.status;
  return new Date(code.expiresAt) < new Date() ? "expired" : "waiting";
}

/**
 * Moves a device's code that's waiting to `to`, as `user`'s answer, and makes the device theirs if it's approved.
 * Only a code nobody else has opened moves, and only once: whether it did.
 */
/**
 * The device of `user`'s, `device` by its id as `devices` lists it, that lets another in, by a code it shows or one it
 * scanned: an app of theirs, or a browser they signed in with a passkey or Google. A browser a code signed in lets
 * nothing in, so a code seen over someone's shoulder signs in one browser and no more.
 */
async function letsIn(adapter: Adapter, internalAdapter: Awaited<Auth["$context"]>["internalAdapter"], user: { id: string }, device: string | undefined) {
  const [app] = device ? await adapter.findMany<Device>({ model: "device", where: [{ field: "userId", value: user.id }, { field: "id", value: device }] }) : [];
  if (app?.kind === "app") return { device: app };
  const session = (await internalAdapter.listSessions(user.id, { onlyActiveSessions: true })).find(({ id }) => id === device) as (Awaited<ReturnType<typeof internalAdapter.listSessions>>[number] & { codeFrom?: string | null }) | undefined;
  if (!session) return { error: "Only a device you're signed in on lets another in." };
  if (session.codeFrom) return { error: "This browser was signed in with a code, so it can't let other devices in. Sign in here with your passkey first, or use the device that let it in." };
  return { session };
}

async function answer(adapter: Adapter, code: DeviceCode, user: { id: string; name: string }, to: "approved" | "denied", by?: string) {
  if (state(code) !== "waiting" || (code.userId && code.userId !== user.id)) return false;
  const where = [
    { field: "id", value: code.id },
    { field: "status", value: "pending" },
    { field: "userId", operator: "eq" as const, value: code.userId ?? null },
  ];
  // A browser let in is signed in by whoever let it in (`codeFrom`), or, let in by an assistant, by none of their devices.
  const set = { status: to, userId: user.id, letInBy: code.letInBy ?? by ?? "assistant" };
  if (to !== "approved" || code.scope === "browser") return !!(await adapter.incrementOne({ model: "deviceCode", where, increment: {}, set }));
  // An app is its person's in the same change that approves its code, one D1 batch: a request that stopped, or stalled
  // until the code ended, between the two would leave the app approved and nobody's, or showing a new code while it's in.
  const waiting = 'id = ? and status = \'pending\' and "userId" is ?';
  const [, approved] = await DB.batch([
    DB.prepare(
      `insert into device (id, "userId", kind, name, command, "createdAt") select ?, ?, 'app', ?, ?, ? where exists (select 1 from "deviceCode" where ${waiting})
       on conflict (id) do update set "userId" = excluded."userId", kind = excluded.kind, name = excluded.name, command = excluded.command, "createdAt" = excluded."createdAt"`,
    ).bind(code.clientId, user.id, code.name, code.command ?? null, new Date().toISOString(), code.id, code.userId ?? null),
    DB.prepare(`update "deviceCode" set status = ?, "userId" = ?, "letInBy" = ? where ${waiting}`).bind(set.status, set.userId, set.letInBy, code.id, code.userId ?? null),
  ]);
  // Invalidate edge caches and drop any previous owner's socket if the device key was reassigned.
  if (approved.meta.changes) await gone([code.clientId]);
  return approved.meta.changes === 1;
}

/**
 * A link whoever opens it joins the network by, as someone new: their username comes from how they sign in, so
 * nobody makes one up for them. With `email`, only the Google account with that email joins by it. Nothing is sent to it.
 */
async function invite(adapter: Adapter, origin: string, email: unknown) {
  const address = String(email ?? "").trim().toLowerCase();
  if (address && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return { error: `${address} isn't an email.` };
  if (address && !env.GOOGLE_CLIENT_ID) return { error: "Only Google sign-in can tell whose email it is, and this network has no Google client." };
  return { link: joinLink(origin, await invitation(adapter, null, INVITED_FOR, undefined, address || undefined)) };
}

/**
 * A new link for someone who has joined to make a passkey by, as a way back when they've lost every one: whoever joins
 * by it is them, so it's made only when the server says it may be (`again`): the network's owner asked, for someone who
 * isn't an owner. An owner who lost a passkey adds one on a device they're signed in on, as Apple and Google have it.
 */
async function reinvite(adapter: Adapter, origin: string, name: string, user: User | undefined, again: boolean) {
  if (!user) return { error: `${name} hasn't joined this network.` };
  if (!again) return { error: `${name} has joined. Only the network's owner invites someone again, and never an owner, who adds a passkey on a device they're signed in on.` };
  return { link: joinLink(origin, await invitation(adapter, user, INVITED_FOR)) };
}

/**
 * The first owner, who the network is built for: their user is made as they're invited, by the name it's built with,
 * and is its owner from then on (`owners`). Once it has one, nobody else is invited this way, so a server can't make
 * an owner, or someone who hasn't joined, join as whoever it names.
 */
async function inviteOwner(adapter: Adapter, origin: string, name: string, user: User | undefined) {
  const now = await owners();
  if (now.length && !now.includes(`users/${name}`)) return { error: `The network's first owner is ${now[0]}. Invite anyone else with sign-in_invite.` };
  if (user && (await joined(adapter, user))) return { joined: true };
  if (!user && !(await free(adapter, name))) return { error: USERNAME.test(name) ? `${name} is taken: someone has it, had it, or the network's addresses use it.` : RULE };
  const first = user ?? (await made(adapter, origin, name));
  await addOwner(first.id);
  await gone();
  return { link: joinLink(origin, await invitation(adapter, first, INVITED_FOR)) };
}

/** Where someone opens an invitation. */
const joinLink = (origin: string, invitation: string) => `${origin}/sign-in/#invite=${invitation}`;

/** The user `name`, made here, going by `called` if they said, with the ID `id` if it was chosen. */
function made(adapter: Adapter, origin: string, name: string, called?: string, id?: string): Promise<User> {
  // Better Auth keeps a unique email for everyone, so each has one made of their name here. Nothing is sent to it.
  const now = new Date();
  return adapter.create<User>({ model: "user", data: { ...(id && { id }), name, ...(called && { called }), email: `${name}@${new URL(origin).hostname}`, emailVerified: false, createdAt: now, updatedAt: now }, forceAllowId: !!id });
}

/**
 * A new invitation, for `user` to make a passkey by or for someone new (`null`), lasting `lasts` milliseconds: what's
 * carried after `#invite=` or `#passkey=` in a link, for the device that asked for it if one did, and for the Google
 * account with `email` if it names one. It ends the one made for them before, or for that email.
 */
async function invitation(adapter: Adapter, user: { id: string } | null, lasts: number, device?: string | null, email?: string) {
  if (user) await adapter.deleteMany({ model: "invite", where: [{ field: "userId", value: user.id }] });
  if (email) await adapter.deleteMany({ model: "invite", where: [{ field: "email", value: email }] });
  const link = bytesToHex(randomBytes(24));
  await adapter.create({ model: "invite", data: { id: await sha256(link), userId: user?.id ?? null, email: email ?? null, expiresAt: new Date(Date.now() + lasts), device: device ?? null }, forceAllowId: true });
  return link;
}

/** Whether `user` has joined: they made a passkey, or signed in with Google. */
const joined = async (adapter: Adapter, user: { id: string }) =>
  (await Promise.all(["passkey", "account"].map((model) => adapter.findMany({ model, where: [{ field: "userId", value: user.id }] })))).some((rows) => rows.length > 0);

/** The usernames of people taken out, which nobody is given, as what they made is still there under them. */
async function retired(): Promise<string[]> {
  const kept = await DB.prepare("select value from setting where name = 'retired'").first<{ value: string }>();
  return kept ? JSON.parse(kept.value) : [];
}

/** Keeps `names` out of anyone's hands from now on. */
async function retire(names: string[]) {
  await DB.prepare("insert into setting (name, value) values ('retired', ?) on conflict (name) do update set value = excluded.value").bind(JSON.stringify([...new Set([...(await retired()), ...names])])).run();
}

/** The Google Workspace domains whose people join by signing in with Google, as the network's owner said (`domains`). */
async function domains(): Promise<string[]> {
  const kept = await DB.prepare("select value from setting where name = 'domains'").first<{ value: string }>();
  return kept ? JSON.parse(kept.value) : [];
}

/**
 * The network's name, icon and logo, as its owner said (`network`): what its sign-in page and web app show, and its
 * own apps are finished with; and its own Android app's package name, which its passkeys and links are its as well. Its icon is on a tile of its own, as a Home Screen and a tab show it, and its logo is
 * its mark alone, with no tile, as its pages draw it, as the One App's are `apple-touch-icon.png` and `Logo.png`: one
 * for a light page and one for a dark, either of which shows on both where it's alone. Each picture is a square PNG,
 * as base64, with its size, and is the One App's where there's none.
 */
export async function network(): Promise<{ name: string | null; icon: Picture | null; logo: { light?: Picture; dark?: Picture } | null; android_package: string | null; apple_app: string | null; sleep_after: number | null }> {
  const { results } = await DB.prepare("select name, value from setting where name in ('name', 'icon', 'logo', 'android_package', 'apple_app', 'sleep_after')").all<{ name: string; value: string }>();
  const kept = Object.fromEntries(results.map(({ name, value }) => [name, JSON.parse(value)]));
  return { name: kept.name ?? null, icon: kept.icon ?? null, logo: kept.logo ?? null, android_package: kept.android_package ?? null, apple_app: kept.apple_app ?? null, sleep_after: kept.sleep_after ?? null };
}

/** A square PNG, as base64, with its size. */
type Picture = { png: string; size: number };

/** A network's name where it has none of its own. */
export const ONE_APP = "the One App";

/** The most an icon may be, as PNG's bytes. */
const ICON_BYTES = 1024 * 1024;

/** A network's icon as it's given, base64: its size, where it's a square PNG no bigger than `ICON_BYTES`. */
function square(base64: string): number | string {
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  } catch {
    return "An icon is a PNG as base64.";
  }
  if (bytes.length > ICON_BYTES) return "An icon is 1 MB at most.";
  // PNG's signature, then its first chunk, IHDR, with its width and height.
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, at) => bytes[at] === byte);
  const view = new DataView(bytes.buffer);
  if (!png || bytes.length < 24) return "An icon is a PNG.";
  const [width, height] = [view.getUint32(16), view.getUint32(20)];
  return width === height ? width : "An icon is square.";
}

/**
 * Whether a Google account may join with no invitation: Google says it's a Workspace account of a domain the network's
 * owner named (its `hd` claim), and that its email, at that domain, is verified. An email at the domain alone isn't
 * enough, since anyone can make a Google account with any email.
 */
async function admits(profile: { hd?: unknown; email?: unknown; email_verified?: unknown }) {
  const domain = typeof profile.hd === "string" ? profile.hd.toLowerCase() : "";
  const email = String(profile.email ?? "").toLowerCase();
  return !!domain && profile.email_verified === true && email.endsWith(`@${domain}`) && (await domains()).includes(domain);
}

/**
 * The invitation a Google sign-in carries (`invite` in its OAuth state, which the sign-in page sends). If it's for a
 * user, they join with Google as they would have with a passkey, and only someone who hasn't joined does: someone who
 * has signs in as they joined.
 */
async function invitedToGoogle(adapter: Adapter) {
  const link = (await getOAuthState())?.invite;
  if (typeof link !== "string") return null;
  const invite = await invited(adapter, link);
  const user = invite.userId ? await adapter.findOne<User>({ model: "user", where: [{ field: "id", value: invite.userId }] }) : null;
  if (user && (await joined(adapter, user))) throw new APIError("FORBIDDEN", { code: "joined", message: `${user.called || user.name} has joined already. Sign in as you joined.` });
  return invite;
}

/**
 * A username, as GitHub's: lowercase letters, digits, dots and hyphens, starting and ending with a letter or a digit,
 * at most 39 (`core/runtime/src/serve/renames.rs`).
 */
const USERNAME = /^[a-z0-9](?:[a-z0-9.-]{0,37}[a-z0-9])?$/;
const RULE = "A username is lowercase letters, digits, dots and hyphens, starting and ending with a letter or a digit.";
/** What addresses and tool inputs already use, which nobody is called: `users/network` would read as the network. */
const RESERVED = new Set(["network", "groups", "users", "settings", "everyone", "servers", "links", "link", "webhooks", "sign-in", "mcp", "apps", "skills", "relay", "ping", "presigner", "llms.txt", "privacy", "admin", "root", "owner"]);

/**
 * Whether `name` is a username nobody has: it keeps the rule, isn't reserved, and nobody is called it or was before
 * a rename, as an old name leads to whoever has it now (`was`), as GitHub's old usernames do.
 */
async function free(adapter: Adapter, name: string) {
  if (!USERNAME.test(name) || RESERVED.has(name)) return false;
  if (await adapter.findOne({ model: "user", where: [{ field: "name", value: name }] })) return false;
  if ((await retired()).includes(name)) return false;
  return !(await DB.prepare("select 1 from \"user\", json_each(\"user\".\"was\") where json_each.value = ?").bind(name).first());
}

/** A username nobody has, made of the name someone typed or an email's local part, as someone new joins. */
async function freeName(adapter: Adapter, from: string) {
  const made = from.split("@")[0].normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9.-]+/g, "-").replace(/([.-])[.-]+/g, "$1").replace(/^[.-]+|[.-]+$/g, "").slice(0, 36).replace(/[.-]+$/, "") || "person";
  for (let n = 1; ; n++) {
    const name = n === 1 ? made : `${made}-${n}`;
    if (await free(adapter, name)) return name;
  }
}

/**
 * What a server acting for the network asks, for a person in the app: `{ask, ...}`. Their name is theirs as
 * relation tuples have it, `users/<name>`.
 */
/** What a server asks: `ask`, about whom, and what else that ask takes. */
export interface Ask {
  ask?: string;
  who?: string;
  called?: unknown;
  device?: string;
  code?: unknown;
  passkey?: string;
  /** What `encrypt_for_passkeys` keeps, by credential ID. */
  keys?: unknown;
  /** With `invite`: whether someone who has joined may be invited again, as the server says (`invite`). */
  again?: boolean;
  /** With `invite`: the email of the only Google account that joins by the link, if it's for one. */
  email?: unknown;
  /** With `cancel_invite`: the invitation's ID, as `everyone` says. */
  id?: unknown;
  /** With `domains`: the Google Workspace domains whose people join by signing in with Google. */
  domains?: unknown;
  /** With `network`: the network's name, or null for the One App's. */
  name?: unknown;
  /** With `network`: the network's icon, a square PNG as base64, or null for the One App's. */
  icon?: unknown;
  /** With `network`: the network's logo, its mark with no tile, as square PNGs as base64 for a light page and a dark one
   * (`{ light, dark }`, either alone shown on both), or null for the One App's. */
  logo?: unknown;
  /** With `network`: its own Android app's package name (`tooling/android-apk`), or null where it has none. */
  android_package?: unknown;
  /** With `network`: its own iPhone app's app ID, its team and bundle identifier (`tooling/testflight`), or null where it has none. */
  apple_app?: unknown;
  /** With `network`: how many minutes its Cloudflare server stays on with no call, or null for the edge's own (`server/decide.ts`). */
  sleep_after?: unknown;
  /** With `rename`: their new username, and `check`, to only say whether they may have it. */
  to?: unknown;
  check?: boolean;
  /** With `picture`: the picture the person sets for themselves, as base64, or null to go back to Google's. */
  image?: unknown;
  /** With `passkey_request`: `{ path, body, cookie, reply }` as JSON, encrypted to this edge by the device that asks. */
  request?: unknown;
  /** The call its person's device signed that this ask is for (`signed.ts`), and who that person is, where it isn't `who`. */
  signed?: unknown;
  asker?: string;
  /** With `add_server`: the key of the server an owner puts on the network's list. */
  server?: unknown;
  /** With `add_owner` and `remove_owner`: whom an owner makes one of the network's owners, or takes off them, `users/<name>`. */
  owner?: unknown;
  /** With `grant`: the tool of the device's own, and what it's asked with, and what the grant is called. */
  tool?: unknown;
  arguments?: unknown;
}

/**
 * The asks that let someone or something act as a person, or change who someone is, by the tool call of theirs each is
 * for, what that call says the same of, and the device that asks, where one does, which must be what signed it: each
 * is done only for a call one of their devices signed (`proves`), so a server alone can't ask it. Inviting someone
 * already in again, taking someone out and renaming someone else are the asker's, whoever they ask it of. One that
 * changes nothing, as a rename's `check`, needs nothing signed.
 */
const PROVEN: Record<string, (about: Omit<Ask, "ask">) => [string, Record<string, unknown>, unknown?] | undefined> = {
  approve: ({ code, device }) => ["sign-in_approve", { code }, device],
  scanned: ({ code, device }) => ["sign-in_scanned", { code }, device],
  browser: ({ device }) => ["sign-in_browser", {}, device],
  phone_code: ({ device }) => ["sign-in_phone_code", {}, device],
  passkey: ({ device }) => ["sign-in_add_passkey", {}, device],
  encrypt_for_passkeys: ({ passkey, device }) => ["sign-in_encrypt_for_passkeys", { passkey }, device],
  invite: ({ device }) => ["sign-in_invite", {}, device],
  // The device it's for is what the call says, from whichever of theirs made it.
  grant: ({ device, tool, arguments: given }) => ["sign-in_grant", { device, tool, arguments: given }],
  add_server: ({ server }) => ["add_server", { key: server }],
  add_owner: ({ owner }) => ["permissions_share", { artifact: "network", relation: "owner", who: owner }],
  remove_owner: ({ owner }) => ["permissions_unshare", { artifact: "network", relation: "owner", who: owner }],
  remove_person: ({ who }) => ["sign-in_remove_person", { who }],
  rename: ({ who, to, check, asker }) => (check ? undefined : ["sign-in_username", { username: to, ...(asker && asker !== who && { who }) }]),
};

/** The proven asks only the network's owners ask (`owners`), as this edge keeps them, whatever a server says. */
const OWNERS_ONLY: Record<string, string> = {
  invite: "Only the network's owners invite someone who's in again.",
  add_server: "Only the network's owners add a server to it.",
  add_owner: "Only the network's owners make someone else one.",
  remove_owner: "Only the network's owners take someone off them.",
};

/** The proven asks only the network's owners ask of someone else, as this edge keeps them: anyone asks them of themselves. */
const OWNERS_ONLY_OF_OTHERS: Record<string, string> = {
  rename: "Only the network's owners change someone else's username.",
};

/** The sign-in page's requests of a passkey, by their path under `/sign-in/auth`, and their methods: those a phone's app makes for its own passkey sheet (`passkeyRequest`). */
const PASSKEY_REQUESTS: Record<string, "GET" | "POST"> = {
  "/passkey/generate-authenticate-options": "GET",
  "/passkey/verify-authentication": "POST",
  "/passkey/generate-register-options": "GET",
  "/passkey/verify-registration": "POST",
  "/passkey/prf-key": "POST",
  "/passkey/encrypted-key": "POST",
  "/passkey/servers": "POST",
  "/passkey/another": "POST",
  "/sign-out": "POST",
};

/**
 * A request of the sign-in page's (`PASSKEY_REQUESTS`), made for `user`'s app, which has its own passkey sheet and no
 * browser (`passkey_request`, `client/with-passkey.ts`): here, as the page's is, with the cookies the app was given back
 * by the last, so Better Auth's checks and ours are the page's. The session a passkey makes is `user`'s alone, as only
 * their app asks, and ends `FRESH` seconds after it's made: what it's for is asked in that time, and the app isn't a
 * browser that stays signed in. Better Auth counts requests by their address, which Cloudflare names
 * (`cf-connecting-ip`): these are counted by the person instead, at an address of their own that no machine has
 * (IPv6's unique local `fd00::/8`, by their ID).
 */
async function passkeyRequest(auth: Auth, origin: string, user: User, path: string, body: unknown, cookie: string) {
  const method = PASSKEY_REQUESTS[path];
  if (!method) return { error: `${path} isn't a passkey's request.` };
  const url = new URL(`/sign-in/auth${path}`, origin);
  if (method === "GET") for (const [name, value] of Object.entries(body ?? {})) url.searchParams.set(name, String(value));
  const hash = await sha256(`address\n${user.id}`);
  const address = `fd${hash.slice(0, 2)}:${hash.slice(2, 14).match(/.{4}/g)!.join(":")}::1`;
  const headers = new Headers({ origin, cookie, "cf-connecting-ip": address, ...(method === "POST" && { "content-type": "application/json" }) });
  const response = await auth.handler(new Request(url, { method, headers, body: method === "POST" ? JSON.stringify(body ?? {}) : undefined }));
  const jar = parseCookies(cookie);
  for (const set of response.headers.getSetCookie()) {
    const [pair, ...attributes] = set.split(";");
    const name = pair.slice(0, pair.indexOf("=")).trim();
    const value = pair.slice(pair.indexOf("=") + 1).trim();
    if (!value || attributes.some((attribute) => /^\s*max-age=0\s*$/i.test(attribute))) jar.delete(name);
    else jar.set(name, value);
  }
  const { internalAdapter, authCookies } = await auth.$context;
  const token = jar.get(authCookies.sessionToken.name)?.split(".")[0];
  const found = token ? await internalAdapter.findSession(decodeURIComponent(token)) : null;
  if (found && found.user.id !== user.id) {
    await internalAdapter.deleteSession(found.session.token);
    return { error: "That passkey isn't yours. Use one of your own." };
  }
  const ends = found && new Date(found.session.createdAt.getTime() + FRESH * 1000);
  if (ends && found.session.expiresAt > ends) await internalAdapter.updateSession(found.session.token, { expiresAt: ends });
  return { status: response.status, body: await response.json().catch(() => null), cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") };
}

export async function asked(auth: Auth, origin: string, { ask, who: name, ...about }: Ask) {
  // Whether the network is being built is the edge's own to know (`core/edge/edge.js`): a server that said so would
  // have a browser signed in as anyone with no passkey.
  const building = env.BUILDING === true;
  const { adapter, internalAdapter } = await auth.$context;
  const named = String(name ?? "").replace(/^users\//, "");
  let [user] = await adapter.findMany<User>({ model: "user", where: [{ field: "name", value: named }] });
  // In a network being built nobody joins, and a server asks as whoever a client says it is: they're made here as
  // they're first asked about, so they approve a device's code as anyone who joined does.
  if (!user && building && ask !== "invite" && USERNAME.test(named)) user = await made(adapter, origin, named);

  if (ask === "whose") return whoseDevice(String(about.device));
  // What lets someone act as a person is done only for what their own device signed.
  const proven = PROVEN[ask ?? ""]?.({ ...about, who: name });
  if (proven && !building && (ask !== "invite" || named)) {
    const [call, says, device] = proven;
    const [asker] = about.asker ? await adapter.findMany<User>({ model: "user", where: [{ field: "name", value: about.asker.replace(/^users\//, "") }] }) : [user];
    if (about.signed === undefined) return { error: "That isn't what you asked from a device of yours: nothing signed it." };
    const why = asker ? await proves(about.signed, asker, call, says, typeof device === "string" ? device : undefined) : "Nobody asked it.";
    if (why) return { error: `That isn't what you asked from a device of yours: ${why}` };
    if (OWNERS_ONLY[ask!] && !(await owners()).includes(who(asker!))) return { error: OWNERS_ONLY[ask!] };
    if (OWNERS_ONLY_OF_OTHERS[ask!] && asker!.id !== user?.id && !(await owners()).includes(who(asker!))) return { error: OWNERS_ONLY_OF_OTHERS[ask!] };
  }
  // Every day: each person who joined with Google is asked about there, and taken out where Google refuses their
  // account (`googleSays`), but the network's owners, which their own owners are told of instead.
  if (ask === "google_check") {
    if (!env.GOOGLE_CLIENT_ID) return { checked: 0, removed: [], kept: [], unknown: 0 };
    const [owning, admitted, { results }] = await Promise.all([
      owners(),
      domains(),
      DB.prepare(`select account."userId" as id, account."refreshToken" as token from account where account."providerId" = 'google' and account."refreshToken" is not null`).all<{ id: string; token: string }>(),
    ]);
    const answer = { checked: results.length, removed: [] as { who: string; called: string }[], kept: [] as { who: string; called: string }[], unknown: 0 };
    for (const { id, token } of results) {
      const person = await adapter.findOne<User>({ model: "user", where: [{ field: "id", value: id }] });
      if (!person) continue;
      const domain = person.emailVerified ? person.email.split("@")[1]?.toLowerCase() : undefined;
      const says = await googleSays(token, domain && admitted.includes(domain) ? domain : null);
      if (says === "unknown") answer.unknown++;
      if (says !== "refused") continue;
      const named = { who: who(person), called: person.called ?? person.name };
      if (owning.includes(named.who)) answer.kept.push(named);
      else answer.removed.push({ ...named, called: await removePerson(adapter, person) });
    }
    return answer;
  }
  // The devices `who` scanned and hasn't answered, each by its newest code: one asks for another as its code ends.
  if (ask === "waiting") {
    const mine = new Map<string, DeviceCode>();
    for (const code of await adapter.findMany<DeviceCode>({ model: "deviceCode" })) {
      if (state(code) !== "waiting" || !user || code.userId !== user.id) continue;
      const was = mine.get(code.clientId);
      if (!was || new Date(code.expiresAt) > new Date(was.expiresAt)) mine.set(code.clientId, code);
    }
    return { mine: [...mine.values()].map((code) => ({ device: code.clientId, name: code.name, command: code.command ?? null, code: code.userCode })) };
  }
  // With `who`, someone who has joined, as a way back; otherwise someone new, who nobody names.
  // An owner makes someone who's in one of the network's owners, or takes one off them, leaving at least one.
  if (ask === "add_owner" || ask === "remove_owner") {
    const owner = String(about.owner ?? "");
    const [person] = owner.startsWith("users/") ? await adapter.findMany<User>({ model: "user", where: [{ field: "name", value: owner.slice("users/".length) }] }) : [];
    if (!person) return { error: `The network's owners are people in it, and ${owner} isn't one.` };
    if (ask === "add_owner") await addOwner(person.id);
    else if ((await DB.prepare(`delete from owner where "userId" = ? and (select count(*) from owner) > 1`).bind(person.id).run()).meta.changes === 0 && (await owners()).includes(owner))
      return { error: `${owner} is the network's only owner. Make someone else one first.` };
    await gone();
    return { owners: await owners() };
  }
  // The network's owners, as this edge keeps them, for any of its servers.
  if (ask === "owners") return { owners: await owners() };
  if (ask === "invite") return named ? reinvite(adapter, origin, named, user, about.again === true && !(user && (await owners()).includes(who(user)))) : invite(adapter, origin, about.email);
  // The network's first owner is invited only until they've joined, so a link to join as them isn't made after.
  if (ask === "owner") return inviteOwner(adapter, origin, named, user);
  // An invitation for someone new, which isn't anybody's yet, ended before it's used.
  if (ask === "cancel_invite") {
    await adapter.deleteMany({ model: "invite", where: [{ field: "id", value: String(about.id ?? "") }, { field: "userId", operator: "eq", value: null }] });
    return { cancelled: true };
  }
  // The Google Workspace domains whose people join by signing in with Google, with no invitation, as the network's
  // owner says: given `domains`, they're those from then on.
  if (ask === "domains") {
    if (about.domains !== undefined) {
      const domains = [...new Set((Array.isArray(about.domains) ? about.domains : []).map((domain) => String(domain).trim().toLowerCase()).filter(Boolean))];
      if (domains.some((domain) => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain))) return { error: "A domain is a name like example.org." };
      await DB.prepare("insert into setting (name, value) values ('domains', ?) on conflict (name) do update set value = excluded.value").bind(JSON.stringify(domains)).run();
    }
    return { domains: await domains() };
  }
  // The network's name, icon and logo, as its owner says: given any, it's that from then on, and null is the One App's.
  if (ask === "network") {
    const set = (name: string, value: unknown) =>
      value === null
        ? DB.prepare("delete from setting where name = ?").bind(name).run()
        : DB.prepare("insert into setting (name, value) values (?, ?) on conflict (name) do update set value = excluded.value").bind(name, JSON.stringify(value)).run();
    if (about.name !== undefined) {
      const named = about.name === null ? null : String(about.name).trim().slice(0, 100);
      await set("name", named || null);
      // Better Auth is made with it (`at`), here again at once; another copy of this Worker, as it's next loaded.
      auths.clear();
    }
    const picture = (given: unknown): Picture | string => {
      const size = square(String(given));
      return typeof size === "string" ? size : { png: String(given), size };
    };
    if (about.icon !== undefined) {
      const icon = about.icon === null ? null : picture(about.icon);
      if (typeof icon === "string") return { error: icon };
      await set("icon", icon);
    }
    if (about.logo !== undefined) {
      const given = (about.logo ?? {}) as { light?: unknown; dark?: unknown };
      const logo = Object.fromEntries(Object.entries({ light: given.light, dark: given.dark }).filter(([, png]) => png != null).map(([mode, png]) => [mode, picture(png)]));
      const wrong = Object.values(logo).find((it) => typeof it === "string");
      if (wrong) return { error: wrong };
      await set("logo", Object.keys(logo).length ? logo : null);
    }
    if (about.android_package !== undefined) {
      const named = about.android_package === null ? null : String(about.android_package);
      // Android's rule for an application ID: two or more parts, each a letter then letters, digits or underscores.
      if (named !== null && !/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(named)) return { error: "An Android package is named like app.ptc.android." };
      await set("android_package", named);
    }
    if (about.apple_app !== undefined) {
      const named = about.apple_app === null ? null : String(about.apple_app);
      // Apple's rule for an app ID: its ten-character team, then its bundle identifier, whose parts are letters, digits and hyphens.
      if (named !== null && !/^[A-Z0-9]{10}\.[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+$/.test(named)) return { error: "An iPhone app's ID is its team and bundle identifier, like X96JC3HCV7.app.theone.client." };
      await set("apple_app", named);
    }
    if (about.sleep_after !== undefined) {
      const minutes = about.sleep_after === null ? null : Number(about.sleep_after);
      if (minutes !== null && !(Number.isInteger(minutes) && minutes >= 1)) return { error: "It stays on for a whole number of minutes, 1 or more." };
      await set("sleep_after", minutes);
    }
    const { name, icon, logo, android_package, apple_app, sleep_after } = await network();
    // Its picture is its icon, made small, kept for the people who show it.
    if (about.icon !== undefined) await keepNetwork(icon?.png ?? null, true);
    // Its mark as data too, for a page drawn where only its app's own files load, as a native window's is.
    const data = (picture?: Picture) => picture && `data:image/png;base64,${picture.png}`;
    return {
      name,
      icon: icon && `${origin}/apple-touch-icon.png`,
      logo: logo && { light: `${origin}/Logo.png`, dark: `${origin}/Logo-dark.png` },
      mark: logo && { light: data(logo.light ?? logo.dark), dark: data(logo.dark ?? logo.light) },
      android_package,
      apple_app,
      sleep_after,
    };
  }
  // Everyone who has joined, and everyone invited who hasn't yet, with the name each goes by.
  if (ask === "everyone") {
    type Row = { id: string; userId: string; expiresAt?: Date; name?: string; called?: string | null; email?: string | null; emailVerified?: boolean };
    const [users, passkeys, accounts, invites] = await Promise.all(["user", "passkey", "account", "invite"].map((model) => adapter.findMany<Row>({ model })));
    const has = (rows: Row[]) => new Set(rows.filter(({ expiresAt }) => !expiresAt || expiresAt > new Date()).map(({ userId }) => userId));
    const [keyed, invited] = [has([...passkeys, ...accounts]), has(invites)];
    return {
      people: users
        .filter(({ id }) => keyed.has(id) || invited.has(id))
        .map((user) => ({ who: who(user as { name: string }), called: user.called ?? null, email: user.emailVerified ? user.email : null, joined: keyed.has(user.id) })),
      // Links for someone new, who nobody's named, as they wait: when each ends, and the email it's for, if it is.
      invitations: invites
        .filter(({ userId, expiresAt }) => !userId && expiresAt! > new Date())
        .map(({ id, email, expiresAt }) => ({ id, email: email ?? null, expires: new Date(expiresAt!).toISOString() })),
    };
  }
  if (!user) return { error: `${name} hasn't joined this network.` };
  const mine = [{ field: "userId", value: user.id }];

  // In a network being built, where a server acts as whoever a client says, a browser is signed in as whoever it's
  // asked for with no passkey: a new session's cookies, as Playwright's storage state has them, so a test browser
  // opens the network signed in (`browser.json`, `tooling/network`). Better Auth's test helpers make it, in an
  // instance of its own, so the network's has none of them.
  if (ask === "browser") {
    if (!building) return { error: "Only a network being built signs a browser in with no passkey." };
    const { test } = await betterAuth({ ...options(origin, (await auth.$context).secret), plugins: [testUtils()] }).$context;
    return { cookies: await test.getCookies({ userId: user.id }), origins: [] };
  }

  // The code a signed-in device shows for another device to scan, which signs that one's browser in as this person:
  // made by that device, a browser by its session and an app by its key, kept hashed, good once for `PHONE_CODE`
  // minutes. A browser a code signed in makes none, as it lets nothing in (`letsIn`).
  if (ask === "phone_code") {
    const from = await letsIn(adapter, internalAdapter, user, about.device);
    if ("error" in from) return from;
    const token = bytesToHex(randomBytes(24));
    const value = JSON.stringify(from.session ? { session: from.session.token } : { device: from.device!.id });
    await internalAdapter.createVerificationValue({ identifier: `one-time-token:${await sha256(token)}`, value, expiresAt: new Date(Date.now() + PHONE_CODE * 60_000) });
    return { link: `${origin}/sign-in/#phone=${token}`, expires_in: PHONE_CODE * 60 };
  }

  // A new device's code, which a device of this person's scanned: it's theirs to answer from then on, as `/device`
  // claims it, and what it is, roughly where it asked from and when, which they check before they let it in.
  if (ask === "scanned") {
    const from = await letsIn(adapter, internalAdapter, user, about.device);
    if ("error" in from) return from;
    const missed = await wrongCodes(adapter, user);
    if (missed.count >= WRONG_CODES.max) return { error: tooManyCodes(missed.minutes) };
    const code = await adapter.findOne<DeviceCode>({ model: "deviceCode", where: [{ field: "userCode", value: plain(about.code) }] });
    if (!code) {
      await missed.again();
      return { error: "No device is showing that code now. Show a new one on it, then scan again." };
    }
    const now = state(code);
    if (now === "expired") return { error: "This code has expired. Show a new one on the other device, then scan again." };
    if (now !== "waiting") return { error: "This code was already used. Each code works once. Show a new one and scan again." };
    if (code.userId && code.userId !== user.id) return { error: "Someone else scanned this code first, and only they can let it in." };
    const scanner = from.device?.name ?? browser(from.session!.userAgent);
    // Claimed only if nobody else did between the read above and this change, which is one conditional statement.
    const where = [{ field: "id", value: code.id }, { field: "status", value: "pending" }, { field: "userId", operator: "eq" as const, value: code.userId ?? null }];
    const claimed = await adapter.incrementOne({ model: "deviceCode", where, increment: {}, set: { userId: user.id, scannedBy: scanner, letInBy: from.device?.id ?? from.session!.id } });
    if (!claimed) return { error: "Someone else scanned this code first, and only they can let it in." };
    return { code: code.userCode, name: code.name, kind: code.scope === "browser" ? "browser" : "app", key: code.scope === "browser" ? null : code.clientId, x_wing: code.scope === "browser" ? null : (code.xWing ?? null), where: code.where ?? null, asked: new Date(new Date(code.expiresAt).getTime() - DEVICE_CODE_LASTS).toISOString() };
  }
  // Not Me: a code someone scanned and didn't ask for, which its device is told.
  if (ask === "deny") {
    const code = await adapter.findOne<DeviceCode>({ model: "deviceCode", where: [{ field: "userCode", value: plain(about.code) }] });
    if (!code || !(await answer(adapter, code, user, "denied"))) return { error: "That code isn't waiting for you to answer it." };
    return { denied: code.name };
  }

  // A picture a person sets for themselves: any picture, made small and square, which is theirs from then on, or null.
  if (ask === "picture") {
    if (about.image === null) {
      await setOwn(user.name, null);
      return { picture: null };
    }
    let bytes: Uint8Array;
    try {
      bytes = Uint8Array.from(atob(String(about.image)), (char) => char.charCodeAt(0));
    } catch {
      return { error: "A picture is sent as base64." };
    }
    if (bytes.length > MOST) return { error: "A picture is 10 MB at most." };
    try {
      await setOwn(user.name, bytes);
    } catch (error) {
      return { error: `That isn't a picture the network can use (${(error as Error).message}).` };
    }
    return { picture: "own" };
  }

  if (ask === "called") {
    const called = String(about.called ?? "").trim().slice(0, 100);
    if (!called) return { error: "A name can't be empty." };
    await internalAdapter.updateUser(user.id, { called });
    return { called };
  }

  if (ask === "devices") {
    const [devices, browsers, passkeys, { results: grants }] = await Promise.all([
      adapter.findMany<Device>({ model: "device", where: mine }),
      internalAdapter.listSessions(user.id, { onlyActiveSessions: true }),
      adapter.findMany<Passkey>({ model: "passkey", where: mine }),
      DB.prepare('select id, device, tool, arguments, name, "createdAt" from "grant" where "userId" = ? order by "createdAt"').bind(user.id).all<Grant>(),
    ]);
    // Whether an app is connected to the relay, which says when it was last seen otherwise.
    using presence = await env.NETWORK.presence(devices.filter(({ kind }) => kind === "app").map(({ id }) => id));
    const when = (id: string) => {
      const here = presence[id];
      return here ? { connected: here.connected, ...(here.last_seen && { last_seen: new Date(here.last_seen) }) } : {};
    };
    return {
      devices: [
        ...devices.map(({ id, kind, name, command, createdAt }) => ({ id, kind, name, command, added: createdAt, ...when(id) })),
        // A browser that's signed in is a device too, named by what it says it is, and last used when Better Auth last
        // moved the end of its session.
        ...browsers.map((session) => {
          const { id, userAgent, createdAt, updatedAt, codeFrom } = session as typeof session & { codeFrom?: string | null };
          // `from` is the browser whose code signed this one in, as a phone's is.
          return { id, kind: "browser", name: browser(userAgent), added: createdAt, last_seen: updatedAt, from: codeFrom ?? null };
        }),
      ],
      // Whether each unlocks its person's key on a new device, and what a device that holds the key encrypts it to.
      passkeys: passkeys.map(({ id, name, createdAt, credentialID, prfKey, encryptedKey, device }) => ({
        id,
        name: name || "Passkey",
        added: createdAt,
        credential: credentialID,
        prf_key: prfKey ?? null,
        unlocks: !!(prfKey && encryptedKey),
        // The device whose Add Passkey made it, which lets it unlock with no code to check, where it holds the key.
        from: device ?? null,
      })),
      // What their servers may ask their devices for while nobody asks (`grant`).
      grants: grants.map(({ id, device, tool, arguments: given, name, createdAt }) => ({ id, device, tool, arguments: JSON.parse(given), name, added: createdAt })),
    };
  }
  // A grant lets the network's servers ask one of its person's apps for one tool of the device's own, with what it says
  // of what it's asked with, while nobody asks, as a scheduled job does. Only their own device makes one (`PROVEN`):
  // for the device it names, or else the one that signed it, as one allows its Vault item's use (`vault_use`).
  if (ask === "grant") {
    const named = about.device ?? (about.signed as { by?: string } | undefined)?.by;
    const [device] = await adapter.findMany<Device>({ model: "device", where: [...mine, { field: "id", value: String(named ?? "") }] });
    if (!device || device.kind !== "app") return { error: "That isn't one of your devices." };
    if (typeof about.tool !== "string" || !/^[a-z0-9-]+_[a-z0-9_]+$/.test(about.tool)) return { error: "A tool is named as the network names it, like load_now." };
    const given = about.arguments ?? {};
    if (typeof given !== "object" || Array.isArray(given)) return { error: "What it's asked with is an object." };
    const id = bytesToHex(randomBytes(16));
    const name = String(about.name ?? "").trim().slice(0, 100) || `${about.tool} on ${device.name}`;
    await DB.prepare('insert into "grant" (id, "userId", device, tool, arguments, name, "createdAt") values (?, ?, ?, ?, ?, ?, ?)')
      .bind(id, user.id, device.id, about.tool, JSON.stringify(given), name, new Date().toISOString())
      .run();
    return { id, name };
  }
  if (ask === "revoke_grant") {
    const { meta } = await DB.prepare('delete from "grant" where id = ? and "userId" = ?').bind(String(about.id ?? ""), user.id).run();
    if (meta.changes) await gone();
    return meta.changes ? { revoked: true } : { error: "That isn't one of your grants." };
  }
  if (ask === "remove_device") {
    const [device] = await adapter.findMany<Device>({ model: "device", where: [...mine, { field: "id", value: about.device! }] });
    if (device) {
      await remove(adapter, device);
      // What an assistant was given to come back with ends with it.
      if (device.kind === "assistant") {
        const clients = await adapter.findMany<{ clientId: string }>({ model: "oauthConsent", where: mine });
        for (const { clientId } of clients) {
          if ((await assistant(clientId, user.id)) !== device.id) continue;
          const theirs = [...mine, { field: "clientId", value: clientId }];
          for (const model of ["oauthRefreshToken", "oauthAccessToken", "oauthConsent"]) await adapter.deleteMany({ model, where: theirs });
        }
      }
      return { removed: device.name, device: device.id };
    }
    const signed_in = (await internalAdapter.listSessions(user.id, { onlyActiveSessions: true })).find(({ id }) => id === about.device);
    if (!signed_in) return { error: "That isn't one of your devices." };
    await internalAdapter.deleteSession(signed_in.token);
    return { removed: browser(signed_in.userAgent), device: await browserDevice(signed_in.id) };
  }
  if (ask === "approve") {
    // A person lets a device in by its code from one of their own devices or assistants, which a passkey let in.
    // Better Auth's device authorization answers a code only for a browser that's signed in, so this is what its
    // `/device` and `/device/approve` check, in one change that only a code nobody else has opened makes: it's
    // answered once. The device then learns its answer from Better Auth as it would have.
    // An assistant lets a device in by its code as its person, from none of their devices.
    const from = about.device ? await letsIn(adapter, internalAdapter, user, about.device) : { device: undefined, session: undefined };
    if ("error" in from) return from;
    const missed = await wrongCodes(adapter, user);
    if (missed.count >= WRONG_CODES.max) return { error: tooManyCodes(missed.minutes) };
    const code = await adapter.findOne<DeviceCode>({ model: "deviceCode", where: [{ field: "userCode", value: plain(about.code) }] });
    // Better Auth forgets a code once its device has learned it was answered, stopped or ended.
    if (!code) {
      await missed.again();
      return { error: "That isn't a code any device is showing now." };
    }
    const now = state(code);
    if (now === "expired") return { error: "That code expired. The device shows another when it's asked again." };
    if (now === "denied") return { error: "That code was denied, so its device isn't approved." };
    if (now === "approved") return { error: "Already approved." };
    if (code.userId && code.userId !== user.id) return { error: "Someone else opened that code first, and only they can answer it." };
    if (!(await answer(adapter, code, user, "approved", from.device?.id ?? from.session?.id))) return { error: "Already approved." };
    return { approved: code.name };
  }
  // Someone taken out of the network: nothing acts as them from then on, they sign in nowhere, and what they made stays
  // under the names they had, which nobody else is given (`free`), as GitHub retires the name of an account that
  // still has repos. Someone who never joined made nothing.
  // An owner is taken out only once they're no longer one, which only another owner's signed call does (`remove_owner`).
  if (ask === "remove_person") {
    if ((await owners()).includes(who(user))) return { error: `${who(user)} owns the network. Another owner takes them off its owners first.` };
    return { removed: await removePerson(adapter, user) };
  }
  // Their username changes, as GitHub's does: they're `users/<to>` from now on. Every name they had stays theirs, so
  // nobody else is given it (`free`) and it can be theirs again, and their key stays sealed by the name it was made
  // under (`keyed`), as a passkey that holds it says. With `check`, it only says whether it may.
  if (ask === "rename") {
    const to = String(about.to ?? "");
    const was: string[] = JSON.parse(user.was ?? "[]");
    if (to !== user.name && !was.includes(to) && !(await free(adapter, to))) return { error: USERNAME.test(to) ? `${to} is taken: someone has it, had it, or the network's addresses use it.` : RULE };
    if (about.check || to === user.name) return { who: `users/${to}` };
    const keyed = user.keyed ?? ((await adapter.findMany<Passkey>({ model: "passkey", where: mine })).some((passkey) => passkey.encryptedKey) ? user.name : null);
    await DB.prepare('update "user" set name = ?, was = ?, keyed = ? where id = ?')
      .bind(to, JSON.stringify([...new Set([...was, user.name])]), keyed, user.id)
      .run();
    await gone();
    return { who: `users/${to}` };
  }
  // A link that this person makes another passkey by, in a browser, within a quarter of an hour.
  // Its query makes it a page of its own: a browser that has the sign-in page open already (Safari, from the app) loads it
  // afresh, where a link that differs only after `#` kept what that page was doing (21 Nov: Unlock with Passkey's error).
  if (ask === "passkey") return { link: `${origin}/sign-in/?passkey#passkey=${await invitation(adapter, user, 15 * 60 * 1000, about.device)}` };
  // A phone's app sends its passkey's request encrypted to this edge (`request`, which its device encrypts: `edge` in
  // `client::resolve`), with the key its answer is encrypted with (`reply`), so the server that passes both on reads
  // and changes neither: not the session's cookies, the key a passkey's PRF output derives, nor the servers listed.
  // One that isn't encrypted to this edge is refused: a server that passes it on would read it.
  if (ask === "passkey_request") {
    const sealed = about.request === undefined ? null : await opened(String(about.request), "one/edge/1");
    if (!sealed) return { error: "A passkey's request is encrypted to the network's edge by the device that asks. Update the app." };
    let asked: { path?: unknown; body?: unknown; cookie?: unknown; reply?: unknown };
    try {
      asked = JSON.parse(new TextDecoder().decode(sealed));
    } catch {
      return { error: "That isn't a passkey's request." };
    }
    if (typeof asked.reply !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(asked.reply)) return { error: "A passkey's request says the key its answer is encrypted with." };
    const answer = await passkeyRequest(auth, origin, user, String(asked.path ?? ""), asked.body, String(asked.cookie ?? ""));
    return "error" in answer ? answer : { sealed: await sealedWith(asked.reply, "one/sign-in/1/passkey-answer", JSON.stringify(answer)) };
  }
  // A device that holds this person's key encrypted it to the passkey they confirmed there, whose PRF output derives
  // `prf_key`. It's kept only for that passkey, and only while that's its key: whatever else a device sends, as one
  // on a build that encrypted it to every passkey did, is never kept.
  if (ask === "encrypt_for_passkeys") {
    const keys = (about.keys ?? {}) as Record<string, { prf_key?: unknown; key?: unknown }>;
    const [passkey] = await adapter.findMany<Passkey>({ model: "passkey", where: [...mine, { field: "id", value: String(about.passkey ?? "") }] });
    const given = passkey && keys[passkey.credentialID];
    if (!given || !passkey.prfKey || given.prf_key !== passkey.prfKey || typeof given.key !== "string") return { passkeys: 0 };
    await adapter.update({ model: "passkey", where: [{ field: "id", value: passkey.id }], update: { encryptedKey: given.key } });
    // It unlocks the key now, so the one it was made to replace, which can't, goes: a person keeps one passkey. It goes
    // only while this one is still there, in one statement, as this one may be removed from another device meanwhile.
    const [replaced] = passkey.replaces ? await adapter.findMany<Passkey>({ model: "passkey", where: [...mine, { field: "id", value: passkey.replaces }] }) : [];
    if (replaced && !(replaced.prfKey && replaced.encryptedKey))
      await DB.prepare('delete from passkey where id = ? and exists (select 1 from passkey where id = ? and "encryptedKey" is not null)').bind(replaced.id, passkey.id).run();
    return { passkeys: 1 };
  }
  if (ask === "remove_passkey") {
    const passkeys = await adapter.findMany<{ id: string; name?: string }>({ model: "passkey", where: mine });
    const passkey = passkeys.find(({ id }) => id === about.passkey);
    if (!passkey) return { error: "That isn't one of your passkeys." };
    // Only while another is left, in one statement, as another may go meanwhile (`encrypt_for_passkeys`).
    const { meta } = await DB.prepare('delete from passkey where id = ? and (select count(*) from passkey where "userId" = ?) > 1').bind(passkey.id, user.id).run();
    if (!meta.changes) return { error: "That's your only passkey, and you sign in with it. Add another before it goes." };
    return { removed: passkey.name || "Passkey" };
  }
  return { error: `There's nothing to ask named ${ask}.` };
}
