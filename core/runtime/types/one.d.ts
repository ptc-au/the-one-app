// The app model of One Core's V8 runtime (`core/runtime`): what an app's `server/` and `client/routes/` import as "one".
// Its words are its ecosystems': Convex's `query`, `mutation` and `args`; a Durable Object's `ctx.storage.sql`,
// `alarm()` and `env` bindings; Workers' `Request`, `Response` and streams; MCP's tools, progress and elicitation.
// Every bit of I/O goes through `env` or `ctx`, or the Web APIs the runtime records (`Date.now()`, `crypto`, timers,
// and `new Worker(new URL("./heavy.ts", import.meta.url), { type: "module" })` for heavy pure work off the scheduler
// threads), so replay and the model checker control time, randomness and every answer.

// JSON Schema, as MCP's `inputSchema`, with the TypeScript type it describes inferred.

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue | undefined };

export type JsonObject = { readonly [key: string]: JsonValue | undefined };

export type PrimitiveTypeName = "string" | "number" | "integer" | "boolean" | "null";

export interface BaseSchema {
  readonly description?: string;
  readonly default?: JsonValue;
}

export interface StringSchema extends BaseSchema {
  readonly type: "string";
  readonly enum?: readonly string[];
  readonly format?: "upload" | "date" | "date-time" | "uri" | "email" | (string & {});
  readonly contentEncoding?: "base64";
  readonly minLength?: number;
  readonly maxLength?: number;
}

export interface NumberSchema extends BaseSchema {
  readonly type: "number" | "integer";
  readonly enum?: readonly number[];
  readonly minimum?: number;
  readonly maximum?: number;
}

export interface BooleanSchema extends BaseSchema {
  readonly type: "boolean";
}

export interface NullSchema extends BaseSchema {
  readonly type: "null";
}

export interface NullablePrimitiveSchema extends BaseSchema {
  readonly type: readonly PrimitiveTypeName[];
}

export interface ArraySchema extends BaseSchema {
  readonly type: "array";
  readonly items: JsonSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
}

export interface ObjectSchema extends BaseSchema {
  readonly type: "object";
  readonly properties?: { readonly [key: string]: JsonSchema };
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchema;
}

export interface UnionSchema extends BaseSchema {
  readonly anyOf?: readonly JsonSchema[];
  readonly oneOf?: readonly JsonSchema[];
}

export type JsonSchema =
  | StringSchema
  | NumberSchema
  | BooleanSchema
  | NullSchema
  | NullablePrimitiveSchema
  | ArraySchema
  | ObjectSchema
  | UnionSchema;

export type EmptyObjectSchema = {
  readonly type: "object";
  readonly properties?: { readonly [key: string]: never };
};

type MapPrimitive<T extends PrimitiveTypeName> =
  T extends "string" ? string
  : T extends "number" | "integer" ? number
  : T extends "boolean" ? boolean
  : T extends "null" ? null
  : never;

type RequiredKeys<S extends ObjectSchema> =
  S extends { readonly required: readonly (infer K extends string)[] } ? K : never;

type InferProperties<P extends { readonly [key: string]: JsonSchema }, Req extends string> =
  { readonly [K in keyof P & Req]: InferSchema<P[K]> } &
  { readonly [K in Exclude<keyof P, Req>]?: InferSchema<P[K]> };

type Simplify<T> = { [K in keyof T]: T[K] } & {};

/** Infers a TypeScript type directly from a `const` JSON Schema object (MCP's `inputSchema`). */
export type InferSchema<S extends JsonSchema> =
  S extends { readonly enum: readonly (infer E)[] } ? E
  : S extends { readonly anyOf: readonly (infer U extends JsonSchema)[] } ? InferSchema<U>
  : S extends { readonly oneOf: readonly (infer U extends JsonSchema)[] } ? InferSchema<U>
  : S extends { readonly type: "string" } ? string
  : S extends { readonly type: "number" | "integer" } ? number
  : S extends { readonly type: "boolean" } ? boolean
  : S extends { readonly type: "null" } ? null
  : S extends { readonly type: readonly (infer T extends PrimitiveTypeName)[] } ? MapPrimitive<T>
  : S extends { readonly type: "array"; readonly items: infer I extends JsonSchema } ? readonly InferSchema<I>[]
  : S extends { readonly type: "object"; readonly properties: infer P extends { readonly [key: string]: JsonSchema } }
    ? Simplify<InferProperties<P, RequiredKeys<S>>>
  : S extends { readonly type: "object" } ? Record<string, JsonValue>
  : JsonValue;


// Callers.

/** Who a call runs for, as its owner's name says. A sharing link is a subject of its own. */
export type Subject = `users/${string}` | `groups/${string}` | "network" | `links/${string}`;

/** Who made the call: a person, a sharing link, or housekeeping, which has no subject and declares `permissions`. */
export type Caller =
  | {
      readonly kind: "person";
      readonly user: `users/${string}`;
      readonly device?: string;
      readonly app?: string;
      /** The X-Wing key the calling device published, signed by it: only an app's device has one, not a browser or an assistant. */
      readonly xWing?: string;
      /** Whether their agent made it over MCP, not they on a screen of theirs or their own device's CLI. */
      readonly agent?: boolean;
      /**
       * The program the call came from, by the name it gives (MCP's `clientInfo.name`: `one-app`, `one-web`, `one-cli`),
       * whether it came over the web, and what its device signed for it, which the network's edge checks before it lets
       * the call act as its person (`apps/sign-in/edge/signed.ts`). A name is only what the program says.
       */
      readonly client?: { readonly name: string; readonly web: boolean; readonly signed?: JsonObject };
    }
  /** A sharing link's holder, as permissions name it: `<owner>/links/<sha256 hex of the link>`. */
  | { readonly kind: "link"; readonly link: `${string}/links/${string}` }
  /** `app`: the app whose job it is, where it asks another (as `env.FETCH` with a Vault item asks the Vault). */
  | { readonly kind: "housekeeping"; readonly permissions: readonly Permission[]; readonly app?: string };

/** What an untrusted app or a housekeeping function may reach, which a network's owners see before it runs. */
export type Permission =
  | `app:${string}`
  | `app:${string}:${string}`
  | `fetch:${string}`
  | `vault:${string}`
  | `artifact:${"read" | "write"}:${string}`
  | `hook:${string}`
  | `event:${string}`
  | "notify"
  | "ai";

// The database: an Actor, with a Durable Object's storage API over SQLite.

export type SqlStorageValue = ArrayBuffer | string | number | null;

export interface SqlStorageCursor<Row extends Record<string, SqlStorageValue>> extends Iterable<Row> {
  readonly columnNames: readonly string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
  next(): IteratorResult<Row, undefined>;
  toArray(): Row[];
  one(): Row;
  raw<U extends SqlStorageValue[] = SqlStorageValue[]>(): IterableIterator<U>;
}

export interface SqlStorage {
  exec<Row extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: SqlStorageValue[]
  ): SqlStorageCursor<Row>;
  readonly databaseSize: number;
}

