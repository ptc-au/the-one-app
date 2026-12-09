// Vault's sign-ins to outside services (all-Workers step 5), ported from `core/runtime/src/serve/vault/sign_in.rs`: OAuth 2
// (RFC 6749) with PKCE (RFC 7636), begun by an app (`vault_sign_in`), opened in one browser and finished there (the edge's
// `/vault/start` and `/vault/callback`, `worker.ts`), its tokens sealed by the edge; and renewing an access token once when
// it ends or a site says it has (401), with every call that needs it then waiting on that one renewal (`oneRenewal`).
import { getDomain } from "tldts";
import {
  artifactOf,
  byId,
  unique,
  field,
  find,
  keptBy,
  may,
  now,
  randomId,
  refused,
  sha256Hex,
  siteOf,
  sites,
  sitesOf,
  write,
  accountsSection,
  type Field,
  type Item,
  type OAuth,
  type Sql,
  type Status,
} from "./items.ts";
import { calling, madeArtifact, notify, type Host, type Who } from "./tools.ts";

/** How long a sign-in waits for its browser, and how long one is kept after, in seconds. */
const WAITS = 600;
const KEPT = 86_400;

const ELSEWHERE = "Finish signing in in the browser you began in, or start it again.";
const WAITED = "This sign-in waited too long. Start it again.";

/** An outside service an app signs in to. */
export type Service = { name: string; authorize: string; token: string; scopes: string[]; hosts: string[]; client: string; params: Record<string, string> };

/** How a sign-in ended. */
type Ending = { status: string; item?: string; account?: string; problem?: string };

type SignIn = {
  state: string;
  verifier: string;
  service: string;
  app: string;
  item: string;
  at: number;
  began: string;
  apps: string;
  ended: string | null;
  ending: string | null;
  browser: string | null;
  finishing: number | null;
  kept: string | null;
};

export function parseService(given: unknown): Service {
  const s = (given ?? {}) as Record<string, unknown>;
  const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
  for (const key of ["name", "authorize", "token", "client"]) if (typeof s[key] !== "string") throw refused(`Invalid service: missing field \`${key}\``);
  for (const key of ["scopes", "hosts"]) if (!strings(s[key])) throw refused(`Invalid service: missing field \`${key}\``);
  const params = s.params && typeof s.params === "object" ? Object.fromEntries(Object.entries(s.params).filter(([, v]) => typeof v === "string")) : {};
  return { name: s.name as string, authorize: s.authorize as string, token: s.token as string, scopes: s.scopes as string[], hosts: sitesOf(s.hosts as string[]), client: s.client as string, params: params as Record<string, string> };
}

const row = (r: Record<string, SqlStorageValue>): SignIn => ({
  state: String(r.state),
  verifier: String(r.verifier),
  service: String(r.service),
  app: String(r.app),
  item: String(r.item),
  at: Number(r.at),
  began: String(r.began),
  apps: String(r.apps),
  ended: (r.ended as string | null) ?? null,
  ending: (r.ending as string | null) ?? null,
  browser: (r.browser as string | null) ?? null,
  finishing: (r.finishing as number | null) ?? null,
  kept: (r.kept as string | null) ?? null,
});

const findRow = (sql: Sql, state: string) => {
  const [r] = sql.exec("select * from sign_ins where state = ?", state);
  return r ? row(r) : null;
};

const parse = <T>(text: string | null): T | null => {
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
};

/** That an item a sign-in keeps its tokens in is one a sign-in to the same service by this app made. */
function ours(there: Item | null, app: string, service: string) {
  if (there && !(there.oauth?.name === service && (there.app === app || there.access.includes(app))))
    throw refused(`${there.name} is in the Vault already, and no sign-in to ${service} for this app made it.`);
}

