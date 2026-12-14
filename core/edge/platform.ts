// Edge platform services used by app bindings (`actor/bindings.ts`), MCP (`mcp/front.ts`),
// and core Durable Objects (`vault`, `permissions`, `soft-delete`, `encryption`).
import { unzipSync } from "fflate";
import mime from "mime";
import CORE_TOOLS from "./mcp/tools.json";
import { currentAccessStamp, ensureAccessScope, invalidateAccessScope, onAccessChange, requestStamp, syncAccessStamp } from "./access.ts";
import { currentTrace } from "./trace.ts";
import { durable } from "./durable.ts";
import { LruCache } from "./lru.ts";
import { blob as blobUrl, presigner, readBlob, writeBlob } from "./network.ts";
import * as bucket from "./bucket.ts";
import { signedBy } from "./ask.ts";
import { service } from "./service.ts";
import { kept, listing, nameOf } from "./deploy/code.ts";
import type { Built } from "./deploy/deploy.ts";
import { deployTool } from "./deploy/authorize.ts";
import { moveApp } from "./actor/move-app.ts";
import { systemGrantFor } from "./system.ts";
import * as mcp from "./mcp/shape.ts";
import type { ActorCall, Answer, Caller, Whose } from "./actor/actor.ts";
import {
  callDeviceFunction,
  callDeviceOp,
  devicesList,
  onDevice,
  pickOnlineDevice,
  type ListedDevice,
} from "./actor/devices.ts";

export type { Caller, Whose };

type Json = any;

/** What a platform call answers: its JSON value, and optionally bytes or a byte stream. */
export type PlatformResult = { value: unknown; body?: Uint8Array; stream?: ReadableStream<Uint8Array> };

/** Blobs bigger than this stream over RPC rather than buffering in Worker memory. */
const STREAM_ABOVE = 2_000_000;

/** Vault tools where whether a person's call is from their own screen or CLI matters (`core/runtime/src/serve/vault.rs`). */
const VAULT_CALLING = ["set", "save_from_browser", "answer", "access", "remove_field", "request", "sign_in"];

/** What an app is in the network's Git Repos, where its source is a repo of this network's. */
const NETWORK_REPO = /^[a-z][a-z0-9+.-]*::((?:users\/[^/]+|groups\/[^/]+|network)\/made\/git-repos\/[^/]+)$/;

/** Platform device events (`core/runtime/src/serve/events.rs`). */
export const DEVICE_EVENTS = [
  {
    name: "power",
    description: "A device was plugged into or unplugged from its charger.",
    filter: {
      type: "object",
      properties: {
        device: { type: "string", description: "Its device key" },
        charging: { type: "boolean", description: "Whether it's on its charger" },
      },
    },
    payload: {
      type: "object",
      properties: {
        device: { type: "string", description: "Its device key" },
        name: { type: ["string", "null"], description: "What the device is called" },
        charging: { type: "boolean", description: "Whether it's on its charger" },
      },
      required: ["device", "charging"],
    },
  },
];

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const refused = (why: string) => new Error(JSON.stringify({ name: "RefusedError", message: why }));
const invalid = (why: string) => new Error(JSON.stringify({ name: "InvalidInput", message: why }));
const statusErr = (code: string, reason: string, why: string) => new Error(JSON.stringify({ name: "StatusError", code, reason, message: why }));
const noAccess = (why: string) => statusErr("permission_denied", "NO_ACCESS", `You don't have access to this.\n\n${why}`);

const isLink = (who: string) => who.startsWith("links/") || who.includes("/links/");
const led = (who: string): string | null => {
  const at = who.indexOf("/links/");
  return at === -1 ? null : who.slice(0, at);
};

function ownerOfSubject(who: string): string | null {
  const [kind, name] = who.split("/");
  if ((kind === "users" || kind === "groups") && name) return `${kind}/${name}`;
  return kind === "network" ? "network" : null;
}

export const stored = (app: Built) => app.owner === "network" && !app.trusted;
export const ownerOfApp = (app: Built | undefined, subject: string | null) =>
  app && app.owner === "network" && app.trusted && app.described?.app.own === "network" ? "network" : (subject ?? "network");

export function ownerOfAppFrom(whose: Whose, built?: Built): string {
  if (whose.descriptor) {
    const d = whose.descriptor;
    return d.owner === "network" && d.trusted && d.own === "network" ? "network" : (whose.subject ?? "network");
  }
  return ownerOfApp(built, whose.subject);
}

const toolOf = (app: Built, name: string): mcp.Tool | undefined => app.described?.tools.find((t) => (t.name ?? t.export) === name);

const CORE_LIST = CORE_TOOLS as Json[];

export const ownsNamespace = (name: string) => CORE_LIST.some((t) => t._meta?.app === name);

const VAULT_MUTATIONS = ["jwt", "encrypt", "decrypt", "keep", "remove", "rename", "contents_write", "contents_keep", "contents_read"];
function isCoreMutation(app: string, tool: string): boolean {
  if (app === "vault" && VAULT_MUTATIONS.includes(tool)) return true;
  const full = `${app}_${tool}`;
  return CORE_LIST.some((t) => t.name === full && t.annotations?.readOnlyHint !== true);
}

type DeployStub = {
  app(name: string): Promise<Built | null>;
  apps(): Promise<{ apps: Built[]; workers: string[] }>;
  changed(): Promise<void>;
  skillListing(seen: string[]): Promise<SkillEntry[]>;
  skillFile(seen: string[], uri: string): Promise<string | null>;
};

/** A skill as MCP's Skills extension lists one (`skills/list`). */
export type SkillEntry = { uri: string; frontmatter: { name: string; description: string } & Record<string, unknown>; resources: { uri: string; digest: string; size: number }[] };

const deployDo = <R>(env: Env, fn: (d: DeployStub) => Promise<R>) =>
  durable(env.DEPLOY, "network", (d) => fn(d as unknown as DeployStub));

let appsCache: { apps: Built[]; workers: string[] } | undefined;

/** Clears the isolate-local deployed apps cache after a deploy, update, or removal. */
export function clearDeployCache(): void {
  appsCache = undefined;
}

/** Returns deployed apps metadata from `Deploy` DO, cached per isolate until the access stamp changes, as every change to what's deployed bumps it (`deploy.ts`). */
export async function cachedDeployedApps(env: Env): Promise<{ apps: Built[]; workers: string[] }> {
  const stamp = await syncAccessStamp(env);
  if (stamp !== null && appsCache) return appsCache;
  const value = await deployDo(env, (d) => d.apps());
  if (stamp !== null && currentAccessStamp() === stamp) appsCache = value;
  return value;
}

/** Looks up one deployed app by its `id` using the isolate-local `Deploy` cache. */
export async function cachedDeployedApp(env: Env, id: string): Promise<Built | null> {
  const { apps } = await cachedDeployedApps(env);
  return apps.find((a) => a.id === id) ?? null;
}

async function deployChanged(env: Env): Promise<void> {
  clearDeployCache();
  await deployDo(env, (d) => d.changed()).catch(() => {});
}

const PERM_TTL = 5 * 60_000;
const PERM_CAP = 500;
const allowedCache = new LruCache<string, true>(PERM_CAP);
const groupsCache = new LruCache<string, string[]>(PERM_CAP);

onAccessChange(() => {
  clearDeployCache();
  allowedCache.clear();
  groupsCache.clear();
});

export async function reaches(env: Env, who: string, relation: string, artifact: string): Promise<string | null> {
  const stamp = await syncAccessStamp(env);
  const now = Date.now();
  const key = `${who}\0${relation}\0${artifact}`;
  if (stamp !== null && allowedCache.get(key, now) === true) return null;
  const refused = (await durable(env.PERMISSIONS, "network", (p) => p.reach(who, relation, artifact))).refused;
  if (refused === null && stamp !== null && currentAccessStamp() === stamp) {
    allowedCache.set(key, true, now + PERM_TTL);
  }
  return refused;
}

async function cachedGroupsOf(env: Env, own: string): Promise<string[]> {
  const stamp = await syncAccessStamp(env);
  const now = Date.now();
  if (stamp !== null) {
    const hit = groupsCache.get(own, now);
    if (hit !== undefined) return hit;
  }
  const groups = await durable(env.PERMISSIONS, "network", (p) => p.groupsOf(own));
  if (stamp !== null && currentAccessStamp() === stamp) {
    groupsCache.set(own, groups, now + PERM_TTL);
  }
  return groups;
}

/**
 * Whether `actor` owns the network, or why not: an `owner` tuple on `network`, which its first owner is given as it's set
 * up and which is kept per isolate, or the bucket's `network/owner` until then.
 */
export async function ownsNetwork(env: Env, actor: string): Promise<string | null> {
  const why = await reaches(env, actor, "owner", "network");
  return why === null || (await firstOwner(env)) === actor ? null : why;
}

export async function firstOwner(env: Env): Promise<string | null> {
  const read = await readBlob(env, "network/owner").catch(() => null);
  const text = read?.text.trim() ?? "";
  return text.startsWith("users/") ? text : null;
}

export async function originOf(env: Env): Promise<string> {
  return env.ADDRESS ?? (await durable(env.PRESENCE, "network", (p) => p.networkAddress()).catch(() => null)) ?? "https://edge.invalid";
}

export function normalizedCaller(whose: Whose): NonNullable<Caller> {
  if (whose.caller && typeof whose.caller === "object") return { ...whose.caller };
  if (whose.actor) {
    return isLink(whose.actor) ? { kind: "link", link: whose.actor } : { kind: "person", user: whose.actor };
  }
  return { kind: "housekeeping", permissions: [] };
}

const librariesCache = new LruCache<string, Set<string>>(PERM_CAP);
onAccessChange(() => librariesCache.clear());

/** Reads an owner's App Library (`network/library/<owner>`), kept per isolate until the access stamp changes, as `library_add` and `library_remove` change it. */
async function readLibrary(env: Env, owner: string): Promise<Set<string>> {
  const stamp = await syncAccessStamp(env);
  const now = Date.now();
  if (stamp !== null) {
    const hit = librariesCache.get(owner, now);
    if (hit) return hit;
  }
  const read = await readBlob(env, `network/library/${owner}`).catch(() => undefined);
  if (read === undefined) return new Set();
  let apps = new Set<string>();
  if (read) {
    try {
      const parsed = JSON.parse(read.text) as { apps?: unknown };
      apps = new Set(Array.isArray(parsed.apps) ? parsed.apps.filter((a): a is string => typeof a === "string") : []);
    } catch {}
  }
  if (stamp !== null && currentAccessStamp() === stamp) librariesCache.set(owner, apps, now + PERM_TTL);
  return apps;
}