/** A Durable Object's `ctx.storage`, SQLite only. A turn's writes up to its first `await` commit together. */
export interface ActorStorage {
  readonly sql: SqlStorage;
  transactionSync<T>(closure: () => T): T;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface ActorState {
  /** The database's id: the subject whose data it holds. */
  readonly id: { readonly name: Subject };
  readonly storage: ActorStorage;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  waitUntil(promise: Promise<unknown>): void;
}

/**
 * An app's database, one for each subject with data, held by one runtime at a time. An app extends it, as a Durable
 * Object class, to add `alarm()` and RPC methods over the same SQLite, and names the class in `defineApp({ database })`.
 */
export declare abstract class Actor<E = {}> {
  protected readonly ctx: ActorState;
  protected readonly env: E;
  constructor(ctx: ActorState, env: E);
  alarm?(): void | Promise<void>;
}

/** `env.DB`: the database's storage, and the RPC methods of the app's own `Actor` class if it has one. */
export type Database<D extends Actor<any> = Actor> = ActorStorage & Omit<D, "alarm">;

// Bindings: what `env` holds. A function names the ones it uses (`env: Env<"DB" | "AI">`), and a deploy reads them.

/** A blob's metadata, as an R2 object's. */
export interface BlobObject {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  readonly httpMetadata?: { readonly contentType?: string };
}

/**
 * A blob and its bytes, as an R2 object body's. `body` streams from the host: passing it on to `env.FETCH`, `put` or a
 * `Response` never brings it into V8; `arrayBuffer()`, `text()` and `json()` do, so keep them to small blobs.
 */
export interface BlobObjectBody extends BlobObject {
  readonly body: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json<T>(): Promise<T>;
}

/** An artifact's blobs, with an R2 bucket's API. `put` with `onlyIf` answers `null` when the condition fails. */
export interface Artifact {
  readonly name: string;
  head(key: string): Promise<BlobObject | null>;
  get(key: string): Promise<BlobObjectBody | null>;
  put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | Blob,
    options?: {
      readonly onlyIf?: { readonly etagMatches?: string; readonly etagDoesNotMatch?: string };
      readonly httpMetadata?: { readonly contentType?: string };
    },
  ): Promise<BlobObject | null>;
  delete(keys: string | readonly string[]): Promise<void>;
  list(options?: { readonly prefix?: string; readonly cursor?: string; readonly limit?: number }): Promise<{
    readonly objects: readonly BlobObject[];
    readonly truncated: boolean;
    readonly cursor?: string;
  }>;
  /**
   * Encrypts again with the newest keys, which the network's edge hands for this call of its owner's, each blob of an
   * encrypted artifact that's encrypted with an older epoch's, where nobody wrote it meanwhile. Gives the newest epoch
   * and how many it encrypted again; throws `RefusedError` where the artifact isn't encrypted or the edge won't hand them.
   */
  reencrypt(): Promise<{ readonly epoch: number; readonly blobs: number }>;
  /** A short-lived presigned URL to download `key`, saved as `filename` if given, valid for `expiresIn` seconds. */
  link(key: string, options?: { readonly filename?: string; readonly expiresIn?: number }): Promise<{ readonly url: string }>;
}

/** `env.BLOBS`: the subject's artifact of this app, and the artifacts it may create and open. */
export interface Blobs extends Artifact {
  /** Creates an artifact owned by the subject (`<subject>/made/<app>/<id>`). */
  create(id: string): Promise<Artifact>;
  /** Opens an artifact the caller and this app both hold `relation` on, or throws `RefusedError`. */
  open(name: string, relation?: "viewer" | "editor" | "owner"): Promise<Artifact>;
}

/**
 * `env.FETCH`: `fetch`, recorded. With `vault`, the Vault makes it (its `vault_fetch`, for this app) with that item, or
 * with one of the items this app keeps where `vault` is its name and `account` picks which: the edge fills in a
 * `{{field}}` in the URL, a header or a text body with that field's value (as JSON string text in a body whose
 * `content-type` is JSON), and a secret the site says back is blotted out. An item of a sign-in is sent with
 * `authorization: Bearer {{access_token}}` where the request has none, its tokens renewed first where they've ended,
 * so app code never sees a secret. Only items switched on for the app are used. Its response says which account it
 * was made as in its `one-vault-account` header, for what the app says of it.
 */
export type Fetch = (
  input: string | URL | Request,
  init?: RequestInit & { readonly vault?: string; readonly account?: string },
) => Promise<Response>;

export interface AiMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content:
    | string
    | readonly (
        | { readonly type: "text"; readonly text: string }
        | { readonly type: "image_url"; readonly image_url: { readonly url: string } }
      )[];
}

/** `env.AI`: Workers AI's `run`, through the network's AI Gateway, for `<provider>/<model>`. */
export interface Ai {
  run(
    model: `${string}/${string}`,
    inputs: {
      readonly messages: readonly AiMessage[];
      readonly response_format?: { readonly type: "json_object" } | { readonly type: "json_schema"; readonly json_schema: JsonObject };
      readonly temperature?: number;
      readonly max_tokens?: number;
    },
  ): Promise<{ readonly response: string; readonly usage?: { readonly prompt_tokens: number; readonly completion_tokens: number } }>;
}

/** `env.NOTIFY`: tells a person something when they aren't looking. */
export interface Notify {
  send(notification: {
    readonly title: string;
    readonly body?: string;
    readonly subject?: Subject;
    readonly url?: string;
    readonly tag?: string;
  }): Promise<void>;
}

/** `env.EVENTS`: emits one of the app's declared events (`<app>.<event>`), kept for subscribers and MCP. */
export interface Events {
  emit(event: string, payload: JsonObject, options?: { readonly subject?: Subject; readonly idempotencyKey?: string }): Promise<void>;
  /** Tells the network's edge who's subscribed to `alert_firing` and `alert_resolved` (GreptimeDB's alone), each webhook with its secret, event, arguments and end, once they change: what its own alerts are sent to. A subscription also tells it as it's made or ended. */
  subscribed(event: "alert_firing"): Promise<void>;
}

/** `env.HOOKS`: calls the hooks this app offers (`<app>.<hook>`), or the platform's own by its bare name (`reach`), answered by every app that subscribes with `onHook`. */
export interface Hooks {
  /** `subject` is whom it's answered for, where that isn't this call's (a network app's record of someone's thing). */
  collect<T extends JsonValue = JsonValue>(hook: string, about: JsonObject, options?: { readonly subject?: Subject }): Promise<Readonly<Record<string, T>>>;
  validate(hook: string, about: JsonObject): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
  mutate<T extends JsonObject = JsonObject>(hook: string, about: T): Promise<T>;
}

export interface SettingsDeclaration {
  readonly in: "settings" | "device" | "app";
  readonly component: string;
  readonly name?: string;
  readonly icon?: string;
  readonly group?: "you" | "network" | "general" | "system";
  readonly order?: number;
  readonly badge?: string;
  readonly kinds?: readonly string[];
  readonly service?: boolean;
  readonly needs?: string;
  readonly owner?: boolean;
}

export interface AppEntrypoint {
  readonly page: string;
  readonly name: string;
  readonly icon: string | null;
  readonly category?: string;
  readonly badge?: string;
}

export interface AppWidget {
  readonly name: string;
  readonly tool: string;
  readonly sizes: readonly ("2x2" | "4x2" | "4x4")[];
}

export interface InstalledApp {
  readonly name: string;
  readonly app: string;
  readonly for: Subject;
  readonly title: string;
  readonly subtitle?: string;
  readonly category: AppCategory;
  readonly icon: string | null;
  readonly code: string;
  readonly trusted: boolean;
  readonly settings?: readonly SettingsDeclaration[];
  readonly entrypoints?: readonly AppEntrypoint[];
  readonly widgets?: readonly AppWidget[];
  /** The hooks it answers (`onHook`), as `<app>.<hook>` for another app's and bare for the platform's. */
  readonly hooks: readonly string[];
  /** Whether it's in the App Library of whoever it's listed for: deployed for them, or added (`library_add`). */
  readonly library: boolean;
  /** Whether it was added to the App Store from outside the network: untrusted, and runs only for whoever's App Library has it. */
  readonly store: boolean;
}