/** A sign-in's tokens go only to the service's own sites: its token address's, a site under the same ICANN registrable domain, or its client's. */
function ownSites(s: Service, clientHosts: string[]) {
  const tokenSite = siteOf(s.token);
  const domain = getDomain(new URL(s.token).hostname, { allowPrivateDomains: false });
  for (const site of s.hosts) {
    if (clientHosts.includes(site) || site === tokenSite) continue;
    if (!domain || getDomain(site.split(":")[0], { allowPrivateDomains: false }) !== domain) throw refused(`${s.name}'s tokens go only to its own sites, or ${s.client}'s, and ${site} isn't one.`);
  }
}

function claimedName(template: string, s: Service, claims: Record<string, unknown>) {
  return template.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (_all, claim: string) => {
    const v = claims?.[claim];
    if (typeof v !== "string" || !v) throw refused(`${s.name} didn't say who signed in. Sign in again.`);
    return v;
  });
}

const tokenFields = (kept: Record<string, { sealed?: string; length?: number; sha256?: string }>): Field[] =>
  ["access_token", "refresh_token"].filter((n) => kept[n]).map((name) => ({ name, secret: true, value: null, sealed: kept[name].sealed ?? null, length: kept[name].length ?? null, sha256: kept[name].sha256 ?? null }));

/** How a sign-in ended, without writing: one whose tokens its item kept ended `ok`, even if it stopped before that was written. */
function settledEnding(sql: Sql, signIn: SignIn): Ending | null {
  const ending = parse<Ending>(signIn.ending);
  if (ending) return ending;
  const kept = signIn.ended === null ? parse<Ending>(signIn.kept) : null;
  if (kept?.item && find(sql, kept.item)?.oauth?.sign_in === signIn.state) return kept;
  return null;
}

function formatted(signIn: SignIn, ended: Ending) {
  return {
    service: parse<{ name?: string }>(signIn.service)?.name ?? null,
    began: parse(signIn.began),
    apps: parse(signIn.apps),
    status: ended.status,
    ...(ended.item !== undefined && { item: ended.item }),
    ...(ended.account !== undefined && { account: ended.account }),
    ...(ended.problem !== undefined && { problem: ended.problem }),
  };
}

const endingJson = (e: Ending) => JSON.stringify({ status: e.status, ...(e.item !== undefined && { item: e.item }), ...(e.account !== undefined && { account: e.account }), ...(e.problem !== undefined && { problem: e.problem }) });

/** Ends a sign-in as `ended`, unless another ended it first: how it ended. */
function moveTo(sql: Sql, signIn: SignIn, ended: Ending) {
  const json = endingJson(ended);
  const [written] = sql.exec("update sign_ins set ended = ?, ending = ? where state = ? and ended is null returning ending", ended.status, json, signIn.state);
  const final = (written?.ending as string | undefined) ?? findRow(sql, signIn.state)?.ending ?? json;
  return formatted(signIn, parse<Ending>(final) ?? ended);
}

function settled(sql: Sql, signIn: SignIn): SignIn {
  if (signIn.ended !== null || signIn.kept === null) return signIn;
  const ended = settledEnding(sql, signIn);
  if (!ended) return signIn;
  moveTo(sql, signIn, ended);
  return findRow(sql, signIn.state) ?? signIn;
}

const stale = (signIn: SignIn) => signIn.ended === null && signIn.at <= now() - WAITS;
const unfinished = (signIn: SignIn, problem: string) => formatted(signIn, { status: "failed", problem });

/** What a call's fields are given to the edge as: sealed, or as they are. */
const given = (item: Item) => {
  const out: Record<string, { sealed: string } | { value: string }> = {};
  for (const f of item.fields) if (f.sealed !== null) out[f.name] = { sealed: f.sealed };
  else if (f.value !== null) out[f.name] = { value: f.value };
  return out;
};

function address(host: Host) {
  if (!host.address) throw refused("A sign-in to an outside service finishes at the network's address, and this network has none.");
  return host.address;
}

