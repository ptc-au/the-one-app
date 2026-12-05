// A sign-in to an outside service for an app, by OAuth 2 (RFC 6749) with PKCE (RFC 7636), whose tokens become an item
// of its person's. It moves once:
//
//     started --tokens kept------------------> ok
//     started --they said no at the service--> cancelled
//     started --anything else----------------> failed
//
// It's `started` as its link is given, and kept by its `state` with where it began: an app's screen, an agent, or
// `one` in a terminal. The service sends its person's browser back, which swaps its code for tokens once (`returned`)
// and moves it, written once from `started`, so its page shows the same ending however often it's opened. Try Again
// on one that didn't sign in, waited too long or was opened in another browser starts another as it began. Renewing
// its tokens is `env.FETCH`'s, where they're used.
import { getDomain } from "tldts";
import { RefusedError, type CallContext, type Env, type JsonObject, type KeptSecret, type SealedSecret, type Subject } from "one";
import { artifact, byId, cli, field, find, keptBy, may, notify, random, refuse, siteOf, sitesOf, types, write, type Db, type Field, type Item } from "./items.ts";

export const STATES = ["started", "ok", "cancelled", "failed"] as const;

// How long a sign-in waits for its browser, and how long one is kept after, so its page still says how it ended.
const WAITS = 600;
const KEPT = 86_400;
const ELSEWHERE = "Finish signing in in the browser you began in, or start it again.";
const WAITED = "This sign-in waited too long. Start it again.";
const SCREEN = { screen: "settings#section&app=vault&section=accounts" };

export interface Service {
  readonly name: string;
  readonly authorize: string;
  readonly token: string;
  readonly scopes: readonly string[];
  readonly hosts: readonly string[];
  readonly client: string;
  readonly params: Readonly<Record<string, string>>;
}
type Began = { readonly screen: string } | { readonly agent: string } | { readonly cli: true };
interface Row {
  readonly state: string;
  readonly verifier: string;
  readonly service: string;
  readonly app: string;
  readonly item: string;
  readonly at: number;
  readonly began: string;
  readonly apps: string;
  readonly ended: string | null;
  readonly ending: string | null;
  readonly browser: string | null;
  readonly finishing: number | null;
  readonly kept: string | null;
  readonly [column: string]: string | number | null;
}
type Ending = { readonly status: (typeof STATES)[number]; readonly item?: string; readonly account?: string; readonly problem?: string };
type SignInEnv = Env<"DB" | "SECRETS" | "APPS" | "NETWORK" | "HOOKS">;

const now = () => Math.floor(Date.now() / 1000);

export function service(given: JsonObject): Service {
  const s = given as unknown as Omit<Service, "params"> & { readonly params?: Record<string, string> };
  return { name: s.name, authorize: s.authorize, token: s.token, scopes: s.scopes, hosts: sitesOf(s.hosts), client: s.client, params: s.params ?? {} };
}

function address(env: Env<"NETWORK">): string {
  return env.NETWORK.address ?? refuse("A sign-in to an outside service finishes at the network's address, and this network has none.");
}

/** Where a sign-in began, which says how its page ends: an agent by its name, `one` in a terminal, or a screen, the Vault's. */
export function began(ctx: CallContext): Began {
  if (ctx.caller.kind === "person" && ctx.caller.agent) return { agent: ctx.caller.client?.name ?? "your assistant" };
  if (cli(ctx)) return { cli: true };
  return SCREEN;
}

/** Starts a sign-in for `app`, `started`, and gives the link its person opens. */
export async function start(env: SignInEnv, ctx: CallContext, given: Service, app: string, item: string, from: Began, apps: readonly string[]): Promise<string> {
  const back = address(env);
  const subject = ctx.subject as Subject;
  const state = `${btoa(subject).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}.${random(24)}`;
  const authorize = (await client(env, ctx, given, app)).authorize;
  if (!item.includes("{{")) ours(find(env.DB, item), app, given.name);
  env.DB.sql.exec("delete from sign_ins where at < ?", now() - KEPT);
  env.DB.sql.exec(
    "insert into sign_ins (state, verifier, service, app, item, at, began, apps) values (?, ?, ?, ?, ?, ?, ?, ?)",
    state,
    random(48),
    JSON.stringify({ ...given, authorize }),
    app,
    item,
    now(),
    JSON.stringify(from),
    JSON.stringify(apps),
  );
  // Its person opens it at the network's edge, which keeps the browser that did (`opened`).
  return `${back}/vault/start?${new URLSearchParams({ state })}`;
}

