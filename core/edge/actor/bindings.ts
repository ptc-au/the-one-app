// Typed Workers RPC bindings injected into app Dynamic Workers (`facet.dynamic.js`).
//
// Normal apps receive only the scoped normal bindings (`BLOBS`, `APPS`, `EVENTS`, `FETCH`,
// `ASSETS`, `IMAGES`, `WEBHOOKS`, `NOTIFY`, `TELEMETRY`, `ACCESS`). System-only bindings (`ARTIFACTS`,
// `HOOKS`, `DEVICES`, `NETWORK`, `USERS`, `GIT`, `EDGE`, `PUSH`) are injected only when the
// app is an owner-approved system app (`props.descriptor.system === true`), and every
// privileged entrypoint/method enforces `requireSystem` on the host side as defense-in-depth.
import { WorkerEntrypoint } from "cloudflare:workers";
import { withAccessScope } from "../access.ts";
import { timed, withSpans } from "../trace.ts";
import { notifyDevices } from "../notices.ts";
import { durable } from "../durable.ts";
import {
  appsCallForSubject,
  appsDeploy,
  appsDeployed,
  appsList,
  appsReadSkill,
  appsSkills,
  artifactsMove,
  assetFetch,
  blobsCreate,
  blobsDelete,
  blobsGet,
  blobsHead,
  blobsLink,
  blobsList,
  blobsOpen,
  blobsPut,
  cachedDeployedApp,
  callEdgePart,
  eventsEmit,
  firstOwner,
  hooksCall,
  networkProgram,
  notifySend,
  owns,
  platformFetch,
  pushSend,
  pushXWing,
  telemetryQuery,
  telemetryRecord,
  usersRename,
  webhooksCreate,
  webhooksDelete,
  type FetchRequest,
} from "../platform.ts";
import {
  callDeviceFunction,
  callDeviceOp,
  callDeviceTool,
  deviceOwner,
  devicesList,
  isDeviceOp,
  onDevice,
} from "./devices.ts";
import { builtModules, dynamic, type Answer, type Caller, type Whose } from "./actor.ts";

/** Runs a binding's call in its own access scope, as a span of the request the app is answering. */
const scoped = <T>(props: Whose, name: string, fn: () => Promise<T>): Promise<T> => withSpans(() => timed(name, () => withAccessScope(fn, props.stamp)), props.traceparent);

/** Blobs bigger than this stream over RPC rather than buffering in Worker memory. */
const STREAM_ABOVE = 2_000_000;

/** How a binding hands back an answer's fields before writing its bytes (`receive` in `facet.dynamic.js`). */
type Answered = (fields: Record<string, unknown>) => Promise<void>;

/**
 * Writes an answer's bytes into the caller's `sink` and hands back its other fields first, returning once the last byte
 * is written. Returning the ReadableStream over RPC instead leaves the call waiting, after the last byte, for the caller
 * to release the stream, and workerd cancels it as hung meanwhile (https://github.com/cloudflare/workerd/issues/8674).
 * The sink is closed or aborted on every path: a WritableStream received over RPC and left open keeps the call waiting
 * in the same way.
 */
async function sent<T extends { stream?: ReadableStream<Uint8Array> } | null>(
  sink: WritableStream<Uint8Array>,
  answered: Answered,
  answer: () => Promise<T>,
): Promise<T | null> {
  let got: T;
  try {
    got = await answer();
  } catch (error) {
    await sink.abort(error);
    throw error;
  }
  if (!got?.stream) {
    await sink.close();
    return got;
  }
  const { stream, ...fields } = got;
  await answered(fields);
  await stream.pipeTo(sink);
  return null;
}

async function blobAnswer(blob: Blob | null) {
  if (blob === null) return null;
  if (blob.size > STREAM_ABOVE) return { size: blob.size, type: blob.type, stream: blob.stream() };
  return { size: blob.size, type: blob.type, body: new Uint8Array(await blob.arrayBuffer()) };
}

