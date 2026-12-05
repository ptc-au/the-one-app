// The One App V8 runtime app model (`core/runtime`).
// Every bit of I/O goes through `env` or `ctx`, recorded by the runtime so replay and the model checker control
// time, randomness, and every external answer.

// ---------------------------------------------------------------------------
// Plain data & JSON Schema (MCP inputSchema / outputSchema with TS inference)
// ---------------------------------------------------------------------------

/** Data that crosses the wire or persists in state: structured-cloneable plain values, no functions or classes. */
export type Plain =
  | null
  | boolean
  | number
  | bigint
  | string
  | readonly Plain[]
  | { readonly [key: string]: Plain | undefined };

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

// ---------------------------------------------------------------------------
// Callers, Subjects, Permissions & Placement
// ---------------------------------------------------------------------------

/** Who the call runs for. Explicit on every call; nothing hidden in process state. */
export type Subject =
  | `users/${string}`
  | `groups/${string}`
  | "network"
  | `links/${string}`;

/** Who initiated the call. Housekeeping runs with no subject and declared permissions. */
export type Caller =
  | { readonly kind: "person"; readonly user: `users/${string}`; readonly device?: string }
  | { readonly kind: "link"; readonly id: `links/${string}`; readonly token: string }
  | { readonly kind: "housekeeping"; readonly permissions: readonly Permission[] }
  | { readonly kind: "app"; readonly app: string; readonly onBehalfOf: Subject | null };

/**
 * Declared permission for untrusted apps and housekeeping tasks.
 * Untrusted apps run in their own OS process/isolate behind the wall and can only reach declared permissions.
 * Housekeeping tasks declare their permissions so network owners can inspect them.
 */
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

/** Where a function may run. The app chooses; no clever auto-placement. */
export type Placement = "device" | "server" | "smart";

// ---------------------------------------------------------------------------
// SQLite / Actor (Cloudflare Durable Object surface)
// ---------------------------------------------------------------------------

export type SqlStorageValue = ArrayBuffer | Uint8Array | string | number | null;

export interface SqlStorageCursor<Row extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>
  extends Iterable<Row> {
  readonly columnNames: readonly string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
  next(): IteratorResult<Row, undefined>;
  toArray(): Row[];
  one(): Row;
  raw<U extends SqlStorageValue[] = SqlStorageValue[]>(): IterableIterator<U>;
}

/** Cloudflare Durable Object `SqlStorage` surface over SQLite. Synchronous within a turn. */
export interface SqlStorage {
  exec<Row extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: SqlStorageValue[]
  ): SqlStorageCursor<Row>;
  readonly databaseSize: number;
}

export interface ActorId {
  readonly name?: string;
  toString(): string;
  equals(other: ActorId): boolean;
}