/** Where a deployed app's code came from: a repo's address (`one::users/alice/made/git-repos/notes`), the commit, and the app's folder and ref in it. */
export interface DeploySource {
  readonly source: string;
  readonly commit: string;
  readonly path?: string;
  readonly ref?: string;
}

export interface DeployedApp {
  readonly app: string;
  readonly title: string;
  readonly subtitle?: string | null;
  readonly about?: string | null;
  readonly category?: AppCategory | null;
  readonly icon: string | null;
  readonly entrypoints: readonly AppEntrypoint[];
  readonly widgets: readonly AppWidget[];
  readonly tools: readonly string[];
  readonly trusted: boolean;
  readonly requires: Readonly<Record<string, string>>;
  readonly repo?: string | null;
  readonly fork?: string | null;
  readonly from?: DeploySource | null;
  readonly runsFor: readonly Subject[];
  /** Whether it was added to the App Store from outside the network: untrusted, and runs only for whoever's App Library has it. */
  readonly store: boolean;
}

export interface AppSkill {
  readonly uri: string;
  readonly resources: readonly { readonly uri: string }[];
}

/** `env.APPS`: calls another app's query or mutation as the same subject (or `subject` for the app's own cross-subject calls), and lists the apps installed for it. */
export interface Apps {
  call<T = JsonValue>(
    app: string,
    tool: string,
    args?: JsonObject,
    options?: { readonly idempotencyKey?: string; readonly subject?: Subject },
  ): Promise<T>;
  list(options?: { readonly subject?: Subject }): Promise<readonly InstalledApp[]>;
  /** Every deployed app across the network, with who each runs for, and whether it was added to the App Store from outside it (`store`). */
  deployed(): Promise<readonly DeployedApp[]>;
  /** Deploys the app `name` from `from`, as the caller does with `one deploy`; a `RefusedError` says why it wasn't. */
  deploy(name: string, from: DeploySource): Promise<void>;
  /** Skills exposed by the apps visible to the caller (`skill://...`), and reading a resource's text by URI. */
  skills(): Promise<readonly AppSkill[]>;
  readSkill(uri: string): Promise<string | null>;
}

/** `env.ASSETS`: the files deployed with the app (templates, fonts), as Workers' static assets. */
export interface Assets {
  fetch(input: string | URL | Request): Promise<Response>;
}

/** `env.PROGRAM`: runs programs on the machine the code runs on, each in its own process group: `output` as Deno's `Deno.Command`. */
export interface Program {
  output(
    command: string,
    options?: {
      readonly args?: readonly string[];
      readonly cwd?: string;
      readonly env?: Readonly<Record<string, string>>;
      readonly stdin?: ReadableStream<Uint8Array> | string;
      readonly signal?: AbortSignal;
    },
  ): Promise<{ readonly code: number; readonly stdout: ReadableStream<Uint8Array>; readonly stderr: ReadableStream<Uint8Array> }>;
  /**
   * Starts `command` as this app's program `name`, kept running on this machine (a server, or the person's own device
   * for a function that runs there) past the call that starts it, until `stop`, it ends, or the runtime does; a
   * program already running by that name is left as it is. It's given a free local port as `PORT`, to be reached at
   * `http://127.0.0.1:<port>`, and its standard input and output (`write`, `read`).
   */
  start(
    name: string,
    command: string,
    options?: { readonly args?: readonly string[]; readonly cwd?: string; readonly env?: Readonly<Record<string, string>> },
  ): Promise<{ readonly pid: number; readonly port: number }>;
  /** Stops the program `name` (SIGTERM to its process group), if it runs. */
  stop(name: string): Promise<void>;
  /** Gives `input` to the program `name`'s standard input. */
  write(name: string, input: Uint8Array | string): Promise<void>;
  /**
   * What the program `name` printed on its standard output since it was last read, waiting for it to print if it
   * hasn't; once it's ended and all it printed is read, its exit code and the end of its standard error.
   */
  read(name: string): Promise<{ readonly stdout: Uint8Array; readonly code?: number; readonly stderr?: string }>;
  /** This app's folder on this machine, kept across updates and removed with the app. */
  readonly folder: string;
}

/**
 * `env.DEVICES`: the devices the caller may reach (the subject's, and for a network's owner asking for it, every one),
 * and calling a tool on one of them: this app's functions that use a device's bindings, or the device's built-in tools
 * (`events_subscriptions`, `events_switch`, `load_now` and `ai-usage_read`, which the One App on a computer and `one` on a
 * server answer). Its answer, or a `RefusedError` for what the device couldn't do (`{ error }`, as a device's own tools
 * say it).
 */
export interface Devices {
  /** The person a device belongs to, or `null` where it's nobody's. */
  owner(device: string): Promise<`users/${string}` | null>;
  /**
   * The subject's devices, or with `user` every device that person signed in, each as it said it was when it last
   * connected: its name (null where it never said one), the command that ran it where a terminal did (`ptc`), and the
   * machine it runs on as `builds` names them (`macos-aarch64`).
   */
  list(options?: { readonly user?: `users/${string}` }): Promise<readonly {
    readonly id: string;
    readonly name: string | null;
    readonly os: "macos" | "ios" | "android" | "linux" | "windows" | "web";
    readonly online: boolean;
    readonly command?: string | null;
    readonly target?: string | null;
  }[]>;
  call<T = JsonValue>(device: string, tool: string, args?: JsonObject): Promise<T>;
}

/** A phone or browser to wake through its push service (`apns`, `fcm`, `webpush`), by its token there. */
export interface PushDevice {
  readonly via: "apns" | "fcm" | "webpush";
  readonly token: string;
  /** Its notification key and the X-Wing key of it (signed by it), which what's shown is sealed to. Not given, to wake it with nothing to show. */
  readonly key?: string;
  readonly xWing?: string | null;
}

/**
 * `env.PUSH`: wakes devices through their push services, which only the network's edge holds the keys to. What's shown
 * is sealed to each device's key first, so neither the edge nor a push service reads it.
 */
export interface Push {
  send(devices: readonly PushDevice[], notification?: JsonObject): Promise<{
    /** The tokens their push service says are gone. */
    readonly gone: readonly string[];
    readonly failed: readonly { readonly token: string; readonly why: string }[];
  }>;
  /** The X-Wing key in `signed`, if `key` signed it; `null` if not. */
  xWing(key: string, signed: string): Promise<string | null>;
}

/** `env.WEBHOOKS`: an address outside services post to, answered by this app's `webhook` of that name. */
export interface Webhooks {
  create(name: string): Promise<{ readonly url: string }>;
  delete(name: string): Promise<void>;
}

/** `env.NETWORK`: this network's public address and the servers acting for it. */
export interface Network {
  /** This network's public address (e.g. `https://one.example.com`), or `null` when it has none. */
  readonly address: string | null;
  /** The servers currently acting for this network, with each server's own device id if it has one. */
  servers(): Promise<readonly { readonly key: string; readonly device?: string | null; readonly name?: string | null }[]>;
  /** The network's edge, which alone holds encrypted artifacts' keys: its key and the X-Wing key it published, signed by it; `null` in a network being built, with no edge. */
  edge(): Promise<{ readonly key: string; readonly xWing: string } | null>;
  /** This server's key. */
  readonly self: string;
  /** The server the network's edge names as active, in the edge's epoch (which only rises), or `null` before it says. */
  active(): Promise<{ readonly key: string; readonly epoch: number } | null>;
  /** The network's first owner, as the bucket's `network/owner` says now (uncached), or `null` while it has none. */
  firstOwner(): Promise<`users/${string}` | null>;
  /**
   * Tells the network's edge, which keeps who owns the network too (only its owners add a server), that `owner` is added
   * or removed, as the call's caller asks (an owner's device signed the call). Throws a `RefusedError` of why the edge
   * refused. Does nothing on a network with no address.
   */
  setOwner(change: "add" | "remove", owner: `users/${string}`): Promise<void>;
}