function refused(message: string): Error {
  return new Error(JSON.stringify({ name: "RefusedError", message }));
}

function requireSystem(whose: Whose, op: string): void {
  if (whose.descriptor?.system !== true) {
    throw refused(`${whose.app} cannot call ${op}: requires system app approval in Settings.`);
  }
}

export class BlobsBinding extends WorkerEntrypoint<Env, Whose> {
  head(key: string, artifact?: string) {
    return scoped(this.ctx.props, "blobsHead", () => blobsHead(this.env, this.ctx.props, key, artifact, false));
  }
  get(key: string, artifact: string | undefined, sink: WritableStream<Uint8Array>, answered: Answered) {
    return scoped(this.ctx.props, "blobsGet", () => sent(sink, answered, () => blobsGet(this.env, this.ctx.props, key, artifact, false)));
  }
  put(
    key: string,
    body?: Uint8Array,
    stream?: ReadableStream<Uint8Array>,
    options?: { artifact?: string; size?: number; onlyIf?: Record<string, unknown>; httpMetadata?: Record<string, unknown> },
  ) {
    return scoped(this.ctx.props, "blobsPut", () => blobsPut(this.env, this.ctx.props, key, body, stream, options, false));
  }
  delete(keys: string[], artifact?: string) {
    return scoped(this.ctx.props, "blobsDelete", () => blobsDelete(this.env, this.ctx.props, keys, artifact, false));
  }
  list(options?: { prefix?: string; startAfter?: string; cursor?: string; limit?: number; delimiter?: string; artifact?: string }) {
    return scoped(this.ctx.props, "blobsList", () => blobsList(this.env, this.ctx.props, options, false));
  }
  link(key: string, options?: { artifact?: string; filename?: string; expiresIn?: number }) {
    return scoped(this.ctx.props, "blobsLink", () => blobsLink(this.env, this.ctx.props, key, options));
  }
  create(id: string) {
    requireSystem(this.ctx.props, "blobs.create");
    return blobsCreate(this.env, this.ctx.props, id);
  }
  open(name: string, relation = "viewer") {
    requireSystem(this.ctx.props, "blobs.open");
    return scoped(this.ctx.props, "blobsOpen", () => blobsOpen(this.env, this.ctx.props, name, relation));
  }
}

export class ArtifactsBinding extends WorkerEntrypoint<Env, Whose> {
  head(key: string) {
    requireSystem(this.ctx.props, "artifacts.head");
    return blobsHead(this.env, this.ctx.props, key, undefined, true);
  }
  get(key: string, sink: WritableStream<Uint8Array>, answered: Answered) {
    return sent(sink, answered, async () => {
      requireSystem(this.ctx.props, "artifacts.get");
      return blobsGet(this.env, this.ctx.props, key, undefined, true);
    });
  }
  put(
    key: string,
    body?: Uint8Array,
    stream?: ReadableStream<Uint8Array>,
    options?: { size?: number; onlyIf?: Record<string, unknown>; httpMetadata?: Record<string, unknown> },
  ) {
    requireSystem(this.ctx.props, "artifacts.put");
    return blobsPut(this.env, this.ctx.props, key, body, stream, options, true);
  }
  delete(keys: string[]) {
    requireSystem(this.ctx.props, "artifacts.delete");
    return blobsDelete(this.env, this.ctx.props, keys, undefined, true);
  }
  list(options?: { prefix?: string; startAfter?: string; cursor?: string; limit?: number; delimiter?: string }) {
    requireSystem(this.ctx.props, "artifacts.list");
    return blobsList(this.env, this.ctx.props, options, true);
  }
  move(from: string, to: string) {
    requireSystem(this.ctx.props, "artifacts.move");
    return artifactsMove(this.env, this.ctx.props, from, to);
  }
}