/** Where a sign-in began: an agent, `one` on a device, or its person's screen. */
export function signInBegan(who: Who): Record<string, unknown> {
  if (who.caller?.kind === "person" && who.caller.agent === true) return { agent: who.caller.client?.name ?? "your assistant" };
  if (calling(who).cli) return { cli: true };
  return { screen: "settings#section&app=settings&section=accounts" };
}

type Client = { clientId: string; authorize: string; secret: { artifact: string; field: string; sealed: string } | null; clientSecret: string | null };

/** The OAuth client a sign-in uses: one its person keeps in the Vault, by the service's `client`, or the app's own for the network. */
async function client(host: Host, subject: string, who: Who, s: Service, app: string): Promise<Client> {
  const kept = host.transaction((sql) => find(sql, s.client));
  if (!kept) {
    const network = await host.appsCall(app, "oauth_client", {}, { app: "vault", subject, actor: who.actor });
    return { clientId: String(network?.client_id ?? ""), authorize: typeof network?.authorize === "string" ? network.authorize : s.authorize, secret: null, clientSecret: network?.client_secret || null };
  }
  may(kept, { app });
  const id = field(kept, "client_id")?.value;
  if (!id) throw refused(`${s.client} has no client_id. Keep the one ${s.name} gave you there.`);
  if (!kept.hosts.includes(siteOf(s.token))) throw refused(`${s.client}'s sign-ins go only to its sites, and ${s.name}'s token address isn't one. Its person adds it, in the Vault.`);
  ownSites(s, kept.hosts);
  const authorize = field(kept, "authorize")?.value ?? s.authorize;
  let page: URL | null = null;
  try {
    page = new URL(authorize);
  } catch {}
  if (!page || page.protocol !== "https:" || page.username || page.password) throw refused(`${s.client}'s sign-in page is an https address.`);
  if (!field(kept, "authorize")) host.transaction((sql) => write(sql, kept.id, kept.name, null, { fields: [{ name: "authorize", secret: false, value: authorize, sealed: null, length: null, sha256: null }] }));
  const sealed = field(kept, "client_secret")?.sealed;
  return { clientId: id, authorize, secret: sealed ? { artifact: artifactOf(subject, kept.id), field: "client_secret", sealed } : null, clientSecret: null };
}

/** Begins a sign-in: the link its person opens, on the network's address. */
export async function signInStart(host: Host, subject: string, who: Who, s: Service, app: string, item: string, from: unknown, apps: string[]) {
  const back = address(host);
  const state = `${btoa(subject).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}.${randomId(24)}`;
  const authorize = (await client(host, subject, who, s, app)).authorize;
  const kept = { ...s, authorize };
  const verifier = randomId(48);
  host.transaction((sql) => {
    if (!item.includes("{{")) ours(find(sql, item), app, s.name);
    sql.exec("delete from sign_ins where at < ?", now() - KEPT);
    sql.exec(
      "insert into sign_ins (state, verifier, service, app, item, at, began, apps) values (?, ?, ?, ?, ?, ?, ?, ?)",
      state,
      verifier,
      JSON.stringify({ name: kept.name, authorize: kept.authorize, token: kept.token, scopes: kept.scopes, hosts: kept.hosts, client: kept.client, params: kept.params }),
      app,
      item,
      now(),
      JSON.stringify(from),
      JSON.stringify(apps),
    );
  });
  const url = new URL(`${back}/vault/start`);
  url.searchParams.append("state", state);
  return url.href;
}

/** How a sign-in is going, for the app that began it. */
export function signInState(host: Host, _subject: string, state: string) {
  return host.transaction((sql) => {
    const signIn = findRow(sql, state);
    if (!signIn) throw refused("This sign-in isn't waiting any more. Start it again.");
    const name = parse<{ name?: string }>(signIn.service)?.name ?? "";
    const ended = settledEnding(sql, signIn);
    if (!ended) return stale(signIn) ? { service: name, status: "failed", problem: WAITED } : { service: name, status: "started" };
    const full = formatted(signIn, ended);
    return { service: full.service, status: full.status, ...(typeof full.account === "string" && { account: full.account }), ...(typeof full.problem === "string" && { problem: full.problem }) };
  });
}