const thereRepos = new LruCache<string, boolean>(PERM_CAP);

/** What runs for whom (`core/runtime/src/serve/visible.rs`), including App Store apps in App Libraries. */
export class Viewer {
  #groups?: Promise<string[]>;
  #libraries = new Map<string, Promise<Set<string>>>();
  readonly #own: string | null;
  readonly #link: boolean;
  constructor(
    readonly env: Env,
    subject: string | null,
  ) {
    this.#own = subject ? ownerOfSubject(subject) : null;
    this.#link = subject ? isLink(subject) : false;
  }

  async sees(app: Built): Promise<string | null> {
    if (stored(app)) return this.#added(app);
    if (app.owner === "network") return "network";
    const own = this.#own;
    if (!own) return null;
    if (app.owner === own) return own;
    if (own.startsWith("users/") && !this.#link && app.owner.startsWith("groups/")) {
      const groups = await (this.#groups ??= cachedGroupsOf(this.env, own));
      return groups.includes(app.owner) ? app.owner : null;
    }
    if (app.owner.startsWith("users/") && own !== "network" && (await this.#repo(own, app))) return own;
    return null;
  }

  async #added(app: Built): Promise<string | null> {
    const own = this.#own && !this.#link ? this.#own : null;
    if (!own) return null;
    const artifact = `${app.owner}/apps/${app.name}`;
    const owners = [own];
    if (own.startsWith("users/")) {
      const groups = await (this.#groups ??= cachedGroupsOf(this.env, own));
      owners.push(...groups);
    }
    if (own !== "network") owners.push("network");
    for (const owner of owners) {
      let lib = this.#libraries.get(owner);
      if (!lib) this.#libraries.set(owner, (lib = readLibrary(this.env, owner)));
      if ((await lib).has(artifact)) return own;
    }
    return null;
  }

  async #repo(who: string, app: Built): Promise<boolean> {
    const source = (app.from as { source?: string } | null)?.source;
    const repo = source ? NETWORK_REPO.exec(source)?.[1] : undefined;
    if (!repo) return false;
    const id = `${app.id}@${app.code}`;
    let there = thereRepos.get(id, 0);
    if (there !== true) {
      there = (await readBlob(this.env, `${repo}/repo.json`)) !== null;
      if (there) thereRepos.set(id, true, Infinity);
    }
    return there && (await reaches(this.env, who, "viewer", repo)) === null;
  }
}

/** `ctx.owns(subject)` (`core/runtime/src/serve/platform.rs`). */
export async function owns(env: Env, whose: Whose, subject: string): Promise<boolean> {
  return ensureAccessScope(async () => {
    if (!whose.actor) return normalizedCaller(whose).kind === "housekeeping";
    if (whose.actor === subject) return true;
    return (await (subject === "network" ? ownsNetwork(env, whose.actor) : reaches(env, whose.actor, "owner", subject))) === null;
  });
}

/** Switches the call subject, always checking that the caller is a member of the target subject. */
export async function forSubject(env: Env, whose: Whose, subject: string | undefined): Promise<Whose> {
  if (!subject || subject === whose.subject) return whose;
  const linkLed = whose.actor && whose.subject === whose.actor ? led(whose.actor) : null;
  if (linkLed && subject === "network") throw refused("A sharing link's holder never runs as the network");
  if (whose.actor) {
    if (linkLed !== subject && subject !== whose.actor) {
      const why = await reaches(env, whose.actor, "member", subject);
      if (why) throw refused(`This call can't run for ${subject}: ${why}`);
    }
  } else if (whose.subject !== "network") {
    const asking = whose.subject ?? "network";
    const why = await reaches(env, asking, "member", subject);
    if (why) throw refused(`This call can't run for ${subject}: ${why}`);
  }
  return { ...whose, subject };
}

/** Calls an app's edge part (`env.PARTS[first]`) directly over its service binding as trusted edge code. */
export async function callEdgePart(env: Env, path: string, body: string): Promise<{ status: number; body: unknown }> {
  if (!path.startsWith("/")) throw refused(`${path} isn't a path at the network's edge`);
  const first = path.split("/")[1] ?? "";
  const binding = env.PARTS?.[first];
  const service_ = binding ? (env[binding as keyof Env] as unknown as Fetcher | undefined) : undefined;
  if (!service_ || typeof service_.fetch !== "function") throw new Error(`This edge has no part for /${first}`);
  const origin = await originOf(env);
  const response = await service_.fetch(
    new Request(`${origin}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "one-internal-edge": "1" },
      body,
    }),
  );
  const text = await response.text();
  if (first === "sign-in") invalidateAccessScope();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

/** State owner from Vault OAuth `state` (`core/runtime/src/serve/vault.rs`). */
function stateOwner(state: string): string | null {
  const part = state.split(".")[0];
  if (!part) return null;
  try {
    const pad = "=".repeat((4 - (part.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/") + pad), (c) => c.charCodeAt(0));
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

const vaultAppOf = (caller: NonNullable<Caller>) =>
  caller.kind === "link" ? null : caller.app && caller.app !== "vault" ? caller.app : null;

/** Reads values captured from a person's browser by Chrome's `upload` and opens them on that device via `keys.open`. */
async function vaultFromBrowser(
  env: Env,
  subject: string,
  who: Whose,
  caller: NonNullable<Caller>,
  session: string,
  fields: unknown,
  download?: string,
): Promise<{ site: string; values: Record<string, string> }> {
  if (caller.kind !== "person" || !caller.user) throw refused("A browser is a person's: nobody is asking.");
  const user = caller.user;
  const artifact = `${subject}/own/vault`;
  const id = crypto.getRandomValues(new Uint8Array(12)).toBase64({ alphabet: "base64url", omitPadding: true });
  const key = `saving/${id}`;
  const full = `${artifact}/${key}`;
  const chromeApp = await cachedDeployedApp(env, "chrome");
  const chrome = chromeApp ? `${chromeApp.owner}/apps/chrome` : "network/apps/chrome";
  const vaultCaller: NonNullable<Caller> = { ...caller, app: "vault" };
  await appsCall(env, "permissions", "share", { artifact, relation: "editor", who: chrome }, { ...who, subject, caller: vaultCaller }, "vault");
  const upload: Record<string, unknown> = { session, artifact, key, fields };
  if (download !== undefined) upload.download = download;
  const browsing: Whose = { ...who, subject: user, caller: vaultCaller };
  try {
    const uploaded = (await appsCall(env, "chrome", "upload", upload, browsing, "vault")) as { device?: unknown };
    const bytes = await bucket.read(env, full);
    if (!bytes) throw new Error("The browser sent nothing.");
    const device = typeof uploaded?.device === "string" ? uploaded.device : null;
    if (!device) throw refused("Chrome didn't say which device its browser is on.");
    const opened = await callDeviceOp(env, "keys.open", { artifact, name: full }, bytes, undefined, { ...browsing, app: "chrome", device });
    const plain = opened.stream ? new Uint8Array(await new Response(opened.stream).arrayBuffer()) : new Uint8Array();
    const sent = JSON.parse(decoder.decode(plain)) as { site?: unknown; values?: Record<string, unknown> };
    const values = Object.fromEntries(
      Object.entries(sent?.values && typeof sent.values === "object" ? sent.values : {}).map(([k, v]) => [k, typeof v === "string" ? v : ""]),
    );
    return { site: typeof sent?.site === "string" ? sent.site : "", values };
  } finally {
    await bucket.remove(env, full).catch(() => {});
  }
}

function stripNulls(v: unknown): unknown {
  if (!v || typeof v !== "object" || Array.isArray(v)) return v;
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>)
      .filter(([, val]) => val !== null && val !== undefined)
      .map(([k, val]) => [k, stripNulls(val)]),
  );
}

/** Calls one of One Core's own services (`permissions`, `soft-delete`, `encryption`, `vault`) directly on Workers. */
export async function callCoreService(env: Env, app: "permissions" | "soft-delete" | "encryption" | "vault", tool: string, args: Json, who: Whose): Promise<unknown> {
  const cleanArgs: Json = args && typeof args === "object" && !Array.isArray(args) ? { ...args } : {};
  if (app === "permissions" || app === "soft-delete") {
    const def = CORE_LIST.find((t) => t.name === `${app}_${tool}`);
    if (def) {
      const wrong = mcp.check(def.inputSchema, cleanArgs);
      if (wrong) throw invalid(wrong);
    }
  }
  let caller = normalizedCaller(who);
  let subject = who.subject ?? "network";
  if (app === "vault") {
    if (tool === "oauth_callback") {
      const owner = stateOwner(String(cleanArgs.state ?? ""));
      if (!owner) throw refused("This sign-in isn't one this network began.");
      subject = owner;
    } else if (!who.subject) {
      throw refused("A Vault is someone's: this call is nobody's.");
    }
    if (tool !== "oauth_callback") delete cleanArgs.browser;
    if (VAULT_CALLING.includes(tool) && !vaultAppOf(caller) && caller.kind === "person" && caller.agent !== true) {
      const calling = (await appsCall(env, "sign-in", "calling_device", {}, { ...who, caller: { ...caller, app: "vault" } }, "vault")) as Record<string, unknown>;
      caller = { ...caller, calling: { screen: calling?.screen === true, cli: calling?.cli === true } };
    }
    let browsed: Record<string, unknown> | null = null;
    if (tool === "save_from_browser") {
      const fields = cleanArgs.fields && typeof cleanArgs.fields === "object" && !Array.isArray(cleanArgs.fields) ? cleanArgs.fields : {};
      browsed = Object.fromEntries(
        Object.entries(fields).map(([name, about]: [string, any]) => [name, { target: about?.target, json: about?.json }]),
      );
    } else if (tool === "handle" && typeof cleanArgs.session === "string" && !(typeof cleanArgs.item === "string" && typeof cleanArgs.field === "string")) {
      browsed = { value: { target: cleanArgs.target, json: cleanArgs.json } };
    }
    if (browsed !== null) {
      if (vaultAppOf(caller)) throw refused(`vault_${tool} is its person's, not an app's.`);
      if (subject.startsWith("users/") && caller.kind === "person" && caller.user !== subject) {
        throw refused(`${subject}'s Vault is theirs alone.`);
      }
      const session = String(cleanArgs.session ?? "");
      const download = typeof cleanArgs.download === "string" ? cleanArgs.download : undefined;
      cleanArgs.browser = await vaultFromBrowser(env, subject, who, caller, session, stripNulls(browsed), download);
    }
  }
  const answer = (await service(env, false, {
    service: app,
    tool,
    args: cleanArgs,
    subject,
    caller,
    prefix: who.prefix ?? "",
  } as Parameters<typeof service>[2])) as { value?: unknown; error?: string };
  if (app === "permissions") invalidateAccessScope();
  if (typeof answer?.error === "string") throw new Error(answer.error);
  return answer?.value;
}

/** Runs an app's function directly on its `AppActor` DO, or on a device if `onDevice` (system apps only). */
async function invokeBuilt(env: Env, app: Built, exportName: string, args: Json, who: Whose, checkDef?: mcp.Tool): Promise<unknown> {
  const caller = normalizedCaller(who);
  if (checkDef && onDevice(app, checkDef)) {
    const grant = await systemGrantFor(env, app);
    if (!grant.system) {
      throw refused(`${app.id}_${exportName} runs on a device, which requires system app approval in Settings.`);
    }
    const device = who.device ?? (await pickOnlineDevice(env, who, `${app.id}_${checkDef.name ?? checkDef.export}`, args ?? {}));
    return callDeviceFunction(env, app, exportName, args ?? {}, device, { ...who, caller });
  }
  const actorName = ownerOfApp(app, who.subject);
  const call: ActorCall = {
    app: app.id,
    owner: app.owner,
    own: typeof app.described?.app.own === "string" ? app.described.app.own : undefined,
    code: app.code,
    ui: app.ui,
    trusted: app.trusted,
    name: actorName,
    prefix: who.prefix ?? "",
    export: exportName,
    args: args ?? {},
    subject: who.subject,
    caller,
    ...(who.device && { device: who.device }),
    traceparent: who.traceparent ?? currentTrace(),
    stamp: await requestStamp(env),
  };
  const answer = (await durable(env.ACTORS, `${app.id}/${actorName}`, (a) => a.run(call), { repeat: false })) as Answer;
  if ("error" in answer) throw new Error(answer.error);
  return answer.value;
}

/** The owner whose apps a call to an app by name looks in first: the calling app's own. A network app, or a call that
 * isn't an app's, looks only among the network's, whoever it runs for. */
const callingOwner = (whose: Whose): string => whose.descriptor?.owner ?? "network";

/** The app a call names: the name it kept when it moved to another owner (`clickup`), which the caller's own owner has
 * before the network's, or the id the network keys one by (`users_james_woollett_clickup`), whoever owns it. A name two
 * apps of the same owner share names neither. */
function appNamed(apps: Built[], named: string, own: string): Built | undefined {
  for (const owner of own === "network" ? ["network"] : [own, "network"]) {
    const same = apps.filter((a) => a.owner === owner && (a.id === named || a.name === named));
    if (same.length === 1) return same[0];
    if (same.length > 1) return undefined;
  }
  return apps.find((a) => a.id === named);
}

/** `env.APPS.call`: calls another deployed app, by its id or its name, or one of One Core's own services, enforcing the
 * caller's permissions. */
export async function appsCall(
  env: Env,
  app: string,
  tool: string,
  args: Json,
  who: Whose,
  callerApp: string,
  reading = false,
  callerSystem = true,
): Promise<unknown> {
  const caller = normalizedCaller(who);
  const withApp: Whose = {
    ...who,
    caller: caller.kind === "person" || caller.kind === "housekeeping" ? { ...caller, app: callerApp } : caller,
  };
  if (app === "permissions" || app === "soft-delete" || app === "encryption" || app === "vault") {
    if (reading && isCoreMutation(app, tool)) throw refused(`A query only reads, so it calls no mutation: ${app}_${tool} is one.`);
    return callCoreService(env, app, tool, args, withApp);
  }
  const { apps } = await cachedDeployedApps(env);
  const built = appNamed(apps, app, callingOwner(who));
  if (reading && built && toolOf(built, tool)?.kind === "mutation") {
    throw refused(`A query only reads, so it calls no mutation: ${app}_${tool} is one.`);
  }
  if (built) {
    if ((await new Viewer(env, withApp.subject).sees(built)) === null) throw refused(`There's no tool ${app}_${tool}.`);
    const def = toolOf(built, tool);
    if (!def) throw refused(`There's no tool ${app}_${tool}.`);
    if (def.internal === true && callerApp !== built.id && !callerSystem) {
      throw refused(`There's no tool ${app}_${tool}.`);
    }
    if (withApp.actor && isLink(withApp.actor) && def.byLink !== true) {
      throw refused(`${app}_${tool} isn't a tool that a sharing link's holder calls`);
    }
    if (withApp.actor && withApp.subject && withApp.actor !== withApp.subject) {
      const why = await reaches(env, withApp.actor, def.kind === "query" ? "viewer" : "editor", `${withApp.subject}/made/${built.id}`);
      if (why) throw refused(why);
    }
    const given = args === null || args === undefined ? {} : args;
    const wrong = mcp.check(def.args, given);
    if (wrong) throw invalid(wrong);
    const value = await invokeBuilt(env, built, def.export, given, withApp, def);
    if (def.returns && typeof def.returns === "object" && !(value && typeof value === "object" && "$file" in (value as Record<string, unknown>))) {
      const v = value as Json;
      const structured = v && typeof v === "object" && "$result" in v ? v.$result.structuredContent : typeof v === "string" ? { text: v } : v;
      const bad = mcp.check(def.returns, structured);
      if (bad) {
        const why = `${app}_${tool} answered what its returns don't say, which is its app's to fix:\n${bad}`;
        console.log(`edge: ${why}`);
        throw new Error(JSON.stringify({ name: "Error", message: why }));
      }
    }
    return value;
  }
  throw refused(`There's no tool ${app}_${tool}.`);
}

/** `hooks.collect` / `hooks.validate` / `hooks.mutate`, with `unheard` list (`core/runtime/src/serve/platform.rs`). */
export async function heard(env: Env, kind: "collect" | "validate" | "mutate", hook: string, about: Json, who: Whose): Promise<{ answer: Json; unheard: [string, string][] }> {
  const { apps } = await cachedDeployedApps(env);
  const viewer = new Viewer(env, who.subject);
  const visible = (
    await Promise.all(
      apps.map(async (app) => (app.trusted && app.described && (await viewer.sees(app)) !== null ? app : null)),
    )
  ).filter((app): app is Built => app !== null);
  const collected: Record<string, unknown> = {};
  let current = about;
  const unheard: [string, string][] = [];
  const parseWhy = (error: unknown) => {
    const raw = error instanceof Error ? error.message : String(error);
    try {
      const parsed = JSON.parse(raw) as { message?: string };
      return parsed.message ?? raw;
    } catch {
      return raw;
    }
  };
  if (kind === "collect") {
    const tasks: Promise<void>[] = [];
    for (const app of visible) {
      const subscribed = (app.described!.triggers ?? [])
        .filter((t) => t.kind === "hook" && t.hook === hook && typeof t.export === "string")
        .map((t) => t.export as string);
      for (const exportName of subscribed) {
        tasks.push(
          invokeBuilt(env, app, exportName, current, who)
            .then((answer) => {
              collected[app.id] = answer;
            })
            .catch((error) => {
              unheard.push([app.id, parseWhy(error)]);
            }),
        );
      }
    }
    if (hook === "soft-delete.moved") {
      tasks.push(
        callCoreService(env, "vault", "moved", current, who)
          .then(() => {
            collected.vault = null;
          })
          .catch((error) => {
            unheard.push(["vault", parseWhy(error)]);
          }),
      );
    }
    await Promise.all(tasks);
    return { answer: collected, unheard };
  }
  for (const app of visible) {
    const subscribed = (app.described!.triggers ?? [])
      .filter((t) => t.kind === "hook" && t.hook === hook && typeof t.export === "string")
      .map((t) => t.export as string);
    for (const exportName of subscribed) {
      const answer: Json = await invokeBuilt(env, app, exportName, current, who);
      if (kind === "validate" && answer?.ok === false) return { answer, unheard };
      if (kind === "mutate" && answer && typeof answer === "object" && !Array.isArray(answer)) current = answer;
    }
  }
  if (hook === "soft-delete.moved") {
    await callCoreService(env, "vault", "moved", current, who);
  }
  return { answer: kind === "validate" ? { ok: true } : current, unheard };
}

/** Runs `heard` and throws if any subscriber failed on `collect`. */
export async function hooksRun(env: Env, kind: "collect" | "validate" | "mutate", hook: string, about: Json, who: Whose): Promise<Json> {
  const { answer, unheard } = await heard(env, kind, hook, about, who);
  if (unheard.length > 0) {
    const named = unheard.map(([app, why]) => `${app} (${why})`).join(", ");
    throw new Error(JSON.stringify({ name: "Error", message: `${hook} wasn't heard by ${named}` }));
  }
  return answer;
}

/** Delivers an `onEvent` hook directly to the subscribing app's `AppActor` (replaces `one/invoke`). */
export async function invokeEventHook(env: Env, hook: { app: string; export: string; event: string; args: unknown; subject: string | null; caller: unknown }): Promise<boolean> {
  const { apps } = await cachedDeployedApps(env);
  const app = apps.find((a) => a.id === hook.app);
  if (!app?.described) return false;
  const stillHooks = (app.described.triggers ?? []).some((t) => t.kind === "event" && t.event === hook.event && t.export === hook.export);
  if (!stillHooks) return false;
  const actorName = ownerOfApp(app, hook.subject);
  const answer = (await durable(
    env.ACTORS,
    `${app.id}/${actorName}`,
    (a) =>
      a.run({
        app: app.id,
        owner: app.owner,
        own: typeof app.described?.app.own === "string" ? app.described.app.own : undefined,
        code: app.code,
        ui: app.ui,
        trusted: app.trusted,
        name: actorName,
        prefix: "",
        export: hook.export,
        args: hook.args,
        subject: hook.subject,
        caller: (hook.caller ?? null) as Caller,
      }),
    { repeat: false },
  )) as { value?: unknown; error?: string };
  if ("error" in answer && typeof answer.error === "string") {
    try {
      const parsed = JSON.parse(answer.error) as { message?: string };
      throw new Error(parsed.message ?? answer.error);
    } catch (e) {
      if (e instanceof Error && e.message !== answer.error) throw e;
      throw new Error(answer.error);
    }
  }
  return true;
}

/** Route path for `entrypoints` (`core/runtime/src/serve/mod.rs`). */
function routePath(route: mcp.Route): string {
  return route.file
    .replace(/\.[^./]*$/, "")
    .split("/")
    .filter((part) => part !== "index")
    .join("/");
}

/** An app's screens (`Server::entrypoints`). */
export function entrypointsOf(app: Built): Json[] {
  if (stored(app)) return [];
  const title = app.described?.app.title;
  return app.routes
    .filter((r) => r.entrypoint)
    .map((r) => {
      const route = routePath(r);
      const page = route === "" ? "client/index.html" : `client/index.html?route=/${route}`;
      const e: Json = { page, name: title, icon: app.icon ?? null };
      if (r.category !== undefined) e.category = r.category;
      if (r.badge !== undefined) e.badge = r.badge;
      return e;
    });
}

/** An app's widgets (`Server::widgets`). */
function widgetsOf(app: Built): Json[] {
  if (stored(app)) return [];
  const title = app.described?.app.title;
  const widgets = (app.described?.app.widgets as Json[] | undefined) ?? [];
  return widgets.map((w) => {
    const tool = toolOf(app, String(w.query ?? ""))?.name ?? w.query ?? "";
    return { name: w.name ?? title, tool: `${app.id}_${tool}`, sizes: w.sizes };
  });
}

const answeredHooks = (app: Built) =>
  (app.described?.triggers ?? []).filter((t) => t.kind === "hook" && typeof t.hook === "string").map((t) => t.hook as string);

/** `env.APPS.list()` (`core/runtime/src/serve/platform.rs`). */
export async function appsList(env: Env, subject: string | null): Promise<Json[]> {
  const { apps } = await cachedDeployedApps(env);
  const viewer = new Viewer(env, subject);
  const owner = subject ? (ownerOfSubject(subject) ?? "network") : "network";
  const added = await readLibrary(env, owner);
  const out: Json[] = [];
  for (const app of apps) {
    if (!app.described) continue;
    const whose = await viewer.sees(app);
    if (whose === null) continue;
    const m = app.described.app;
    const settings = ((m.settings as Json[] | undefined) ?? []).map((s) => {
      const next = { ...s };
      if (typeof next.badge === "string") {
        const badgeName = toolOf(app, next.badge)?.name;
        if (badgeName) next.badge = badgeName;
      }
      return next;
    });
    const inLibrary = (app.owner === owner && !stored(app)) || added.has(`${app.owner}/apps/${app.name}`);
    out.push({
      name: app.id,
      app: `${app.owner}/apps/${app.name}`,
      for: whose,
      title: m.title,
      subtitle: m.subtitle,
      category: m.category,
      icon: app.icon ?? null,
      code: app.ui || app.code,
      trusted: app.trusted,
      settings,
      entrypoints: entrypointsOf(app),
      widgets: widgetsOf(app),
      hooks: answeredHooks(app),
      library: inLibrary,
      store: stored(app),
    });
  }
  return out;
}

/** `env.APPS.deployed()` (`core/runtime/src/serve/platform.rs`). */
export async function appsDeployed(env: Env): Promise<Json[]> {
  const { apps } = await cachedDeployedApps(env);
  return apps
    .filter((app) => app.described)
    .map((app) => {
      const m = app.described!.app;
      return {
        id: app.id,
        app: `${app.owner}/apps/${app.name}`,
        title: m.title,
        subtitle: m.subtitle,
        about: m.about,
        category: m.category,
        icon: app.icon ?? null,
        entrypoints: entrypointsOf(app),
        widgets: widgetsOf(app),
        tools: app.described!.tools.filter((t) => t.internal !== true).map((t) => t.name ?? t.export),
        trusted: app.trusted,
        requires: m.requires && typeof m.requires === "object" ? m.requires : {},
        runsFor: [app.owner],
        from: app.from,
        store: stored(app),
      };
    });
}

/** `vault.apps` (`core/runtime/src/serve/vault.rs`). */
export async function vaultApps(env: Env, who: Whose): Promise<Json> {
  const [{ apps }, parts] = await Promise.all([
    cachedDeployedApps(env),
    hooksRun(env, "collect", "vault.types", {}, who),
  ]);
  const viewer = new Viewer(env, who.subject);
  const seen = new Map<string, string>();
  for (const app of apps) {
    if (!app.described) continue;
    const whose = await viewer.sees(app);
    if (whose !== null) seen.set(app.id, whose);
  }
  const outApps: Record<string, Json> = {};
  for (const app of apps) {
    if (!app.described) continue;
    const m = app.described.app;
    outApps[app.id] = {
      title: typeof m.title === "string" && m.title ? m.title : app.name,
      icon: app.icon ?? null,
      trusted: app.trusted,
      owner: app.owner,
      vault: m.vault === true || typeof m.requires?.vault === "string",
      hooks: answeredHooks(app),
      for: seen.get(app.id) ?? null,
    };
  }
  const types: Json[] = [];
  const names = Object.keys(parts ?? {}).filter((k) => seen.has(k)).sort();
  for (const name of names) {
    const app = apps.find((a) => a.id === name);
    if (!app?.described) continue;
    const m = app.described.app;
    const entries = Array.isArray(parts[name]) ? parts[name] : [parts[name]];
    for (const entry of entries) {
      if (!entry || typeof entry.name !== "string" || typeof entry.prefix !== "string" || !entry.prefix || typeof entry.section !== "string") continue;
      types.push({
        id: `${name}/${entry.name}`,
        app: name,
        title: typeof m.title === "string" ? m.title : null,
        icon: app.icon ?? null,
        trusted: app.trusted,
        name: entry.name,
        prefix: entry.prefix,
        section: entry.section,
        tier: entry.tier === "device" ? "device" : "cloud",
        component: typeof entry.component === "string" ? entry.component : null,
        create: entry.create && typeof entry.create === "object" && !Array.isArray(entry.create) ? entry.create : null,
      });
    }
  }
  return { apps: outApps, types };
}

/** Decrypts pre-core-Vault chunked AES-256-GCM content (version `1`, 1 MiB chunks + 16 B tag) while streaming from R2. */
export async function openChunkedStream(body: ReadableStream<Uint8Array>, totalSize: number, keyB64: string): Promise<Uint8Array> {
  const CHUNK = 1024 * 1024;
  const TAG = 16;
  const FRAME = CHUNK + TAG;
  const keyBytes = Uint8Array.fromBase64(keyB64);
  if (keyBytes.byteLength !== 32) throw new Error("The contents' key isn't AES-256");
  if (totalSize < 1 + TAG) throw new Error("These contents aren't Elixir's chunked AES");
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
  const nonce = (n: number) => {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, BigInt(n), false);
    return iv;
  };
  const payloadSize = totalSize - 1;
  const chunkCount = Math.ceil(payloadSize / FRAME);
  const out = new Uint8Array(payloadSize - chunkCount * TAG);
  const stage = new Uint8Array(FRAME);
  let stageLen = 0;
  let seenVersion = false;
  let outAt = 0;
  let chunkIndex = 0;
  let remaining = payloadSize;

