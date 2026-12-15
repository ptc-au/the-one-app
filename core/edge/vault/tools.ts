// Vault's tools on Workers (all-Workers step 5), ported from `core/runtime/src/serve/vault/tools.rs`: what a person keeps
// (items, fields, who may use them), what an agent asks them for (requests), a secret handed to a command once (handles),
// a web request with an item (`fetch`), and an app's own use of its items. What it can't do here, it asks of the host
// (`Host`): the edge's secrets (`secrets.ts`, which alone opens a secret), and of a server back (`one/platform`), the apps.
import {
  OWN,
  accountsSection,
  artifactOf,
  askAway,
  byId,
  defaultTier,
  everything,
  field,
  fieldName,
  find,
  found,
  free,
  holds,
  isDeviceSealed,
  keptBy,
  listed,
  may,
  now,
  parseDeviceEnvelope,
  passwordMade,
  picked,
  randomId,
  refused,
  sha256Short,
  siteOf,
  sites,
  sitesOf,
  statusError,
  statusSet,
  stillSealed,
  storedDeviceEnvelope,
  taken,
  typeOf,
  unique,
  write,
  Failure,
  type Field,
  type Item,
  type ItemType,
  type Made,
  type Sql,
  type Tier,
  type TypeRef,
} from "./items.ts";
import { signInCallback, signInBegan, signInStart, signInState, signInUsed, parseService } from "./sign_in.ts";

/** How long a request waits for its person, how long what's done is kept, and how long a handle lasts, in seconds. */
export const WAITS = 7 * 86_400;
export const KEPT = 30 * 86_400;
export const LASTS = 300;
/** The most of a response an agent is shown. */
const MOST = 256 * 1024;

/** Who a call is by, as the server says it (`Principal.caller`), with what the calling device is where the server asked (`calling`). */
export type Caller = {
  kind?: string;
  user?: string;
  link?: string;
  device?: string;
  agent?: boolean;
  app?: string;
  xWing?: string;
  client?: { name?: string; web?: boolean; signed?: unknown };
  calling?: { screen?: boolean; cli?: boolean };
} | null;

/** A call of one of Vault's tools, for the Vault of `subject`. */
export type Call = { tool: string; args: Record<string, any>; subject: string | null; caller: Caller };

/** An app as the server says it, for whoever this runs for (`vault.apps`). */
export type App = { title: string; icon: unknown; trusted: boolean; owner: string; vault: boolean; hooks: string[]; for: string | null };

/** What the server says of the apps for a call: every one it serves, by name, and the item types of those this runs for. */
export type Context = { apps: Record<string, App>; types: ItemType[] };

/** What these tools ask of the world outside their database. */
export interface Host {
  /** One transaction on this Vault's database, undone where `work` throws. */
  transaction<T>(work: (sql: Sql) => T): T;
  /** What the edge does with a secret (`secrets.ts`), for a call its owner signed (`signed`); a use while they're away is a `VAULT_AWAY`. */
  secrets(what: string, asked: Record<string, unknown>, signed: unknown): Promise<any>;
  /** A value sealed to a device with the X-Wing key it published, for what `about` says (`Who.sealedTo`). */
  sealedTo(device: string, xWing: string, about: string, value: string): Promise<string>;
  /** Calls an app as `as` says, by `as.caller` where given, else by whoever makes this call. */
  appsCall(app: string, tool: string, args: Record<string, unknown>, as: { app: string; subject: string | null; actor: string | null; caller?: Caller }): Promise<any>;
  /** The network's owners, as `users/<name>`. */
  owners(): Promise<string[]>;
  devicesList(as: { app: string; subject: string | null; actor: string | null }): Promise<any>;
  vaultRecipients(as: { app: string; subject: string | null; actor: string | null }): Promise<any>;
  vaultDeviceOp(op: string, args: Record<string, unknown>, as: { app: string; subject: string | null; actor: string | null }): Promise<any>;
  vaultContents(args: Record<string, unknown>, as: { app: string; subject: string | null; actor: string | null }): Promise<any>;
  /** Runs `work`, the renewal of `id`'s sign-in, once while calls wait on it: one already running is what every caller for the same item waits on (`sign_in.ts`'s `renewed`). */
  renewal(id: string, work: () => Promise<Item>): Promise<Item>;
  /** What the server says of the apps for this call (`vault.apps`). */
  context(who: Who): Promise<Context>;
  /** Whether the bucket has `key`, and keeping or removing one. */
  exists(key: string): Promise<boolean>;
  put(key: string, text: string): Promise<void>;
  remove(key: string): Promise<void>;
  /** One of Encryption's tools, for this subject, as `who` calls it. */
  encryption(tool: string, args: Record<string, unknown>, who: Who): Promise<any>;
  /** A call of another owner's Vault. */
  vaultOf(subject: string, call: Call): Promise<unknown>;
  /** Why `who` isn't `relation` of `artifact`, or null where they are (Permissions' `reach`). */
  reach(who: string, relation: string, artifact: string): Promise<string | null>;
  /** This edge's Ed25519 public key (hex), used to reject device envelopes that attempt to include the edge as a recipient. */
  edgePublicKey?(): Promise<string | null>;
  /** Tells the clients watching this Vault's owner that it changed. */
  changed(): void;
  /** The network's address, where a sign-in comes back to. */
  address: string | null;
}

/** Who a call is by and for. */
export type Who = { subject: string | null; actor: string | null; caller: Caller };

export const whoOf = (call: Call): Who => ({ subject: call.subject, caller: call.caller, actor: call.caller?.user ?? call.caller?.link ?? null });

/** Whose Vault a call is for. Someone's is theirs alone: nobody asks for another user's, the network's owner included. */
export function whose(who: Who) {
  if (!who.subject) throw refused("A Vault is someone's: this call is nobody's.");
  if (who.subject.startsWith("users/") && who.caller?.kind === "person" && who.caller.user !== who.subject) throw refused(`${who.subject}'s Vault is theirs alone.`);
  return who.subject;
}

/** The app that makes the call, or null for its person themselves. */
export const appOf = (who: Who) => (who.caller?.kind === "link" ? null : who.caller?.app && who.caller.app !== "vault" ? who.caller.app : null);

/** Whether its person's device asked for this call, so a use of a secret in it isn't one while they're away. */
export const asked = (who: Who) => who.caller?.kind === "person" && !!who.caller.device;

const signed = (who: Who) => who.caller?.client?.signed;

function forApp(who: Who, tool: string) {
  const app = appOf(who);
  if (!app) throw refused(`vault_${tool} is for an app's code, and acts for the app that calls it.`);
  return app;
}

function forPerson(who: Who, tool: string) {
  if (appOf(who)) throw refused(`vault_${tool} is its person's, not an app's. An app calls fetch, items, sign_in, state, access, redeem.`);
}

const strings = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** Whether the call is from its person's own screen (the One App, the web client) or `one` on a device of theirs, as the server asked Sign-In. */
export function calling(who: Who) {
  if (appOf(who) || who.caller?.kind !== "person" || who.caller.agent === true) return { screen: false, cli: false };
  return { screen: who.caller.calling?.screen === true, cli: who.caller.calling?.cli === true };
}

/** That `what` is its person's to do, on their own screen. */
function person(who: Who, what: string) {
  if (!calling(who).screen) throw refused(`${what} is its person's to do, in Vault on their device, where an agent's vault_request asks them.`);
}

/** How the platform is asked as `app`, for `subject`, by whoever makes this call. */
const as = (who: Who, app: string, subject: string | null) => ({ app, subject, actor: who.actor });

/**
 * Tells a Vault's people, opening Settings at `section`: a user's Vault its person, a group's its members, and the
 * network's its owners. The network's is sent by the network itself, since whoever made the call may not be one
 * Notifications lets tell the owners.
 */
export async function notify(host: Host, subject: string, who: Who, title: string, text_: string, section: string | null) {
  const args = { title: [...title].slice(0, 120).join(""), text: text_, app: "settings", ...(section !== null && { section }) };
  if (subject !== "network") return void (await host.appsCall("notifications", "send", { ...args, to: subject }, as(who, "settings", subject)));
  const network = { app: "settings", subject, actor: null, caller: { kind: "housekeeping" } };
  for (const owner of await host.owners()) await host.appsCall("notifications", "send", { ...args, to: owner }, network);
}