export interface ActorStorage {
  readonly sql: SqlStorage;
  transactionSync<T>(closure: () => T): T;
  transaction<T>(closure: () => Promise<T>): Promise<T>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface ActorState {
  readonly id: ActorId;
  readonly storage: ActorStorage;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  waitUntil(promise: Promise<unknown>): void;
  /** Recorded epoch milliseconds (as Date.now). */
  now(): number;
  /** Recorded epoch nanoseconds as BigInt. */
  time(): bigint;
  /** Recorded PRNG in [0, 1). */
  random(): number;
  /** Recorded random bytes. */
  randomBytes(length: number): Uint8Array;
}

/**
 * Long-lived stateful entity with its own SQLite storage, alarms, and RPC methods.
 * Follows the Cloudflare Durable Object surface. One holder per id (lease managed by the runtime).
 */
export declare abstract class Actor<E extends Partial<AllBindings> = Env<never>> {
  protected readonly ctx: ActorState;
  protected readonly env: E;
  constructor(ctx: ActorState, env: E);
  /** Fired by the runtime when `ctx.storage.setAlarm(...)` becomes due. */
  alarm?(): void | Promise<void>;
  /** Optional hook when an actor moves to a new code version between messages. */
  upgrade?(previousVersion: string): void | Promise<void>;
}

type ActorMethods<A extends Actor<any>> = {
  [K in keyof A as K extends "ctx" | "env" | "alarm" | "upgrade"
    ? never
    : A[K] extends (...args: any[]) => any
      ? K
      : never]: A[K] extends (...args: infer P) => infer R
    ? (...args: P) => Promise<Awaited<R>>
    : never;
};

export type ActorStub<A extends Actor<any>> = ActorMethods<A> & {
  readonly id: ActorId;
  readonly name?: string;
};

export interface ActorNamespace<A extends Actor<any> = Actor<any>> {
  idFromName(name: string): ActorId;
  idFromString(id: string): ActorId;
  newUniqueId(): ActorId;
  get(id: ActorId): ActorStub<A>;
  getByName(name: string): ActorStub<A>;
}

// ---------------------------------------------------------------------------
// Bindings (`Env<...>`) — every capability today's 61 apps need
// ---------------------------------------------------------------------------

/** App's SQLite database (backed by a leased Database Actor). */
export interface DbBinding {
  readonly sql: SqlStorage;
  /** Runs `fn` in an atomic SQLite transaction, applying `schema` migrations once if provided. */
  transaction<T>(fn: (sql: SqlStorage) => T, options?: { readonly schema?: readonly string[] }): Promise<T>;
  /** Runs a write with an explicit idempotency key (required for the second write in multi-DB mutations). */
  idempotent<T>(key: string, fn: (sql: SqlStorage) => T): Promise<T>;
}

export interface BlobHead {
  readonly size: number;
  readonly etag: string;
}

export interface BlobEntry {
  readonly data: Uint8Array;
  readonly etag: string;
}

export interface ArtifactHandle {
  readonly name: string;
  read(path: string): Promise<BlobEntry | null>;
  readText(path: string): Promise<{ readonly text: string; readonly etag: string } | null>;
  write(path: string, data: Uint8Array | string): Promise<"ok" | "exists">;
  replace(path: string, etag: string, data: Uint8Array | string): Promise<"ok" | "changed">;
  update(path: string, change: (current: Uint8Array | null) => Uint8Array): Promise<void>;
  list(prefix?: string): Promise<readonly string[]>;
  head(path: string): Promise<BlobHead | null>;
  remove(path: string): Promise<void>;
}

/** App's own artifact storage plus creating and reaching shared artifacts. */
export interface BlobsBinding extends ArtifactHandle {
  /** Creates a new artifact owned by `ctx.subject` under `id` (e.g. `users/alice/made/<app>/<id>`). */
  make(id: string): Promise<ArtifactHandle>;
  /** Opens a shared artifact if both the caller and this app hold `relation`. Throws `RefusedError` if denied. */
  reach(name: string, relation?: "viewer" | "editor" | "owner"): Promise<ArtifactHandle>;
  /** Checks whether `reach(name, relation)` would succeed without throwing. */
  reaches(name: string, relation?: "viewer" | "editor" | "owner"): Promise<boolean>;
}

export interface FetchVaultOptions {
  /** Vault item slug or id; the edge injects the secret/OAuth token without exposing it to the app. */
  readonly vault?: string;
  /** Account hint when the Vault item holds multiple accounts (e.g. Google). */
  readonly account?: string;
  /** Forward on behalf of the calling app (OAuth on-behalf-of flow). */
  readonly onBehalfOf?: string;
  /** Query string parameters appended to the URL. */
  readonly query?: Readonly<Record<string, string | number | boolean | readonly string[] | undefined>>;
}

/** Recorded HTTP fetch; with `{ vault }`, the network edge injects secrets so app code never sees them. */
export type FetchBinding = (
  input: string | URL | Request,
  init?: RequestInit & FetchVaultOptions,
) => Promise<Response>;

export interface AiChatMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content:
    | string
    | readonly (
        | { readonly type: "text"; readonly text: string }
        | { readonly type: "image_url"; readonly image_url: { readonly url: string } }
      )[];
}

export interface AiChatRequest {
  readonly messages: readonly AiChatMessage[];
  readonly responseFormat?: { readonly type: "json_object" | "json_schema"; readonly json_schema?: JsonObject };
  readonly temperature?: number;
  readonly maxTokens?: number;
}

export interface AiChatResponse {
  readonly content: string;
  readonly usage?: { readonly promptTokens: number; readonly completionTokens: number };
}

/** AI Gateway binding (`<provider>/<model>`), billed to the network's or person's Vault key. */
export interface AiBinding {
  chat(model: `${string}/${string}`, request: AiChatRequest): Promise<AiChatResponse>;
}

/** Push and in-app notifications (`notifications` app / wake). */
export interface NotifyBinding {
  send(notification: {
    readonly title: string;
    readonly body?: string;
    readonly subject?: Subject;
    readonly url?: string;
    readonly tag?: string;
  }): Promise<void>;
  wake(deviceKey: string): Promise<{ readonly woken: boolean }>;
}