  const decryptFrame = async (len: number, isLast: boolean) => {
    const aad = isLast ? encoder.encode("last") : new Uint8Array(0);
    const part = await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce(chunkIndex), additionalData: aad }, key, stage.subarray(0, len));
    out.set(new Uint8Array(part), outAt);
    outAt += part.byteLength;
    chunkIndex++;
  };

  const reader = body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      let offset = 0;
      if (!seenVersion) {
        if (value.byteLength === 0) continue;
        if (value[0] !== 1) throw new Error("These contents aren't Elixir's chunked AES");
        seenVersion = true;
        offset = 1;
      }
      while (offset < value.byteLength) {
        const take = Math.min(FRAME - stageLen, value.byteLength - offset);
        stage.set(value.subarray(offset, offset + take), stageLen);
        stageLen += take;
        offset += take;
        if (stageLen === FRAME && remaining > FRAME) {
          await decryptFrame(FRAME, false);
          remaining -= FRAME;
          stageLen = 0;
        }
      }
    }
    if (!seenVersion || stageLen !== remaining || stageLen < TAG) {
      throw new Error("These contents were truncated before the final chunk");
    }
    await decryptFrame(stageLen, true);
    return out;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Streams a Uint8Array in 1 MiB slices and drops its reference once sent so GC can reclaim it before the response arrives. */