/** The title of an app, or its name. */
const titleOf = (context: Context, name: string) => context.apps[name]?.title || name;

/** Who asked: the app, where an app did, else the agent that says who it is, else an agent. */
const asker = (context: Context, app: string | null, by: string | null) => (app && app !== "agents" ? titleOf(context, app) : (by ?? "An agent"));

/** The artifact that's an app, whose sharing it's given. */
const appArtifact = (context: Context, name: string) => `${context.apps[name]?.owner ?? "network"}/apps/${name}`;

/** Makes sure an item's artifact has a blob, `item`, so Soft Delete finds what to move aside by what's at its name. */
export async function madeArtifact(host: Host, subject: string, id: string) {
  const key = `${artifactOf(subject, id)}/item`;
  if (!(await host.exists(key))) await host.put(key, "{}");
}

/** That sites an item's secrets go to aren't added by anyone but its person. */
async function newHosts(who: Who, there: Item | null, given: string[]) {
  if (!there) return;
  const more = sitesOf(given).filter((h) => !there.hosts.includes(h));
  if (more.length) person(who, `Sending ${there.name}'s secrets to ${more.join(", ")}`);
}

async function notifyReplaced(host: Host, subject: string, who: Who, there: Item, name: string, what: string) {
  const { screen, cli } = calling(who);
  if (!screen && !cli) await notify(host, subject, who, `An agent changed ${there.name}`, `It ${what} ${name}.`, accountsSection(subject, there.name));
}

/** A field as the edge sealed it. */
const sealedField = (name: string, kept: { sealed?: string; length?: number; sha256?: string }): Field => ({
  name,
  secret: true,
  value: null,
  sealed: kept.sealed ?? null,
  length: kept.length ?? null,
  sha256: kept.sha256 ?? null,
});

/** A value as it's given: as it is, or as a device sealed it to the edge as its person typed it. */
type Given = { plain: string } | { typed: string };

/** Fields sealed by the edge where they're secret; where they aren't, as they are, or as the edge opened what was typed. */
export async function sealedFields(host: Host, who: Who, artifact: string, hosts: string[], fields: [string, Given, boolean][]): Promise<Field[]> {
  const secret: Record<string, unknown> = {};
  const typed: Record<string, unknown> = {};
  for (const [name, given, isSecret] of fields) {
    fieldName(name);
    if (isSecret) secret[name] = "plain" in given ? { value: given.plain } : { typed: given.typed };
    else if ("typed" in given) typed[name] = { typed: given.typed, secret: false };
  }
  const seal = async (fields_: Record<string, unknown>): Promise<Record<string, any>> => (Object.keys(fields_).length ? ((await host.secrets("seal", { artifact, fields: fields_, hosts }, signed(who))).sealed ?? {}) : {});
  const [kept, shown] = await Promise.all([seal(secret), seal(typed)]);
  return fields.map(([name, given, isSecret]) =>
    isSecret && kept[name]
      ? sealedField(name, kept[name])
      : { name, secret: false, value: "plain" in given ? given.plain : (shown[name]?.value ?? ""), sealed: null, length: null, sha256: null },
  );
}

/** An item's secret fields sealed again for more sites, `more`: the sites, and the fields that changed. */
async function resealed(host: Host, who: Who, item: Item, artifact: string, more: string[]): Promise<[string[], Field[]]> {
  const hosts = unique([...item.hosts, ...sitesOf(more)]);
  if (hosts.length === item.hosts.length) return [hosts, []];
  const secret = item.fields.filter((f) => f.secret && f.sealed && !isDeviceSealed(f.sealed));
  if (!secret.length) return [hosts, []];
  const all = item.oauth ? unique([...hosts, siteOf(item.oauth.token)]) : hosts;
  const fields = Object.fromEntries(secret.map((f) => [f.name, { sealed: f.sealed }]));
  const kept = (await host.secrets("seal", { artifact, fields, hosts: all }, signed(who))).sealed ?? {};
  return [hosts, secret.map((f) => (kept[f.name] ? sealedField(f.name, kept[f.name]) : f))];
}

/** Asks an item's person to allow its use while they're away, telling them the first time. */
async function askedAway(host: Host, subject: string, who: Who, item: Item) {
  const first = host.transaction((sql) => {
    const kept = byId(sql, item.id);
    const update = kept && askAway(kept, subject);
    if (!kept || !update) return null;
    write(sql, kept.id, kept.name, null, { set: [["status", update.status], ...(update.first ? ([["asked_away", update.first]] as [string, unknown][]) : [])] });
    return update.first ? kept.name : null;
  });
  if (!first) return;
  if (subject === "network") await notify(host, subject, who, `Allow the network's ${first} in the background`, "Apps use it for the network's people when they aren't using them. Open it in Vault to allow it.", accountsSection(subject, first));
  else await notify(host, subject, who, `Allow ${first} while you're away`, "Your apps use it when you aren't using them. Open it in Vault to allow it.", accountsSection(subject, first));
}

/**
 * Runs `use`, a use of `item`'s secret: where it's one while its person is away and isn't allowed, asks them to allow it,
 * and where it's allowed and nobody's device asked, clears the ask.
 */
export async function away<T>(host: Host, subject: string, who: Who, item: Item, use: () => Promise<T>, unproven: (used: T) => unknown = () => null): Promise<T> {
  let used: T;
  try {
    used = await use();
  } catch (error) {
    const said = error instanceof Failure ? (JSON.parse(error.message) as { name?: string; reason?: string; message?: string }) : null;
    if (said?.name === "StatusError" && said.reason === "VAULT_AWAY") {
      await askedAway(host, subject, who, item);
      const whom = subject === "network" ? "nobody is asking only once the network's owners allow it" : "its person is away only once they allow it";
      throw refused(`${item.name} is used while ${whom}, on it in Vault (${said.message ?? ""}).`);
    }
    throw error;
  }
  if (unproven(used)) {
    await askedAway(host, subject, who, item);
    return used;
  }
  if (!asked(who))
    host.transaction((sql) => {
      const now_ = byId(sql, item.id);
      if (now_?.status?.action?.tool === "grant") write(sql, now_.id, now_.name, null, { set: [["status", null]] });
    });
  return used;
}

/** When this Vault's alarm is next due, in milliseconds: a request's wait or a handle's minutes ending, or what's done being kept long enough. */
export function nextAlarm(sql: Sql): number | null {
  const [row] = sql.exec(
    "select min(next) as next from (select min(case when state = 'waiting' then at + ? else at + ? end) as next from requests " +
      "union all select min(case when value is not null then expires else at + ? end) from handles)",
    WAITS,
    KEPT,
    KEPT,
  );
  return typeof row?.next === "number" ? row.next * 1000 : null;
}

/** Marks waiting requests past their week as `expired`, forgets handles' values past their minutes, and what's done past its 30 days. */
function expireDue(sql: Sql, t: number) {
  sql.exec("update handles set value = null where value is not null and expires <= ?", t);
  sql.exec("delete from handles where at < ?", t - KEPT);
  const expired = sql.exec("update requests set state = 'expired' where state = 'waiting' and at < ? returning title, app, by", t - WAITS);
  sql.exec("delete from requests where state != 'waiting' and at < ?", t - KEPT);
  return expired.map((r) => ({ title: String(r.title), app: (r.app as string | null) ?? null, by: (r.by as string | null) ?? null }));
}

/** Expires what's due, and tells the Vault's people of each request that waited too long. */
export async function expire(host: Host, subject: string, who: Who) {
  const gone = host.transaction((sql) => expireDue(sql, now()));
  if (!gone.length) return 0;
  host.changed();
  const context = await host.context(who);
  for (const r of gone) {
    const by = asker(context, r.app, r.by);
    await notify(host, subject, who, `${by}'s request for ${r.title} expired`, `Nobody answered it in a week. ${by} can ask again.`, "accounts");
  }
  return gone.length;
}