/** Durable event emission (`<app>.<event>`), stored for MCP Events and `onEvent` subscribers. */
export interface EventsBinding {
  emit(event: string, payload: JsonObject): Promise<void>;
}

/** Invoke offered hooks (`collect`, `validate`, `mutate`). */
export interface HooksBinding {
  collect<T extends JsonValue = JsonValue>(hook: string, about: JsonObject): Promise<Readonly<Record<string, T>>>;
  validate(hook: string, about: JsonObject): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
  mutate<T extends JsonObject = JsonObject>(hook: string, about: T): Promise<T>;
}

export interface AppCallOptions {
  readonly subject?: Subject;
  readonly onBehalfOf?: string;
  /** Required when a mutation writes to two databases / external apps so retries are safe. */
  readonly idempotencyKey?: string;
}

export interface InstalledAppInfo {
  readonly name: string;
  readonly app: string;
  readonly for: Subject;
  readonly title: string;
  readonly subtitle?: string;
  readonly category: AppCategory;
  readonly icon: string | null;
  readonly trusted: boolean;
}

/** Call other apps' exposed queries and mutations, and inspect installed/deployed apps. */
export interface AppsBinding {
  call<T = JsonValue>(app: string, fn: string, args?: JsonObject, options?: AppCallOptions): Promise<T>;
  list(): Promise<readonly InstalledAppInfo[]>;
  deployed(): Promise<readonly InstalledAppInfo[]>;
}

/** Fast host-side concurrent key-value table shared across threads/isolates (replaces ETS / persistent_term). */
export interface TableBinding {
  get<T extends Plain = Plain>(table: string, key: string): T | null;
  put(table: string, key: string, value: Plain): void;
  delete(table: string, key: string): void;
}

/** Load a compiled Wasm module bundled with the app (V8 on servers, wasmtime Pulley on iOS). */
export interface WasmBinding {
  load(path: string): Promise<WebAssembly.Module>;
}

/** Read static assets deployed with the app (templates, spreadsheets, fonts). */
export interface FilesBinding {
  read(path: string): Promise<Uint8Array>;
  text(path: string): Promise<string>;
}

