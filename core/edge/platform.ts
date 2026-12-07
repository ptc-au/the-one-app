// What app code and core services on Workers ask of the platform (all-Workers step 5), answered directly on the edge:
// Permissions (`env.PERMISSIONS`), Soft Delete (`env.SOFT_DELETE`), Encryption (`env.ENCRYPTION`), Vault (`env.VAULT`),
// Deploy (`env.DEPLOY`), AppActors (`env.ACTORS`), devices (`callDevice`, `env.PRESENCE`, `env.WHO`), the bucket, and
// app edge parts (`env.PARTS`). Replaces `one/platform` and `one/invoke`.
import { unzipSync } from "fflate";
import mime from "mime";
import CORE_TOOLS from "./mcp/tools.json";
import { currentAccessStamp, ensureAccessScope, invalidateAccessScope, onAccessChange, syncAccessStamp } from "./access.ts";
import { durable } from "./durable.ts";
import { blob as blobUrl, presigner, readBlob, writeBlob } from "./network.ts";
import * as bucket from "./bucket.ts";
import { signedBy } from "./ask.ts";
import { service } from "./service.ts";
import { kept } from "./deploy/code.ts";
import type { Built } from "./deploy/deploy.ts";
import { deployTool } from "./deploy/authorize.ts";
import { CORE as CORE_SKILLS } from "./skills/core.ts";
import { systemGrantFor } from "./system.ts";
import * as mcp from "./mcp/shape.ts";
import type { ActorCall, Answer, Caller, Whose } from "./actor/actor.ts";
import {
  callDeviceFunction,
  callDeviceOp,
  callDeviceTool,
  deviceOwner,
  devicesList,
  isDeviceOp,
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
  skillApps(seen: string[]): Promise<string[]>;
  readSkill(app: string, path: string): Promise<string | null>;
};

const deployDo = <R>(env: Env, fn: (d: DeployStub) => Promise<R>) =>
  durable(env.DEPLOY, "network", (d) => fn(d as unknown as DeployStub));

const PERM_TTL = 5 * 60_000;
const PERM_CAP = 500;
const allowedCache = new Map<string, number>();
const groupsCache = new Map<string, { value: string[]; until: number }>();

onAccessChange(() => {
  allowedCache.clear();
  groupsCache.clear();
});

export async function reaches(env: Env, who: string, relation: string, artifact: string): Promise<string | null> {
  const stamp = await syncAccessStamp(env);
  const now = Date.now();
  const key = `${who}\0${relation}\0${artifact}`;
  if (stamp !== null && (allowedCache.get(key) ?? 0) > now) return null;
  const refused = (await durable(env.PERMISSIONS, "network", (p) => p.reach(who, relation, artifact))).refused;
  if (refused === null && stamp !== null && currentAccessStamp() === stamp) {
    if (allowedCache.size > PERM_CAP) allowedCache.clear();
    allowedCache.set(key, now + PERM_TTL);
  }
  return refused;
}

async function cachedGroupsOf(env: Env, own: string): Promise<string[]> {
  const stamp = await syncAccessStamp(env);
  const now = Date.now();
  if (stamp !== null) {
    const hit = groupsCache.get(own);
    if (hit && hit.until > now) return hit.value;
  }
  const groups = await durable(env.PERMISSIONS, "network", (p) => p.groupsOf(own));
  if (stamp !== null && currentAccessStamp() === stamp) {
    if (groupsCache.size > PERM_CAP) groupsCache.clear();
    groupsCache.set(own, { value: groups, until: now + PERM_TTL });
  }
  return groups;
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

/** Reads an owner's App Library (`network/library/<owner>`). */
async function readLibrary(env: Env, owner: string): Promise<Set<string>> {
  const read = await readBlob(env, `network/library/${owner}`).catch(() => null);
  if (!read) return new Set();
  try {
    const parsed = JSON.parse(read.text) as { apps?: unknown };
    return new Set(Array.isArray(parsed.apps) ? parsed.apps.filter((a): a is string => typeof a === "string") : []);
  } catch {
    return new Set();
  }
}

const thereRepos = new Map<string, boolean>();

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
    const id = `${app.name}@${app.code}`;
    let there = thereRepos.get(id);
    if (there !== true) {
      there = (await readBlob(this.env, `${repo}/repo.json`)) !== null;
      if (there) thereRepos.set(id, true);
    }
    return there && (await reaches(this.env, who, "viewer", repo)) === null;
  }
}

