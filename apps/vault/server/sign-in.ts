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
// on one that didn't sign in, waited too long or was opened in another browser starts another as it began. Its tokens
// are renewed as they're used (`used`), by one call at a time.
import { getDomain } from "tldts";
import { RefusedError, type CallContext, type Env, type JsonObject, type KeptSecret, type SealedSecret, type Subject } from "one";
import { artifact, byId, cli, field, find, keptBy, madeArtifact, may, notify, random, refuse, siteOf, sites, sitesOf, types, write, type Db, type Field, type Item } from "./items.ts";

export const STATES = ["started", "ok", "cancelled", "failed"] as const;

// How long a sign-in waits for its browser, and how long one is kept after, so its page still says how it ended.
const WAITS = 600;
const KEPT = 86_400;
const ELSEWHERE = "Finish signing in in the browser you began in, or start it again.";
const WAITED = "This sign-in waited too long. Start it again.";
const SCREEN = { screen: "settings#section&app=settings&section=accounts" };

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
type SignInEnv = Env<"DB" | "SECRETS" | "APPS" | "NETWORK" | "HOOKS" | "BLOBS">;

const now = () => Math.floor(Date.now() / 1000);

export function service(given: JsonObject): Service {
  const s = given as unknown as Omit<Service, "params"> & { readonly params?: Record<string, string> };
  return { name: s.name, authorize: s.authorize, token: s.token, scopes: s.scopes, hosts: sitesOf(s.hosts), client: s.client, params: s.params ?? {} };
}

function address(env: Env<"NETWORK">): string {
  return env.NETWORK.address ?? refuse("A sign-in to an outside service finishes at the network's address, and this network has none.");
}