/** Shares an item's artifact with the apps that keep its contents, so they write and read its blobs. */
async function contentsArtifact(host: Host, subject: string, who: Who, item: Item, apps: string[]) {
  const name = artifactOf(subject, item.id);
  const context = await host.context(who);
  for (const app of apps) await host.appsCall("permissions", "share", { artifact: name, relation: "editor", who: appArtifact(context, app) }, as(who, "vault", subject));
  return name;
}

/** What a person's browser sent, which the server read for this call (`browser`), with the fields asked for and no others. */
function fromBrowser(args: Record<string, any>, wanted: string[]): { site: string; values: Record<string, string> } {
  const sent = args.browser as { site?: unknown; values?: Record<string, unknown> } | undefined;
  if (!sent || typeof sent !== "object") throw refused("The browser sent nothing.");
  const values = Object.fromEntries(Object.entries(sent.values ?? {}).map(([k, v]) => [k, typeof v === "string" ? v : ""]));
  if (JSON.stringify(Object.keys(values).sort()) !== JSON.stringify([...wanted].sort())) throw refused("The browser sent other fields than were asked for.");
  return { site: text(sent.site), values };
}

type Tool = (host: Host, args: Record<string, any>, who: Who) => Promise<unknown>;

type RecipientsInfo = {
  devices: { id: string; name: string | null; online: boolean; x_wing: string | null }[];
  recovery: { x_wing: string; signer: string; check: string } | null;
};

/** Error returned when a device-tier item is requested while none of the owner's devices holding its key is online. */
const deviceAsleep = (name: string) =>
  statusError(
    "unavailable",
    "VAULT_DEVICE_ASLEEP",
    `${name} is stored on your devices alone, and none of your devices is online right now. Wake a device to use it.`,
  );

/** Effective tier of an existing item: its explicit `tier` column, or the default from its type/usage. */
const effectiveTier = (subject: string, item: Item, types: ItemType[]): Tier => item.tier ?? defaultTier(subject, item, types);

/** Fetches the user's device and recovery key recipients from the platform. */
async function recipientsOf(host: Host, subject: string, who: Who): Promise<RecipientsInfo> {
  if (!subject.startsWith("users/")) return { devices: [], recovery: null };
  const got = (await host.vaultRecipients(as(who, "vault", subject))) as RecipientsInfo | null;
  return { devices: got?.devices ?? [], recovery: got?.recovery ?? null };
}

/**
 * Moves a cloud-sealed item to the device tier (`tier = "device"`): unseals each cloud secret field directly to an
 * online device's X-Wing key, asks that device to re-seal it into a multi-device + optional-recovery X-Wing envelope,
 * and replaces the stored ciphertext in SQLite so the edge can no longer open it.
 */
async function moveItemToDevice(
  host: Host,
  subject: string,
  who: Who,
  item: Item,
  recipients: RecipientsInfo,
): Promise<{ moved: boolean; deferred?: string }> {
  if (!subject.startsWith("users/")) throw refused("Only items in your personal Vault can be stored on your devices alone.");
  if (item.oauth) throw refused(`${item.name} is a signed-in account and stays in Cloud so apps can refresh tokens while your devices sleep.`);
  const cloudSecrets = item.fields.filter((f) => f.secret && f.sealed && !isDeviceSealed(f.sealed));
  if (cloudSecrets.length === 0) {
    host.transaction((sql) => write(sql, item.id, item.name, null, { set: [["tier", "device"]] }));
    return { moved: true };
  }
  const eligible = recipients.devices.filter((d) => d.online && d.x_wing);
  const picked = eligible.find((d) => d.id === who.caller?.device) ?? eligible[0];
  if (!picked || !picked.x_wing) return { moved: false, deferred: "no online device with an X-Wing key" };
  const proof = signed(who);
  if (!proof) return { moved: false, deferred: "call is not signed by a device" };
  const artifact = artifactOf(subject, item.id);
  const edgePub = (await host.edgePublicKey?.()) ?? null;
  const resealedFields: Field[] = [];
  for (const f of cloudSecrets) {
    const about = `one/vault/2/migrate\n${artifact}\n${f.name}`;
    const opened = await host.secrets("open", { artifact, field: f.name, sealed: f.sealed, to: { device: picked.id, x_wing: picked.x_wing, about } }, proof);
    const transferred = await host.vaultDeviceOp(
      "vault.seal_device",
      {
        device: picked.id,
        artifact,
        field: f.name,
        hosts: item.hosts,
        transfer_sealed: opened.sealed,
        recipients: {
          devices: recipients.devices.filter((d) => d.x_wing).map((d) => ({ id: d.id, x_wing: d.x_wing })),
          recovery: recipients.recovery,
        },
      },
      as(who, "vault", subject),
    );
    if (transferred?.asleep) return { moved: false, deferred: "device went offline" };
    if (typeof transferred?.sealed !== "string") throw refused(`Device failed to seal ${f.name} for device tier.`);
    const env = parseDeviceEnvelope(transferred.sealed, edgePub);
    resealedFields.push({
      name: f.name,
      secret: true,
      value: null,
      sealed: storedDeviceEnvelope(env),
      length: env.length ?? f.length,
      sha256: env.sha256 ?? f.sha256,
    });
  }
  host.transaction((sql) => {
    stillSealed(sql, item, null, cloudSecrets);
    write(sql, item.id, item.name, null, { fields: resealedFields, set: [["tier", "device"]] });
  });
  return { moved: true };
}

/**
 * Moves a device-tier item to the cloud tier (`tier = "cloud"`): asks an online device holding a slot to decrypt each
 * secret field and seal it to the edge (`one/vault/2/to-cloud`), then stores the edge-sealed fields in SQLite.
 */
async function moveItemToCloud(host: Host, subject: string, who: Who, item: Item): Promise<void> {
  const deviceSecrets = item.fields.filter((f) => f.secret && f.sealed && isDeviceSealed(f.sealed));
  if (deviceSecrets.length === 0) {
    host.transaction((sql) => write(sql, item.id, item.name, null, { set: [["tier", "cloud"]] }));
    return;
  }
  const artifact = artifactOf(subject, item.id);
  const toSeal: Record<string, { toCloud: string }> = {};
  for (const f of deviceSecrets) {
    const env = parseDeviceEnvelope(f.sealed!);
    const res = await host.vaultDeviceOp(
      "vault.reseal_cloud",
      { artifact, field: f.name, sealed: f.sealed, slots: Object.keys(env.slots) },
      as(who, "vault", subject),
    );
    if (res?.asleep) throw deviceAsleep(item.name);
    if (typeof res?.transfer_sealed !== "string") throw refused(`Device failed to transfer ${f.name} to Cloud.`);
    toSeal[f.name] = { toCloud: res.transfer_sealed };
  }
  const kept = (await host.secrets("seal", { artifact, fields: toSeal, hosts: sites(item) }, signed(who))).sealed ?? {};
  const cloudFields = deviceSecrets.map((f) => (kept[f.name] ? sealedField(f.name, kept[f.name]) : f));
  host.transaction((sql) => {
    stillSealed(sql, item, null, deviceSecrets);
    write(sql, item.id, item.name, null, { fields: cloudFields, set: [["tier", "cloud"]] });
  });
}

/**
 * Classifies existing items that have `tier IS NULL` (`cloud` items immediately; personal `device` items once a signed
 * call arrives with a capable online device). Never fails `vault_list` if a device is asleep or still on an older build.
 */
async function classifyAndMigrate(host: Host, subject: string, who: Who, items: Item[], types: ItemType[], recipients: RecipientsInfo): Promise<boolean> {
  const unclassified = items.filter((i) => i.tier === null);
  if (unclassified.length === 0) return false;
  let changed = false;
  const cloudIds: string[] = [];
  const deviceItems: Item[] = [];
  for (const item of unclassified) {
    if (defaultTier(subject, item, types) === "cloud") cloudIds.push(item.id);
    else deviceItems.push(item);
  }
  if (cloudIds.length > 0) {
    host.transaction((sql) => {
      for (const id of cloudIds) sql.exec("update items set tier = 'cloud' where id = ? and tier is null", id);
    });
    changed = true;
  }
  for (const item of deviceItems) {
    try {
      const result = await moveItemToDevice(host, subject, who, item, recipients);
      if (result.moved) changed = true;
      else if (result.deferred) {
        console.log(JSON.stringify({ telemetry: { name: "one.vault.migrate.deferred", attributes: { "one.item": item.name, "one.reason": result.deferred } } }));
      }
    } catch (error) {
      console.log(
        JSON.stringify({
          telemetry: {
            name: "one.vault.migrate.deferred",
            attributes: { "one.item": item.name, "one.reason": error instanceof Error ? error.message : String(error) },
          },
        }),
      );
    }
  }
  return changed;
}