const row = (db: Db, state: string) => db.sql.exec<Row>("select * from sign_ins where state = ?", state).toArray()[0];

/**
 * The service sent its person back: what its page shows. What says whose sign-in this finishes is its `state`, which
 * only the browser that began it was given, and which starts with whose it is; the edge calls as its link.
 */
export async function callback(env: SignInEnv, ctx: CallContext, inputs: { state: string; code?: string; error?: string; again?: boolean; open?: string; browser?: string }) {
  const [whose] = inputs.state.split(".");
  let owner: string | null = null;
  try {
    owner = atob((whose ?? "").replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    owner = null;
  }
  const byLink = ctx.caller.kind === "link" && owner !== null && ctx.caller.link === `${owner}/links/${await hashed(`${owner}/${inputs.state}`)}`;
  if (owner === null || ctx.subject !== owner || !(byLink || (ctx.caller.kind === "person" && ctx.caller.user === owner)))
    throw new RefusedError("This sign-in isn't one this network began.");
  const signIn = settled(env.DB, row(env.DB, inputs.state) ?? refuse("This sign-in isn't waiting any more. Start it again."));
  if (inputs.again) return again(env, ctx, signIn);
  if (stale(signIn)) return unfinished(signIn, WAITED);
  if (inputs.open !== undefined) return opened(env, ctx, signIn, inputs.open);
  if (!(await fromBrowser(signIn, inputs.browser))) return unfinished(signIn, ELSEWHERE);
  if (signIn.ending) return ending(signIn, JSON.parse(signIn.ending) as Ending);
  return returned(env, ctx, signIn, inputs);
}

/** How a sign-in is going, for the page that shows it: `started`, or how it ended. Pure read, for `sign_in_state`. */
export function state(db: Db, state: string) {
  const signIn = row(db, state) ?? refuse("This sign-in isn't waiting any more. Start it again.");
  const name = (JSON.parse(signIn.service) as Service).name;
  const ended = settledEnding(db, signIn);
  if (ended === null) return stale(signIn) ? { service: name, status: "failed", problem: WAITED } : { service: name, status: "started" };
  const { service: s, status, account, problem } = ending(signIn, ended);
  return { service: s, status, ...(account ? { account } : {}), ...(problem ? { problem } : {}) };
}

// Its code is swapped for tokens once: a service refuses one sent again, and may end the tokens it gave for it (RFC
// 6749 4.1.2), so of a browser that came back twice only the first finishes it, written before the swap.
async function returned(env: SignInEnv, ctx: CallContext, signIn: Row, inputs: { code?: string; error?: string }) {
  const claimed = env.DB.sql.exec("update sign_ins set finishing = ? where state = ? and finishing is null and ended is null returning state", now(), signIn.state).toArray();
  if (claimed.length === 0) {
    const ended = row(env.DB, signIn.state)?.ending;
    return ended ? ending(signIn, JSON.parse(ended) as Ending) : unfinished(signIn, "This sign-in is being finished already. See how it ends in Vault, under Accounts.");
  }
  const s = JSON.parse(signIn.service) as Service;
  let ended: Ending;
  try {
    // RFC 6749 4.1.2.1: they said no.
    if (inputs.error === "access_denied") ended = { status: "cancelled" };
    else if (inputs.error !== undefined) throw new RefusedError(`${s.name} didn't sign you in: ${inputs.error}.`);
    else ended = await signedIn(env, ctx, signIn, s, inputs.code ?? refuse(`${s.name} sent no code back.`));
  } catch (why) {
    ended = { status: "failed", problem: why instanceof Error ? why.message : String(why) };
  }
  return move(env.DB, signIn, ended);
}

// Swaps the code for tokens, which the service gives once, and keeps them in the item, for the app that began it.
async function signedIn(env: SignInEnv, ctx: CallContext, signIn: Row, s: Service, code: string): Promise<Ending> {
  const named = signIn.item.includes("{{") ? null : find(env.DB, signIn.item);
  const id = named?.id ?? random(9);
  const hosts = [...new Set([...(named?.hosts ?? []), ...s.hosts, siteOf(s.token)])];
  const form = { grant_type: "authorization_code", code, redirect_uri: `${address(env)}/vault/callback`, code_verifier: signIn.verifier };
  // What's asked of others is asked first, so the tokens and how it ended are written as soon as they're given.
  const kinds = await types(env);
  const tokens = await requested(env, ctx, s, signIn.app, artifact(ctx, id), form, hosts);
  const name = claimed(signIn.item, s, tokens.claims ?? {});
  const there = find(env.DB, name);
  ours(there, signIn.app, s.name);
  // One whose name is of an item there already moves its tokens there, sealed again for it.
  const into = there && there.id !== id ? there : null;
  const kept = into
    ? await env.SECRETS.seal(
        artifact(ctx, into.id),
        Object.fromEntries(Object.entries(tokens.sealed ?? {}).map(([f, k]) => [f, { sealed: k.sealed, from: artifact(ctx, id) }])),
        [...new Set([...into.hosts, ...hosts])],
      )
    : (tokens.sealed ?? {});
  const account = tokens.claims?.email;
  const ended: Ending = { status: "ok", item: name, ...(typeof account === "string" ? { account } : {}) };
  // How it ends once its tokens are kept, written in the same turn as them, which nothing waits between.
  env.DB.sql.exec("update sign_ins set kept = ? where state = ?", JSON.stringify(ended), signIn.state);
  const target = into?.id ?? id;
  const had = byId(env.DB, target);
  const app = signIn.app;
  write(env.DB, target, name, keptBy(kinds, app, name, s.hosts), {
    fields: tokenFields(kept),
    hosts: s.hosts,
    set: {
      oauth: { sign_in: signIn.state, name: s.name, token: s.token, client: s.client, expires: now() + (tokens.expiresIn ?? 3600) },
      status: null,
      access: [...new Set([...(had?.access ?? []), app])],
    },
  });
  ctx.changed();
  return ended;
}

const tokenFields = (kept: Readonly<Record<string, SealedSecret>>): Field[] =>
  ["access_token", "refresh_token"].flatMap((name) => {
    const k = kept[name];
    return k ? [{ name, secret: true, value: null, sealed: k.sealed, length: k.length, sha256: k.sha256 }] : [];
  });

// A sign-in's ending without writing: one whose tokens its item kept ended `ok`, even if the server stopped before recording it.
function settledEnding(db: Db, signIn: Row): Ending | null {
  if (signIn.ending !== null) return JSON.parse(signIn.ending) as Ending;
  if (signIn.ended === null && signIn.kept !== null) {
    const ended = JSON.parse(signIn.kept) as Ending;
    const item = ended.item ? find(db, ended.item) : null;
    if (item?.oauth?.sign_in === signIn.state) return ended;
  }
  return null;
}

// A sign-in as it ended: one whose tokens its item kept ended `ok`, as it was about to write when its server stopped.
function settled(db: Db, signIn: Row): Row {
  if (signIn.ended !== null || signIn.kept === null) return signIn;
  const ended = settledEnding(db, signIn);
  if (!ended) return signIn;
  move(db, signIn, ended);
  return row(db, signIn.state) ?? signIn;
}

// Moves a sign-in from started to how it ended, once: a second return finds the first's ending, which it answers.
function move(db: Db, signIn: Row, ended: Ending) {
  const written = db.sql
    .exec<{ ending: string }>("update sign_ins set ended = ?, ending = ? where state = ? and ended is null returning ending", ended.status, JSON.stringify(ended), signIn.state)
    .toArray()[0]?.ending;
  return ending(signIn, JSON.parse(written ?? row(db, signIn.state)?.ending ?? JSON.stringify(ended)) as Ending);
}

function ending(signIn: Row, ended: Ending) {
  return {
    service: (JSON.parse(signIn.service) as Service).name,
    began: JSON.parse(signIn.began) as Began,
    apps: JSON.parse(signIn.apps) as string[],
    ...ended,
  };
}

const stale = (signIn: Row) => signIn.ended === null && signIn.at <= now() - WAITS;
const unfinished = (signIn: Row, problem: string) => ending(signIn, { status: "failed", problem });

// Try Again: one that didn't sign in, or can't finish, starts another, as it began, for the same app and item.
async function again(env: SignInEnv, ctx: CallContext, signIn: Row) {
  if (signIn.ended === "ok") refuse("Only a sign-in that didn't sign you in starts again.");
  const s = service(JSON.parse(signIn.service) as JsonObject);
  const from = JSON.parse(signIn.began) as Began;
  const apps = JSON.parse(signIn.apps) as string[];
  const url = await start(env, ctx, s, signIn.app, signIn.item, from, apps);
  return { service: s.name, status: "started", began: from, apps, url };
}

// A sign-in's tokens go only to the service's own sites: its token address's, a site under the same registrable domain
// (the Public Suffix List's ICANN section, as a browser decides whose cookie a site may set), or its client's.
function own(s: Service, clientHosts: readonly string[]) {
  const domain = getDomain(new URL(s.token).hostname);
  for (const site of s.hosts) {
    if (clientHosts.includes(site) || site === siteOf(s.token)) continue;
    if (domain === null || getDomain(site.split(":")[0] ?? "") !== domain)
      refuse(`${s.name}'s tokens go only to its own sites, or ${s.client}'s, and ${site} isn't one.`);
  }
}

// The client a sign-in uses: its person's own item of that name, switched on for the app, or else the network's,
// which the app gives (`oauth_client`), as a workplace registers one OAuth client for all its staff.
async function client(env: SignInEnv, ctx: CallContext, s: Service, app: string): Promise<{ client_id: string; authorize: string; secret?: KeptSecret; client_secret?: string }> {
  const kept = find(env.DB, s.client);
  if (!kept) {
    const network = await env.APPS.call<{ client_id: string; client_secret?: string; authorize?: string }>(app, "oauth_client", {});
    return { client_id: network.client_id, authorize: network.authorize ?? s.authorize, ...(network.client_secret ? { client_secret: network.client_secret } : {}) };
  }
  may(kept, { app });
  const id = field(kept, "client_id")?.value ?? refuse(`${s.client} has no client_id. Keep the one ${s.name} gave you there.`);
  if (!kept.hosts.includes(siteOf(s.token)))
    refuse(`${s.client}'s sign-ins go only to its sites, and ${s.name}'s token address isn't one. Its person adds it, in the Vault.`);
  own(s, kept.hosts);
  // Where its person signs in: the client's own page, or the first an app it's switched on for names, kept from then on.
  const authorize = field(kept, "authorize")?.value ?? s.authorize;
  const page = URL.canParse(authorize) ? new URL(authorize) : null;
  if (page?.protocol !== "https:" || page.username !== "" || page.password !== "") refuse(`${s.client}'s sign-in page is an https address.`);
  if (!field(kept, "authorize"))
    write(env.DB, kept.id, kept.name, null, { fields: [{ name: "authorize", secret: false, value: authorize, sealed: null, length: null, sha256: null }] });
  const secret = field(kept, "client_secret");
  return { client_id: id, authorize, ...(secret?.sealed ? { secret: { item: artifact(ctx, kept.id), field: "client_secret", sealed: secret.sealed } } : {}) };
}

// Its link opened, in the browser its person's edge says `browser`: the first to open it is the only one it finishes
// in, as OAuth 2.1 binds a request's state to its user agent (RFC 9700 4.7.1).
async function opened(env: SignInEnv, ctx: CallContext, signIn: Row, browser: string) {
  if (browser.length < 32) refuse(ELSEWHERE);
  const first = env.DB.sql.exec("update sign_ins set browser = ? where state = ? and browser is null and ended is null returning state", await hashed(browser), signIn.state).toArray();
  if (signIn.ending) return ending(signIn, JSON.parse(signIn.ending) as Ending);
  if (first.length === 0) return unfinished(signIn, "This sign-in was opened already, in another browser. Start it again.");
  const s = service(JSON.parse(signIn.service) as JsonObject);
  const c = await client(env, ctx, s, signIn.app);
  const challenge = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signIn.verifier)))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  const query = new URLSearchParams({
    ...s.params,
    response_type: "code",
    client_id: c.client_id,
    redirect_uri: `${address(env)}/vault/callback`,
    scope: s.scopes.join(" "),
    state: signIn.state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return { ...ending(signIn, { status: "started" }), url: `${s.authorize}?${query}` };
}

const fromBrowser = async (signIn: Row, browser: string | undefined) => signIn.browser !== null && browser !== undefined && signIn.browser === (await hashed(browser));

async function hashed(browser: string) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(browser)));
  return [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// A sign-in writes only into an item a sign-in to the same service made, which the app keeps or uses.
function ours(there: Item | null, app: string, name: string) {
  if (there && !(there.oauth?.name === name && (there.app === app || there.access.includes(app))))
    refuse(`${there.name} is in the Vault already, and no sign-in to ${name} for this app made it.`);
}

// The item a sign-in's tokens become: its name, with any {{<claim>}} filled in from who the service says signed in.
function claimed(name: string, s: Service, claims: JsonObject) {
  return name.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (_all, claim: string) => {
    const value = claims[claim];
    if (typeof value === "string" && value !== "") return value;
    throw new RefusedError(`${s.name} didn't say who signed in. Sign in again.`);
  });
}