/**
 * `env.ARTIFACTS`: every artifact's blobs by their paths in the bucket (`<artifact>/<key>`), for the apps that decide who
 * reaches what (Permissions) and that keep the whole network (Backups, Recently Deleted). Trusted apps only, which check
 * the caller first, as nothing else here does.
 */
export interface Artifacts {
  /** The paths of the blobs whose path starts with `prefix`, such as `users/alice/made/notes/7/`. */
  list(prefix: string): Promise<readonly string[]>;
  /** A page of the blobs, as R2's `list` gives it: each with its `etag`, which stays the same while the blob does. */
  list(options: { readonly prefix?: string; readonly startAfter?: string; readonly delimiter?: string; readonly cursor?: string; readonly limit?: number }): Promise<{
    readonly objects: readonly BlobObject[];
    readonly truncated: boolean;
    readonly cursor?: string;
    /** With `delimiter`, the keys' prefixes up to it, as folders. */
    readonly delimitedPrefixes: readonly string[];
  }>;
  /** Moves every blob under `from/` to the same key under `to/`, each moved once and none left behind; run again after a stop, it finishes. */
  move(from: string, to: string): Promise<void>;
  /** One blob, as an R2 bucket's are: an encrypted one as it's kept, still encrypted. */
  head(path: string): Promise<BlobObject | null>;
  get(path: string): Promise<BlobObjectBody | null>;
  put(path: string, value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string, options?: { readonly onlyIf?: { readonly etagMatches?: string; readonly etagDoesNotMatch?: string } }): Promise<BlobObject | null>;
  delete(paths: string | readonly string[]): Promise<void>;
  /** The prefixes of what the network's servers make again when it's missing (caches, built images), which a copy of the bucket leaves out. */
  readonly remade: readonly string[];
}

/**
 * `env.EDGE`: this app's own edge function (`edge/`), as a Workers service binding: `fetch` a path of it at the network's
 * address, signed as this server, which it answers only for the network's own. It's never sent again by itself, as a
 * request that changes something once mustn't be.
 */
export interface Edge {
  fetch(path: string, init?: RequestInit): Promise<Response>;
}

/** `env.USERS`: the network's users, as One Core keeps who's who. */
export interface Users {
  /** The network's first owner, who stays an owner, or `null` before it has one. */
  firstOwner(): Promise<`users/${string}` | null>;
  /**
   * Renames a user: everything of theirs moves to the new name, and their old addresses lead there, as GitHub's do;
   * the apps that hook `renamed` rename them in what they keep, and those that didn't are `unheard`. A `RefusedError`
   * for a name that's a group's or an app's. Says each stage as the call's progress.
   */
  rename(from: `users/${string}`, to: `users/${string}`): Promise<{ readonly unheard: readonly { readonly app: string; readonly why: string }[] }>;
}

/** `env.ENVIRONMENT`: what this server's environment gives the app, by the names its manifest's `environment` lists. */
export interface Environment {
  get(name: string): string;
}

/** A running container of the app, spoken to over HTTP as a Cloudflare Container's `fetch` is. */
export interface ContainerHandle {
  /** `path` is the request's path and query on the container, `/v1/sql`. */
  fetch(path: string, init?: RequestInit): Promise<Response>;
}

/**
 * `env.CONTAINER`: the app's container, built from a folder of it with a `Dockerfile` (`server/image`), whose `EXPOSE`
 * port is also given to it as `PORT`. It runs on this server on demand, started by the first `start` and stopped once
 * nobody has started it for `idle` milliseconds: each `start` of one that's up says it's used, and answers at once. Its
 * disk is gone once it stops.
 */
export interface Container {
  /** Starts it, or throws a `StatusError` of why it can't run here. */
  start(path: string, options?: { readonly env?: Readonly<Record<string, string>>; readonly memory?: number; readonly idle?: number }): Promise<ContainerHandle>;
  stop(path: string): Promise<void>;
}

/** What `env.TELEMETRY.record` takes: a number (`value`), something that took a while and ended now (`took`, in milliseconds), or a log line. */
export interface TelemetryRecord {
  readonly name: string;
  readonly attributes?: Readonly<Record<string, string | number | boolean>>;
  readonly value?: number;
  readonly took?: number;
  readonly error?: string;
  readonly time?: number;
  readonly traceId?: string;
  readonly spanId?: string;
}

/** `env.TELEMETRY`: records through the runtime's own OpenTelemetry SDK on this server, which exports them with the rest. */
export interface Telemetry {
  record(records: readonly TelemetryRecord[], attributes?: Readonly<Record<string, string>>): Promise<void>;
  query(sql: string): Promise<{ took_ms: number; results: { columns?: string[]; rows?: unknown[][] }[] }>;
}

/**
 * `env.INSPECTOR` (device only): this device's native app windows, as the renderer's inspector protocol serves them
 * (`clients/app/renderer/src/inspect.rs`). `call` is that protocol's op of the same name, its arguments as they are:
 * what the window answers, and the pictures it took (base64 PNGs, `snap` and each frame of `profile`), or a
 * `RefusedError` for what it couldn't do (nothing matches, what to tap isn't said). A device with no native window
 * answers `windows` with none.
 */
export interface Inspector {
  call(op: string, args?: JsonObject): Promise<{ readonly result: JsonObject; readonly pictures: readonly string[] }>;
}

/**
 * `env.SHELL` (device only): runs a command line as the person the One App runs as, in their session, as their own
 * shell would: `sh -c`, or `cmd.exe /c` on Windows. It reads no input and gets none of the One App's own
 * environment. Gives its exit code (-1 if it was stopped after `timeout` seconds, 60 unless given, its process
 * group, or on Windows its tree, with it) and the last 64 KB of what it printed, with how many earlier bytes were cut.
 * What it starts in the background and detaches from carries on after it.
 */
export interface Shell {
  run(
    command: string,
    options?: { readonly dir?: string; readonly timeout?: number; readonly env?: Readonly<Record<string, string>> },
  ): Promise<{ readonly exit: number; readonly stdout: string; readonly stderr: string }>;
}

/** What is at a path on a device. A folder's `files` and `bytes` count what's in it. */
export interface DeviceFile {
  /** Its path in full, `~` and relative paths resolved. */
  readonly path: string;
  readonly kind: "file" | "folder";
  readonly name: string;
  readonly mode: number | null;
  readonly files: number;
  readonly bytes: number;
}

/**
 * `env.FILES` (device only): the files of the person the One App runs as. A path is as a person gives it: `~` is
 * their home folder, a relative path is from it. What can't be done is a `RefusedError` in a person's words ("There's
 * no file or folder x on this device.").
 */
export interface Files {
  /** What's at `path`, and its bytes: a file's, or a folder's as a gzipped tar of what's in it, with modes and links. */
  read(path: string): Promise<DeviceFile & { readonly body: ReadableStream<Uint8Array> }>;
  /**
   * Writes `body`, as `read` gave it, at `path`, where nothing reads half of it. A file goes inside `path` if that's
   * an existing folder or ends in `/`, keeping its `name`; a folder goes inside an existing one too, unless
   * `trailingSlash` says the source's path ended in `/`. Gives where it went.
   */
  write(
    path: string,
    body: ReadableStream<Uint8Array>,
    options: { readonly kind: "file" | "folder"; readonly name: string; readonly mode?: number | null; readonly trailingSlash?: boolean },
  ): Promise<{ readonly path: string }>;
  /** Copies a file or folder on this device, keeping modes, by the same rules as `write` for where it goes. */
  copy(from: string, to: string): Promise<DeviceFile & { readonly from: string; readonly to: string }>;
  /** Adds `text` to the end of the file at `path`, made with its folders if it isn't there. */
  append(path: string, text: string): Promise<void>;
  /** This app's folder on this device, kept across updates and removed with the app. */
  readonly folder: string;
}