async function list(host: Host, _args: Record<string, any>, who: Who) {
  forPerson(who, "list");
  const subject = whose(who);
  const [context, recipients] = await Promise.all([host.context(who), recipientsOf(host, subject, who)]);
  const kinds = context.types;
  const initial = host.transaction((sql) => everything(sql));
  const migrated = await classifyAndMigrate(host, subject, who, initial, kinds, recipients);
  if (migrated) host.changed();
  const [items, requests, handles] = host.transaction((sql) => [everything(sql), sql.exec("select * from requests order by at"), sql.exec("select * from handles order by at desc")] as const);
  const using = new Set([...items.flatMap((i) => i.access.filter((a) => !OWN.includes(a))), ...kinds.map((k) => k.app)]);
  const apps = Object.entries(context.apps)
    .filter(([name, app]) => app.for !== null && (app.vault || using.has(name)))
    .map(([name, app]) => ({ name, title: app.title || name, icon: app.icon }))
    .sort((a, b) => (a.title.toLowerCase() < b.title.toLowerCase() ? -1 : a.title.toLowerCase() > b.title.toLowerCase() ? 1 : 0));
  const titles = (name: string) => (context.apps[name]?.for !== null && context.apps[name]?.title) || name;
  const t = now();
  const devicesOnline = subject.startsWith("users/") ? recipients.devices.filter((d) => d.online).length : null;
  return {
    items: items.map((i) => listed(subject, i, kinds)),
    devices_online: devicesOnline,
    requests: requests.map((r) => ({
      id: r.id,
      title: r.title,
      state: r.state,
      fields: JSON.parse(String(r.fields ?? "[]")),
      hosts: JSON.parse(String(r.hosts ?? "[]")),
      app: typeof r.app === "string" && r.app !== "agents" ? { name: r.app, title: titles(r.app) } : null,
      by: r.by,
      why: r.why,
      item: r.item,
    })),
    handles: handles.map((h) => ({
      handle: h.id,
      item: h.item,
      field: h.field,
      site: h.site,
      by: h.by,
      at: h.at,
      state: h.used !== null ? "used" : Number(h.expires) > t ? "made" : "expired",
      used: h.used,
      where: h.used_by,
    })),
    apps,
    types: kinds,
  };
}

/** Read-only helper returning tier classification and X-Wing recipients so a device can seal device-tier secrets locally. */
async function recipients(host: Host, args: Record<string, any>, who: Who) {
  forPerson(who, "recipients");
  const subject = whose(who);
  const [context, rec] = await Promise.all([host.context(who), recipientsOf(host, subject, who)]);
  const itemName = typeof args.item === "string" ? args.item : null;
  const there = itemName ? host.transaction((sql) => find(sql, itemName)) : null;
  const givenHosts = sitesOf(strings(args.hosts));
  const explicitTier = args.tier === "cloud" || args.tier === "device" ? (args.tier as Tier) : null;
  const hosts = unique([...(there?.hosts ?? []), ...givenHosts]);
  let tier: Tier;
  if (explicitTier) {
    if (explicitTier === "device" && !subject.startsWith("users/")) {
      throw refused("Only items in your personal Vault can be stored on your devices alone.");
    }
    tier = explicitTier;
  } else if (there) {
    tier = effectiveTier(subject, there, context.types);
  } else {
    tier = defaultTier(subject, { kind: "password", type: null, oauth: null, hosts, access: [] }, context.types);
  }
  return {
    subject,
    item: there ? { id: there.id, tier: effectiveTier(subject, there, context.types), hosts: there.hosts } : null,
    tier,
    hosts,
    devices: rec.devices.filter((d) => d.x_wing).map((d) => ({ id: d.id, name: d.name, x_wing: d.x_wing! })),
    recovery: rec.recovery,
  };
}

/** Moves an item in a personal Vault between `cloud` (edge-sealed) and `device` (device-only E2EE). */
async function tierTool(host: Host, args: Record<string, any>, who: Who) {
  forPerson(who, "tier");
  const { screen, cli } = calling(who);
  if (!screen && !cli) throw refused("Moving an item between Cloud and your devices must be done on your own device.");
  const subject = whose(who);
  const itemName = text(args.item);
  const target = args.tier;
  if (target !== "cloud" && target !== "device") throw refused("Tier must be 'cloud' or 'device'.");
  const context = await host.context(who);
  const there = host.transaction((sql) => found(sql, itemName));
  const current = effectiveTier(subject, there, context.types);
  if (current === target && there.tier === target) return { item: there.name, tier: target };
  if (target === "device") {
    const rec = await recipientsOf(host, subject, who);
    const result = await moveItemToDevice(host, subject, who, there, rec);
    if (!result.moved) throw deviceAsleep(there.name);
  } else {
    await moveItemToCloud(host, subject, who, there);
  }
  host.changed();
  return { item: there.name, tier: target };
}

/** Returns the raw device-tier ciphertext envelope for a field so the owner's device can decrypt it locally. Never decrypts on the edge. */
async function openDevice(host: Host, args: Record<string, any>, who: Who) {
  forPerson(who, "open");
  const { screen, cli } = calling(who);
  if (!screen && !cli) throw refused("Opening a device-only secret must be done on your own device.");
  const subject = whose(who);
  const itemName = text(args.item);
  const fieldName_ = text(args.field);
  const there = host.transaction((sql) => found(sql, itemName));
  const kept = field(there, fieldName_);
  if (!kept) throw refused(`${there.name} has no field named ${fieldName_}.`);
  if (!kept.secret || !kept.sealed || !isDeviceSealed(kept.sealed)) {
    throw refused(`${fieldName_} of ${there.name} is not a device-only encrypted secret.`);
  }
  return { tier: "device", artifact: artifactOf(subject, there.id), field: fieldName_, sealed: kept.sealed };
}

async function badge(host: Host, _args: Record<string, any>, who: Who) {
  whose(who);
  const [{ n }] = host.transaction((sql) => sql.exec("select count(*) as n from requests where state = 'waiting'"));
  return { count: Number(n) };
}