/** The owner a sign-in's `state` says it's for. */
export function stateOwner(state: string) {
  try {
    const part = state.split(".")[0].replace(/-/g, "+").replace(/_/g, "/");
    return atob(part.padEnd(Math.ceil(part.length / 4) * 4, "="));
  } catch {
    return null;
  }
}

/** Where an outside service sends whoever signed in back (`vault_oauth_callback`), by the link the state is, or its person. */
export async function signInCallback(host: Host, args: Record<string, any>, who: Who) {
  const state = typeof args.state === "string" ? args.state : "";
  const owner = stateOwner(state);
  const byLink = owner !== null && who.caller?.kind === "link" && who.caller.link === `${owner}/links/${await sha256Hex(`${owner}/${state}`)}`;
  const personOk = who.caller?.kind === "person" && who.caller.user === owner;
  if (owner === null || who.subject !== owner || !(byLink || personOk)) throw refused("This sign-in isn't one this network began.");
  const signIn = host.transaction((sql) => {
    const r = findRow(sql, state);
    if (!r) throw refused("This sign-in isn't waiting any more. Start it again.");
    return settled(sql, r);
  });
  if (args.again === true) {
    if (signIn.ended === "ok") throw refused("Only a sign-in that didn't sign you in starts again.");
    const s = parseService(parse(signIn.service));
    const from = parse(signIn.began);
    const apps = parse<string[]>(signIn.apps) ?? [];
    const url = await signInStart(host, owner, who, s, signIn.app, signIn.item, from, apps);
    return { service: s.name, status: "started", began: from, apps, url };
  }
  if (stale(signIn)) return unfinished(signIn, WAITED);
  if (typeof args.open === "string") return opened(host, owner, who, signIn, args.open);
  const fromBrowser = signIn.browser !== null && typeof args.browser === "string" && (await sha256Hex(args.browser)) === signIn.browser;
  if (!fromBrowser) return unfinished(signIn, ELSEWHERE);
  const ending = parse<Ending>(signIn.ending);
  if (ending) return formatted(signIn, ending);
  return returned(host, owner, who, signIn, typeof args.code === "string" ? args.code : null, typeof args.error === "string" ? args.error : null);
}

/** A sign-in's link opened in a browser, which is then the one it finishes in: the service's page to go on to. */
async function opened(host: Host, owner: string, who: Who, signIn: SignIn, browser: string) {
  if (browser.length < 32) throw refused(ELSEWHERE);
  const hash = await sha256Hex(browser);
  const claimed = host.transaction((sql) => sql.exec("update sign_ins set browser = ? where state = ? and browser is null and ended is null returning state", hash, signIn.state).length > 0);
  const ending = parse<Ending>(signIn.ending);
  if (ending) return formatted(signIn, ending);
  if (!claimed) return unfinished(signIn, "This sign-in was opened already, in another browser. Start it again.");
  const s = parseService(parse(signIn.service));
  const c = await client(host, owner, who, s, signIn.app);
  const challenge = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signIn.verifier))))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const back = address(host);
  const url = new URL(s.authorize);
  for (const [k, v] of Object.entries(s.params)) url.searchParams.append(k, v);
  for (const [k, v] of [
    ["response_type", "code"],
    ["client_id", c.clientId],
    ["redirect_uri", `${back}/vault/callback`],
    ["scope", s.scopes.join(" ")],
    ["state", signIn.state],
    ["code_challenge", challenge],
    ["code_challenge_method", "S256"],
  ])
    url.searchParams.append(k, v);
  return { ...formatted(signIn, { status: "started" }), url: url.href };
}