/** Where a sign-in began, which says how its page ends: an agent by its name, `one` in a terminal, or a screen, the Vault's. */
export async function began(env: Env<"APPS">, ctx: CallContext): Promise<Began> {
  if (ctx.caller.kind === "person" && ctx.caller.agent) return { agent: ctx.caller.client?.name ?? "your assistant" };
  if (await cli(env, ctx)) return { cli: true };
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
  // Its holder runs as itself: once its link is this sign-in's, it finishes in its person's Vault, as Elixir's sets the
  // call's subject to them.
  if (byLink && ctx.subject !== owner) return env.APPS.call("vault", "oauth_callback", inputs, { subject: owner as Subject });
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
    // One whose item kept its tokens signed in, whatever came after (its artifact, asked of another part, may be lost).
    ended = settledEnding(env.DB, row(env.DB, signIn.state) ?? signIn) ?? { status: "failed", problem: why instanceof Error ? why.message : String(why) };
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
  await madeArtifact(env, ctx, target);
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


/** A request with the item's fields filled in where it says `{{field}}`, which the edge makes. */
export type Request = { readonly url: string; readonly method: string; readonly headers: Readonly<Record<string, string>>; readonly body?: string; readonly body_base64?: string; readonly timeout: number };

/**
 * A request made with an item's fields. Its tokens are renewed first if they've ended, or else once if the site says
 * they have (401), so `SIGN_IN_ENDED` is all a service that ended its sign-in leaves to say.
 */
export async function used(env: Env<"DB" | "SECRETS" | "APPS" | "HOOKS">, ctx: CallContext, item: Item, request: Request) {
  const ending = item.oauth !== null && item.oauth.expires <= now() + 60;
  const there = ending ? await renewed(env, ctx, item) : item;
  const got = await env.SECRETS.fetch(artifact(ctx, there.id), given(there), request);
  if (item.oauth === null || got.response.status !== 401 || ending) return got;
  const again = await renewed(env, ctx, there);
  // Another call's renewal holds, and the token this one has is what the site turned down.
  if (field(again, "access_token")?.sealed === field(there, "access_token")?.sealed) refuse(`${item.name}'s sign-in is being renewed. Try again in a moment.`);
  return env.SECRETS.fetch(artifact(ctx, there.id), given(again), request);
}

/** An item's fields as the edge takes them: a secret one sealed, one that isn't as it is. */
const given = (item: Item) =>
  Object.fromEntries(
    item.fields.flatMap((f): [string, { sealed: string } | { value: string }][] => (f.sealed !== null ? [[f.name, { sealed: f.sealed }]] : f.value !== null ? [[f.name, { value: f.value }]] : [])),
  );

// How long, in seconds, another call's claim on a renewal holds: far longer than a token request takes (15 s), so one
// whose call was stopped is taken over.
const RENEWS = 120;

/**
 * The item with its tokens renewed, unless another call renewed them since `had`. A refresh token is spent once: a
 * service may give a new one with each renewal and end the old (RFC 6749 6), and one that's sent an old one again ends
 * the new one too (RFC 9700 4.14.2). So a renewal is claimed in the item first, in one turn, and only its claimer
 * spends the refresh token. A call that finds another's claim uses the access token it has while that's good, and is
 * otherwise told to try again in a moment, never to sign in again.
 */
async function renewed(env: Env<"DB" | "SECRETS" | "APPS" | "HOOKS">, ctx: CallContext, had: Item): Promise<Item> {
  if (!field(had, "refresh_token")) refuse(`${had.name} has no way to renew its sign-in. Sign in again.`);
  const mine = random(9);
  const token = (i: Item) => field(i, "access_token")?.sealed ?? null;
  const there = byId(env.DB, had.id) ?? refuse(`There's no item named ${had.name} in the Vault.`);
  const claim = there.oauth?.renewing;
  if (token(there) === token(had) && there.oauth && !(claim && claim.at > now() - RENEWS))
    write(env.DB, had.id, had.name, null, { set: { oauth: { ...there.oauth, renewing: { id: mine, at: now() } } } });
  const claimed = byId(env.DB, had.id) ?? there;
  if (token(claimed) !== token(had)) return claimed;
  if (claimed.oauth?.renewing?.id === mine) return renew(env, ctx, claimed, mine);
  if ((claimed.oauth?.expires ?? 0) > now()) return claimed;
  refuse(`${had.name}'s sign-in is being renewed. Try again in a moment.`);
}

// Spends the refresh token the item holds, claimed for `mine`, and keeps what the service gave for it, unless the
// item holds another refresh token now, as one signed in again does, whose are the ones to use.
async function renew(env: Env<"DB" | "SECRETS" | "APPS" | "HOOKS">, ctx: CallContext, item: Item, mine: string): Promise<Item> {
  const oauth = item.oauth!;
  const refresh = field(item, "refresh_token")!;
  const letGo = () => {
    const there = byId(env.DB, item.id);
    if (there?.oauth?.renewing?.id === mine) write(env.DB, item.id, item.name, null, { set: { oauth: { ...there.oauth, renewing: undefined } } });
    return there ?? item;
  };
  let answer: Awaited<ReturnType<Env<"SECRETS">["SECRETS"]["token"]>>;
  try {
    const c = await renewing(env, ctx, item);
    answer = await env.SECRETS.token(artifact(ctx, item.id), {
      url: oauth.token,
      form: { grant_type: "refresh_token", client_id: c.client_id, ...(c.client_secret ? { client_secret: c.client_secret } : {}) },
      secret: { refresh_token: { item: artifact(ctx, item.id), field: "refresh_token", sealed: refresh.sealed! }, ...(c.secret ? { client_secret: c.secret } : {}) },
      hosts: sites(item),
    });
  } catch (why) {
    letGo();
    throw why;
  }
  // The service says the refresh token is no good any more (RFC 6749 5.2): a Google client in testing ends them after
  // a week, and its person can revoke one. Only the call whose claim still holds says so.
  if (answer.status !== 200 && answer.error === "invalid_grant") {
    const there = letGo();
    if (field(there, "refresh_token")?.sealed !== refresh.sealed) return there;
    await ended(env, ctx, there);
    refuse(`${item.name} needs signing in again. Its person does that in Vault, under Accounts.`);
  }
  if (answer.status !== 200) {
    letGo();
    refuse(`${oauth.name} gave no tokens (${answer.status}${answer.error ? `: ${answer.error}` : ""}). Sign in again.`);
  }
  const there = byId(env.DB, item.id) ?? item;
  if (field(there, "refresh_token")?.sealed !== refresh.sealed) return letGo();
  const renewal = { name: oauth.name, token: oauth.token, client: oauth.client, expires: now() + (answer.expiresIn ?? 3600), ...(there.oauth?.sign_in ? { sign_in: there.oauth.sign_in } : {}) };
  const signingIn = there.status?.state === "needs_action" && there.status.action?.tool !== "grant";
  return write(env.DB, item.id, item.name, null, { fields: tokenFields(answer.sealed ?? {}), set: { oauth: renewal, ...(signingIn ? { status: null } : {}) } });
}

// The client a renewal's token request is made with: its person's own item of that name, whose client_secret is
// filled in where it opens, or the network's, which the app that keeps the item gives (`oauth_client`).
async function renewing(env: Env<"DB" | "APPS">, ctx: CallContext, item: Item): Promise<{ client_id: string; client_secret?: string; secret?: KeptSecret }> {
  const kept = find(env.DB, item.oauth!.client);
  if (!kept) {
    if (item.app === null) refuse(`${item.name} has no way to renew its sign-in. Sign in again.`);
    const network = await env.APPS.call<{ client_id: string; client_secret?: string }>(item.app, "oauth_client", {});
    return { client_id: network.client_id, ...(network.client_secret ? { client_secret: network.client_secret } : {}) };
  }
  const id = field(kept, "client_id")?.value ?? refuse(`${kept.name} has no client_id. Keep the one ${item.oauth!.name} gave you there.`);
  const secret = field(kept, "client_secret");
  return { client_id: id, ...(secret?.sealed ? { secret: { item: artifact(ctx, kept.id), field: "client_secret", sealed: secret.sealed } } : {}) };
}