async function set(host: Host, args: Record<string, any>, who: Who) {
  forPerson(who, "set");
  const subject = whose(who);
  const item = text(args.item);
  const name = fieldName(text(args.field));
  const secret = args.secret !== false;
  const given = strings(args.hosts);
  const since = typeof args.if_unmodified_since === "number" ? args.if_unmodified_since : null;
  const requestedTier = args.tier === "cloud" || args.tier === "device" ? (args.tier as Tier) : null;
  if (requestedTier === "device" && !subject.startsWith("users/")) {
    throw refused("Only items in your personal Vault can be stored on your devices alone.");
  }
  const there = host.transaction((sql) => find(sql, item));
  await newHosts(who, there, given);
  const rawValue = text(args.value);
  const deviceEnvelope = secret && isDeviceSealed(rawValue) ? parseDeviceEnvelope(rawValue, await host.edgePublicKey?.()) : null;
  const targetTier: Tier =
    deviceEnvelope
      ? "device"
      : requestedTier ??
        (there?.tier ??
          defaultTier(subject, { kind: there?.kind ?? "password", type: there?.type ?? null, oauth: there?.oauth ?? null, hosts: unique([...(there?.hosts ?? []), ...sitesOf(given)]), access: there?.access ?? [] }, []));

  if (deviceEnvelope) {
    if (!subject.startsWith("users/")) throw refused("Only items in your personal Vault can be stored on your devices alone.");
    if (there && deviceEnvelope.id && deviceEnvelope.id !== there.id) {
      throw refused(`${item} was encrypted for another item ID; try again.`);
    }
    const id = there?.id ?? deviceEnvelope.id ?? randomId(9);
    const made = passwordMade(given, "device");
    const moreHosts = unique([...(there?.hosts ?? []), ...made.hosts]);
    const kept: Field = {
      name,
      secret: true,
      value: null,
      sealed: storedDeviceEnvelope(deviceEnvelope),
      length: deviceEnvelope.length ?? null,
      sha256: deviceEnvelope.sha256 ?? null,
    };
    const replacing = host.transaction((sql) => {
      const now_ = stillSealed(sql, there, moreHosts, []);
      if (now_ && holds(now_, kept, given)) return undefined;
      if (now_ && since !== null && field(now_, name) && now_.changed > since) throw refused(`${item} was changed in the Vault after ${since}, so ${name} isn't replaced.`);
      const was = now_ && field(now_, name) && !holds(now_, kept, []) ? now_ : null;
      write(sql, id, item, made, { fields: [kept], hosts: moreHosts, ...(now_ && now_.tier !== "device" ? { set: [["tier", "device"]] } : {}) });
      return was;
    });
    if (replacing === undefined) return { item, field: name, tier: "device" };
    if (replacing) await notifyReplaced(host, subject, who, replacing, name, "replaced");
    await madeArtifact(host, subject, id);
    return { item, field: name, tier: "device" };
  }

  if (secret && targetTier === "device" && there?.tier === "device") {
    throw refused(`${item} is stored on your devices alone. Encrypt the secret on your device (update your app or CLI), or move the item to Cloud first.`);
  }
  const id = there?.id ?? randomId(9);
  const made = passwordMade(given, "cloud");
  const artifact = artifactOf(subject, id);
  const [moreHosts, moreFields] = there ? await resealed(host, who, there, artifact, given) : [made.hosts, []];
  const [kept] = await sealedFields(host, who, artifact, moreHosts, [[name, { typed: rawValue }, secret]]);
  const replacing = host.transaction((sql) => {
    const now_ = stillSealed(sql, there, moreHosts, moreFields);
    if (now_ && holds(now_, kept, given)) return undefined;
    if (now_ && since !== null && field(now_, name) && now_.changed > since) throw refused(`${item} was changed in the Vault after ${since}, so ${name} isn't replaced.`);
    const was = now_ && field(now_, name) && !holds(now_, kept, []) ? now_ : null;
    write(sql, id, item, made, { fields: [...moreFields, kept], hosts: moreHosts, ...(now_ && now_.tier === null ? { set: [["tier", "cloud"]] } : {}) });
    return was;
  });
  if (replacing === undefined) return { item, field: name, tier: "cloud" };
  if (replacing) await notifyReplaced(host, subject, who, replacing, name, "replaced");
  await madeArtifact(host, subject, id);
  return { item, field: name, tier: "cloud" };
}

async function saveFromBrowser(host: Host, args: Record<string, any>, who: Who) {
  forPerson(who, "save_from_browser");
  const subject = whose(who);
  const item = text(args.item);
  const by = typeof args.by === "string" ? args.by : null;
  const given = strings(args.hosts);
  const secrets: Record<string, boolean> = {};
  for (const [name, about] of Object.entries((args.fields ?? {}) as Record<string, any>)) secrets[fieldName(name)] = about?.secret !== false;
  const there = host.transaction((sql) => find(sql, item));
  if (there && !there.added) throw refused(`${there.name} is in the Vault already, made by its person. Save to a new item, or ask them, with request.`);
  await newHosts(who, there, given);
  const { site, values } = fromBrowser(args, Object.keys(secrets));
  const id = there?.id ?? randomId(9);
  const made = passwordMade(given);
  const all = unique([...(there?.hosts ?? []), ...made.hosts]);
  const names = Object.keys(values).sort();
  const fields = await sealedFields(host, who, artifactOf(subject, id), all, names.map((n) => [n, { plain: values[n] }, secrets[n] ?? true]));
  const saved = host.transaction((sql) => {
    stillSealed(sql, there, all, []);
    return write(sql, id, item, made, { fields, hosts: made.hosts, set: [["added", { by, from: site, at: now() }]] });
  });
  await madeArtifact(host, subject, id);
  host.changed();
  await notify(host, subject, who, `An agent${by ? ` on ${by}` : ""} saved ${saved.name} to your Vault`, `From ${site}. Delete it in Vault if you didn't want it.`, null);
  return {
    item: saved.name,
    site,
    fields: await Promise.all(names.map(async (n) => ({ name: n, secret: secrets[n] ?? true, length: [...values[n]].length, sha256: await sha256Short(values[n]) }))),
  };
}

async function handle(host: Host, args: Record<string, any>, who: Who) {
  forPerson(who, "handle");
  const subject = whose(who);
  const id = randomId(18);
  const t = now();
  const expires = t + LASTS;
  const by = typeof args.by === "string" ? args.by : null;
  const [item, name, session] = [args.item, args.field, args.session].map((v) => (typeof v === "string" ? v : null));
  if (item !== null && name !== null && session !== null) throw refused(`A handle is of an item's field (${item}, ${name}) or of what a browser shows, not both.`);
  if (item !== null && name !== null) {
    host.transaction((sql) => {
      const there = may(found(sql, item), "commands");
      if (!field(there, name)) throw refused(`${there.name} has no field named ${name}.`);
      sql.exec("insert into handles (id, item, field, site, value, by, at, expires) values (?, ?, ?, null, null, ?, ?, ?)", id, there.name, name, by, t, expires);
    });
    return { handle: id, expires };
  }
  if (session !== null) {
    const { site, values } = fromBrowser(args, ["value"]);
    const value = values.value ?? "";
    host.transaction((sql) => sql.exec("insert into handles (id, item, field, site, value, by, at, expires) values (?, null, null, ?, ?, ?, ?, ?)", id, site, value, by, t, expires));
    return { handle: id, expires, site, length: [...value].length, sha256: await sha256Short(value) };
  }
  throw refused("Say what it's a handle to: an item and its field, or a browser's session with a target or a download.");
}

/** What a handle's value is sealed to a device for, which `one vault run` opens it as (`clients/cli/src/vault.rs`). */
const handleAbout = (handle: string) => `one/vault/1/handle\n${handle}`;

async function redeem(host: Host, args: Record<string, any>, who: Who) {
  const subject = whose(who);
  const handle_ = text(args.handle);
  const device = text(args.to?.device);
  const xWing = text(args.to?.x_wing);
  const app = appOf(who);
  let where: string;
  if (app) {
    if (!(await host.context(who)).apps[app]?.trusted) throw refused("A handle's secret is handed only to a trusted app's code, which runs a command with it.");
    where = app;
  } else {
    const devices = (await host.devicesList(as(who, "vault", subject))) as { id?: string; os?: string; name?: string }[] | null;
    const found_ = (devices ?? []).find((d) => d.id === device);
    if (who.caller?.kind !== "person" || who.caller.device !== device || !found_ || found_.os === "web")
      throw refused("A handle is used on a device of yours (`one vault run`), or by Remote Shell or Containers: never over the web.");
    where = typeof args.by === "string" ? args.by : (found_.name ?? "a device");
  }
  const t = now();
  const [there, name, value] = host.transaction((sql) => {
    const [row] = sql.exec("select item, field, value from handles where id = ? and used is null and expires > ?", handle_, t);
    if (!row) throw refused(`That handle was used already, or its ${LASTS / 60} minutes are over: make another.`);
    sql.exec("update handles set used = ?, used_by = ?, value = null where id = ?", t, where, handle_);
    const item = typeof row.item === "string" ? may(found(sql, row.item), "commands") : null;
    return [item, (row.field as string | null) ?? null, (row.value as string | null) ?? null] as const;
  });
  if (!there) {
    const sealed = await host.sealedTo(device, xWing, handleAbout(handle_), value ?? "").catch((error: Error) => {
      throw refused(error.message);
    });
    return { sealed };
  }
  const kept = name !== null ? field(there, name)?.sealed : null;
  if (!kept) throw refused(`${there.name} has no field named ${name ?? ""}.`);
  const artifact = artifactOf(subject, there.id);
  if (isDeviceSealed(kept)) {
    const env = parseDeviceEnvelope(kept);
    const slotKeys = Object.keys(env.slots);
    if (!app && (slotKeys.some((k) => k.toLowerCase() === device.toLowerCase()) || slotKeys.includes("recovery"))) {
      return { tier: "device", artifact, field: name, sealed: kept };
    }
    const res = await host.vaultDeviceOp(
      "vault.reseal_handle",
      { artifact, field: name, sealed: kept, slots: slotKeys, to: { device, x_wing: xWing, about: handleAbout(handle_) } },
      as(who, "vault", subject),
    );
    if (res?.asleep) throw deviceAsleep(there.name);
    return { sealed: res?.sealed ?? "" };
  }
  const opened = await away(host, subject, who, there, () => host.secrets("open", { artifact, field: name, sealed: kept, to: { device, x_wing: xWing, about: handleAbout(handle_) } }, signed(who)), (r) => r.unproven);
  return { sealed: opened.sealed ?? "" };
}