export class AppsBinding extends WorkerEntrypoint<Env, Whose> {
  call(app: string, tool: string, args: unknown, options?: { subject?: string; idempotencyKey?: string; reading?: boolean }) {
    return scoped(this.ctx.props, "appsCallForSubject", () => appsCallForSubject(this.env, this.ctx.props, app, tool, args, options));
  }
  list(options?: { subject?: string }) {
    requireSystem(this.ctx.props, "apps.list");
    const subject = typeof options?.subject === "string" ? options.subject : this.ctx.props.subject;
    return scoped(this.ctx.props, "appsList", () => appsList(this.env, subject));
  }
  deployed() {
    requireSystem(this.ctx.props, "apps.deployed");
    return scoped(this.ctx.props, "appsDeployed", () => appsDeployed(this.env));
  }
  deploy(name: string, from: unknown) {
    requireSystem(this.ctx.props, "apps.deploy");
    return scoped(this.ctx.props, "appsDeploy", () => appsDeploy(this.env, this.ctx.props, name, from));
  }
  skills() {
    requireSystem(this.ctx.props, "apps.skills");
    return scoped(this.ctx.props, "appsSkills", () => appsSkills(this.env, this.ctx.props));
  }
  readSkill(uri: string) {
    requireSystem(this.ctx.props, "apps.readSkill");
    return scoped(this.ctx.props, "appsReadSkill", () => appsReadSkill(this.env, this.ctx.props, uri));
  }
}

export class EventsBinding extends WorkerEntrypoint<Env, Whose> {
  emit(event: string, payload: unknown, options?: { subject?: string; idempotencyKey?: string }) {
    return scoped(this.ctx.props, "eventsEmit", () => eventsEmit(this.env, this.ctx.props, { event, payload, ...options }));
  }
}

export class FetchBinding extends WorkerEntrypoint<Env, Whose> {
  request(
    req: FetchRequest,
    body: Uint8Array | undefined,
    stream: ReadableStream<Uint8Array> | undefined,
    sink: WritableStream<Uint8Array>,
    answered: Answered,
  ) {
    const fetched = () => sent(sink, answered, () => platformFetch(this.env, this.ctx.props, req, body, stream));
    if (!req.vault && !req.account) return fetched();
    return scoped(this.ctx.props, "platformFetch", fetched);
  }
}

/** `env.IMAGES` for any app: the pictures are made by the images part (`images/worker.ts`). */
export class ImagesBinding extends WorkerEntrypoint<Env, Whose> {
  run(args: unknown, blobs: Uint8Array[]) {
    return this.env.IMAGES.run(args, blobs);
  }
}

export class AssetsBinding extends WorkerEntrypoint<Env, Whose> {
  read(path: string) {
    return assetFetch(this.env, this.ctx.props, path);
  }
}

export class WebhooksBinding extends WorkerEntrypoint<Env, Whose> {
  create(name: string) {
    return webhooksCreate(this.env, this.ctx.props, name);
  }
  delete(name: string) {
    return webhooksDelete(this.env, this.ctx.props, name);
  }
}

export class NotifyBinding extends WorkerEntrypoint<Env, Whose> {
  send(n: { title?: unknown; body?: unknown; subject?: unknown; url?: unknown }) {
    return scoped(this.ctx.props, "notifySend", () => notifySend(this.env, this.ctx.props, n));
  }
  /** `ctx.changed()`: tells the devices of whose data this is (all, for the network's) that `queries` of the app, or all of them, answer differently now. */
  changed(queries?: readonly string[]) {
    const { app, subject, descriptor } = this.ctx.props;
    const scope = descriptor?.own === "network" || !subject || subject === "network" ? { all: true } : { subject };
    return notifyDevices(this.env, scope, queries ? { tools: queries.map((q) => `${app}_${q}`) } : { app }).catch(() => {});
  }
}

export class TelemetryBinding extends WorkerEntrypoint<Env, Whose> {
  record(records: Record<string, unknown>[], attributes?: Record<string, unknown>) {
    return telemetryRecord(this.env, this.ctx.props, records, attributes);
  }
  query(sql: string) {
    requireSystem(this.ctx.props, "telemetry.query");
    return telemetryQuery(this.env, sql);
  }
}