/**
 * `env.CHROME` (device only): the Google Chrome on this device, each browser one `session` with a user data dir of its
 * own in this app's folder, driven over the Chrome DevTools Protocol. A browser nobody uses is stopped after two hours,
 * its folder kept, and `launch` starts it again from it.
 */
export interface Chrome {
  /** This device's Chrome version, or `null` where Chrome isn't installed. */
  version(): Promise<string | null>;
  /**
   * Starts Chrome for `session`, hidden (`--headless=new`) or, with `headed`, as a window of its own on the person's
   * screen. A folder that's there is started from as it was; `userData`, a gzipped tar as `quit` packed it, becomes the
   * folder of one that isn't. Does nothing if it's running.
   */
  launch(session: string, options?: { readonly headed?: boolean; readonly userData?: ReadableStream<Uint8Array> }): Promise<void>;
  /** The browsers with a folder here, running or stopped (after two hours unused, or after `quit`). */
  list(): Promise<readonly { readonly session: string; readonly running: boolean; readonly created: number; readonly lastUsed: number }[]>;
  /**
   * A DevTools Protocol command, `method` with its `params`, to the page `target` (a `Target.getTargets` id) or, by
   * default, to the first page; `"browser"` is the browser itself (`Target.*`, `Browser.*`). Gives its `result`, or
   * throws what DevTools said. Each call counts as a use.
   */
  send<T = any>(session: string, method: string, params?: JsonObject, options?: { readonly target?: string }): Promise<T>;
  /**
   * Quits Chrome as a person would, so it writes everything down, and packs its user data dir without caches, its cookies
   * as DevTools gives them (session cookies too, which open on any OS), into a gzipped tar. The folder stays, with Chrome
   * stopped, until `close`.
   */
  quit(session: string): Promise<{ readonly size: number }>;
  /** The gzipped tar `quit` packed. */
  packed(session: string): Promise<ReadableStream<Uint8Array>>;
  /** Stops Chrome and removes its folder, for good. */
  close(session: string): Promise<void>;
  /** The files the browser downloaded, by name. */
  downloads(session: string): Promise<readonly string[]>;
  /** A download's text, and removes it when `remove`. */
  download(session: string, name: string, options?: { readonly remove?: boolean }): Promise<string>;
}

/** A Cua Driver tool's answer, as MCP gives it. */
export interface DesktopResult {
  readonly structuredContent?: JsonObject;
  readonly content: readonly ({ readonly type: "text"; readonly text: string } | { readonly type: "image"; readonly data: string; readonly mimeType: string })[];
  readonly isError?: boolean;
}

/**
 * `env.DESKTOP` (device only): this computer's own screen, which Cua Driver (trycua/cua, MIT) reads and acts on through
 * the OS's accessibility APIs (macOS AX, Windows UI Automation, Linux AT-SPI), run by the One App in its person's
 * session. `call` is one of its tools by its name (`list_windows`, `get_window_state`, `click`, `press_key`,
 * `get_desktop_state`, `get_screen_size`, `check_permissions`), its arguments as they are. Cua Driver counts a
 * session's later x and y by its last screenshot, so the display's pictures (`shots`), actions on the display in its own
 * pixels (`display`) and on one window (`window`) are sessions of their own; `restart` starts the session again, as
 * after the person allows a permission. A tool's own error is `isError`, not a throw.
 */
export interface Desktop {
  call(tool: string, args?: JsonObject, options?: { readonly session?: "display" | "window" | "shots"; readonly restart?: boolean }): Promise<DesktopResult>;
  /** Opens the macOS System Settings pane at `link` (`x-apple.systempreferences:...`); whether it opened. */
  openSettings(link: string): Promise<boolean>;
  /** Whether a password field has the focus, where macOS keeps a program from typing into it (secure event input). */
  secureInput(): Promise<boolean>;
  /** Streams the screen as live video to the viewer whose SDP `offer` is in `request`, by the `sender` program (WebRTC's `sender`) and the ICE servers; gives the screen's SDP answer. */
  stream(request: JsonObject): Promise<{ readonly answer: string }>;
}

/**
 * `env.ACCESSIBILITY` (device only): this phone's screen, as Android's AccessibilityService sees and touches it, once
 * its person turns it on in Settings → Accessibility (Android 11 and later). Throws a `RefusedError` saying what's
 * missing, or what it can't do (a phone has no pointer: `move` refuses; `type` refuses a password field).
 */
export interface Accessibility {
  /** Its size in pixels, whether the service is on, and whether it's a TV, which its remote's D-pad drives. */
  screen(): Promise<{ readonly width: number; readonly height: number; readonly on: boolean; readonly tv: boolean }>;
  /** `screenshot` gives a PNG (base64); any other action of Computer Use's gives what it did, in a few words. */
  perform(action: string, inputs?: JsonObject): Promise<{ readonly png?: string; readonly done?: string }>;
}

/** A program an app brings for a device's own system: a build the device fetches from `url`, checks against `sha256`, and runs as `program` in it. */
export interface McpBuild {
  readonly url: string;
  readonly sha256: string;
  readonly program: string;
}
/**
 * `env.MCP` (device only): a helper the app brings, run on this device as an MCP server over stdio: fetched and checked
 * once, started when first called and stopped once unused. It is how an app reaches what only the device's system
 * gives (a Mac's Calendars, Contacts, Reminders), as a small signed app of its own that the system asks the person
 * about. `call` is one of its tools by name: its `structuredContent.result`, or a `RefusedError` with the text of its error.
 */
export interface Mcp {
  call<T = JsonValue>(server: McpBuild, tool: string, args?: JsonObject): Promise<T>;
}
/** A Vault item's secret field as it's kept: sealed, so only what may use it opens it, and what tells its value from another. */
export interface SealedSecret {
  readonly sealed: string;
  readonly length: number;
  /** The first 8 hex of the value's SHA-256. */
  readonly sha256: string;
}

/** A Vault item's secret field to use, by the item's artifact (`<owner>/made/vault/<id>`), its name and what's kept of it. */
export interface KeptSecret {
  readonly item: string;
  readonly field: string;
  readonly sealed: string;
}

/**
 * `env.SECRETS` (the Vault's): seals Vault items' secret fields and uses them, so no app's code holds one. A person's
 * item is sealed to their own devices, which alone open it; a group's or the network's to the network's edge, for the
 * sites `hosts` it may go to. A use happens where the secret opens: on one of its person's devices, or at the edge for
 * a call its person's device signed or a job they allowed while they're away (Sign In & Security's `vault_use`), and is
 * otherwise a `StatusError` `permission_denied` with reason `VAULT_AWAY`. Each answers what it made, never a secret.
 */