/** `ctx.owns(subject)` (`core/runtime/src/serve/platform.rs`). */
async function owns(env: Env, whose: Whose, subject: string): Promise<boolean> {
  if (!whose.actor) return normalizedCaller(whose).kind === "housekeeping";
  if (whose.actor === subject) return true;
  if (subject === "network" && (await firstOwner(env)) === whose.actor) return true;
  return (await reaches(env, whose.actor, "owner", subject)) === null;
}

/** Switches the call subject, always checking that the caller is a member of the target subject. */
async function forSubject(env: Env, whose: Whose, subject: string | undefined): Promise<Whose> {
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
async function callEdgePart(env: Env, path: string, body: string): Promise<{ status: number; body: unknown }> {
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
  const chromeApp = await deployDo(env, (d) => d.app("chrome"));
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
    if (!grant.system && !app.trusted) {
      throw refused(`${app.name}_${exportName} runs on a device, which requires system app approval in Settings.`);
    }
    const device = who.device ?? (await pickOnlineDevice(env, who, `${app.name}_${checkDef.name ?? checkDef.export}`, args ?? {}));
    return callDeviceFunction(env, app, exportName, args ?? {}, device, { ...who, caller });
  }
  const actorName = ownerOfApp(app, who.subject);
  const call: ActorCall = {
    app: app.name,
    owner: app.owner,
    code: app.code,
    name: actorName,
    prefix: who.prefix ?? "",
    export: exportName,
    args: args ?? {},
    subject: who.subject,
    caller,
    ...(who.device && { device: who.device }),
  };
  const answer = (await durable(env.ACTORS, `${app.name}/${actorName}`, (a) => a.run(call), { repeat: false })) as Answer;
  if ("error" in answer) throw new Error(answer.error);
  return answer.value;
}