/** What the service sent back: the code, which tokens are asked for with, or why not. Finished by one call only (`finishing`). */
async function returned(host: Host, owner: string, who: Who, signIn: SignIn, code: string | null, error: string | null) {
  const claimed = host.transaction((sql) => {
    if (sql.exec("update sign_ins set finishing = ? where state = ? and finishing is null and ended is null returning state", now(), signIn.state).length) return null;
    return { ending: findRow(sql, signIn.state)?.ending ?? null };
  });
  if (claimed) {
    const ended = parse<Ending>(claimed.ending);
    return ended ? formatted(signIn, ended) : unfinished(signIn, "This sign-in is being finished already. See how it ends in Vault, under Accounts.");
  }
  const s = JSON.parse(signIn.service) as Service;
  let ended: Ending;
  try {
    if (error === "access_denied") ended = { status: "cancelled" };
    else if (error !== null) throw refused(`${s.name} didn't sign you in: ${error}.`);
    else if (code === null) throw refused(`${s.name} sent no code back.`);
    else ended = await complete(host, owner, who, signIn, s, code);
  } catch (why) {
    const recovered = host.transaction((sql) => settledEnding(sql, findRow(sql, signIn.state) ?? signIn));
    let message = (why as Error).message;
    try {
      message = JSON.parse(message).message ?? message;
    } catch {}
    ended = recovered ?? { status: "failed", problem: message };
  }
  return host.transaction((sql) => moveTo(sql, signIn, ended));
}

async function complete(host: Host, owner: string, who: Who, signIn: SignIn, s: Service, code: string): Promise<Ending> {
  const named = signIn.item.includes("{{") ? null : host.transaction((sql) => find(sql, signIn.item));
  const id = named?.id ?? randomId(9);
  const hosts = unique([...(named?.hosts ?? []), ...s.hosts, siteOf(s.token)]);
  const back = address(host);
  const form = { grant_type: "authorization_code", code, redirect_uri: `${back}/vault/callback`, code_verifier: signIn.verifier };
  const types = (await host.context(who)).types;
  const tokens = await requested(host, owner, who, s, signIn.app, artifactOf(owner, id), form, hosts);
  const name = claimedName(signIn.item, s, tokens.claims ?? {});
  const there = host.transaction((sql) => {
    const t = find(sql, name);
    ours(t, signIn.app, s.name);
    return t;
  });
  const into = there && there.id !== id ? there : null;
  const raw = (tokens.sealed ?? {}) as Record<string, { sealed: string }>;
  const kept = into
    ? (
        await host.secrets(
          "seal",
          { artifact: artifactOf(owner, into.id), fields: Object.fromEntries(Object.entries(raw).map(([f, k]) => [f, { sealed: k.sealed, artifact: artifactOf(owner, id) }])), hosts: unique([...into.hosts, ...hosts]) },
          who.caller?.client?.signed,
        )
      ).sealed ?? {}
    : raw;
  const ended: Ending = { status: "ok", item: name, ...(typeof tokens.claims?.email === "string" && { account: tokens.claims.email }) };
  const target = into?.id ?? id;
  const made = keptBy(types, signIn.app, name, s.hosts);
  const oauth: OAuth = { name: s.name, token: s.token, client: s.client, expires: now() + (typeof tokens.expires_in === "number" ? tokens.expires_in : 3600), sign_in: signIn.state };
  host.transaction((sql) => {
    sql.exec("update sign_ins set kept = ? where state = ?", endingJson(ended), signIn.state);
    const access = unique([...(byId(sql, target)?.access ?? []), signIn.app]);
    write(sql, target, name, made, { fields: tokenFields(kept), hosts: s.hosts, set: [["oauth", oauth], ["status", null], ["access", access]] });
  });
  await madeArtifact(host, owner, target);
  host.changed();
  return ended;
}