async function request(host: Host, args: Record<string, any>, who: Who): Promise<unknown> {
  forPerson(who, "request");
  const subject = whose(who);
  const title = text(args.title);
  const named = typeof args.app === "string" ? args.app : null;
  const context = await host.context(who);
  let installed: [string, string] | null = null;
  if (named !== null && named !== "agents") {
    const whoseApp = context.apps[named]?.for;
    if (!whoseApp) throw refused(`There's no app named ${named}.`);
    installed = [named, whoseApp];
  }
  const type = installed ? typeOf(context.types, installed[0], title) : undefined;
  // An app that keeps no type of item for this, deployed for a group or the network, asks its owner's Vault.
  if (installed && !type && installed[1] !== subject) {
    if (subject !== "network") {
      const why = await host.reach(who.actor ?? subject, "member", installed[1]);
      if (why) throw refused(why);
    }
    return host.vaultOf(installed[1], { tool: "request", args, subject: installed[1], caller: who.caller });
  }
  const fields: Record<string, unknown>[] = [];
  for (const [name, about] of Object.entries((args.fields ?? {}) as Record<string, any>)) {
    fieldName(name);
    const secret = about?.secret !== false;
    if (about?.value !== undefined && about.value !== null) {
      if (secret) throw refused(`${name} is a secret, so you can't give its value: an agent never handles one. Leave it out, and its person types it.`);
      fields.push({ name, secret: false, value: typeof about.value === "string" ? about.value : JSON.stringify(about.value) });
    } else fields.push({ name, secret });
  }
  if (!fields.length) throw refused("A request names the fields it needs.");
  const hosts = sitesOf(strings(args.hosts));
  const from = signInBegan(who);
  const agent = typeof from.agent === "string" ? from.agent : null;
  const id = randomId(9);
  const app = installed?.[0] ?? named;
  const why = typeof args.why === "string" ? args.why : null;
  host.transaction((sql) =>
    sql.exec(
      "insert into requests (id, title, fields, hosts, app, type, by, why, state, at) values (?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?)",
      id,
      title,
      JSON.stringify(fields),
      JSON.stringify(hosts),
      app,
      type ? JSON.stringify({ app: type.app, name: type.name }) : null,
      agent,
      why,
      now(),
    ),
  );
  host.changed();
  const by = asker(context, installed?.[0] ?? null, agent);
  await notify(host, subject, who, `${by} asks for ${title}`, why ?? "Open Vault to allow it or not.", `accounts#request=${id}&owner=${encodeURIComponent(subject)}`);
  const link = host.address ? `${host.address}/settings/settings/accounts?request=${id}&owner=${encodeURIComponent(subject)}` : null;
  const where = link ? `Give them this link: ${link}. It` : "Ask them to open Vault on a device of theirs: it";
  return { id, link, message: `${where} shows the request, to answer on their own device. You never see what they type.` };
}

async function answer(host: Host, args: Record<string, any>, who: Who) {
  person(who, "Answering a request");
  const subject = whose(who);
  const id = text(args.id);
  const waiting = (sql: Sql) => {
    const [row] = sql.exec("select title, fields, hosts, app, type from requests where id = ? and state = 'waiting'", id);
    if (!row) throw refused("That request isn't waiting any more.");
    return row;
  };
  const asked_ = host.transaction(waiting);
  if (args.decline === true) {
    host.transaction((sql) => {
      if (!sql.exec("update requests set state = 'declined', item = null where id = ? and state = 'waiting' returning id", id).length) throw refused("That request isn't waiting any more.");
    });
    return { state: "declined" };
  }
  const hostsAsked = JSON.parse(String(asked_.hosts ?? "[]")) as string[];
  const grantee = typeof asked_.app === "string" ? asked_.app : "agents";
  let itemId: string, name: string, fields: Field[], made: Made | null, moreHosts: string[], there: Item | null;
  if (typeof args.item === "string") {
    there = host.transaction((sql) => found(sql, args.item));
    [moreHosts, fields] = await resealed(host, who, there, artifactOf(subject, there.id), hostsAsked);
    [itemId, name, made] = [there.id, there.name, null];
  } else if ((args.values && typeof args.values === "object") || (args.secrets && typeof args.secrets === "object")) {
    const values = (args.values ?? {}) as Record<string, unknown>;
    const secrets = (args.secrets ?? {}) as Record<string, unknown>;
    const wanted = JSON.parse(String(asked_.fields ?? "[]")) as { name: string; secret?: boolean }[];
    const missing: string[] = [];
    const toSeal: [string, Given, boolean][] = [];
    for (const w of wanted) {
      const isSecret = w.secret === true;
      const got = (isSecret ? secrets : values)[w.name];
      if (typeof got === "string" && got !== "") toSeal.push([w.name, isSecret ? { typed: got } : { plain: got }, isSecret]);
      else missing.push(w.name);
    }
    if (missing.length) throw refused(`It needs ${missing.join(", ")} too.`);
    name = host.transaction((sql) => free(sql, String(asked_.title)));
    itemId = randomId(9);
    const type = typeof asked_.type === "string" ? (JSON.parse(asked_.type) as TypeRef) : null;
    made = type ? { kind: "app_item", app: type.app, access: [type.app], type, hosts: hostsAsked } : passwordMade(hostsAsked);
    moreHosts = made.hosts;
    fields = await sealedFields(host, who, artifactOf(subject, itemId), moreHosts, toSeal);
    there = null;
  } else throw refused("Answer with one of your items, with values, or by declining.");
  host.transaction((sql) => {
    waiting(sql);
    stillSealed(sql, there, null, fields);
    const access = unique([...(byId(sql, itemId)?.access ?? made?.access ?? []), grantee]);
    write(sql, itemId, name, made, { fields, hosts: moreHosts, set: [["access", access]] });
    if (!sql.exec("update requests set state = 'allowed', item = ? where id = ? and state = 'waiting' returning id", name, id).length) throw refused("That request isn't waiting any more.");
  });
  await madeArtifact(host, subject, itemId);
  return { state: "allowed", item: name };
}