/** `env.APPS.call`: calls another deployed app or one of One Core's own services, enforcing the caller's permissions. */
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
  const { apps } = await deployDo(env, (d) => d.apps());
  const built = apps.find((a) => a.name === app);
  if (reading && built && toolOf(built, tool)?.kind === "mutation") {
    throw refused(`A query only reads, so it calls no mutation: ${app}_${tool} is one.`);
  }
  if (built) {
    if ((await new Viewer(env, withApp.subject).sees(built)) === null) throw refused(`There's no tool ${app}_${tool}.`);
    const def = toolOf(built, tool);
    if (!def) throw refused(`There's no tool ${app}_${tool}.`);
    if (def.internal === true && callerApp !== built.name && !callerSystem) {
      throw refused(`There's no tool ${app}_${tool}.`);
    }
    if (withApp.actor && isLink(withApp.actor) && def.byLink !== true) {
      throw refused(`${app}_${tool} isn't a tool that a sharing link's holder calls`);
    }
    if (withApp.actor && withApp.subject && withApp.actor !== withApp.subject) {
      const why = await reaches(env, withApp.actor, def.kind === "query" ? "viewer" : "editor", `${withApp.subject}/made/${built.name}`);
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
  const { apps } = await deployDo(env, (d) => d.apps());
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
              collected[app.name] = answer;
            })
            .catch((error) => {
              unheard.push([app.name, parseWhy(error)]);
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
  const { apps } = await deployDo(env, (d) => d.apps());
  const app = apps.find((a) => a.name === hook.app);
  if (!app?.described) return false;
  const stillHooks = (app.described.triggers ?? []).some((t) => t.kind === "event" && t.event === hook.event && t.export === hook.export);
  if (!stillHooks) return false;
  const actorName = ownerOfApp(app, hook.subject);
  const answer = (await durable(
    env.ACTORS,
    `${app.name}/${actorName}`,
    (a) =>
      a.run({
        app: app.name,
        code: app.code,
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
    return { name: w.name ?? title, tool: `${app.name}_${tool}`, sizes: w.sizes };
  });
}

const answeredHooks = (app: Built) =>
  (app.described?.triggers ?? []).filter((t) => t.kind === "hook" && typeof t.hook === "string").map((t) => t.hook as string);

/** `env.APPS.list()` (`core/runtime/src/serve/platform.rs`). */
async function appsList(env: Env, subject: string | null): Promise<Json[]> {
  const { apps } = await deployDo(env, (d) => d.apps());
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
      name: app.name,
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
async function appsDeployed(env: Env): Promise<Json[]> {
  const { apps } = await deployDo(env, (d) => d.apps());
  return apps
    .filter((app) => app.described)
    .map((app) => {
      const m = app.described!.app;
      return {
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
    deployDo(env, (d) => d.apps()),
    hooksRun(env, "collect", "vault.types", {}, who),
  ]);
  const viewer = new Viewer(env, who.subject);
  const seen = new Map<string, string>();
  for (const app of apps) {
    if (!app.described) continue;
    const whose = await viewer.sees(app);
    if (whose !== null) seen.set(app.name, whose);
  }
  const outApps: Record<string, Json> = {};
  for (const app of apps) {
    if (!app.described) continue;
    const m = app.described.app;
    outApps[app.name] = {
      title: typeof m.title === "string" && m.title ? m.title : app.name,
      icon: app.icon ?? null,
      trusted: app.trusted,
      owner: app.owner,
      vault: m.vault === true || typeof m.requires?.vault === "string",
      hooks: answeredHooks(app),
      for: seen.get(app.name) ?? null,
    };
  }
  const types: Json[] = [];
  const names = Object.keys(parts ?? {}).filter((k) => seen.has(k)).sort();
  for (const name of names) {
    const app = apps.find((a) => a.name === name);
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
async function vaultContents(env: Env, whose: Whose, a: Record<string, any>): Promise<Json> {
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
async function vaultRecipients(env: Env, whose: Whose): Promise<Json> {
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
async function vaultDeviceOp(env: Env, whose: Whose, what: string, a: Record<string, any>): Promise<Json> {
  const preferred = typeof a.device === "string" ? a.device : null;
  const slots = Array.isArray(a.slots) ? a.slots.filter((s): s is string => typeof s === "string") : undefined;
  const picked = await pickVaultDevice(env, whose, preferred, slots);
  if (!picked) return { asleep: true };
  const onDev: Whose = { ...whose, app: "vault", device: picked.id };
  const res = await callDeviceOp(env, what, a, undefined, undefined, onDev);
  return { ...(typeof res.value === "object" && res.value !== null ? (res.value as Record<string, unknown>) : { value: res.value }), device: picked.id };
}

/** `env.DEVICES.call(device, tool, args)`: runs pure-device functions on the device, mixed functions in `AppActor` with `device` bound, else built-in device tools. */
async function devicesCall(env: Env, whose: Whose, device: string, named: string, args: Json, direct = false): Promise<unknown> {
  const built = await deployDo(env, (d) => d.app(whose.app));
  const def = built?.described?.tools.find((t) => t.export === named);
  const canDirect = direct && whose.caller?.client?.direct === true && Boolean(whose.caller?.device);
  if (built && def) {
    if (onDevice(built, def)) {
      if (canDirect) {
        return {
          $handoff: {
            kind: "function",
            device,
            app: built.name,
            export: def.export,
            code: built.ui,
            args: args ?? {},
            subject: whose.subject,
            caller: whose.caller ?? null,
          },
        };
      }
      return callDeviceFunction(env, built, def.export, args ?? {}, device, whose);
    }
    const actorName = ownerOfApp(built, whose.subject);
    const call: ActorCall = {
      app: built.name,
      owner: built.owner,
      code: built.code,
      name: actorName,
      prefix: whose.prefix ?? "",
      export: def.export,
      args: args ?? {},
      subject: whose.subject,
      caller: whose.caller ?? null,
      device,
    };
    const answer = (await durable(env.ACTORS, `${built.name}/${actorName}`, (a) => a.run(call), { repeat: false })) as Answer;
    if ("error" in answer) throw new Error(answer.error);
    return answer.value;
  }
  if (canDirect) {
    return { $handoff: { kind: "tool", device, app: whose.app, tool: named, args: args ?? {} } };
  }
  return callDeviceTool(env, named, args ?? {}, device, whose);
}

/** `env.FETCH(url, { vault, account })` through the Vault DO (`core/runtime/src/serve/platform.rs`). */
async function vaultFetch(env: Env, whose: Whose, a: Record<string, any>, body?: Uint8Array, stream?: ReadableStream<Uint8Array>): Promise<PlatformResult> {
  const rawUrl = String(a.url ?? "");
  try {
    new URL(rawUrl);
  } catch (e) {
    throw refused(`That isn't a web address: ${e instanceof Error ? e.message : String(e)}`);
  }
  const params = new URLSearchParams();
  if (a.query && typeof a.query === "object") {
    for (const [k, v] of Object.entries(a.query as Record<string, unknown>)) {
      for (const one of Array.isArray(v) ? v : [v]) {
        if (one !== null && one !== undefined && one !== "") params.append(k, String(one));
      }
    }
  }
  const extra = params.toString();
  // Keep `{{field}}` placeholders intact for Vault substitution.
  const url = !extra ? rawUrl : rawUrl.includes("?") ? `${rawUrl}&${extra}` : `${rawUrl}?${extra}`;
  const request: Record<string, unknown> = {
    item: a.vault,
    url,
    method: typeof a.method === "string" ? a.method : "GET",
    headers: a.headers,
  };
  if (typeof a.account === "string") request.account = a.account;
  let bytes = body;
  if (!bytes && stream) bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  if (bytes) {
    try {
      request.body = decoder.decode(bytes);
    } catch {
      request.body_base64 = bytes.toBase64();
    }
  }
  const { apps } = await deployDo(env, (d) => d.apps());
  const built = apps.find((x) => x.name === whose.app);
  const caller = normalizedCaller(whose);
  const onBehalf: Whose = {
    ...whose,
    subject: ownerOfApp(built, whose.subject),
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
  return { value: { status: answer.status, headers: answer.headers }, body: outBytes };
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
  const appArtifact = built ? `${built.owner}/apps/${whose.app}` : `network/apps/${whose.app}`;
  let about: string[];
  if (name === `${ownerOfApp(built, subject)}/own/${whose.app}`) {
    about = [asking];
  } else if (kind[0] === "own") {
    throw noAccess(`${name} is an app's own artifact, which only that app reaches`);
  } else if (kind[0] === "made" && kind[1] === whose.app && name.startsWith(`${subject}/`)) {
    about = [];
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

/** `env.BLOBS` (own `<subject>/own/<app>/` for normal apps; checked cross-artifact access + `env.ARTIFACTS` for system apps). */
async function blobsCall(
  env: Env,
  whose: Whose,
  isArtifacts: boolean,
  op: string,
  a: Record<string, any>,
  body?: Uint8Array,
  stream?: ReadableStream<Uint8Array>,
  system = true,
): Promise<PlatformResult> {
  if (isArtifacts && !system) {
    throw refused(`${whose.app} cannot access env.ARTIFACTS: requires system app approval in Settings.`);
  }
  const keyOf = (key: string) => {
    if (key.includes("..") || key.startsWith("/")) throw refused(`${key} isn't a blob's name`);
    return key;
  };
  const subject = whose.subject ?? "network";
  const artifactArg = typeof a.artifact === "string" ? a.artifact : "";
  const { apps } = await deployDo(env, (d) => d.apps());
  const built = apps.find((x) => x.name === whose.app);
  const ownArtifact = `${ownerOfApp(built, whose.subject)}/own/${whose.app}`;

  if (op === "create") {
    if (!system) throw refused(`${whose.app} cannot call blobs.create: requires system app approval in Settings.`);
    const id = String(a.id ?? "");
    if (!id || id.includes("..") || id.includes("/")) throw refused(`${id} isn't a valid artifact id`);
    return { value: { name: `${subject}/made/${whose.app}/${id}` } };
  }

  if (op === "open") {
    if (!system) throw refused(`${whose.app} cannot call blobs.open: requires system app approval in Settings.`);
    const name = String(a.name ?? "");
    const relation = String(a.relation ?? "viewer");
    await checkBlobArtifactAccess(env, whose, built, name, relation);
    return { value: { name } };
  }

  let base: string;
  if (isArtifacts) {
    base = "";
  } else {
    const target = artifactArg || ownArtifact;
    if (target !== ownArtifact) {
      if (!system) {
        throw refused(`${whose.app} can only access its own blobs (${ownArtifact}).`);
      }
      const relation = op === "put" || op === "delete" ? "editor" : "viewer";
      await checkBlobArtifactAccess(env, whose, built, target, relation);
    }
    base = `${target}/`;
  }
  const fullKey = (k: string) => `${base}${keyOf(k)}`;

  switch (op) {
    case "list": {
      const prefix = fullKey(String(a.prefix ?? ""));
      const listed = await bucket.page(env, {
        prefix,
        startAfter: a.startAfter ? fullKey(String(a.startAfter)) : undefined,
        cursor: a.cursor ? String(a.cursor) : undefined,
        limit: typeof a.limit === "number" ? a.limit : 1000,
        delimiter: a.delimiter ? String(a.delimiter) : undefined,
      });
      const skip = base.length;
      return {
        value: {
          objects: listed.objects.map((o) => ({ ...o, key: o.key.slice(skip) })),
          truncated: listed.truncated,
          delimitedPrefixes: listed.delimitedPrefixes.map((p) => p.slice(skip)),
          ...(listed.cursor ? { cursor: listed.cursor } : {}),
        },
      };
    }
    case "head": {
      const key = keyOf(String(a.key ?? ""));
      const got = await bucket.head(env, `${base}${key}`);
      return { value: got ? { ...got, key } : null };
    }
    case "get": {
      const key = keyOf(String(a.key ?? ""));
      const got = await bucket.open(env, `${base}${key}`);
      if (!got) return { value: null };
      if (got.size > STREAM_ABOVE && got.response.body) {
        return { value: { key, size: got.size, etag: got.etag }, stream: got.response.body };
      }
      const bytes = new Uint8Array(await got.response.arrayBuffer());
      return { value: { key, size: bytes.byteLength, etag: got.etag }, body: bytes };
    }
    case "put": {
      const key = keyOf(String(a.key ?? ""));
      const full = `${base}${key}`;
      const size = typeof a.size === "number" ? a.size : undefined;
      const payload = stream && size === undefined ? new Uint8Array(await new Response(stream).arrayBuffer()) : (stream ?? body ?? new Uint8Array());
      const wrote = await bucket.putIf(env, full, payload, {
        onlyIf: a.onlyIf,
        httpMetadata: a.httpMetadata,
        size: payload instanceof Uint8Array ? payload.byteLength : size,
      });
      if (wrote && isArtifacts && full.startsWith("network/deployed/")) {
        await deployDo(env, (d) => d.changed()).catch(() => {});
      }
      return { value: wrote ? { ...wrote, key } : null };
    }
    case "delete": {
      const keys = (Array.isArray(a.keys) ? a.keys : []).map((k: unknown) => fullKey(String(k)));
      for (const k of keys) await bucket.remove(env, k);
      if (isArtifacts && keys.some((k) => k.startsWith("network/deployed/"))) {
        await deployDo(env, (d) => d.changed()).catch(() => {});
      }
      return { value: null };
    }
    case "move": {
      const toPath = (p: string) => `${keyOf(p).replace(/\/+$/, "")}/`;
      const [from, to] = [toPath(String(a.from ?? "")), toPath(String(a.to ?? ""))];
      await bucket.moved(env, from, to);
      if (isArtifacts && (from.startsWith("network/deployed/") || to.startsWith("network/deployed/"))) {
        await deployDo(env, (d) => d.changed()).catch(() => {});
      }
      return { value: null };
    }
    case "link": {
      const key = keyOf(String(a.key ?? ""));
      const full = `${base}${key}`;
      const url = new URL(blobUrl(env, full));
      const filename = (typeof a.filename === "string" && a.filename) || key.split("/").pop() || "";
      url.searchParams.set("response-content-disposition", `attachment; filename="${filename.replaceAll('"', "")}"`);
      url.searchParams.set("X-Amz-Expires", String(typeof a.expiresIn === "number" ? a.expiresIn : 3600));
      const signed = await presigner(env).sign(url, { aws: { signQuery: true } });
      return { value: { url: signed.url } };
    }
    default:
      throw new Error(`${isArtifacts ? "artifacts" : "blobs"} has no ${op}`);
  }
}

/** `env.ASSETS.fetch`: reads a file from the app's kept `source.zip` (`core/runtime/src/serve/platform.rs`). */
async function assetFetch(env: Env, appName: string, rawPath: string): Promise<PlatformResult> {
  const path = rawPath.replace(/^\/+/, "");
  if (!path || path.split("/").some((p) => p === ".." || p === "")) {
    return { value: { status: 404, headers: {} } };
  }
  const app = await deployDo(env, (d) => d.app(appName));
  if (!app) return { value: { status: 404, headers: {} } };
  const zip = await bucket.read(env, `${kept(app.owner, app.name, app.code)}source.zip`);
  const found = zip ? unzipSync(zip, { filter: (f) => f.name === path })[path] : undefined;
  if (!found) return { value: { status: 404, headers: {} } };
  const contentType = mime.getType(path) ?? "application/octet-stream";
  return { value: { status: 200, headers: { "content-type": contentType } }, body: found };
}

/** `env.EVENTS.emit` for any app on Workers (`core/runtime/src/serve/events.rs`). */
export async function eventsEmit(env: Env, whose: Whose, a: Record<string, any>): Promise<null> {
  const target = await forSubject(env, whose, typeof a.subject === "string" ? a.subject : undefined);
  const appName = whose.app;
  const event = String(a.event ?? "");
  const subject = target.subject ?? "network";
  const fullName = `${appName}.${event}`;
  const { apps } = await deployDo(env, (d) => d.apps());
  let declared: unknown;
  if (appName === "device") {
    declared = DEVICE_EVENTS.find((e) => e.name === event);
  } else {
    const app = apps.find((x) => x.name === appName);
    declared = (app?.described?.app.events as Json[] | undefined)?.find((e) => e.name === event);
  }
  if (!declared) throw new Error(`There's no event ${fullName} for ${subject}. events/list says the events there are.`);
  const hooks: [string, string][] = [];
  for (const app of apps) {
    for (const t of app.described?.triggers ?? []) {
      if (t.kind === "event" && t.event === fullName && typeof t.export === "string") {
        hooks.push([app.name, t.export]);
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

/** `env.PUSH.xWing` (`core/runtime/src/bindings/push.rs` / `mcp/front.ts`). */
async function pushXWing(key: string, signed: string): Promise<string | null> {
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
async function pushSend(env: Env, devices: Json[], notification: unknown): Promise<Json> {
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
async function usersRename(env: Env, from: string, to: string): Promise<{ unheard: { app: string; why: string }[] }> {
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
  for (const key of await bucket.list(env, `network/deployed/${from}/`)) {
    toMove.push([key, `network/deployed/${to}/${key.slice(`network/deployed/${from}/`.length)}`]);
  }
  for (const [at, then] of toMove) {
    const got = await readBlob(env, at).catch(() => null);
    if (!got) continue;
    await bucket.put(env, then, encoder.encode(replaceText(got.text)));
    await bucket.remove(env, at);
  }
  await deployDo(env, (d) => d.changed()).catch(() => {});
  const unheard: { app: string; why: string }[] = [];
  const hk: Whose = { app: "sign-in", subject: "network", actor: null, caller: { kind: "housekeeping", permissions: [] } };
  const record = (app: string, error: unknown) => {
    if (!unheard.some((u) => u.app === app)) unheard.push({ app, why: error instanceof Error ? error.message : String(error) });
  };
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

/** Answers any platform call (`what`, `args`) directly on the edge, for an app's Actor or one of One Core's services. */
export function platformCall(
  env: Env,
  what: string,
  args: unknown,
  whose: Whose,
  body?: Uint8Array,
  stream?: ReadableStream<Uint8Array>,
  options?: { system?: boolean },
): Promise<PlatformResult> {
  return ensureAccessScope(() => runPlatformCall(env, what, args, whose, body, stream, options?.system ?? true));
}

async function runPlatformCall(
  env: Env,
  what: string,
  args: unknown,
  whose: Whose,
  body?: Uint8Array,
  stream?: ReadableStream<Uint8Array>,
  system = true,
): Promise<PlatformResult> {
  const a = (args ?? {}) as Record<string, any>;
  if (what === "fetch") return vaultFetch(env, whose, a, body, stream);
  if (what.startsWith("blobs.")) return blobsCall(env, whose, false, what.slice("blobs.".length), a, body, stream, system);
  if (what.startsWith("artifacts.")) return blobsCall(env, whose, true, what.slice("artifacts.".length), a, body, stream, system);
  if (isDeviceOp(what)) return callDeviceOp(env, what, a, body, stream, whose);

  switch (what) {
    case "apps.call": {
      const target = await forSubject(env, whose, typeof a.subject === "string" ? a.subject : undefined);
      const value = await appsCall(env, String(a.app ?? ""), String(a.tool ?? ""), a.args, target, whose.app, a.reading === true, system);
      return { value };
    }
    case "apps.list": {
      const subject = typeof a.subject === "string" ? a.subject : whose.subject;
      return { value: await appsList(env, subject) };
    }
    case "apps.deployed":
      return { value: await appsDeployed(env) };
    case "apps.deploy": {
      await deployTool(env, String(a.name ?? ""), { from: a.from, new: true }, whose);
      return { value: null };
    }
    case "apps.skills": {
      const { apps } = await deployDo(env, (d) => d.apps());
      const viewer = new Viewer(env, whose.subject);
      const seen: string[] = [];
      for (const app of apps) if ((await viewer.sees(app)) !== null) seen.push(app.name);
      const have = await deployDo(env, (d) => d.skillApps(seen));
      return { value: have.map((name) => ({ uri: `skill://${name}/SKILL.md`, resources: [{ uri: `skill://${name}/SKILL.md` }] })) };
    }
    case "apps.readSkill": {
      const uri = String(a.uri ?? "");
      if (!uri.startsWith("skill://")) return { value: null };
      const rest = uri.slice("skill://".length);
      const slash = rest.indexOf("/");
      if (slash <= 0) return { value: null };
      const [appName, path] = [rest.slice(0, slash), rest.slice(slash + 1)];
      if (!path.includes("..")) {
        const { apps } = await deployDo(env, (d) => d.apps());
        const found = apps.find((x) => x.name === appName);
        if (found && (await new Viewer(env, whose.subject).sees(found)) !== null) {
          const text = await deployDo(env, (d) => d.readSkill(appName, path));
          if (text !== null) return { value: text };
        }
      }
      if (path === "SKILL.md" && appName in CORE_SKILLS) return { value: CORE_SKILLS[appName] };
      return { value: null };
    }
    case "vault.apps":
      return { value: await vaultApps(env, whose) };
    case "vault.contents":
      return { value: await vaultContents(env, whose, a) };
    case "vault.recipients":
      return { value: await vaultRecipients(env, whose) };
    case "vault.device_fetch":
    case "vault.seal_device":
    case "vault.reseal_cloud":
    case "vault.reseal_handle":
      return { value: await vaultDeviceOp(env, whose, what, a) };
    case "hooks.collect":
    case "hooks.validate":
    case "hooks.mutate": {
      const named = String(a.hook ?? "");
      const { apps } = await deployDo(env, (d) => d.apps());
      const callerBuilt = apps.find((x) => x.name === whose.app);
      const offers = ((callerBuilt?.described?.app.hooks as Json[] | undefined) ?? []).some((h) => h?.name === named);
      const hook = offers ? `${whose.app}.${named}` : named;
      const target = await forSubject(env, whose, typeof a.subject === "string" ? a.subject : undefined);
      const kind = what.slice("hooks.".length) as "collect" | "validate" | "mutate";
      return { value: await hooksRun(env, kind, hook, a.about ?? {}, target) };
    }
    case "assets.fetch":
      return assetFetch(env, whose.app, String(a.path ?? ""));
    case "owns":
      return { value: await owns(env, whose, String(a.subject ?? "")) };
    case "devices.list":
      return { value: await devicesList(env, whose, typeof a.user === "string" ? a.user : undefined) };
    case "devices.owner":
      return { value: await deviceOwner(env, String(a.device ?? "")) };
    case "devices.call":
      return { value: await devicesCall(env, whose, String(a.device ?? ""), String(a.tool ?? ""), a.args, a.direct === true) };
    case "events.emit":
      return { value: await eventsEmit(env, whose, a) };
    case "events.subscribed": {
      const event = String(a.event ?? "");
      if (event !== "alert_firing") throw refused(`The edge is told who's subscribed to alert_firing alone, not ${whose.app}.${event}`);
      const names = [`${whose.app}.alert_firing`, `${whose.app}.alert_resolved`];
      const found = (await durable(env.ACTORS, `${whose.app}/events/network`, (actor) =>
        actor.run({ app: whose.app, code: "", name: "events/network", prefix: whose.prefix ?? "", export: "subscribers", args: { names }, subject: "network", caller: null }),
      )) as { value?: unknown; error?: string };
      if ("error" in found && typeof found.error === "string") throw new Error(found.error);
      const address = await originOf(env);
      await durable(env.PRESENCE, "network", (p) => p.subscribed((found.value as any) ?? [], address));
      return { value: null };
    }
    case "notify.send": {
      const asked: Record<string, unknown> = {};
      if (a.title !== null && a.title !== undefined) asked.title = a.title;
      if (a.body !== null && a.body !== undefined) asked.text = a.body;
      if (a.subject !== null && a.subject !== undefined) asked.to = a.subject;
      await appsCall(env, "notifications", "send", asked, whose, whose.app);
      return { value: null };
    }
    case "webhooks.create": {
      const address = env.ADDRESS ?? (await durable(env.PRESENCE, "network", (p) => p.networkAddress()).catch(() => null));
      if (!address) throw refused("This network has no address for a webhook to be at");
      const { apps } = await deployDo(env, (d) => d.apps());
      const built = apps.find((x) => x.name === whose.app);
      const owner = ownerOfApp(built, whose.subject);
      const name = String(a.name ?? "");
      const prefix = whose.prefix ?? "";
      const namedKey = `${prefix}webhooks/named/${owner}/${whose.app}/${name}`;
      const existing = await readBlob(env, namedKey).catch(() => null);
      let token = existing?.text;
      if (!token) {
        token = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
        await bucket.put(env, `${prefix}webhooks/tokens/${token}`, encoder.encode(JSON.stringify({ owner, app: whose.app, name })));
        await bucket.put(env, namedKey, encoder.encode(token));
      }
      return { value: { url: `${address}/webhooks/${owner}/${whose.app}/${token}` } };
    }
    case "webhooks.delete": {
      const { apps } = await deployDo(env, (d) => d.apps());
      const built = apps.find((x) => x.name === whose.app);
      const owner = ownerOfApp(built, whose.subject);
      const prefix = whose.prefix ?? "";
      const namedKey = `${prefix}webhooks/named/${owner}/${whose.app}/${String(a.name ?? "")}`;
      const existing = await readBlob(env, namedKey).catch(() => null);
      if (existing) {
        await bucket.remove(env, `${prefix}webhooks/tokens/${existing.text}`);
        await bucket.remove(env, namedKey);
      }
      return { value: null };
    }
    case "network.active":
      return { value: null };
    case "network.firstOwner":
    case "users.firstOwner":
      return { value: await firstOwner(env) };
    case "network.setOwner": {
      const change = String(a.change ?? "");
      if (change !== "add" && change !== "remove") throw refused(`${change} isn't add or remove`);
      const asker = whose.actor ?? whose.subject;
      const signed = a.signed && typeof a.signed === "object" ? a.signed : whose.caller?.client?.signed;
      const payload: Record<string, unknown> = { ask: `${change}_owner`, who: asker, owner: String(a.owner ?? "") };
      if (signed && typeof signed === "object") {
        payload.signed = signed;
        payload.asker = asker;
      }
      const { status, body: answered } = await callEdgePart(env, "/sign-in/ask", JSON.stringify(payload));
      const err = (answered as { error?: string } | null)?.error;
      if (typeof err === "string") throw refused(err);
      if (status !== 200) throw new Error(`sign-in edge answered ${status}`);
      return { value: null };
    }
    case "network.servers": {
      return { value: [] };
    }
    case "network.program": {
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
            return { value: dot > 0 ? installer.name.slice(0, dot) : installer.name };
          }
          if (installer.platform === "linux" && installer.name) {
            return { value: installer.name.replace(/-linux\.run$/, "") };
          }
        }
      } catch {}
      return { value: "one" };
    }
    case "core.ownsNamespace":
      return { value: ownsNamespace(String(a.name ?? "")) };
    case "permissions.transferHooked": {
      const appName = String(a.app ?? "");
      const owner = String(a.owner ?? "");
      const { apps } = await deployDo(env, (d) => d.apps());
      const built = apps.find((x) => x.name === appName);
      if (!built?.described) return { value: false };
      if ((await new Viewer(env, owner).sees(built)) === null) return { value: false };
      return { value: (built.described.triggers ?? []).some((t) => t.kind === "hook" && t.hook === "permissions.transferred") };
    }
    case "edge.fetch": {
      const { status, body: answered } = await callEdgePart(env, String(a.path ?? ""), String(a.body ?? ""));
      return { value: { status, body: answered } };
    }
    case "push.xWing":
      return { value: await pushXWing(String(a.key ?? ""), String(a.signed ?? "")) };
    case "push.send":
      return { value: await pushSend(env, Array.isArray(a.devices) ? a.devices : [], a.notification ?? null) };
    case "users.rename":
      return { value: await usersRename(env, String(a.from ?? ""), String(a.to ?? "")) };
    default:
      throw new Error(`the edge has no platform call ${what}`);
  }
}