function streamOnce(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let buf: Uint8Array | null = bytes;
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!buf || offset >= buf.byteLength) {
        buf = null;
        controller.close();
        return;
      }
      const end = Math.min(offset + 1024 * 1024, buf.byteLength);
      controller.enqueue(buf.subarray(offset, end));
      offset = end;
      if (offset >= buf.byteLength) {
        buf = null;
        controller.close();
      }
    },
    cancel() {
      buf = null;
    },
  });
}

/** `vault.contents`: one-off re-seal of a legacy pre-core-Vault blob via an online trusted device (`keys.open`/`keys.seal`). */
export async function vaultContents(env: Env, whose: Whose, a: Record<string, any>): Promise<Json> {
  const subject = whose.subject;
  if (!subject) throw refused("Whose Vault is it?");
  const [id, name, key] = [String(a.item ?? ""), String(a.name ?? ""), String(a.key ?? "")];
  const artifact = `${subject}/made/vault/${id}`;
  // Pick an online device that actually holds the owner's encryption key before reading any large blob from R2.
  const keyInfo = (await callCoreService(env, "encryption", "key", {}, { ...whose, app: "vault" }).catch(() => null)) as { devices?: { device?: string }[] } | null;
  const trusted = new Set((keyInfo?.devices ?? []).map((d) => d.device).filter((d): d is string => typeof d === "string"));
  const online = (await devicesList(env, whose).catch(() => [])).filter((d) => d.online && trusted.has(d.id));
  const device = online.find((d) => d.id === whose.caller?.device)?.id ?? online[0]?.id ?? null;
  if (!device) return { pending: true };
  const onDev: Whose = { ...whose, app: "vault", device };
  const candidates: string[] = [];
  const itemKey = `${artifact}/item`;
  const sealedItem = await bucket.read(env, itemKey).catch(() => null);
  if (sealedItem) {
    try {
      const opened = await callDeviceOp(env, "keys.open", { artifact: `${subject}/made/vault/items`, name: itemKey }, sealedItem, undefined, onDev);
      const plain = opened.body ?? (opened.stream ? new Uint8Array(await new Response(opened.stream).arrayBuffer()) : new Uint8Array());
      const v = JSON.parse(decoder.decode(plain)) as { contents?: Record<string, { blob?: string }> };
      const blob = v.contents?.[name]?.blob;
      if (typeof blob === "string") candidates.push(`${subject}/made/vault/${blob}`);
    } catch {}
  }
  candidates.push(...(await bucket.list(env, `${artifact}/contents/`).catch(() => [])));
  const fresh = crypto.getRandomValues(new Uint8Array(12));
  const newKey = `contents/${fresh.toBase64({ alphabet: "base64url", omitPadding: true })}`;
  const newFull = `${artifact}/${newKey}`;
  for (const old of candidates) {
    const opened = await bucket.open(env, old).catch(() => null);
    if (!opened || !opened.response.body) continue;
    let plain: Uint8Array | null;
    try {
      plain = await openChunkedStream(opened.response.body, opened.size, key);
    } catch {
      continue;
    }
    const size = plain.byteLength;
    const streamIn = streamOnce(plain);
    plain = null;
    const res = await callDeviceOp(env, "keys.seal", { artifact: `${subject}/made/vault/items`, name: newFull }, undefined, streamIn, onDev);
    const sealed = res.body ?? (res.stream ? new Uint8Array(await new Response(res.stream).arrayBuffer()) : new Uint8Array());
    await bucket.put(env, newFull, sealed);
    await bucket.remove(env, old);
    return { key: newKey, size };
  }
  return { gone: true };
}