/** `vault_fetch`, which an app's `env.FETCH(url, { vault })` makes too: a web request with an item's `{{field}}`s filled in by the edge. */
async function fetch_(host: Host, args: Record<string, any>, who: Who) {
  const subject = whose(who);
  const app = appOf(who);
  const item = text(args.item);
  const [named, account] = host.transaction((sql) => picked(sql, item, typeof args.account === "string" ? args.account : null, app));
  // An app that plugs into another's sign-ins (a hook `<app>.<hook>`) uses the account it picked.
  const plugsIn = account !== null && app !== null && ((await host.context(who)).apps[app]?.hooks ?? []).some((h) => h.startsWith(`${item}.`));
  if (!plugsIn) may(named, app ? { app } : "agents");
  try {
    new URL(text(args.url));
  } catch {
    throw refused("That isn't a web address.");
  }
  const headers = { ...((args.headers ?? {}) as Record<string, string>) };
  if (named.oauth && !Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) headers.authorization = "Bearer {{access_token}}";
  const request: Record<string, unknown> = { url: args.url, method: typeof args.method === "string" ? args.method : "GET", headers, timeout: typeof args.timeout === "number" ? args.timeout : 15 };
  if (typeof args.body_base64 === "string") request.body_base64 = args.body_base64;
  else if (typeof args.body === "string") request.body = args.body;
  const deviceFields = named.fields.filter((f) => f.secret && f.sealed && isDeviceSealed(f.sealed));
  let got: any;
  if (named.tier === "device" || deviceFields.length > 0) {
    const allSlots = unique(deviceFields.flatMap((f) => Object.keys(parseDeviceEnvelope(f.sealed!).slots)));
    const fields = Object.fromEntries(
      named.fields.map((f) => [
        f.name,
        f.secret && f.sealed ? { sealed: f.sealed } : { value: f.value ?? "" },
      ]),
    );
    got = await host.vaultDeviceOp(
      "vault.device_fetch",
      { artifact: artifactOf(subject, named.id), item: named.name, fields, hosts: named.hosts, request, slots: allSlots },
      as(who, "vault", subject),
    );
    if (got?.asleep) throw deviceAsleep(named.name);
  } else {
    got = await away(host, subject, who, named, () => signInUsed(host, subject, who, named, request), (g) => g.unproven);
  }
  const bytes: Uint8Array = typeof got.body_base64 === "string" ? Uint8Array.fromBase64(got.body_base64) : new TextEncoder().encode(got.body ?? "");
  const shown = !app && bytes.length > MOST ? bytes.subarray(0, MOST) : bytes;
  const headers_ = { ...(got.headers ?? {}), ...(account !== null && { "one-vault-account": account }) };
  const out: Record<string, unknown> = { status: got.status, headers: headers_, cut: shown.length < bytes.length ? `${bytes.length - shown.length} more bytes were left out` : null };
  try {
    out.body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(shown);
  } catch {
    out.body_base64 = shown.toBase64();
  }
  return out;
}

async function items(host: Host, _args: Record<string, any>, who: Who) {
  const app = forApp(who, "items");
  const subject = whose(who);
  return {
    items: host
      .transaction(everything)
      .filter((i) => i.access.includes(app))
      .map((i) => ({
        name: i.name,
        sign_in: i.oauth?.name ?? null,
        hosts: i.hosts,
        artifact: artifactOf(subject, i.id),
        state: i.status,
        contents: Object.fromEntries(Object.entries(i.contents).map(([n, c]) => [n, { at: c.at, size: c.size }])),
      })),
  };
}

async function signIn(host: Host, args: Record<string, any>, who: Who) {
  const app = forApp(who, "sign_in");
  const subject = whose(who);
  const service = parseService(args.service);
  const apps = Array.isArray(args.apps) ? strings(args.apps) : [titleOf(await host.context(who), app)];
  const item = typeof args.item === "string" ? args.item : service.name;
  return { url: await signInStart(host, subject, who, service, app, item, signInBegan(who), apps) };
}

async function state(host: Host, args: Record<string, any>, who: Who) {
  const app = forApp(who, "state");
  const subject = whose(who);
  void subject;
  const item = text(args.item);
  const state_ = text(args.state);
  const action = args.action && typeof args.action === "object" ? args.action : null;
  host.transaction((sql) => statusSet(sql, found(sql, item), app, state_, typeof args.message === "string" ? args.message : null, action));
  return { item, state: state_ };
}

async function names(host: Host, args: Record<string, any>, who: Who) {
  forPerson(who, "names");
  const subject = whose(who);
  const kinds = (await host.context(who)).types;
  const wanted = new Set(strings(args.artifacts));
  const rows = host.transaction((sql) => sql.exec("select id, name from items"));
  return {
    names: rows.flatMap((r) => {
      const artifact = artifactOf(subject, String(r.id));
      if (!wanted.has(artifact)) return [];
      const name = String(r.name);
      const kind = kinds.find((k) => name.startsWith(k.prefix));
      return [{ artifact, name: kind ? name.slice(kind.prefix.length) : name, kind: kind?.name ?? null }];
    }),
  };
}

async function access(host: Host, args: Record<string, any>, who: Who) {
  const subject = whose(who);
  const app = appOf(who);
  const on = args.on !== false;
  if (app && on) throw refused("An app is given access by its person, in the Vault, not by itself.");
  const target = app ?? text(args.who);
  const item = text(args.item);
  if (on) {
    person(who, `Letting ${target} use ${item}`);
    if (!OWN.includes(target) && !(await host.context(who)).apps[target]?.for) throw refused(`There's no app named ${target}.`);
  }
  void subject;
  host.transaction((sql) => {
    const there = found(sql, item);
    write(sql, there.id, there.name, null, { set: [["access", on ? unique([...there.access, target]) : there.access.filter((a) => a !== target)]] });
  });
  return { item, who: target, on };
}

async function removeField(host: Host, args: Record<string, any>, who: Who) {
  forPerson(who, "remove_field");
  const subject = whose(who);
  const item = text(args.item);
  const name = text(args.field);
  const there = host.transaction((sql) => {
    const there = found(sql, item);
    if (!field(there, name)) throw refused(`${item} has no field named ${name}.`);
    sql.exec("delete from fields where item = ? and name = ?", there.id, name);
    write(sql, there.id, there.name, null);
    return there;
  });
  await notifyReplaced(host, subject, who, there, name, "removed");
  return { item, field: name };
}

async function expireTool(host: Host, _args: Record<string, any>, who: Who) {
  forPerson(who, "expire");
  return { expired: await expire(host, whose(who), who) };
}

async function security(host: Host, args: Record<string, any>, who: Who) {
  forPerson(who, "security");
  const subject = whose(who);
  const [key, opened] = await Promise.all([
    host.encryption("key", args.device !== undefined && args.device !== null ? { device: args.device } : {}, who),
    host.encryption("unlocked_on", { artifact: `${subject}/made/vault/items` }, who),
  ]);
  const readiness = key.check === null || key.check === undefined ? "not_set_up" : !(opened.servers?.length > 0) ? "no_server" : key.device != null && key.slot == null ? "device_lacks_key" : "ready";
  return { ...opened, readiness, owner: key.owner ?? null, holds: key.slot != null, device: key.device ?? null, devices: key.devices ?? null, asking: key.asking ?? null };
}

// ---- What an app's own code asks (`env.APPS.call("vault", ...)`) ----

function keptField(host: Host, who: Who, tool: string, item: string, name: string): [Item, Field] {
  const app = forApp(who, tool);
  return host.transaction((sql) => {
    const there = may(found(sql, item), { app });
    const kept = field(there, name);
    if (!kept) throw refused(`${there.name} has no field named ${name}.`);
    return [there, kept];
  });
}

async function value(host: Host, args: Record<string, any>, who: Who) {
  whose(who);
  const [there, kept] = keptField(host, who, "value", text(args.item), text(args.field));
  if (kept.secret) throw refused(`${kept.name} of ${there.name} is secret, so no app's code reads it: the edge uses it where it goes.`);
  return { value: kept.value };
}

async function jwt(host: Host, args: Record<string, any>, who: Who) {
  const subject = whose(who);
  const [there, kept] = keptField(host, who, "jwt", text(args.item), text(args.field));
  if (!kept.sealed) throw refused(`${kept.name} of ${there.name} isn't a secret key.`);
  if (there.tier === "device" || isDeviceSealed(kept.sealed)) {
    throw refused(`${there.name} is stored on your devices alone, so cloud apps can't open it. Move it to Cloud in Vault if you want apps to use it.`);
  }
  const artifact = artifactOf(subject, there.id);
  const made = await away(host, subject, who, there, () => host.secrets("jwt", { artifact, field: kept.name, sealed: kept.sealed, claims: args.claims ?? null }, signed(who)), (m) => m.unproven);
  return { jwt: made.jwt ?? "" };
}

const crypt = (op: "encrypt" | "decrypt"): Tool => async (host, args, who) => {
  const subject = whose(who);
  const [there, kept] = keptField(host, who, op, text(args.item), text(args.field));
  if (!kept.sealed) throw refused(`${kept.name} of ${there.name} isn't a secret key.`);
  if (there.tier === "device" || isDeviceSealed(kept.sealed)) {
    throw refused(`${there.name} is stored on your devices alone, so cloud apps can't open it. Move it to Cloud in Vault if you want apps to use it.`);
  }
  const artifact = artifactOf(subject, there.id);
  const done = await away(host, subject, who, there, () => host.secrets(op, { artifact, field: kept.name, key: { sealed: kept.sealed }, data: text(args.data), aad: text(args.aad) }, signed(who)), (d) => d.unproven);
  return { data: done.data ?? "" };
};