export class AccessBinding extends WorkerEntrypoint<Env, Whose> {
  owns(subject: string) {
    return scoped(this.ctx.props, "owns", () => owns(this.env, this.ctx.props, subject));
  }
}

export class HooksBinding extends WorkerEntrypoint<Env, Whose> {
  collect(hook: string, about: unknown, options?: { subject?: string }) {
    requireSystem(this.ctx.props, "hooks.collect");
    return scoped(this.ctx.props, "hooksCall", () => hooksCall(this.env, this.ctx.props, "collect", hook, about, options?.subject));
  }
  validate(hook: string, about: unknown) {
    requireSystem(this.ctx.props, "hooks.validate");
    return scoped(this.ctx.props, "hooksCall", () => hooksCall(this.env, this.ctx.props, "validate", hook, about));
  }
  mutate(hook: string, about: unknown) {
    requireSystem(this.ctx.props, "hooks.mutate");
    return scoped(this.ctx.props, "hooksCall", () => hooksCall(this.env, this.ctx.props, "mutate", hook, about));
  }
}

export class DevicesBinding extends WorkerEntrypoint<Env, Whose> {
  list(options?: { user?: string }) {
    requireSystem(this.ctx.props, "devices.list");
    return scoped(this.ctx.props, "devicesList", () => devicesList(this.env, this.ctx.props, typeof options?.user === "string" ? options.user : undefined));
  }
  owner(device: string) {
    requireSystem(this.ctx.props, "devices.owner");
    return scoped(this.ctx.props, "deviceOwner", () => deviceOwner(this.env, device));
  }
  call(device: string, named: string, args: unknown) {
    requireSystem(this.ctx.props, "devices.call");
    return scoped(this.ctx.props, "callDeviceTool", () => this.#call(device, named, args));
  }
  op(
    what: string,
    args: unknown,
    body: Uint8Array | undefined,
    stream: ReadableStream<Uint8Array> | undefined,
    sink: WritableStream<Uint8Array>,
    answered: Answered,
  ) {
    return scoped(this.ctx.props, "callDeviceOp", () =>
      sent(sink, answered, async () => {
        requireSystem(this.ctx.props, what);
        if (!isDeviceOp(what)) throw refused(`${what} is not a device operation.`);
        return callDeviceOp(this.env, what, args, body, stream, this.ctx.props);
      }),
    );
  }

  async #call(device: string, named: string, args: unknown): Promise<unknown> {
    const built = await cachedDeployedApp(this.env, this.ctx.props.app);
    const def = built?.described?.tools.find((t) => t.export === named);
    if (built && def) {
      if (onDevice(built, def)) {
        return callDeviceFunction(this.env, built, def.export, args ?? {}, device, this.ctx.props);
      }
      // Mixed function (uses both device bindings and BLOBS/ASSETS, no DB): run in a stateless Dynamic Worker
      // entrypoint with `device` bound, avoiding re-entering the same AppActor DO.
      const whose: Whose = { ...this.ctx.props, device };
      const id = `${built.id}@${built.code}@${this.env.VERSION}`;
      const worker = this.env.LOADER.get(id, async () => dynamic(await builtModules(this.env, built.id, built.owner, built.code)));
      const address = this.env.ADDRESS ?? (await durable(this.env.PRESENCE, "network", (p) => p.networkAddress()).catch(() => null));
      const bindings = bindingsFor(this.ctx.exports, whose);
      const runner = worker.getEntrypoint("Runner") as unknown as {
        run(call: { name: string; args: unknown; subject: string | null; caller: Caller; address: string | null }, bindings: AppBindings): Promise<Answer>;
      };
      const answer = await runner.run(
        { name: def.export, args: args ?? {}, subject: whose.subject, caller: whose.caller ?? null, address },
        bindings,
      );
      if ("error" in answer) throw new Error(answer.error);
      return answer.value;
    }
    return callDeviceTool(this.env, named, args ?? {}, device, this.ctx.props);
  }
}