export interface ProgramResult {
  readonly status: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

export interface RunningProgram {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  write(chunk: Uint8Array | string): Promise<void>;
  closeStdin(): Promise<void>;
  wait(): Promise<number>;
  kill(): Promise<void>;
}

/** Run OS programs in their own process group, with a machine-local scratch folder. Server-only. */
export interface ProgramBinding {
  run(
    command: string,
    args?: readonly string[],
    options?: { readonly cwd?: string; readonly env?: Readonly<Record<string, string>>; readonly stdin?: Uint8Array | string; readonly timeoutMs?: number },
  ): Promise<ProgramResult>;
  spawn(
    command: string,
    args?: readonly string[],
    options?: { readonly cwd?: string; readonly env?: Readonly<Record<string, string>> },
  ): Promise<RunningProgram>;
  /** Machine-local persistent folder for this app (survives updates, removed on uninstall). */
  folder(subpath?: string): string;
}

/** On-demand container images built from a `Dockerfile` in the app (Podman / Cloudflare Containers). Server-only. */
export interface ContainersBinding {
  start(dir: string): Promise<{ readonly url: string }>;
  stop(dir: string): Promise<void>;
}

/** Direct S3/R2 network bucket access (for database logs, backups, soft-delete). Server-only. */
export interface BucketBinding {
  read(key: string): Promise<BlobEntry | null>;
  write(key: string, data: Uint8Array, options?: { readonly ifNoneMatch?: "*" }): Promise<"ok" | "exists">;
  list(prefix: string): Promise<readonly string[]>;
  remove(key: string): Promise<void>;
  size(key: string): Promise<number | null>;
}

/** Server environment secrets declared in the app manifest (`$ONE_HOME/server/env`). Server-only. */
export interface SecretsBinding {
  get(name: string): string | undefined;
  require(name: string): string;
}

export interface DeviceInfo {
  readonly key: string;
  readonly name: string;
  readonly os: "macos" | "ios" | "android" | "linux" | "windows" | "web";
  readonly online: boolean;
}

export interface DeviceMcpBuild {
  readonly url: string;
  readonly sha256: string;
  readonly program: string;
}

/** Reach a person's own devices (and their local OS-permission MCP helpers). Server-only. */
export interface DevicesBinding {
  list(): Promise<readonly DeviceInfo[]>;
  ask<T = JsonValue>(deviceKey: string, capability: string, method: string, args?: JsonObject): Promise<T>;
  mcp<T = JsonValue>(deviceKey: string, server: DeviceMcpBuild, tool: string, args?: JsonObject): Promise<T>;
}

/** Mint inbound edge webhook URLs (`/webhooks/<owner>/<app>/<token>`). Server-only. */
export interface WebhooksBinding {
  create(name: string): Promise<{ readonly url: string; readonly token: string }>;
  revoke(name: string): Promise<void>;
}

/** Structured telemetry to GreptimeDB. Server-only. */
export interface TelemetryBinding {
  record(table: string, fields: JsonObject, tags?: Readonly<Record<string, string>>): Promise<void>;
  sql<Row extends JsonObject = JsonObject>(query: string): Promise<readonly Row[]>;
}

export interface DetectedTextBox {
  readonly text: string;
  readonly confidence: number;
  readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

/** On-device Vision / OCR / document & barcode scanning. Device-only. */
export interface VisionBinding {
  canDetectText(): boolean;
  detectText(image: Uint8Array | Blob): Promise<readonly DetectedTextBox[]>;
  scanDocuments(): Promise<readonly Blob[]>;
  scanCode(): Promise<string | null>;
}

/** Device-local capabilities (file picker, image resize, passkeys, clipboard, share, haptics). Device-only. */
export interface DeviceBinding {
  pickFiles(options?: { readonly accept?: string; readonly multiple?: boolean }): Promise<readonly Blob[]>;
  resizeImage(image: Blob | Uint8Array, options: { readonly maxWidthOrHeight: number; readonly quality?: number }): Promise<Blob>;
  copy(text: string): Promise<void>;
  share(text: string): Promise<"shared" | "copied" | undefined>;
  haptic(kind: "light" | "medium" | "heavy" | "success" | "warning" | "error"): void;
  play(src: string): Promise<void>;
}

/** Named Actor namespaces bound to the app. */
export interface ActorsBinding {
  namespace<A extends Actor<any>>(actor: abstract new (ctx: ActorState, env: any) => A): ActorNamespace<A>;
}

/** All platform bindings by name. */
export interface AllBindings {
  // Available on both device and server
  readonly DB: DbBinding;
  readonly BLOBS: BlobsBinding;
  readonly FETCH: FetchBinding;
  readonly APPS: AppsBinding;
  readonly WASM: WasmBinding;
  readonly FILES: FilesBinding;
  readonly ACTORS: ActorsBinding;

  // Server-only bindings (refused on `placement: "device"`)
  readonly AI: AiBinding;
  readonly NOTIFY: NotifyBinding;
  readonly EVENTS: EventsBinding;
  readonly HOOKS: HooksBinding;
  readonly TABLE: TableBinding;
  readonly PROGRAM: ProgramBinding;
  readonly CONTAINERS: ContainersBinding;
  readonly BUCKET: BucketBinding;
  readonly SECRETS: SecretsBinding;
  readonly DEVICES: DevicesBinding;
  readonly WEBHOOKS: WebhooksBinding;
  readonly TELEMETRY: TelemetryBinding;