/** Tokens asked of the service with the sign-in's client, sealed by the edge for the item's sites. */
async function requested(host: Host, owner: string, who: Who, s: Service, app: string, artifact: string, form: Record<string, string>, hosts: string[]) {
  siteOf(s.token);
  const c = await client(host, owner, who, s, app);
  const secret = c.secret ? { client_secret: c.secret } : {};
  const answer = await host.secrets("token", { artifact, url: s.token, form: { ...form, client_id: c.clientId, ...(c.clientSecret && { client_secret: c.clientSecret }) }, secret, hosts }, who.caller?.client?.signed);
  if (answer.status !== 200) throw refused(`${s.name} gave no tokens (${answer.status ?? 0}${answer.error ? `: ${answer.error}` : ""}). Sign in again.`);
  return answer;
}

/** An item's sign-in ended at its service: its person is asked to sign in again, and told. */
async function ended(host: Host, subject: string, who: Who, item: Item) {
  if (item.status?.state === "needs_action" && item.status.action?.tool !== "grant") return;
  const create = item.type ? (await host.context(who)).types.find((k) => k.app === item.type!.app && k.name === item.type!.name)?.create : null;
  const action = create && typeof create.tool === "string" ? { label: "Sign In", tool: create.tool, inputs: (create.inputs && typeof create.inputs === "object" ? create.inputs : {}) as Record<string, unknown> } : undefined;
  const status: Status = { state: "needs_action", message: "Sign in again", ...(action && { action }), by: item.app };
  host.transaction((sql) => write(sql, item.id, item.name, null, { set: [["status", status]] }));
  host.changed();
  await notify(host, subject, who, `${item.name} needs signing in again`, `${item.oauth?.name ?? "Its service"} ended its sign-in. Open it in Vault to sign in again.`, accountsSection(subject, item.name));
}

/** A web request with `item`'s fields, its access token renewed first where it's ending, or after where the site says it ended. */
export async function signInUsed(host: Host, subject: string, who: Who, item: Item, request: Record<string, unknown>): Promise<any> {
  const ending = !!item.oauth && item.oauth.expires <= now() + 60;
  const there = ending ? await renewed(host, subject, who, item) : item;
  const fetched = (i: Item) => host.secrets("fetch", { artifact: artifactOf(subject, i.id), fields: given(i), request }, who.caller?.client?.signed);
  const got = await fetched(there);
  if (!item.oauth || got.status !== 401 || ending) return got;
  return fetched(await renewed(host, subject, who, there));
}

/**
 * `work`, the renewal of item `id`'s sign-in, run once while calls wait on it: a call that finds one running for the
 * same item waits for its answer, and a renewal that fails fails each of them with its own error.
 */
export function oneRenewal(inFlight: Map<string, Promise<Item>>, id: string, work: () => Promise<Item>): Promise<Item> {
  const running = inFlight.get(id);
  if (running) return running;
  const { promise, resolve, reject } = Promise.withResolvers<Item>();
  inFlight.set(id, promise);
  Promise.resolve()
    .then(() => work())
    .then(resolve, reject);
  return promise.finally(() => {
    if (inFlight.get(id) === promise) inFlight.delete(id);
  });
}

/** `had` with its access token renewed: by the one renewal for its item, which every call that needs it waits on. */
async function renewed(host: Host, subject: string, who: Who, had: Item): Promise<Item> {
  if (!field(had, "refresh_token")) throw refused(`${had.name} has no way to renew its sign-in. Sign in again.`);
  const hadToken = field(had, "access_token")?.sealed ?? null;
  return host.renewal(had.id, async () => {
    const mine = randomId(9);
    const claimed = host.transaction((sql) => {
      const there = byId(sql, had.id);
      if (!there) throw refused(`There's no item named ${had.name} in the Vault.`);
      if (!there.oauth) throw refused(`${had.name} has no way to renew its sign-in. Sign in again.`);
      if ((field(there, "access_token")?.sealed ?? null) !== hadToken) return there;
      // A claim found here was left by an instance that's gone: the renewal it began can't still run, so this one takes it over.
      return write(sql, there.id, there.name, null, { set: [["oauth", { ...there.oauth, renewing: { id: mine, at: now() } }]] });
    });
    if ((field(claimed, "access_token")?.sealed ?? null) !== hadToken) return claimed;
    return renew(host, subject, who, claimed, mine);
  });
}