export class NetworkBinding extends WorkerEntrypoint<Env, Whose> {
  firstOwner() {
    requireSystem(this.ctx.props, "network.firstOwner");
    return firstOwner(this.env);
  }
  servers() {
    requireSystem(this.ctx.props, "network.servers");
    return [];
  }
  program() {
    requireSystem(this.ctx.props, "network.program");
    return scoped(this.ctx.props, "networkProgram", () => networkProgram(this.env, this.ctx.props));
  }
  active() {
    requireSystem(this.ctx.props, "network.active");
    return null;
  }
}

export class UsersBinding extends WorkerEntrypoint<Env, Whose> {
  firstOwner() {
    requireSystem(this.ctx.props, "users.firstOwner");
    return firstOwner(this.env);
  }
  rename(from: string, to: string) {
    requireSystem(this.ctx.props, "users.rename");
    return scoped(this.ctx.props, "usersRename", () => usersRename(this.env, from, to));
  }
}

export class GitBinding extends WorkerEntrypoint<Env, Whose> {
  #artifacts() {
    const artifacts = this.env.ARTIFACTS;
    if (!artifacts) throw refused("Cloudflare Artifacts isn't bound on this network's edge");
    return artifacts;
  }

  async #run<T>(op: string, fn: (artifacts: Artifacts) => Promise<T>): Promise<T> {
    requireSystem(this.ctx.props, `git.${op}`);
    try {
      return await fn(this.#artifacts());
    } catch (error: any) {
      if (error && typeof error.code === "string") {
        throw new Error(JSON.stringify({ name: "StatusError", code: error.code, reason: error.code, message: error.message ?? String(error) }));
      }
      throw error;
    }
  }

  create(name: string, opts?: any) {
    return this.#run("create", (a) => a.create(name, opts));
  }
  list(opts?: any) {
    return this.#run("list", (a) => a.list(opts));
  }
  import(params: any) {
    return this.#run("import", (a) => a.import(params));
  }
  delete(name: string) {
    return this.#run("delete", (a) => a.delete(name));
  }
  info(name: string) {
    return this.#run("info", async (a) => {
      using repo = await a.get(name);
      return repo.info();
    });
  }
  createToken(name: string, scope: any, ttl?: any) {
    return this.#run("createToken", async (a) => {
      using repo = await a.get(name);
      return repo.createToken(scope, ttl);
    });
  }
  listTokens(name: string) {
    return this.#run("listTokens", async (a) => {
      using repo = await a.get(name);
      return repo.listTokens();
    });
  }
  revokeToken(name: string, tokenOrId: string) {
    return this.#run("revokeToken", async (a) => {
      using repo = await a.get(name);
      return repo.revokeToken(tokenOrId);
    });
  }
  fork(name: string, target: string, opts?: any) {
    return this.#run("fork", async (a) => {
      using repo = await a.get(name);
      return repo.fork(target, opts);
    });
  }
  log(name: string, opts?: any) {
    return this.#run("log", async (a) => {
      using repo = await a.get(name);
      return repo.log(opts);
    });
  }
  readCommit(name: string, hash: string) {
    return this.#run("readCommit", async (a) => {
      using repo = await a.get(name);
      return repo.readCommit(hash);
    });
  }
  readTree(name: string, hash: string) {
    return this.#run("readTree", async (a) => {
      using repo = await a.get(name);
      return repo.readTree(hash);
    });
  }
  readBlob(name: string, hash: string, sink: WritableStream<Uint8Array>, answered: Answered) {
    return sent(sink, answered, () =>
      this.#run("readBlob", async (a) => {
        using repo = await a.get(name);
        return blobAnswer(await repo.readBlob(hash));
      }),
    );
  }
  readFile(name: string, ref: string, path: string, sink: WritableStream<Uint8Array>, answered: Answered) {
    return sent(sink, answered, () =>
      this.#run("readFile", async (a) => {
        using repo = await a.get(name);
        return blobAnswer(await repo.readFile({ ref, path }));
      }),
    );
  }
}