  // Device-only bindings (refused on `placement: "server"`)
  readonly VISION: VisionBinding;
  readonly DEVICE: DeviceBinding;
}

export type BindingName = keyof AllBindings;

export type SharedBinding = "DB" | "BLOBS" | "FETCH" | "APPS" | "WASM" | "FILES" | "ACTORS";

export type ServerOnlyBinding =
  | "AI"
  | "NOTIFY"
  | "EVENTS"
  | "HOOKS"
  | "TABLE"
  | "PROGRAM"
  | "CONTAINERS"
  | "BUCKET"
  | "SECRETS"
  | "DEVICES"
  | "WEBHOOKS"
  | "TELEMETRY";

export type DeviceOnlyBinding = "VISION" | "DEVICE";

export type AllowedBindings<P extends Placement> =
  P extends "device" ? SharedBinding | DeviceOnlyBinding
  : P extends "server" ? SharedBinding | ServerOnlyBinding
  : SharedBinding | ServerOnlyBinding;

/**
 * Picks bindings by name: `Env<"DB" | "AI">`.
 * Deploy reads the requested bindings from the handler's `env` type and refuses disallowed combinations.
 */
export type Env<K extends BindingName = never> = { readonly [P in K]: AllBindings[P] };

// ---------------------------------------------------------------------------
// Call context, errors & special return values (files/blobs)
// ---------------------------------------------------------------------------

export interface AskResult<S extends ObjectSchema = EmptyObjectSchema> {
  readonly action: "accept" | "decline" | "cancel";
  readonly content?: InferSchema<S>;
}

export interface CallContext {
  /** Who this call runs for. `null` for housekeeping tasks. */
  readonly subject: Subject | null;
  /** Who initiated this call (person, sharing link, housekeeping, or another app). */
  readonly caller: Caller;
  /** Aborted if the call is cancelled or exceeds its deadline. */
  readonly signal: AbortSignal;
  /** Recorded epoch milliseconds (as Date.now). */
  now(): number;
  /** Recorded epoch nanoseconds as BigInt. */
  time(): bigint;
  /** Recorded PRNG in [0, 1). */
  random(): number;
  /** Recorded random bytes. */
  randomBytes(length: number): Uint8Array;
  /** Recorded cancellable sleep. */
  sleep(ms: number): Promise<void>;
  /** Reports progress on a long-running MCP Task (`statusMessage`). */
  stage(message: string): void;
  /** Pauses for user input via MCP elicitation (`input_required`). */
  ask<const S extends ObjectSchema = EmptyObjectSchema>(
    message: string,
    requestedSchema?: S,
  ): Promise<AskResult<S>>;
  /** Tells live clients to re-run queries (all of this app's, or only the named ones). */
  changed(queries?: readonly string[]): void;
  /** Schedules post-response work tied to this invocation (recorded). */
  waitUntil(promise: Promise<unknown>): void;
  /** Whether the caller owns `ctx.subject`. */
  owns(): Promise<boolean>;
  /** Whether the caller is a member of `groupOrNetwork`. */
  isMember(groupOrNetwork: `groups/${string}` | "network"): Promise<boolean>;
}

/** Refusal due to bad input or caller state (not counted as a server error in telemetry). */
export declare class RefusedError extends Error {
  readonly name: "RefusedError";
  constructor(message: string);
}

/** Structured AIP-193 error where retrying may help (e.g. a sleeping device). */
export declare class StatusError extends Error {
  readonly name: "StatusError";
  readonly code: "unavailable" | "deadline_exceeded" | "resource_exhausted" | "failed_precondition" | "permission_denied";
  readonly reason: string;
  constructor(options: { readonly code: StatusError["code"]; readonly reason: string; readonly message: string });
}

/** Return value for a tool that answers with inline binary bytes (e.g. an attachment or thumbnail). */
export interface BlobResponse {
  readonly kind: "blob";
  readonly mimeType: string;
  readonly data: Uint8Array;
}

/** Return value for a tool that answers with a short-lived download link to an immutable artifact blob. */
export interface FileResponse {
  readonly kind: "file";
  readonly mimeType: string;
  readonly artifact: string;
  readonly path: string;
}

export declare function blob(mimeType: string, data: Uint8Array): BlobResponse;
export declare function file(mimeType: string, artifact: string, path: string): FileResponse;

// ---------------------------------------------------------------------------
// `query` and `mutation`
// ---------------------------------------------------------------------------

type ExposureFields =
  | { readonly internal?: false; readonly description: string }
  | { readonly internal: true; readonly description?: string };

export type QueryDefinition<
  Args extends ObjectSchema,
  Result,
  P extends Placement,
  B extends AllowedBindings<P>,
> = ExposureFields & {
  /** Optional MCP tool name override (defaults to the exported identifier; useful for JS keywords like `delete`). */
  readonly name?: string;
  readonly args: Args;
  readonly returns?: JsonSchema;
  readonly placement?: P;
  readonly permissions?: readonly Permission[];
  readonly byLink?: boolean;
  readonly maxAge?: number;
  readonly background?: boolean;
  readonly noStore?: boolean;
  readonly taskSupport?: "optional" | "required";
  readonly handler: (args: InferSchema<Args>, env: Env<B>, ctx: CallContext) => Result | Promise<Result>;
};

export type MutationDefinition<
  Args extends ObjectSchema,
  Result,
  P extends Placement,
  B extends AllowedBindings<P>,
> = ExposureFields & {
  /** Optional MCP tool name override (defaults to the exported identifier; useful for JS keywords like `delete`). */
  readonly name?: string;
  readonly args: Args;
  readonly returns?: JsonSchema;
  readonly placement?: P;
  readonly permissions?: readonly Permission[];
  readonly byLink?: boolean;
  readonly idempotent?: boolean;
  /** Which query names to invalidate on clients; `[]` notifies nobody; omitted invalidates all. */
  readonly changes?: readonly string[];
  readonly taskSupport?: "optional" | "required";
  readonly handler: (args: InferSchema<Args>, env: Env<B>, ctx: CallContext) => Result | Promise<Result>;
};

/** Callable handle returned by `query(...)`. Screens import and call it inside async `createMemo`. */
export interface QueryHandle<
  Args extends ObjectSchema,
  Result,
  P extends Placement = "smart",
  B extends BindingName = never,
> {
  readonly kind: "query";
  readonly placement: P;
  readonly internal: boolean;
  readonly description?: string;
  readonly args: Args;
  readonly _bindings?: B;
  (args: InferSchema<Args>, options?: { readonly subject?: Subject }): Promise<Awaited<Result>>;
}

/** Callable handle returned by `mutation(...)`. Screens import and call it inside Solid `action()`. */
export interface MutationHandle<
  Args extends ObjectSchema,
  Result,
  P extends Placement = "smart",
  B extends BindingName = never,
> {
  readonly kind: "mutation";
  readonly placement: P;
  readonly internal: boolean;
  readonly description?: string;
  readonly args: Args;
  readonly _bindings?: B;
  (args: InferSchema<Args>, options?: { readonly subject?: Subject; readonly idempotencyKey?: string }): Promise<Awaited<Result>>;
}

/**
 * Declares a read-only query. Exposed as an MCP tool by default (`description` required unless `internal: true`).
 * Clients cache and live-refresh query results.
 */
export declare function query<
  const Args extends ObjectSchema = EmptyObjectSchema,
  Result = unknown,
  const P extends Placement = "smart",
  const B extends AllowedBindings<P> = never,
>(definition: QueryDefinition<Args, Result, P, B>): QueryHandle<Args, Result, P, B>;

/**
 * Declares a state-changing mutation. Exposed as an MCP tool by default (`description` required unless `internal: true`).
 */
export declare function mutation<
  const Args extends ObjectSchema = EmptyObjectSchema,
  Result = unknown,
  const P extends Placement = "smart",
  const B extends AllowedBindings<P> = never,
>(definition: MutationDefinition<Args, Result, P, B>): MutationHandle<Args, Result, P, B>;

// ---------------------------------------------------------------------------
// Triggers: housekeeping schedules, events, hooks, and webhooks
// ---------------------------------------------------------------------------

export interface ScheduleHandle<B extends BindingName = never> {
  readonly kind: "schedule";
  readonly every: number | string;
  readonly description: string;
  readonly permissions: readonly Permission[];
  readonly _bindings?: B;
}

/**
 * Housekeeping schedule: runs with `ctx.subject === null` and `ctx.caller.kind === "housekeeping"`.
 * Declared `permissions` are shown to network owners.
 */
export declare function schedule<const B extends AllowedBindings<"server"> = never>(definition: {
  /** Interval in seconds (e.g. `3600` = on the hour UTC) or a 5-field cron expression. */
  readonly every: number | string;
  readonly description: string;
  readonly permissions: readonly Permission[];
  readonly handler: (env: Env<B>, ctx: CallContext) => void | Promise<void>;
}): ScheduleHandle<B>;

export interface EventTriggerHandle<B extends BindingName = never> {
  readonly kind: "event";
  readonly event: `${string}.${string}`;
  readonly _bindings?: B;
}

/** Subscribes to an app event (`<app>.<event>`), delivered at least once. */
export declare function onEvent<
  Payload extends JsonObject = JsonObject,
  const B extends AllowedBindings<"server"> = never,
>(definition: {
  readonly event: `${string}.${string}`;
  readonly description?: string;
  readonly permissions?: readonly Permission[];
  readonly handler: (payload: Payload, env: Env<B>, ctx: CallContext) => void | Promise<void>;
}): EventTriggerHandle<B>;

export interface HookTriggerHandle<B extends BindingName = never> {
  readonly kind: "hook";
  readonly hook: string;
  readonly _bindings?: B;
}

/** Hooks into a platform or app hook (e.g. `"reach"`, `"renamed"`, `"google-account.scopes"`). */
export declare function onHook<
  About extends JsonObject = JsonObject,
  Result = unknown,
  const B extends AllowedBindings<"server"> = never,
>(definition: {
  readonly hook: string;
  readonly description?: string;
  readonly permissions?: readonly Permission[];
  readonly handler: (about: About, env: Env<B>, ctx: CallContext) => Result | Promise<Result>;
}): HookTriggerHandle<B>;

export interface WebhookRequest {
  readonly name: string;
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export interface WebhookResponse {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
}

export interface WebhookHandle<B extends BindingName = never> {
  readonly kind: "webhook";
  readonly name: string;
  readonly _bindings?: B;
}

/** Inbound HTTP webhook handler at `/webhooks/<owner>/<app>/<token>`. */
export declare function webhook<const B extends AllowedBindings<"server"> = never>(definition: {
  readonly name: string;
  readonly description?: string;
  readonly handler: (request: WebhookRequest, env: Env<B>, ctx: CallContext) => WebhookResponse | Promise<WebhookResponse>;
}): WebhookHandle<B>;

// ---------------------------------------------------------------------------
// App manifest & declarations (events, hooks, widgets, settings)
// ---------------------------------------------------------------------------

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

export interface EventDeclaration<
  Filter extends ObjectSchema = EmptyObjectSchema,
  Payload extends ObjectSchema = EmptyObjectSchema,
> {
  readonly name: string;
  readonly description: string;
  readonly filter?: Filter;
  readonly payload: Payload;
  readonly delivery?: readonly ("poll" | "webhook")[];
  readonly place?: string;
  readonly author?: string;
}

export interface HookDeclaration {
  readonly name: string;
  readonly kind: "collect" | "validate" | "mutate";
  readonly description: string;
  readonly untrusted?: boolean;
}

export interface WidgetDeclaration {
  readonly name: string;
  readonly query: QueryHandle<any, any, any, any>;
  readonly sizes: readonly ("2x2" | "4x2" | "4x4")[];
}

export interface AppManifest {
  readonly name: string;
  readonly title: string;
  readonly subtitle: string;
  readonly about: string;
  readonly category: AppCategory;
  readonly icon: string;
  readonly own?: "subject" | "network";
  readonly sensitive?: boolean;
  readonly requires?: Readonly<Record<string, string>>;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly events?: readonly EventDeclaration<any, any>[];
  readonly hooks?: readonly HookDeclaration[];
  readonly widgets?: readonly WidgetDeclaration[];
  readonly badge?: QueryHandle<any, { readonly count: number }, any, any>;
  readonly menuBarExtra?: { readonly icon: string; readonly route: string };
}

export declare function defineApp(manifest: AppManifest): AppManifest;

// ---------------------------------------------------------------------------
// Screens: Solid 2.0 file routes (`client/routes/[param].tsx`) as MCP Apps tools
// ---------------------------------------------------------------------------

/** Props handed to a Solid 2.0 route component (`client/routes/[param].tsx`). */
export interface RouteProps<Args extends ObjectSchema = EmptyObjectSchema> {
  /** Route path `[param]`s and query args, validated against the route's `args` schema. */
  readonly params: InferSchema<Args>;
  /** Navigates to another route of this app (pushes onto Back history unless `replace: true`). */
  readonly navigate: (path: string, options?: { readonly replace?: boolean }) => void;
}

/**
 * Contract every `client/routes/**\/*.tsx` file satisfies to be exported as an MCP Apps tool.
 * Route `[param]` segments map 1:1 to required string args; `args` adds descriptions and query params.
 */
export interface ScreenRouteModule<Args extends ObjectSchema = EmptyObjectSchema> {
  readonly description: string;
  readonly args?: Args;
  readonly default: (props: RouteProps<Args>) => unknown;
}

/**
 * Solid `action()` wrapper for screen mutations with optimistic stores.
 * Runs `fn` (which updates an optimistic store and awaits an exposed `mutation`), surfacing errors via toast
 * and rolling back the optimistic store if the mutation fails.
 */
export interface ActionHandle<TArgs extends readonly unknown[], TResult> {
  (...args: TArgs): Promise<TResult>;
  readonly pending: () => boolean;
  readonly error: () => Error | undefined;
}

export declare function action<TArgs extends readonly unknown[], TResult>(
  fn: (...args: TArgs) => Promise<TResult>,
): ActionHandle<TArgs, TResult>;