// A token request with the service's client: its person's own, whose client_secret is filled in where it opens, or
// the network's, which the app gives. The code is spent as it's sent, so it isn't sent again on its own.
async function requested(env: SignInEnv, ctx: CallContext, s: Service, app: string, item: string, form: Record<string, string>, hosts: readonly string[]) {
  siteOf(s.token);
  const c = await client(env, ctx, s, app);
  const secret = c.secret ? { client_secret: c.secret } : undefined;
  const answer = await env.SECRETS.token(item, {
    url: s.token,
    form: { ...form, client_id: c.client_id, ...(c.client_secret ? { client_secret: c.client_secret } : {}) },
    ...(secret ? { secret } : {}),
    hosts,
  });
  if (answer.status !== 200) refuse(`${s.name} gave no tokens (${answer.status}${answer.error ? `: ${answer.error}` : ""}). Sign in again.`);
  return answer;
}

/** The service says an item's sign-in has ended: only its person signing in again helps, which they're told once. */
export async function ended(env: Env<"DB" | "APPS" | "HOOKS">, ctx: CallContext, item: Item) {
  if (item.status?.state === "needs_action" && item.status.action?.tool !== "grant") return;
  const type = item.type && (await types(env)).find((t) => t.app === item.type?.app && t.name === item.type.name);
  const tool = type?.create?.tool;
  const action = typeof tool === "string" ? { label: "Sign In", tool, inputs: (type?.create?.inputs as JsonObject | undefined) ?? {} } : undefined;
  write(env.DB, item.id, item.name, null, { set: { status: { state: "needs_action", message: "Sign in again", by: item.app, ...(action ? { action } : {}) } } });
  ctx.changed();
  await notify(
    env,
    ctx,
    `${item.name} needs signing in again`,
    `${item.oauth?.name ?? "Its service"} ended its sign-in. Open it in Vault to sign in again.`,
    `accounts#item=${encodeURIComponent(item.name)}&owner=${encodeURIComponent(ctx.subject ?? "")}`,
  );
}