async function keep(host: Host, args: Record<string, any>, who: Who) {
  const app = forApp(who, "keep");
  const subject = whose(who);
  const item = text(args.item);
  const there = host.transaction((sql) => find(sql, item));
  if (there) may(there, { app });
  const id = there?.id ?? randomId(9);
  const made = keptBy((await host.context(who)).types, app, item, strings(args.hosts));
  const values: Record<string, unknown> = {};
  for (const [name, v] of Object.entries((args.fields ?? {}) as Record<string, unknown>)) values[fieldName(name)] = { value: typeof v === "string" ? v : "" };
  for (const name of strings(args.random)) values[fieldName(name)] = { random: 32 };
  const all = there ? unique([...there.hosts, ...made.hosts]) : made.hosts;
  const sealed = (await host.secrets("seal", { artifact: artifactOf(subject, id), fields: values, hosts: all }, signed(who))).sealed ?? {};
  const fields = Object.keys(sealed)
    .sort()
    .map((name) => sealedField(name, sealed[name]));
  host.transaction((sql) => {
    stillSealed(sql, there, all, []);
    write(sql, id, item, made, { fields, ...(made.hosts.length && { hosts: made.hosts }) });
  });
  await madeArtifact(host, subject, id);
  return {};
}

async function remove(host: Host, args: Record<string, any>, who: Who) {
  const app = forApp(who, "remove");
  const subject = whose(who);
  const id = host.transaction((sql) => {
    const there = find(sql, text(args.item));
    return there ? may(there, { app }).id : null;
  });
  if (id) await host.appsCall("soft-delete", "delete", { artifact: artifactOf(subject, id) }, as(who, "vault", subject));
  return {};
}

async function rename(host: Host, args: Record<string, any>, who: Who) {
  const app = forApp(who, "rename");
  whose(who);
  const to = text(args.to);
  host.transaction((sql) => {
    const there = may(found(sql, text(args.item)), { app });
    if (!to.trim()) throw refused("An item has a name.");
    if (taken(sql, to, there.id)) throw refused(`There's an item named ${to} already.`);
    write(sql, there.id, there.name, null, { set: [["name", to]] });
  });
  return {};
}

async function contentsWrite(host: Host, args: Record<string, any>, who: Who) {
  const app = forApp(who, "contents_write");
  const subject = whose(who);
  const there = host.transaction((sql) => may(found(sql, text(args.item)), { app }));
  return { artifact: await contentsArtifact(host, subject, who, there, [app, ...strings(args.with)]), key: `contents/${randomId(16)}` };
}

async function contentsKeep(host: Host, args: Record<string, any>, who: Who) {
  const app = forApp(who, "contents_keep");
  const subject = whose(who);
  const name = text(args.name);
  const artifact = text(args.artifact);
  const key = text(args.key);
  const size = typeof args.size === "number" ? args.size : 0;
  const old = host.transaction((sql) => {
    const there = may(found(sql, text(args.item)), { app });
    if (artifact !== artifactOf(subject, there.id) || !/^contents\/[A-Za-z0-9_-]+$/.test(key)) throw refused("Those aren't contents of this item.");
    const was = there.contents[name]?.key ?? null;
    sql.exec("insert into contents (item, name, key, size, at) values (?, ?, ?, ?, ?) on conflict (item, name) do update set key = excluded.key, size = excluded.size, at = excluded.at", there.id, name, key, size, now());
    write(sql, there.id, there.name, null);
    return was !== null && was !== key ? `${artifact}/${was}` : null;
  });
  if (old) await host.remove(old);
  return { size };
}

async function contentsRead(host: Host, args: Record<string, any>, who: Who) {
  const app = forApp(who, "contents_read");
  const subject = whose(who);
  const name = text(args.name);
  const there = host.transaction((sql) => may(found(sql, text(args.item)), { app }));
  const kept = there.contents[name];
  if (!kept) return null;
  let key = kept.key;
  if (!key.startsWith("contents/")) {
    const migrated = await resealOne(host, subject, who, there.id, name, key);
    if (!migrated) return null;
    key = migrated;
  }
  return { artifact: await contentsArtifact(host, subject, who, there, [app, ...strings(args.with)]), key };
}

/**
 * One-off migration for a pre-core-Vault `contents` row whose `key` is a raw AES-256 key rather than a
 * `contents/<id>` blob key. Re-seals the blob via a trusted online device and updates the row in place so
 * subsequent reads take the normal blob path and other Vault calls never touch large blobs.
 */
async function resealOne(host: Host, subject: string, who: Who, item: string, name: string, key: string): Promise<string | null> {
  const proof = signed(who);
  if (!proof) throw refused("Opening legacy Vault contents requires a signed call from one of your devices.");
  const sealed = await host.vaultContents({ item, name, key, signed: proof }, { app: "vault", subject, actor: who.actor });
  if (sealed?.pending) throw refused("None of your trusted devices is online to finish migrating these contents.");
  if (sealed?.gone) {
    host.transaction((sql) => sql.exec("delete from contents where item = ? and name = ? and key = ?", item, name, key));
    return null;
  }
  if (typeof sealed?.key !== "string" || !sealed.key.startsWith("contents/")) {
    throw refused("Failed to migrate legacy Vault contents.");
  }
  host.transaction((sql) => sql.exec("update contents set key = ?, size = ? where item = ? and name = ? and key = ?", sealed.key, sealed.size, item, name, key));
  return sealed.key;
}

/** What Soft Delete says it did with an item's artifact (`soft-delete.moved`): deleted, restored, or gone for good. */
async function moved(host: Host, args: Record<string, any>, who: Who) {
  const subject = whose(who);
  const prefix = `${subject}/made/vault/`;
  const artifact = text(args.artifact);
  if (!artifact.startsWith(prefix)) return null;
  const id = artifact.slice(prefix.length);
  const to = text(args.to);
  const name = host.transaction((sql) => {
    const [row] = sql.exec("select name from items where id = ?", id);
    if (!row) return null;
    const name = String(row.name);
    if (to === "deleted") sql.exec("update items set deleted = ? where id = ?", now(), id);
    else if (to === "active") sql.exec("update items set deleted = null, name = ? where id = ?", free(sql, name, id), id);
    else {
      sql.exec("delete from fields where item = ?", id);
      sql.exec("delete from contents where item = ?", id);
      sql.exec("delete from items where id = ?", id);
    }
    return name;
  });
  if (name === null) return null;
  if (to === "deleted" && args.agent === true)
    await notify(host, subject, who, `An agent deleted ${name}`, "It's in Recently Deleted for 30 days. Restore it there if you want it back.", typeof args.item === "string" ? `deleted#item=${encodeURIComponent(args.item)}` : "deleted");
  host.changed();
  return null;
}

const TOOLS: Record<string, Tool> = {
  list,
  recipients,
  tier: tierTool,
  open: openDevice,
  badge,
  set,
  save_from_browser: saveFromBrowser,
  handle,
  redeem,
  request,
  answer,
  fetch: fetch_,
  items,
  sign_in: signIn,
  state,
  names,
  access,
  remove_field: removeField,
  expire: expireTool,
  sign_in_state: async (host, args, who) => signInState(host, whose(who), text(args.state)),
  security,
  oauth_callback: (host, args, who) => signInCallback(host, args, who),
  value,
  jwt,
  encrypt: crypt("encrypt"),
  decrypt: crypt("decrypt"),
  keep,
  remove,
  rename,
  contents_write: contentsWrite,
  contents_keep: contentsKeep,
  contents_read: contentsRead,
  moved,
};

/** One of Vault's tools, public or for an app's code, or `moved`, Soft Delete's hook. */
export function tool(host: Host, call: Call): Promise<unknown> {
  const run = TOOLS[call.tool];
  if (!run) throw refused(`Vault has no tool ${call.tool}.`);
  return run(host, call.args ?? {}, whoOf(call));
}