const withoutRenewing = (oauth: OAuth): OAuth => {
  const { renewing: _, ...rest } = oauth;
  return rest;
};

async function renew(host: Host, subject: string, who: Who, item: Item, mine: string): Promise<Item> {
  const oauth = item.oauth!;
  const refresh = field(item, "refresh_token")?.sealed ?? "";
  const letGo = () =>
    host.transaction((sql) => {
      const there = byId(sql, item.id);
      if (!there) return item;
      return there.oauth?.renewing?.id === mine ? write(sql, item.id, item.name, null, { set: [["oauth", withoutRenewing(there.oauth)]] }) : there;
    });
  let answer: any;
  try {
    const [clientId, clientSecret, secret] = await renewingClient(host, subject, who, item, oauth);
    const form = { grant_type: "refresh_token", client_id: clientId, ...(clientSecret && { client_secret: clientSecret }) };
    const secrets = { refresh_token: { artifact: artifactOf(subject, item.id), field: "refresh_token", sealed: refresh }, ...(secret && { client_secret: secret }) };
    answer = await host.secrets("token", { artifact: artifactOf(subject, item.id), url: oauth.token, form, secret: secrets, hosts: sites(item) }, who.caller?.client?.signed);
  } catch (why) {
    letGo();
    throw why;
  }
  if (answer.status !== 200 && answer.error === "invalid_grant") {
    const there = letGo();
    if (field(there, "refresh_token")?.sealed !== refresh) return there;
    await ended(host, subject, who, there);
    throw refused(`${item.name} needs signing in again. Its person does that in Vault, under Accounts.`);
  }
  if (answer.status !== 200) {
    letGo();
    throw refused(`${oauth.name} gave no tokens (${answer.status ?? 0}${answer.error ? `: ${answer.error}` : ""}). Sign in again.`);
  }
  const fields = tokenFields(answer.sealed ?? {});
  const expiresIn = typeof answer.expires_in === "number" ? answer.expires_in : 3600;
  return host.transaction((sql) => {
    const there = byId(sql, item.id) ?? item;
    if (field(there, "refresh_token")?.sealed !== refresh) return there.oauth?.renewing?.id === mine ? write(sql, item.id, item.name, null, { set: [["oauth", withoutRenewing(there.oauth)]] }) : there;
    const renewal: OAuth = { name: oauth.name, token: oauth.token, client: oauth.client, expires: now() + expiresIn, ...(there.oauth?.sign_in && { sign_in: there.oauth.sign_in }) };
    const signingIn = there.status?.state === "needs_action" && there.status.action?.tool !== "grant";
    return write(sql, item.id, item.name, null, { fields, set: [["oauth", renewal], ...(signingIn ? ([["status", null]] as [string, unknown][]) : [])] });
  });
}

async function renewingClient(host: Host, subject: string, who: Who, item: Item, oauth: OAuth): Promise<[string, string | null, { artifact: string; field: string; sealed: string } | null]> {
  const kept = host.transaction((sql) => find(sql, oauth.client));
  if (!kept) {
    if (!item.app) throw refused(`${item.name} has no way to renew its sign-in. Sign in again.`);
    const network = await host.appsCall(item.app, "oauth_client", {}, { app: "vault", subject, actor: who.actor });
    return [String(network?.client_id ?? ""), network?.client_secret || null, null];
  }
  const id = field(kept, "client_id")?.value;
  if (!id) throw refused(`${kept.name} has no client_id. Keep the one ${oauth.name} gave you there.`);
  const sealed = field(kept, "client_secret")?.sealed;
  return [id, null, sealed ? { artifact: artifactOf(subject, kept.id), field: "client_secret", sealed } : null];
}