export interface Secrets {
  /**
   * A value its person's device sealed to the edge (an input of `format: "edge"`) that it signed as not secret
   * (`secret: false` beside it in the call), given back as it is, to keep where it's shown. One it didn't is refused.
   */
  seal(item: string, fields: Readonly<Record<string, { readonly typed: string; readonly secret: false }>>, hosts: readonly string[]): Promise<Readonly<Record<string, { readonly value: string }>>>;
  /**
   * Seals `fields` for the item `item` and its sites: a value given, one its person's device sealed to the edge as they
   * typed it (`typed`, an input of `format: "edge"`, which no server opens), one sealed already (for another of its
   * sites, or for the item `from`, as a sign-in's tokens move), or `{ random: 32 }`, an AES-256 key made where it's sealed.
   */
  seal(
    item: string,
    fields: Readonly<Record<string, string | { readonly typed: string } | { readonly sealed: string; readonly from?: string } | { readonly random: 32 }>>,
    hosts: readonly string[],
  ): Promise<Readonly<Record<string, SealedSecret>>>;
  /** A secret, kept or given as its value, sealed to the device `to` for `handle`, which alone opens it (`env.DEVICE.open`): base64. */
  handOver(secret: KeptSecret | { readonly value: string }, to: { readonly device: string; readonly xWing: string; readonly handle: string }): Promise<string>;
  /** A JSON Web Token with `claims`, signed with RS256 by the private key `key`. */
  jwt(key: KeptSecret, claims: JsonObject): Promise<string>;
  /** `data` encrypted with AES-256-GCM by the key `key`, bound to `aad` (its 12-byte IV, its 16-byte tag, then it), or opened. */
  crypt(what: "encrypt" | "decrypt", key: KeptSecret, data: ArrayBuffer, aad: string): Promise<ArrayBuffer>;
  /**
   * An OAuth token request (RFC 6749 4.1.3) to `url` with `form`, and `secret` (a client secret) filled in, sent from
   * where it opens. Gives the service's answer: its tokens sealed for the item `item` and `hosts`, how long they last
   * and the claims of its ID token, or its `error`.
   */
  token(
    item: string,
    request: {
      readonly url: string;
      readonly form: Readonly<Record<string, string>>;
      readonly secret?: Readonly<Record<string, KeptSecret>>;
      readonly hosts: readonly string[];
    },
  ): Promise<{
    readonly status: number;
    readonly error?: string;
    readonly sealed?: Readonly<Record<string, SealedSecret>>;
    readonly expiresIn?: number;
    readonly claims?: JsonObject;
    readonly unproven?: string;
  }>;
  /**
   * A web request with the item `item`'s `fields` (each sealed, or a value that isn't secret) filled in where it says
   * `{{field}}`: in the URL, a header or a text body (as JSON string text in a JSON body), made where they open, only to
   * the sites each secret was sealed for. Gives what the site said, any secret it said back blotted out, and `unproven`:
   * why a secret was opened for nobody's asking, where one was.
   */
  fetch(
    item: string,
    fields: Readonly<Record<string, { readonly sealed: string } | { readonly value: string }>>,
    request: {
      readonly url: string;
      readonly method?: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: string;
      readonly body_base64?: string;
      readonly timeout?: number;
    },
  ): Promise<{ readonly response: Response; readonly unproven: string | null }>;
}

/** `env.DEVICE` (device only): the device this runs on. */
export interface ThisDevice {
  readonly name: string;
  readonly os: "macos" | "ios" | "android" | "linux" | "windows" | "web";
  /** The key (X-Wing) the Vault seals a secret to this device with, which only this device opens. */
  readonly sealingKey: string;
  /** Opens a secret the Vault sealed to this device for `handle`. */
  open(sealed: string, handle: string): Promise<string>;
}

/** An app as `env.RUNTIME` finds it for a subject: the build a server has of it. */
export interface RuntimeApp {
  /** The artifact the app was deployed from, `<owner>/made/<app>`; who may deploy it is who may look into it. */
  readonly artifact: string;
  /** The build that server has, `<commit>.<generation>`, or `null` where it's only described there. */
  readonly build: string | null;
  readonly trusted: boolean;
  /** Whether the app says it's `sensitive`: what it's given and keeps are secrets. */
  readonly sensitive: boolean;
}

/**
 * `env.RUNTIME`: the runtime's own view of an app's calls on a server, as observer_cli, Logger and `recon_trace` were of
 * the BEAM's. It shows only calls running for `subject` (what a call was given is its subject's); the caller's right
 * to look is the app's to check first. `server` is a server's name or key; left out, one that runs the app, and the
 * answer says which. An untrusted app's isolate is in its own process, and these look into it there.
 */
export interface Runtime {
  /** The app `name` as `subject` has it (its own, else its group's or the network's), or `null`. */
  app(name: string, subject: Subject): Promise<RuntimeApp | null>;
  /** The app's isolates running for `subject`, the top by `sort`, each with the calls in flight, and the databases they hold. */
  isolates(options: {
    readonly app: string;
    readonly subject: Subject;
    readonly server?: string;
    readonly sort: "memory" | "cpu" | "queued";
    readonly top: number;
  }): Promise<{
    readonly server: string;
    readonly count: number;
    readonly isolates: readonly {
      readonly id: string;
      /** The Actor class or the app's module it runs, if any. */
      readonly name: string | null;
      /** Heap bytes. */
      readonly memory: number;
      /** Milliseconds of CPU it has used. */
      readonly cpu: number;
      /** Calls in flight, and turns waiting behind them. */
      readonly calls: number;
      readonly queued: number;
      /** `<module>.<function>` of the call that's running, as the app wrote them. */
      readonly current_function: string | null;
    }[];
    readonly databases: readonly { readonly subject: Subject; readonly holder: string; readonly size: number }[];
  }>;
  /** Follows what the app's calls for `subject` say to `console`, every level from debug up. One follow for each follower and app. */
  follow(options: {
    readonly app: string;
    readonly subject: Subject;
    readonly server?: string;
    readonly follower: Subject;
    readonly minutes: number;
    readonly lines: number;
    readonly wait: number;
    readonly stop?: boolean;
  }): Promise<{ readonly server: string; readonly lines: readonly string[]; readonly ended: string | null; readonly until: string | null }>;
  /** Traces calls of `module`'s exported `function` (or all of the module's), for `calls` calls or `seconds`: arguments, and the answer or what it threw. */
  trace(options: {
    readonly app: string;
    readonly subject: Subject;
    readonly server?: string;
    readonly module: string;
    readonly function?: string;
    readonly calls: number;
    readonly seconds: number;
  }): Promise<{ readonly server: string; readonly lines: readonly string[]; readonly calls: number; readonly ended: string | null }>;

  /** Whether this server (or `server`, a name or key) can make the wall untrusted apps run behind, and what it lacks if not. */
  wall(server?: string): Promise<{ readonly server: string; readonly lacks: string | null }>;
}

/** Bytes accepted by `env.IMAGES`: a host stream from `BLOBS`/`FETCH`/`ASSETS`, or in-memory bytes. */
export type ImageSource = ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer;

export type ImageFormat = "image/jpeg" | "image/png" | "image/webp";

/** Metadata from `env.IMAGES.info(source)`: dimensions for a photo, or per-page text detection for a PDF. */
export type ImageInfoResponse =
  | {
      readonly format: ImageFormat;
      readonly width: number;
      readonly height: number;
      readonly fileSize: number;
    }
  | {
      readonly format: "application/pdf";
      readonly fileSize: number;
      readonly pages: readonly { readonly typed: boolean }[];
    };

export interface ImageInputOptions {
  /** PDF page to rasterize, 0-based (default 0). */
  readonly page?: number;
  /** Long side in pixels to rasterize a PDF page at, before transforms (default 1600). */
  readonly render?: number;
}

export interface ImageTransform {
  /** Target width in pixels. */
  readonly width?: number;
  /** Target height in pixels. */
  readonly height?: number;
  /** How to fit within width/height: `"scale-down"` (default, never enlarges), `"contain"` (scales up or down preserving aspect ratio), `"cover"`, `"crop"`, or `"pad"`. */
  readonly fit?: "scale-down" | "contain" | "cover" | "crop" | "pad";
  /** Fractional crop region `[0..1]` from the top-left. */
  readonly crop?: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
  /** Clockwise rotation in degrees. */
  readonly rotate?: 0 | 90 | 180 | 270;
}