export class EdgeBinding extends WorkerEntrypoint<Env, Whose> {
  post(path: string, body: string) {
    requireSystem(this.ctx.props, "edge.fetch");
    return callEdgePart(this.env, path, body);
  }
}

export class PushBinding extends WorkerEntrypoint<Env, Whose> {
  send(devices: any[], notification: unknown) {
    requireSystem(this.ctx.props, "push.send");
    return pushSend(this.env, devices, notification);
  }
  xWing(key: string, signed: string) {
    requireSystem(this.ctx.props, "push.xWing");
    return pushXWing(key, signed);
  }
}

type BindingFactory<T> = (options: { props: Whose }) => T;

type BindingExports = {
  BlobsBinding: BindingFactory<BlobsBinding>;
  AppsBinding: BindingFactory<AppsBinding>;
  EventsBinding: BindingFactory<EventsBinding>;
  FetchBinding: BindingFactory<FetchBinding>;
  AssetsBinding: BindingFactory<AssetsBinding>;
  ImagesBinding: BindingFactory<ImagesBinding>;
  WebhooksBinding: BindingFactory<WebhooksBinding>;
  NotifyBinding: BindingFactory<NotifyBinding>;
  TelemetryBinding: BindingFactory<TelemetryBinding>;
  AccessBinding: BindingFactory<AccessBinding>;
  ArtifactsBinding: BindingFactory<ArtifactsBinding>;
  HooksBinding: BindingFactory<HooksBinding>;
  DevicesBinding: BindingFactory<DevicesBinding>;
  NetworkBinding: BindingFactory<NetworkBinding>;
  UsersBinding: BindingFactory<UsersBinding>;
  GitBinding: BindingFactory<GitBinding>;
  EdgeBinding: BindingFactory<EdgeBinding>;
  PushBinding: BindingFactory<PushBinding>;
};

export type AppBindings = {
  BLOBS: BlobsBinding;
  APPS: AppsBinding;
  EVENTS: EventsBinding;
  FETCH: FetchBinding;
  ASSETS: AssetsBinding;
  IMAGES: ImagesBinding;
  WEBHOOKS: WebhooksBinding;
  NOTIFY: NotifyBinding;
  TELEMETRY: TelemetryBinding;
  ACCESS: AccessBinding;
  ARTIFACTS?: ArtifactsBinding;
  HOOKS?: HooksBinding;
  DEVICES?: DevicesBinding;
  NETWORK?: NetworkBinding;
  USERS?: UsersBinding;
  GIT?: GitBinding;
  EDGE?: EdgeBinding;
  PUSH?: PushBinding;
};

/** Builds the typed RPC binding stubs for one call: normal set for normal apps, full set for system apps. */
export function bindingsFor(rawExports: unknown, whose: Whose): AppBindings {
  const exp = rawExports as BindingExports;
  const opts = { props: whose };
  const base: AppBindings = {
    BLOBS: exp.BlobsBinding(opts),
    APPS: exp.AppsBinding(opts),
    EVENTS: exp.EventsBinding(opts),
    FETCH: exp.FetchBinding(opts),
    ASSETS: exp.AssetsBinding(opts),
    IMAGES: exp.ImagesBinding(opts),
    WEBHOOKS: exp.WebhooksBinding(opts),
    NOTIFY: exp.NotifyBinding(opts),
    TELEMETRY: exp.TelemetryBinding(opts),
    ACCESS: exp.AccessBinding(opts),
  };
  if (whose.descriptor?.system !== true) return base;
  return {
    ...base,
    ARTIFACTS: exp.ArtifactsBinding(opts),
    HOOKS: exp.HooksBinding(opts),
    DEVICES: exp.DevicesBinding(opts),
    NETWORK: exp.NetworkBinding(opts),
    USERS: exp.UsersBinding(opts),
    GIT: exp.GitBinding(opts),
    EDGE: exp.EdgeBinding(opts),
    PUSH: exp.PushBinding(opts),
  };
}