/** `vault.recipients`: lists a user's devices (with verified X-Wing keys and online state) plus their optional recovery X-Wing key. */
export async function vaultRecipients(env: Env, whose: Whose): Promise<Json> {
  const subject = whose.subject;
  if (!subject || !subject.startsWith("users/")) return { devices: [], recovery: null };
  const [devices, ownerKey] = await Promise.all([
    devicesList(env, { ...whose, app: "vault" }, subject).catch(() => [] as ListedDevice[]),
    callCoreService(env, "encryption", "owner_x_wing", {}, { ...whose, app: "vault" }).catch(() => ({ recovery: null })) as Promise<{
      recovery?: { x_wing: string; signer: string; check: string } | null;
    }>,
  ]);
  return {
    devices: devices.map((d) => ({ id: d.id, name: d.name, online: d.online, x_wing: d.x_wing })),
    recovery: ownerKey?.recovery ?? null,
  };
}

/** Picks an online device of `whose.subject` eligible to handle a device-tier Vault operation (`slots` filters to slot holders or trusted recovery-key holders). */
async function pickVaultDevice(env: Env, whose: Whose, preferred?: string | null, slots?: string[]): Promise<ListedDevice | null> {
  const subject = whose.subject;
  if (!subject || !subject.startsWith("users/")) return null;
  const all = await devicesList(env, { ...whose, app: "vault" }, subject).catch(() => [] as ListedDevice[]);
  let online = all.filter((d) => d.online);
  if (slots && slots.length > 0) {
    const slotSet = new Set(slots.map((s) => s.toLowerCase()));
    let trusted = new Set<string>();
    if (slotSet.has("recovery")) {
      const keyInfo = (await callCoreService(env, "encryption", "key", {}, { ...whose, app: "vault" }).catch(() => null)) as {
        devices?: { device?: string }[];
      } | null;
      trusted = new Set((keyInfo?.devices ?? []).map((d) => d.device?.toLowerCase()).filter((d): d is string => Boolean(d)));
    }
    online = online.filter((d) => slotSet.has(d.id.toLowerCase()) || trusted.has(d.id.toLowerCase()));
  }
  const want = preferred ?? whose.caller?.device ?? null;
  return (want ? online.find((d) => d.id === want) : undefined) ?? online[0] ?? null;
}

/** Dispatches a device-tier Vault op (`vault.device_fetch`, `vault.seal_device`, `vault.reseal_cloud`, `vault.reseal_handle`) to an online device over `DeviceLink`. */
export async function vaultDeviceOp(env: Env, whose: Whose, what: string, a: Record<string, any>): Promise<Json> {
  const preferred = typeof a.device === "string" ? a.device : null;
  const slots = Array.isArray(a.slots) ? a.slots.filter((s): s is string => typeof s === "string") : undefined;
  const picked = await pickVaultDevice(env, whose, preferred, slots);
  if (!picked) return { asleep: true };
  const onDev: Whose = { ...whose, app: "vault", device: picked.id };
  const res = await callDeviceOp(env, what, a, undefined, undefined, onDev);
  return { ...(typeof res.value === "object" && res.value !== null ? (res.value as Record<string, unknown>) : { value: res.value }), device: picked.id };
}

/** `env.FETCH`: plain HTTP fetch or Vault-authenticated fetch (`vault` / `account`). */
export type FetchRequest = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  query?: Record<string, unknown>;
  vault?: string;
  account?: string;
};

export type FetchResponse = {
  status: number;
  headers: Record<string, string>;
  size?: number;
  body?: Uint8Array;
  stream?: ReadableStream<Uint8Array>;
};

function appendQuery(rawUrl: string, query?: Record<string, unknown>): string {
  if (!query || typeof query !== "object") return rawUrl;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    for (const one of Array.isArray(v) ? v : [v]) {
      if (one !== null && one !== undefined && one !== "") params.append(k, String(one));
    }
  }
  const extra = params.toString();
  return !extra ? rawUrl : rawUrl.includes("?") ? `${rawUrl}&${extra}` : `${rawUrl}?${extra}`;
}

export async function platformFetch(
  env: Env,
  whose: Whose,
  req: FetchRequest,
  body?: Uint8Array,
  stream?: ReadableStream<Uint8Array>,
): Promise<FetchResponse> {
  if (!req.vault && !req.account) {
    const url = appendQuery(String(req.url ?? ""), req.query);
    const method = String(req.method ?? "GET").toUpperCase();
    const answer = await fetch(url, {
      method,
      headers: req.headers,
      body: method === "GET" || method === "HEAD" ? undefined : (stream ?? body),
    });
    const headers = Object.fromEntries(answer.headers);
    const length = Number(answer.headers.get("content-length") ?? 0);
    if (length > STREAM_ABOVE && answer.body) {
      return { status: answer.status, headers, size: length, stream: answer.body };
    }
    const bytes = new Uint8Array(await answer.arrayBuffer());
    return { status: answer.status, headers, body: bytes };
  }
  return vaultFetch(env, whose, req, body, stream);
}