export interface ImageDrawOptions {
  readonly top?: number;
  readonly left?: number;
  readonly bottom?: number;
  readonly right?: number;
  /** Overlay opacity from 0 to 1 (default 1). */
  readonly opacity?: number;
}

export interface ImageDrawRect {
  /** Fractional rectangle `[0..1]` from top-left to fill. */
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  /** Hex fill color (default `"#373737"`). */
  readonly fill?: string;
}

export interface ImageOutputOptions {
  /** Output MIME type (default `"image/jpeg"`). */
  readonly format?: ImageFormat;
  /** JPEG quality 1-100 (default 85). */
  readonly quality?: number;
}

export interface ImageTransformationResult {
  /** The encoded output as a host stream (never enters V8 unless read). */
  image(): ReadableStream<Uint8Array>;
  /** A `Response` whose body streams the output from the host, with its `content-type`. */
  response(): Response;
  /** Output MIME type (`"image/jpeg"`, `"image/png"`, `"image/webp"`, or `"application/pdf"`). */
  contentType(): string;
  /** Output width in pixels (0 for PDFs). */
  readonly width: number;
  /** Output height in pixels (0 for PDFs). */
  readonly height: number;
}

export interface ImageTransformer {
  transform(options: ImageTransform): ImageTransformer;
  draw(overlay: ImageSource | ImageTransformer, options?: ImageDrawOptions): ImageTransformer;
  draw(rect: ImageDrawRect): ImageTransformer;
  output(options?: ImageOutputOptions): Promise<ImageTransformationResult>;
}

/** `env.IMAGES`: native image and PDF rasterizer, following Cloudflare Workers' Images binding. */
export interface Images {
  /** Inspects a photo's dimensions and format, or a PDF's pages (whether each has text or is only a scan). */
  info(source: ImageSource): Promise<ImageInfoResponse>;
  /** Opens a photo (JPEG, PNG or WebP, auto-oriented from EXIF) or a PDF page for chained transforms and output. */
  input(source: ImageSource, options?: ImageInputOptions): ImageTransformer;
  /** Joins JPEG photos into one PDF, one A4-wide page per photo. */
  pdf(pages: readonly ImageSource[]): Promise<ImageTransformationResult>;
}

export interface Bindings<D extends Actor<any> = Actor> {
  // Anywhere.
  readonly DB: Database<D>;
  readonly BLOBS: Blobs;
  readonly FETCH: Fetch;
  readonly IMAGES: Images;
  readonly APPS: Apps;
  readonly ASSETS: Assets;
  readonly SECRETS: Secrets;
  // Servers only.
  readonly AI: Ai;
  readonly NOTIFY: Notify;
  readonly EVENTS: Events;
  readonly HOOKS: Hooks;
  readonly PROGRAM: Program;
  readonly DEVICES: Devices;
  readonly WEBHOOKS: Webhooks;
  readonly NETWORK: Network;
  readonly RUNTIME: Runtime;
  readonly ARTIFACTS: Artifacts;
  readonly ENVIRONMENT: Environment;
  readonly CONTAINER: Container;
  readonly TELEMETRY: Telemetry;
  readonly PUSH: Push;
  readonly EDGE: Edge;
  readonly USERS: Users;
  // Devices only.
  readonly INSPECTOR: Inspector;
  readonly CHROME: Chrome;
  readonly DESKTOP: Desktop;
  readonly ACCESSIBILITY: Accessibility;
  readonly SHELL: Shell;
  readonly FILES: Files;
  readonly MCP: Mcp;
  readonly DEVICE: ThisDevice;
}

export type BindingName = keyof Bindings;
export type DeviceBinding = "INSPECTOR" | "CHROME" | "DESKTOP" | "ACCESSIBILITY" | "SHELL" | "FILES" | "MCP" | "DEVICE";
/**
 * Where a function runs is where its bindings are: here if this peer has all of them, else on the one peer that does
 * (a device with the device's own, called directly), else on the active server. A device has these and a device's own
 * (and `BLOBS`, which it asks its server for); a server has all the rest.
 */
export type PortableBinding = "FETCH" | "IMAGES" | "APPS" | "ASSETS";

/** The bindings a function uses, by name: `Env<"DB" | "AI">`, or `Env<"DB", Board>` for the app's own `Actor`. */
export type Env<K extends BindingName = never, D extends Actor<any> = Actor> = { readonly [P in K]: Bindings<D>[P] };

// A call's context and errors.

export interface CallContext {
  /** Who this call runs for; `null` for housekeeping. */
  readonly subject: Subject | null;
  readonly caller: Caller;
  /** Aborts when the call is cancelled or runs out of time. */
  readonly signal: AbortSignal;
  /** MCP progress: what a long call is doing now. */
  progress(message: string): void;
  /** MCP elicitation: asks the person for what `requestedSchema` describes, and waits for their answer. */
  elicit<const S extends ObjectSchema = EmptyObjectSchema>(
    message: string,
    requestedSchema?: S,
  ): Promise<{ readonly action: "accept" | "decline" | "cancel"; readonly content?: InferSchema<S> }>;
  /** Tells clients to ask the app's queries again (only those named), where no write to `env.DB` says so. */
  changed(queries?: readonly string[]): void;
  /** Work that finishes after the answer, as Workers' `ctx.waitUntil`. */
  waitUntil(promise: Promise<unknown>): void;
  /** Whether the caller owns `subject` (e.g. `"network"` for owner-only settings and admin actions). */
  owns(subject: Subject): Promise<boolean>;
}

/** A refusal for what the caller asked or may do, which isn't a server error. */
export declare class RefusedError extends Error {
  readonly name: "RefusedError";
  /** Where it's no access (`BLOBS.open`), how its caller is told: `permission_denied`, `NO_ACCESS`. */
  readonly code?: "permission_denied";
  readonly reason?: "NO_ACCESS";
  constructor(message: string);
}

/** An AIP-193 error a caller may retry, such as a device that's asleep. */
export declare class StatusError extends Error {
  readonly name: "StatusError";
  readonly code: "unavailable" | "deadline_exceeded" | "resource_exhausted" | "failed_precondition" | "permission_denied";
  readonly reason: string;
  constructor(options: { readonly code: StatusError["code"]; readonly reason: string; readonly message: string });
}

/** A tool's answer with pictures after it, as MCP's content: `structuredContent`, then an image block for each. */
export declare class ToolResult<T extends JsonObject = JsonObject> {
  readonly structuredContent: T;
  readonly images: readonly { readonly data: string; readonly mimeType: string }[];
  constructor(structuredContent: T, images: readonly { readonly data: string; readonly mimeType: string }[]);
}

// `query` and `mutation`: every exported one is an MCP tool, unless `internal`.

type Exposure =
  | { readonly internal?: false; readonly description: string }
  | { readonly internal: true; readonly description?: string };

/**
 * What a query or mutation's handler is given and answers. A handler that answers bytes (a file, a picture) returns a
 * `Response`, whose body streams from the host when it came from `env.BLOBS`, `env.FETCH` or `env.ASSETS`.
 */
type Definition<Args extends ObjectSchema, Result, B extends BindingName, D extends Actor<any>> =
  Exposure & {
    /** The tool's name where its export's can't be it, such as `delete`. */
    readonly name?: string;
    readonly args: Args;
    readonly returns?: ObjectSchema;
    /** What an untrusted app's function reaches. */
    readonly permissions?: readonly Permission[];
    /** Whether a sharing link's holder may call it. */
    readonly byLink?: boolean;
    readonly taskSupport?: "optional" | "required";
    readonly handler: (args: InferSchema<Args>, env: Env<B, D>, ctx: CallContext) => Result | Promise<Result>;
  };