/** `env.FETCH(url, { vault, account })` through the Vault DO. */
async function vaultFetch(
  env: Env,
  whose: Whose,
  req: FetchRequest,
  body?: Uint8Array,
  stream?: ReadableStream<Uint8Array>,
): Promise<FetchResponse> {
  const rawUrl = String(req.url ?? "");
  try {
    new URL(rawUrl);
  } catch (e) {
    throw refused(`That isn't a web address: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Keep `{{field}}` placeholders intact for Vault substitution.
  const url = appendQuery(rawUrl, req.query);
  const request: Record<string, unknown> = {
    item: req.vault,
    url,
    method: typeof req.method === "string" ? req.method : "GET",
    headers: req.headers,
  };
  if (typeof req.account === "string") request.account = req.account;
  let bytes = body;
  if (!bytes && stream) bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  if (bytes) {
    try {
      request.body = decoder.decode(bytes);
    } catch {
      request.body_base64 = bytes.toBase64();
    }
  }
  const built = whose.descriptor ? undefined : ((await cachedDeployedApp(env, whose.app)) ?? undefined);
  const caller = normalizedCaller(whose);
  const onBehalf: Whose = {
    ...whose,
    subject: ownerOfAppFrom(whose, built),
    caller: { ...caller, app: whose.app },
  };
  const answer = (await callCoreService(env, "vault", "fetch", request, onBehalf)) as {
    status?: number;
    headers?: Record<string, string>;
    body?: string;
    body_base64?: string;
  };
  const outBytes =
    typeof answer.body_base64 === "string"
      ? Uint8Array.fromBase64(answer.body_base64)
      : encoder.encode(answer.body ?? "");
  return { status: answer.status ?? 200, headers: answer.headers ?? {}, body: outBytes };
}

function keyOfBlob(key: string): string {
  if (key.includes("..") || key.startsWith("/")) throw refused(`${key} isn't a blob's name`);
  return key;
}

/** Verifies that `whose` (and its app) may access the named blob artifact with `relation`. */
async function checkBlobArtifactAccess(
  env: Env,
  whose: Whose,
  built: Built | undefined,
  name: string,
  relation: string,
): Promise<void> {
  if (!["viewer", "editor", "owner"].includes(relation)) {
    throw refused(`An artifact's blobs are opened as its viewer, editor or owner, not ${relation}`);
  }
  const parts = name.split("/");
  const madeIdx = parts.indexOf("made");
  const ownIdx = parts.indexOf("own");
  const made = madeIdx > 0 && parts.length > madeIdx + 2;
  const own = ownIdx > 0 && parts.length === ownIdx + 2;
  if (name.includes("..") || !(made || own)) throw refused(`${name} isn't an artifact's name`);
  const subject = whose.subject ?? "network";
  const asking = whose.actor ?? subject;
  const kind = parts[0] === "network" ? parts.slice(1, 3) : parts.slice(2, 4);
  const owner = whose.descriptor?.owner ?? built?.owner ?? "network";
  const appArtifact = `${owner}/apps/${nameOf(owner, whose.app)}`;
  const ownOwner = ownerOfAppFrom(whose, built);
  let about: string[];
  if (name === `${ownOwner}/own/${whose.app}`) {
    about = [asking];
  } else if (kind[0] === "own") {
    throw noAccess(`${name} is an app's own artifact, which only that app reaches`);
  } else if (kind[0] === "made" && kind[1] === whose.app && name.startsWith(`${subject}/`)) {
    // Its own app's, for whoever it runs for: only Permissions is asked, which refuses one that's deleted.
    about = [subject];
  } else if (kind[0] === "made" && kind[1] === whose.app) {
    about = [asking];
  } else {
    about = [asking, appArtifact];
  }
  for (const target of about) {
    const why = await reaches(env, target, relation, name);
    if (why) throw noAccess(why);
  }
}

async function resolveBlobBase(
  env: Env,
  whose: Whose,
  isArtifacts: boolean,
  artifact: string | undefined,
  write: boolean,
): Promise<string> {
  const isSystem = whose.descriptor?.system ?? false;
  if (isArtifacts) {
    if (!isSystem) throw refused(`${whose.app} cannot access env.ARTIFACTS: requires system app approval in Settings.`);
    return "";
  }
  const built = whose.descriptor ? undefined : ((await cachedDeployedApp(env, whose.app)) ?? undefined);
  const ownArtifact = `${ownerOfAppFrom(whose, built)}/own/${whose.app}`;
  const target = artifact || ownArtifact;
  if (target !== ownArtifact) {
    if (!isSystem) throw refused(`${whose.app} can only access its own blobs (${ownArtifact}).`);
    await checkBlobArtifactAccess(env, whose, built, target, write ? "editor" : "viewer");
  }
  return `${target}/`;
}

export async function blobsCreate(env: Env, whose: Whose, id: string): Promise<{ name: string }> {
  if (!whose.descriptor?.system) {
    throw refused(`${whose.app} cannot call blobs.create: requires system app approval in Settings.`);
  }
  if (!id || id.includes("..") || id.includes("/")) throw refused(`${id} isn't a valid artifact id`);
  return { name: `${whose.subject ?? "network"}/made/${whose.app}/${id}` };
}

export async function blobsOpen(env: Env, whose: Whose, name: string, relation = "viewer"): Promise<{ name: string }> {
  if (!whose.descriptor?.system) {
    throw refused(`${whose.app} cannot call blobs.open: requires system app approval in Settings.`);
  }
  const built = whose.descriptor ? undefined : ((await cachedDeployedApp(env, whose.app)) ?? undefined);
  await checkBlobArtifactAccess(env, whose, built, name, relation);
  return { name };
}

export async function blobsList(
  env: Env,
  whose: Whose,
  options: { prefix?: string; startAfter?: string; cursor?: string; limit?: number; delimiter?: string; artifact?: string } = {},
  isArtifacts = false,
): Promise<Json> {
  const base = await resolveBlobBase(env, whose, isArtifacts, options.artifact, false);
  const fullKey = (k: string) => `${base}${keyOfBlob(k)}`;
  const listed = await bucket.page(env, {
    prefix: fullKey(String(options.prefix ?? "")),
    startAfter: options.startAfter ? fullKey(String(options.startAfter)) : undefined,
    cursor: options.cursor ? String(options.cursor) : undefined,
    limit: typeof options.limit === "number" ? options.limit : 1000,
    delimiter: options.delimiter ? String(options.delimiter) : undefined,
  });
  const skip = base.length;
  return {
    objects: listed.objects.map((o) => ({ ...o, key: o.key.slice(skip) })),
    truncated: listed.truncated,
    delimitedPrefixes: listed.delimitedPrefixes.map((p) => p.slice(skip)),
    ...(listed.cursor ? { cursor: listed.cursor } : {}),
  };
}

export async function blobsHead(
  env: Env,
  whose: Whose,
  rawKey: string,
  artifact?: string,
  isArtifacts = false,
): Promise<Json> {
  const base = await resolveBlobBase(env, whose, isArtifacts, artifact, false);
  const key = keyOfBlob(rawKey);
  const got = await bucket.head(env, `${base}${key}`);
  return got ? { ...got, key } : null;
}

export type BlobReadResult = {
  key: string;
  size: number;
  etag: string;
  body?: Uint8Array;
  stream?: ReadableStream<Uint8Array>;
} | null;

export async function blobsGet(
  env: Env,
  whose: Whose,
  rawKey: string,
  artifact?: string,
  isArtifacts = false,
): Promise<BlobReadResult> {
  const base = await resolveBlobBase(env, whose, isArtifacts, artifact, false);
  const key = keyOfBlob(rawKey);
  const got = await bucket.open(env, `${base}${key}`);
  if (!got) return null;
  if (got.size > STREAM_ABOVE && got.response.body) {
    return { key, size: got.size, etag: got.etag, stream: got.response.body };
  }
  const bytes = new Uint8Array(await got.response.arrayBuffer());
  return { key, size: bytes.byteLength, etag: got.etag, body: bytes };
}

export async function blobsPut(
  env: Env,
  whose: Whose,
  rawKey: string,
  body?: Uint8Array,
  stream?: ReadableStream<Uint8Array>,
  options: { artifact?: string; size?: number; onlyIf?: Record<string, unknown>; httpMetadata?: Record<string, unknown> } = {},
  isArtifacts = false,
): Promise<Json> {
  const base = await resolveBlobBase(env, whose, isArtifacts, options.artifact, true);
  const key = keyOfBlob(rawKey);
  const full = `${base}${key}`;
  const size = typeof options.size === "number" ? options.size : undefined;
  const payload = stream && size === undefined ? new Uint8Array(await new Response(stream).arrayBuffer()) : (stream ?? body ?? new Uint8Array());
  const wrote = await bucket.putIf(env, full, payload, {
    onlyIf: options.onlyIf as NonNullable<Parameters<typeof bucket.putIf>[3]>["onlyIf"],
    httpMetadata: options.httpMetadata as NonNullable<Parameters<typeof bucket.putIf>[3]>["httpMetadata"],
    size: payload instanceof Uint8Array ? payload.byteLength : size,
  });
  if (wrote && isArtifacts && full.startsWith("network/deployed/")) {
    await deployChanged(env);
  }
  return wrote ? { ...wrote, key } : null;
}

export async function blobsDelete(
  env: Env,
  whose: Whose,
  rawKeys: string[],
  artifact?: string,
  isArtifacts = false,
): Promise<null> {
  const base = await resolveBlobBase(env, whose, isArtifacts, artifact, true);
  const keys = rawKeys.map((k) => `${base}${keyOfBlob(String(k))}`);
  for (const k of keys) await bucket.remove(env, k);
  if (isArtifacts && keys.some((k) => k.startsWith("network/deployed/"))) {
    await deployChanged(env);
  }
  return null;
}

export async function blobsLink(
  env: Env,
  whose: Whose,
  rawKey: string,
  options: { artifact?: string; filename?: string; expiresIn?: number } = {},
): Promise<{ url: string }> {
  const base = await resolveBlobBase(env, whose, false, options.artifact, false);
  const key = keyOfBlob(rawKey);
  const full = `${base}${key}`;
  const url = new URL(blobUrl(env, full));
  const filename = (typeof options.filename === "string" && options.filename) || key.split("/").pop() || "";
  url.searchParams.set("response-content-disposition", `attachment; filename="${filename.replaceAll('"', "")}"`);
  url.searchParams.set("X-Amz-Expires", String(typeof options.expiresIn === "number" ? options.expiresIn : 3600));
  const signed = await presigner(env).sign(url, { aws: { signQuery: true } });
  return { url: signed.url };
}

export async function artifactsMove(env: Env, whose: Whose, rawFrom: string, rawTo: string): Promise<null> {
  await resolveBlobBase(env, whose, true, undefined, true);
  const toPath = (p: string) => `${keyOfBlob(p).replace(/\/+$/, "")}/`;
  const [from, to] = [toPath(rawFrom), toPath(rawTo)];
  await bucket.moved(env, from, to);
  if (from.startsWith("network/deployed/") || to.startsWith("network/deployed/")) {
    await deployChanged(env);
  }
  return null;
}

/** Handles `one/platform` blob requests sent by devices (`core/runtime/src/device/blobs.rs`). */
export async function blobsPlatformOp(
  env: Env,
  whose: Whose,
  what: string,
  args: Record<string, any>,
  body?: Uint8Array,
): Promise<PlatformResult> {
  const isArtifacts = what.startsWith("artifacts.");
  if (!isArtifacts && !what.startsWith("blobs.")) {
    throw refused(`Device platform endpoint only handles blobs/artifacts, not ${what}.`);
  }
  const op = what.slice(what.indexOf(".") + 1);
  const artifact = typeof args.artifact === "string" ? args.artifact : undefined;
  switch (op) {
    case "head":
      return { value: await blobsHead(env, whose, String(args.key ?? ""), artifact, isArtifacts) };
    case "get": {
      const got = await blobsGet(env, whose, String(args.key ?? ""), artifact, isArtifacts);
      if (!got) return { value: null };
      const { body: outBody, stream: outStream, ...meta } = got;
      return { value: meta, body: outBody, stream: outStream };
    }
    case "put":
      return { value: await blobsPut(env, whose, String(args.key ?? ""), body, undefined, args, isArtifacts) };
    case "delete":
      return { value: await blobsDelete(env, whose, Array.isArray(args.keys) ? args.keys : [], artifact, isArtifacts) };
    case "list":
      return { value: await blobsList(env, whose, args, isArtifacts) };
    case "link":
      return { value: await blobsLink(env, whose, String(args.key ?? ""), args) };
    case "create":
      return { value: await blobsCreate(env, whose, String(args.id ?? "")) };
    case "open":
      return { value: await blobsOpen(env, whose, String(args.name ?? ""), String(args.relation ?? "viewer")) };
    case "move":
      if (!isArtifacts) throw new Error("blobs has no move");
      return { value: await artifactsMove(env, whose, String(args.from ?? ""), String(args.to ?? "")) };
    default:
      throw new Error(`${isArtifacts ? "artifacts" : "blobs"} has no ${op}`);
  }
}

/** `env.ASSETS.fetch`: reads a file from the app's kept `source.zip`. */
export async function assetFetch(
  env: Env,
  whose: Whose,
  rawPath: string,
): Promise<{ status: number; headers: Record<string, string>; body?: Uint8Array }> {
  const path = rawPath.replace(/^\/+/, "");
  if (!path || path.split("/").some((p) => p === ".." || p === "")) {
    return { status: 404, headers: {} };
  }
  let owner = whose.descriptor?.owner;
  let code = whose.descriptor?.code;
  if (!owner || !code) {
    const app = await cachedDeployedApp(env, whose.app);
    if (!app) return { status: 404, headers: {} };
    owner = app.owner;
    code = app.code;
  }
  const zip = await bucket.read(env, `${kept(owner, nameOf(owner, whose.app), code)}source.zip`);
  const found = zip ? unzipSync(zip, { filter: (f) => f.name === path })[path] : undefined;
  if (!found) return { status: 404, headers: {} };
  const contentType = mime.getType(path) ?? "application/octet-stream";
  return { status: 200, headers: { "content-type": contentType }, body: found };
}

/** `env.EVENTS.emit` for any app on Workers. */
export async function eventsEmit(env: Env, whose: Whose, a: Record<string, any>): Promise<null> {
  const target = await forSubject(env, whose, typeof a.subject === "string" ? a.subject : undefined);
  const appName = whose.app;
  const event = String(a.event ?? "");
  const subject = target.subject ?? "network";
  const fullName = `${appName}.${event}`;
  const { apps } = await cachedDeployedApps(env);
  let declared: unknown;
  if (appName === "device") {
    declared = DEVICE_EVENTS.find((e) => e.name === event);
  } else {
    const app = apps.find((x) => x.id === appName);
    declared = (app?.described?.app.events as Json[] | undefined)?.find((e) => e.name === event);
  }
  if (!declared) throw new Error(`There's no event ${fullName} for ${subject}. events/list says the events there are.`);
  const hooks: [string, string][] = [];
  for (const app of apps) {
    for (const t of app.described?.triggers ?? []) {
      if (t.kind === "event" && t.event === fullName && typeof t.export === "string") {
        hooks.push([app.id, t.export]);
      }
    }
  }
  const emitted = (await durable(env.ACTORS, `${appName}/events/${subject}`, (actor) =>
    actor.run({
      app: appName,
      code: "",
      name: `events/${subject}`,
      prefix: whose.prefix ?? "",
      export: "emit",
      args: {
        app: appName,
        event,
        data: a.payload ?? {},
        key: typeof a.idempotencyKey === "string" ? a.idempotencyKey : null,
        declared,
        hooks,
      },
      subject,
      caller: normalizedCaller(target),
    }),
  )) as { value?: unknown; error?: string };
  if ("error" in emitted && typeof emitted.error === "string") throw new Error(emitted.error);
  return null;
}

/** `env.APPS.call` with optional subject switch (`forSubject`). */
export async function appsCallForSubject(
  env: Env,
  whose: Whose,
  app: string,
  tool: string,
  args: Json,
  options: { subject?: string; reading?: boolean } = {},
): Promise<unknown> {
  const target = await forSubject(env, whose, typeof options.subject === "string" ? options.subject : undefined);
  return appsCall(env, app, tool, args, target, whose.app, options.reading === true, whose.descriptor?.system ?? false);
}

/** `env.APPS.deploy`: deploys a new app from `from`. */
export async function appsDeploy(env: Env, whose: Whose, name: string, from: unknown): Promise<null> {
  await deployTool(env, name, { from, new: true }, whose);
  clearDeployCache();
  return null;
}

/** The apps `subject` sees, by id: whose skills it has. */
async function seenBy(env: Env, subject: string | null): Promise<string[]> {
  const { apps } = await cachedDeployedApps(env);
  const viewer = new Viewer(env, subject);
  const seen: string[] = [];
  for (const app of apps) if ((await viewer.sees(app)) !== null) seen.push(app.id);
  return seen;
}

/** Every skill the apps `seen` have, and One Core's own, as MCP's Skills extension lists one. */
export const skillsListed = (env: Env, seen: string[]) => deployDo(env, (d) => d.skillListing(seen));

/** One file of a skill among the apps `seen`, by its `skill://<path>/<file>` address. */
export const skillFile = (env: Env, seen: string[], uri: string) => deployDo(env, (d) => d.skillFile(seen, uri));

/** `env.APPS.skills`: lists `skill://` URIs visible to `whose.subject`. */
export async function appsSkills(env: Env, whose: Whose): Promise<{ uri: string; resources: { uri: string }[] }[]> {
  return (await skillsListed(env, await seenBy(env, whose.subject))).map(({ uri, resources }) => ({ uri, resources: resources.map(({ uri }) => ({ uri })) }));
}

/** `env.APPS.readSkill`: reads one skill file visible to `whose.subject`. */
export async function appsReadSkill(env: Env, whose: Whose, uri: string): Promise<string | null> {
  return uri.startsWith("skill://") ? skillFile(env, await seenBy(env, whose.subject), uri) : null;
}


/** `env.HOOKS.{collect,validate,mutate}`: prefixes hooks declared by the calling app and runs subscribers. */
export async function hooksCall(
  env: Env,
  whose: Whose,
  kind: "collect" | "validate" | "mutate",
  named: string,
  about: Json,
  subject?: string,
): Promise<Json> {
  const { apps } = await cachedDeployedApps(env);
  const callerBuilt = apps.find((x) => x.id === whose.app);
  const offers = ((callerBuilt?.described?.app.hooks as Json[] | undefined) ?? []).some((h) => h?.name === named);
  const hook = offers ? `${whose.app}.${named}` : named;
  const target = await forSubject(env, whose, typeof subject === "string" ? subject : undefined);
  return hooksRun(env, kind, hook, about ?? {}, target);
}

/** `env.NOTIFY.send`: forwards to `notifications_send` enforcing caller permissions. */
export async function notifySend(
  env: Env,
  whose: Whose,
  n: { title?: unknown; body?: unknown; subject?: unknown; url?: unknown },
): Promise<null> {
  const asked: Record<string, unknown> = {};
  if (n.title !== null && n.title !== undefined) asked.title = n.title;
  if (n.body !== null && n.body !== undefined) asked.text = n.body;
  if (n.subject !== null && n.subject !== undefined) asked.to = n.subject;
  if (typeof n.url === "string") asked.link = n.url;
  await appsCall(env, "notifications", "send", asked, whose, whose.app, false, whose.descriptor?.system ?? false);
  return null;
}

/** `env.WEBHOOKS.create`: returns a stable webhook URL for `(owner, app, name)`. */
export async function webhooksCreate(env: Env, whose: Whose, name: string): Promise<{ url: string }> {
  const address = env.ADDRESS ?? (await durable(env.PRESENCE, "network", (p) => p.networkAddress()).catch(() => null));
  if (!address) throw refused("This network has no address for a webhook to be at");
  const built = whose.descriptor ? undefined : ((await cachedDeployedApp(env, whose.app)) ?? undefined);
  const owner = ownerOfAppFrom(whose, built);
  const prefix = whose.prefix ?? "";
  const namedKey = `${prefix}webhooks/named/${owner}/${whose.app}/${name}`;
  const existing = await readBlob(env, namedKey).catch(() => null);
  let token = existing?.text;
  if (!token) {
    token = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    await bucket.put(env, `${prefix}webhooks/tokens/${token}`, encoder.encode(JSON.stringify({ owner, app: whose.app, name })));
    await bucket.put(env, namedKey, encoder.encode(token));
  }
  return { url: `${address}/webhooks/${owner}/${whose.app}/${token}` };
}

/** `env.WEBHOOKS.delete`: deletes a named webhook token. */
export async function webhooksDelete(env: Env, whose: Whose, name: string): Promise<null> {
  const built = whose.descriptor ? undefined : ((await cachedDeployedApp(env, whose.app)) ?? undefined);
  const owner = ownerOfAppFrom(whose, built);
  const prefix = whose.prefix ?? "";
  const namedKey = `${prefix}webhooks/named/${owner}/${whose.app}/${name}`;
  const existing = await readBlob(env, namedKey).catch(() => null);
  if (existing) {
    await bucket.remove(env, `${prefix}webhooks/tokens/${existing.text}`);
    await bucket.remove(env, namedKey);
  }
  return null;
}

/** Core-only helper (`permissions`): updates network owners via Sign-In's internal edge endpoint. */
export async function setNetworkOwner(
  env: Env,
  whose: Whose,
  change: string,
  owner: string,
  signed?: unknown,
): Promise<null> {
  if (change !== "add" && change !== "remove") throw refused(`${change} isn't add or remove`);
  const asker = whose.actor ?? whose.subject;
  const proof = signed && typeof signed === "object" ? signed : whose.caller?.client?.signed;
  const payload: Record<string, unknown> = { ask: `${change}_owner`, who: asker, owner };
  if (proof && typeof proof === "object") {
    payload.signed = proof;
    payload.asker = asker;
  }
  const { status, body: answered } = await callEdgePart(env, "/sign-in/ask", JSON.stringify(payload));
  const err = (answered as { error?: string } | null)?.error;
  if (typeof err === "string") throw refused(err);
  if (status !== 200) throw new Error(`sign-in edge answered ${status}`);
  return null;
}

/** `env.NETWORK.program`: returns the CLI program name from `software-update`. */
export async function networkProgram(env: Env, whose: Whose): Promise<string> {
  try {
    const answer = (await appsCall(
      env,
      "software-update",
      "installers",
      {},
      { app: whose.app, subject: "network", actor: null, caller: { kind: "housekeeping", permissions: [] } },
      whose.app,
    )) as { installers?: { platform?: string; name?: string }[] };
    for (const installer of answer?.installers ?? []) {
      if (installer.platform === "windows-program" && installer.name) {
        const dot = installer.name.lastIndexOf(".");
        return dot > 0 ? installer.name.slice(0, dot) : installer.name;
      }
      if (installer.platform === "linux" && installer.name) {
        return installer.name.replace(/-linux\.run$/, "");
      }
    }
  } catch {}
  return "one";
}

/** Core-only helper (`permissions`): checks whether `appName` hooks `permissions.transferred`. */
export async function permissionsTransferHooked(env: Env, appName: string, owner: string): Promise<boolean> {
  return ensureAccessScope(async () => {
    const built = await cachedDeployedApp(env, appName);
    if (!built?.described) return false;
    if ((await new Viewer(env, owner).sees(built)) === null) return false;
    return (built.described.triggers ?? []).some((t) => t.kind === "hook" && t.hook === "permissions.transferred");
  });
}

/** The telemetry edge Worker (`network-telemetry`), bound via `PARTS.telemetry`. */
function telemetryService(env: Env): Fetcher | null {
  const part = env.PARTS?.["telemetry"];
  if (!part) return null;
  const service_ = env[part as keyof Env] as unknown as Fetcher | undefined;
  return typeof service_?.fetch === "function" ? service_ : null;
}

/** `env.TELEMETRY.record`: converts records into Basin Pipelines rows and sends them to `network-telemetry`. */
export async function telemetryRecord(
  env: Env,
  whose: Whose,
  records: Record<string, unknown>[],
  over: Record<string, unknown> = {},
): Promise<null> {
  const service_ = telemetryService(env);
  if (!service_ || !records.length) return null;
  const owner = whose.actor ?? whose.subject ?? "network";
  const nowUs = Date.now() * 1000;
  const traces: Record<string, unknown>[] = [];
  const logs: Record<string, unknown>[] = [];
  const metrics: Record<string, unknown>[] = [];
  for (const r of records) {
    if (typeof r?.name !== "string") continue;
    const attrs: Record<string, unknown> = {
      ...over,
      ...(typeof r.attributes === "object" && r.attributes !== null ? (r.attributes as Record<string, unknown>) : {}),
      "one.for": owner,
    };
    const timeUs = typeof r.time === "number" ? Math.round(r.time * 1000) : nowUs;
    const error = typeof r.error === "string" ? r.error.slice(0, 1000) : null;
    const serviceName = typeof attrs["service.name"] === "string" ? (attrs["service.name"] as string) : "one-edge";
    const device = typeof attrs["one.device"] === "string" ? (attrs["one.device"] as string) : null;
    if (typeof r.value === "number") {
      metrics.push({
        timestamp: timeUs,
        metric_name: r.name.replaceAll(/[^a-zA-Z0-9_]/g, "_").slice(0, 1000),
        value: r.value,
        le: null,
        service_name: serviceName,
        host_name: "edge",
        one_app: typeof attrs["one.app"] === "string" ? attrs["one.app"] : null,
        one_tool: typeof attrs["one.tool"] === "string" ? attrs["one.tool"] : null,
        one_outcome: typeof attrs["one.outcome"] === "string" ? attrs["one.outcome"] : null,
        one_for: owner,
        one_device: device,
        attributes: attrs,
      });
    } else if (typeof r.took === "number") {
      traces.push({
        timestamp: Math.max(0, timeUs - Math.round(r.took * 1000)),
        timestamp_end: timeUs,
        duration_nano: Math.round(r.took * 1e6),
        trace_id: typeof r.traceId === "string" ? r.traceId : "",
        span_id: "",
        parent_span_id: typeof r.spanId === "string" ? r.spanId : "",
        span_kind: r.kind === "client" ? "SPAN_KIND_CLIENT" : r.kind === "server" ? "SPAN_KIND_SERVER" : "SPAN_KIND_INTERNAL",
        span_name: r.name.slice(0, 1000),
        span_status_code: error ? "STATUS_CODE_ERROR" : "STATUS_CODE_UNSET",
        span_status_message: error ?? "",
        service_name: serviceName,
        host_name: "edge",
        service_version: null,
        os_type: null,
        one_app: typeof attrs["one.app"] === "string" ? attrs["one.app"] : null,
        one_tool: typeof attrs["one.tool"] === "string" ? attrs["one.tool"] : null,
        one_outcome: typeof attrs["one.outcome"] === "string" ? attrs["one.outcome"] : null,
        one_for: owner,
        one_device: device,
        one_server: null,
        http_status_code: typeof attrs["http.response.status_code"] === "number" ? Math.trunc(attrs["http.response.status_code"] as number) : null,
        span_attributes: attrs,
        resource_attributes: { "service.name": serviceName, "host.name": "edge", "one.for": owner, ...(device && { "one.device": device }) },
        span_events: [],
      });
    } else {
      logs.push({
        timestamp: timeUs,
        observed_timestamp: nowUs,
        trace_id: typeof r.traceId === "string" ? r.traceId : "",
        span_id: typeof r.spanId === "string" ? r.spanId : "",
        severity_number: error ? 17 : 9,
        severity_text: error ? "ERROR" : "INFO",
        body: error ?? r.name.slice(0, 1000),
        event_name: r.name.slice(0, 1000),
        service_name: serviceName,
        host_name: "edge",
        one_app: typeof attrs["one.app"] === "string" ? attrs["one.app"] : null,
        one_for: owner,
        one_device: device,
        log_attributes: { ...attrs, "event.name": r.name.slice(0, 1000) },
        resource_attributes: { "service.name": serviceName, "host.name": "edge", "one.for": owner, ...(device && { "one.device": device }) },
      });
    }
  }
  if (!traces.length && !logs.length && !metrics.length) return null;
  await service_.fetch("https://internal/telemetry/client", {
    method: "POST",
    headers: { "content-type": "application/json", "one-internal-telemetry": "1" },
    body: JSON.stringify({ traces, logs, metrics }),
  });
  return null;
}

/** `env.TELEMETRY.query`: runs read-only Basin SQL against the telemetry edge Worker. */
export async function telemetryQuery(env: Env, sql: string): Promise<Record<string, unknown>> {
  const service_ = telemetryService(env);
  if (!service_) throw refused("Telemetry SQL isn't bound on this network's edge");
  let account: string | undefined;
  let bucketName: string | undefined;
  try {
    const u = new URL(env.BUCKET);
    account = u.hostname.split(".")[0];
    bucketName = u.pathname.slice(1);
  } catch {}
  const response = await service_.fetch("https://internal/telemetry/query", {
    method: "POST",
    headers: { "content-type": "application/json", "one-internal-telemetry": "1" },
    body: JSON.stringify({ sql, account, bucket: bucketName }),
  });
  const said = (await response.json().catch(() => ({ error: `Telemetry SQL answered ${response.status}` }))) as Record<string, unknown>;
  if (!response.ok) {
    const name = response.status === 400 ? "RefusedError" : "Error";
    throw new Error(JSON.stringify({ name, message: typeof said.error === "string" ? said.error : `Telemetry SQL answered ${response.status}` }));
  }
  return said;
}

/** `env.PUSH.xWing` (`core/runtime/src/bindings/push.rs` / `mcp/front.ts`). */
export async function pushXWing(key: string, signed: string): Promise<string | null> {
  if (!/^[0-9a-f]{64}$/i.test(key) || !signed) return null;
  try {
    const bytes = Uint8Array.from(atob(signed), (c) => c.charCodeAt(0));
    if (bytes.length < 1216 + 64) return null;
    const [pub, sig] = [bytes.subarray(0, 1216), bytes.subarray(1216, 1216 + 64)];
    const msg = new Uint8Array([...encoder.encode("one/encryption/2/x-wing\n"), ...pub]);
    const hex = [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
    return (await signedBy(key, hex, msg)) ? signed : null;
  } catch {
    return null;
  }
}

/** `env.PUSH.send` (`core/runtime/src/bindings/push.rs`). */
export async function pushSend(env: Env, devices: Json[], notification: unknown): Promise<Json> {
  const shown = notification !== null && notification !== undefined ? JSON.stringify(notification) : null;
  const sent = [];
  for (const d of devices) {
    const entry: Record<string, unknown> = { via: d.via, token: d.token };
    if (shown !== null && typeof d.key === "string" && typeof d.xWing === "string" && env.WHO?.sealedTo) {
      entry.sealed = await env.WHO.sealedTo(d.key, d.xWing, `one/notifications/1/notification\n${d.key}`, shown);
    }
    sent.push(entry);
  }
  const { status, body } = await callEdgePart(env, "/notifications/send", JSON.stringify({ devices: sent }));
  if (status !== 200) {
    const msg = (body as { detail?: string; error?: string } | null)?.detail ?? (body as { error?: string } | null)?.error ?? `notifications edge answered ${status}`;
    throw refused(msg);
  }
  const answer = (body ?? {}) as { gone?: unknown; failed?: unknown };
  return { gone: answer.gone ?? [], failed: answer.failed ?? [] };
}

/** `env.USERS.rename` (`core/runtime/src/serve/renames.rs`). */
export async function usersRename(env: Env, from: string, to: string): Promise<{ unheard: { app: string; why: string }[] }> {
  const validUser = (who: string) => {
    if (!who.startsWith("users/")) return false;
    const name = who.slice("users/".length);
    return name.length > 0 && name.length <= 39 && /^[a-z0-9][a-z0-9.-]*[a-z0-9]$|^[a-z0-9]$/.test(name);
  };
  if (!validUser(from)) throw refused(`${JSON.stringify(from)} isn't a user, users/<name>: a username is lowercase letters, digits, dots and hyphens, starting and ending with a letter or a digit`);
  if (!validUser(to)) throw refused(`${JSON.stringify(to)} isn't a user, users/<name>: a username is lowercase letters, digits, dots and hyphens, starting and ending with a letter or a digit`);
  if ((await bucket.list(env, `${to}/`)).length > 0) throw refused(`${to} has things in the bucket already, so ${from} isn't renamed to it`);
  await bucket.moved(env, `${from}/`, `${to}/`);
  const ownerBlob = await readBlob(env, "network/owner").catch(() => null);
  if (ownerBlob && ownerBlob.text === from) await bucket.put(env, "network/owner", encoder.encode(to));
  const foldersOf = async (prefix: string) => {
    const keys = await bucket.list(env, prefix);
    const out = new Set<string>();
    for (const k of keys) {
      const rest = k.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash > 0) out.add(`${prefix}${rest.slice(0, slash)}/`);
    }
    return [...out];
  };
  const owners = ["network/", ...(await foldersOf("users/")), ...(await foldersOf("groups/"))];
  const replaceText = (s: string) =>
    s === from ? to : s.startsWith(`${from}/`) ? `${to}${s.slice(from.length)}` : s.replaceAll(`::${from}/`, `::${to}/`);
  const replaceValue = (v: Json): Json =>
    typeof v === "string" ? replaceText(v) : Array.isArray(v) ? v.map(replaceValue) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, val]) => [replaceText(k), replaceValue(val)])) : v;
  const blobsToUpdate = [...owners.map((o) => `${o}installs`), ...(await foldersOf(`${to}/apps/`)).map((a) => `${a}latest`)];
  for (const key of blobsToUpdate) {
    const got = await readBlob(env, key).catch(() => null);
    if (!got || !got.text.includes(from)) continue;
    const updated = JSON.stringify(replaceValue(JSON.parse(got.text)));
    await writeBlob(env, key, updated, got.tag);
  }
  const appFolders: string[] = [];
  for (const o of owners) appFolders.push(...(await foldersOf(`${o}apps/`)));
  const toMove: [string, string][] = appFolders.map((a) => [`${a}installed/${from}`, `${a}installed/${to}`]);
  const moved: { name: string }[] = [];
  for (const key of await bucket.list(env, `network/deployed/${from}/`)) {
    const name = key.slice(`network/deployed/${from}/`.length);
    if (typeof (await listing(env, from, name))?.generation === "number") moved.push({ name });
    toMove.push([key, `network/deployed/${to}/${name}`]);
  }
  for (const [at, then] of toMove) {
    const got = await readBlob(env, at).catch(() => null);
    if (!got) continue;
    await bucket.put(env, then, encoder.encode(replaceText(got.text)));
    await bucket.remove(env, at);
  }
  const unheard: { app: string; why: string }[] = [];
  const record = (app: string, error: unknown) => {
    if (!unheard.some((u) => u.app === app)) unheard.push({ app, why: error instanceof Error ? error.message : String(error) });
  };
  // Their apps' ids name their owner, so each became another app: its Actors move too, with the user's own subject renamed.
  for (const { name } of moved) {
    const read = await listing(env, to, name);
    if (typeof read?.code !== "string") continue;
    for (const subject of [from, `events/${from}`]) {
      try {
        await moveApp(env, { owner: from, name }, { owner: to, name, code: read.code }, subject);
      } catch (error) {
        record(name, error);
      }
    }
    // Every other subject that has an Actor of it (someone else using their app) keeps its subject under the new id.
    try {
      await moveApp(env, { owner: from, name }, { owner: to, name, code: read.code });
    } catch (error) {
      record(name, error);
    }
  }
  await deployChanged(env);
  const hk: Whose = { app: "sign-in", subject: "network", actor: null, caller: { kind: "housekeeping", permissions: [] } };
  await callCoreService(env, "permissions", "renamed", { old: from, to }, hk).catch((e) => record("permissions", e));
  await callCoreService(env, "soft-delete", "renamed", { old: from, to }, hk).catch((e) => record("soft-delete", e));
  const scopes = [to, "network", ...owners.filter((o) => o.startsWith("groups/")).map((g) => g.replace(/\/$/, ""))];
  for (const scope of scopes) {
    await callCoreService(env, "encryption", "renamed", { scope, who: from, to }, { ...hk, subject: scope }).catch((e) => record("encryption", e));
    const { unheard: failed } = await heard(env, "collect", "renamed", { who: from, to }, { ...hk, subject: scope });
    for (const [app, why] of failed) record(app, why);
  }
  return { unheard };
}