export type QueryDefinition<Args extends ObjectSchema, Result, B extends BindingName, D extends Actor<any>> =
  Definition<Args, Result, B, D> & {
    /** Seconds a client takes its answer as fresh, as HTTP's `Cache-Control: max-age`, where time changes it. */
    readonly maxAge?: number;
    /** A call nobody waits on (a device's own refresh), which doesn't keep a sleeping server awake. */
    readonly background?: boolean;
    /** An answer a device mustn't keep, such as what an encrypted item holds. */
    readonly noStore?: boolean;
  };

export type MutationDefinition<Args extends ObjectSchema, Result, B extends BindingName, D extends Actor<any>> =
  Definition<Args, Result, B, D> & {
    /** Asked again, it does what it did: MCP's `idempotentHint`. */
    readonly idempotent?: boolean;
    /** The queries whose answers it may change, as TanStack Query's `invalidateQueries`; all of them if left out. */
    readonly changes?: readonly string[];
  };

/** What `query` and `mutation` give: a screen calls it as a function. */
export interface QueryHandle<Args extends ObjectSchema, Result> {
  readonly kind: "query";
  (args: InferSchema<Args>): Promise<Awaited<Result>>;
}

export interface MutationHandle<Args extends ObjectSchema, Result> {
  readonly kind: "mutation";
  (args: InferSchema<Args>): Promise<Awaited<Result>>;
}

/** A query only reads. Clients keep its answers and ask again when a mutation or `ctx.changed` says they changed. */
export declare function query<
  const Args extends ObjectSchema = EmptyObjectSchema,
  Result = unknown,
  const B extends BindingName = never,
  D extends Actor<any> = Actor,
>(definition: QueryDefinition<Args, Result, B, D>): QueryHandle<Args, Result>;

/** A mutation changes something. */
export declare function mutation<
  const Args extends ObjectSchema = EmptyObjectSchema,
  Result = unknown,
  const B extends BindingName = never,
  D extends Actor<any> = Actor,
>(definition: MutationDefinition<Args, Result, B, D>): MutationHandle<Args, Result>;

// Schedules, events, hooks and webhooks. They run on servers.
//
// One with `permissions` is housekeeping: it runs once, with no subject, and its permissions are listed to the
// network's owners. One without runs once for each subject with data, as that subject (for an app whose data is the
// network's, once, as the network).

interface TriggerOptions {
  readonly description?: string;
  readonly permissions?: readonly Permission[];
}

export interface Trigger {
  readonly kind: "schedule" | "event" | "hook" | "webhook";
}

/** Runs on a schedule, as a Workers Cron Trigger: `cron` is a 5-field cron expression, in UTC. */
export declare function schedule<const B extends BindingName = never, D extends Actor<any> = Actor>(
  definition: TriggerOptions & {
    readonly cron: string;
    readonly description: string;
    readonly handler: (env: Env<B, D>, ctx: CallContext) => void | Promise<void>;
  },
): Trigger;

/** Runs for each `<app>.<event>` it subscribes to, at least once. */
export declare function onEvent<Payload extends JsonObject = JsonObject, const B extends BindingName = never, D extends Actor<any> = Actor>(
  definition: TriggerOptions & {
    readonly event: `${string}.${string}`;
    readonly handler: (payload: Payload, env: Env<B, D>, ctx: CallContext) => void | Promise<void>;
  },
): Trigger;

/** Answers a platform or app hook (`"renamed"`, `"agent_files"`, `"google-account.scopes"`). */
export declare function onHook<About extends JsonObject = JsonObject, Result = unknown, const B extends BindingName = never, D extends Actor<any> = Actor>(
  definition: TriggerOptions & {
    readonly hook: string;
    readonly handler: (about: About, env: Env<B, D>, ctx: CallContext) => Result | Promise<Result>;
  },
): Trigger;

/** Answers what an outside service posts to the address `env.WEBHOOKS.create(name)` gave, as a Workers `fetch` handler. */
export declare function webhook<const B extends BindingName = never, D extends Actor<any> = Actor>(
  definition: TriggerOptions & {
    readonly name: string;
    readonly handler: (request: Request, env: Env<B, D>, ctx: CallContext) => Response | Promise<Response>;
  },
): Trigger;

// The app.

export type AppCategory =
  | "Connectors"
  | "Privacy & Security"
  | "Data"
  | "AI"
  | "Agent tools"
  | "Devices"
  | "Developer tools"
  | "Utilities"
  | "Admin";

/** Every category, in the order a Home Screen's App Library and the App Store show them. */
export declare const CATEGORIES: readonly AppCategory[];

export interface EventDeclaration {
  readonly name: string;
  readonly description: string;
  /** What a subscriber filters by. */
  readonly filter?: ObjectSchema;
  readonly payload: ObjectSchema;
  readonly delivery?: readonly ("poll" | "webhook")[];
  /** The payload's field that says where it happened, and who did it, for a notification. */
  readonly place?: string;
  readonly author?: string;
}

export interface HookDeclaration {
  readonly name: string;
  readonly kind: "collect" | "validate" | "mutate";
  readonly description: string;
  /** Whether an untrusted app may answer it too. */
  readonly untrusted?: boolean;
}

export interface AppManifest {
  readonly name: string;
  readonly title: string;
  readonly subtitle: string;
  readonly about: string;
  readonly category: AppCategory;
  readonly icon: string;
  /** Whose data it keeps: each subject's (the default), or the network's, in one database. */
  readonly own?: "subject" | "network";
  /** Its database's schema, applied in order, once each (SQLite's `user_version` counts them). */
  readonly migrations?: readonly string[];
  /** Its own `Actor` class, for `alarm()` and RPC methods over its database. */
  readonly database?: abstract new (ctx: ActorState, env: any) => Actor<any>;
  /** Whether what it keeps for someone (its database, its own artifact and what it makes) is encrypted, with the keys of its own artifact (`true`) or of one it makes (`"made/<app>/…"`, as the Vault's `"made/vault/items"`). */
  readonly encrypted?: boolean | string;
  readonly sensitive?: boolean;
  /** The server environment variables it needs, and what for: read with `env.ENVIRONMENT.get(name)`. */
  readonly environment?: Readonly<Record<string, string>>;
  /** The apps it needs, and what for. */
  readonly requires?: Readonly<Record<string, string>>;
  readonly events?: readonly EventDeclaration[];
  readonly hooks?: readonly HookDeclaration[];
  readonly widgets?: readonly { readonly name: string; readonly query: QueryHandle<any, any>; readonly sizes: readonly ("2x2" | "4x2" | "4x4")[] }[];
  readonly badge?: QueryHandle<any, { readonly count: number }>;
  readonly menuBarExtra?: { readonly icon: string; readonly route: string };
  readonly settings?: readonly SettingsDeclaration[];
}

export declare function defineApp(manifest: AppManifest): AppManifest;

// Screens: SolidStart file routes in `client/routes/`, each an MCP Apps tool. A route exports `description`, `args`
// for its `[param]`s and inputs, `tool` where it is the screen of one of the app's queries or mutations (the tool
// keeps its name and shows this page), and its component as default. A layout route (`receipts.tsx` beside `receipts/`)
// draws `props.children` where the child route goes. Navigation, scanning and the rest are the UI library's (`ui`).

/** What a route's component is given, as SolidStart's `RouteSectionProps`. */
export interface RouteSectionProps<Args extends ObjectSchema = EmptyObjectSchema> {
  readonly params: InferSchema<Args>;
  readonly children?: unknown;
}
