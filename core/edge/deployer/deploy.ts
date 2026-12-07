// Deploys a built edge (`bun edge.js build <folder>`) to a network's address by Cloudflare's API, checks Cloudflare says
// it's live as that build, and rolls each Worker back to the version it ran before if it doesn't. It uses Web APIs
// alone, so the same code runs as the network's deployer's Workflow (`deployer.ts`), each part a step, and from a
// checkout (`deploy.ts` beside `edge.js`), where a network's first deploy is made.
//
// Each Worker is bundled already (`workers/<name>/bundle`), as Wrangler bundles it, and uploaded as Wrangler deploys it
// (its config made the upload's metadata, `metadata` below), with its static assets, of which only the files Cloudflare
// hasn't got are sent. A Worker that's live as its build's tag already is left as it is, so a release that changed
// nothing of it never touches it: the Cloudflare server's above all, which a deploy would otherwise wake.
//
// It never replaces a newer build with an older one, as a server refuses to go back: it reads the build the edge says
// it is first, and where that's newer than this build it says both and deploys nothing (`allowDowngrade` goes back on
// purpose). It's given when the next deploy may start (`until`, `updater/rules.ts`), and starts no step a minute before
// that, rolled back or not, so no two deploys ever run at once, as a rollback to what was live as one began undid the
// other's (3 Dec).
import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import mime from "mime";
import { digestOf, unused } from "./registry.ts";

/** What a deploy is given. */
export interface Deploy {
  /** The network's address, `https://<host>`. */
  address: string;
  /** The network's Cloudflare token. */
  token: string;
  /** When the next deploy may start, in ms since 1970. */
  until: number;
  allowDowngrade?: boolean;
  /** The network's bucket, where its apps' container images are. */
  bucket?: string;
  /** The build's files under `prefix` (`workers/network-edge/`, `web/`), by their paths in the build. */
  files: (prefix: string) => Promise<Map<string, Uint8Array>>;
  /** A Worker's secrets beyond what the deploy gives it, as a network's first deploy is given its edge's keys to the bucket. */
  secrets?: (name: string) => Promise<Record<string, string>>;
}

/** Runs `run` as a step named `name`: a Workflow's, which keeps what it gave, or at once. */
export type Step = <T extends Rpc.Serializable<T>>(name: string, run: () => Promise<T>) => Promise<T>;

/** A Worker of the build, as `edge.js` lists it in `workers.json`: a Worker after the ones it's bound to. */
interface Built {
  name: string;
  kind: "logpush" | "part" | "edge" | "server" | "deployer";
  tag: string;
  d1: string[];
  /** Whether it has sandboxes' images to copy to the account's registry (`partImages`). */
  containers: boolean;
}

/** What Cloudflare says is live of a Worker: its active version, the share of traffic it takes, its tag and its build (`VERSION`). */
interface Live {
  version: string;
  percentage: number;
  tag?: string;
  build?: string;
}

/** What's found before anything's deployed. */
interface Plan {
  account: { id: string; name: string };
  zone: { id: string; name: string };
  version: string;
  workers: Built[];
  before: Record<string, Live | null>;
  /** The release's server runtime and code, which the network server's image is of, tagged by `image`. */
  server: { build: string; image: string };
}

/** How long before `until` it starts no step: a step's own time, as `deployer.ts` stops what's left at its end anyway. */
const MARGIN = 60_000;
/** The network server's images, one for each server runtime and code of the core's releases (`tooling/server-image`). */
const IMAGES = { registry: "ghcr.io", repository: "ptc-au/the-one-app/server" };
/** A Worker's module types, as Wrangler names them by their files (its `rules`). */
const MODULES: Record<string, string> = { js: "application/javascript+module", mjs: "application/javascript+module", wasm: "application/wasm", txt: "text/plain", md: "text/plain", html: "text/plain", bin: "application/octet-stream" };

const decoded = (bytes: Uint8Array | undefined) => (bytes ? new TextDecoder().decode(bytes) : undefined);
const hex = async (bytes: Uint8Array | string) => bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes)));
/** Whether `a` is a newer build than `b`: the count of commits in its `+<count>.`, as the network update reads them. */
const newer = (a: string, b: string) => Number(/\+(\d+)/.exec(a)?.[1] ?? 0) > Number(/\+(\d+)/.exec(b)?.[1] ?? 0);

/** Deploys the build `deploy.files` has: gives why not where it didn't deploy, having rolled back what it could. */
export async function deploy(deploy: Deploy, step: Step): Promise<{ why?: string }> {
  const api = new Cloudflare(deploy.token);
  const at = new URL(deploy.address);
  if (at.protocol !== "https:" || at.pathname !== "/") throw new Error(`${deploy.address} isn't a network's address, https://<host>`);
  /** Runs `run` as the step `name`, where there's time for it: one that would end after `until` isn't started. */
  const timed = <T extends Rpc.Serializable<T>>(name: string, run: () => Promise<T>) =>
    step(name, async () => {
      if (Date.now() > deploy.until - MARGIN) throw new OutOfTime(`The deploy ran out of time (${new Date(deploy.until).toISOString()}) before ${name}, so it stopped where it was, rolled back or not: the next deploy makes the edge whole`);
      return run();
    });

  let plan: Plan;
  try {
    plan = await timed("plan", () => planned(deploy, api, at));
  } catch (error) {
    return { why: error instanceof Error ? error.message : String(error) };
  }
  const { workers, before } = plan;
  /** The Workers deployed here, in order, which are rolled back if the edge doesn't answer as its build. */
  const deployed: string[] = [];
  /** Workers deployed without a binding to a Worker that wasn't there yet, which are deployed again once it is. */
  const again: string[] = [];
  /**
   * What didn't finish, each as why: the Cloudflare server (the edge's spare), the Logpush job and the deployer. None of
   * them takes the edge back, but the deploy ends failing, so the network's update shows it and tries it again.
   */
  const unfinished: string[] = [];
  const there = () => new Set([...workers.filter(({ name }) => before[name]).map(({ name }) => name), ...deployed]);
  const upload = async (worker: Built) => {
    const done = await timed(`deploy ${worker.name}`, () => uploaded(deploy, api, plan, worker, [...there()]));
    if (done.deployed && !deployed.includes(worker.name)) deployed.push(worker.name);
    if (done.without && !again.includes(worker.name)) again.push(worker.name);
  };
  const back = async (why: string) => {
    for (const name of [...deployed].reverse()) {
      const was = before[name];
      if (was) await step(`roll back ${name}`, () => api.ask(`/accounts/${plan.account.id}/workers/scripts/${name}/deployments?force=true`, { method: "POST", body: JSON.stringify({ strategy: "percentage", versions: [{ version_id: was.version, percentage: 100 }], annotations: { "workers/message": why.slice(0, 100) } }) }).then(() => true));
    }
    return { why };
  };

  try {
    for (const worker of workers) {
      if (worker.kind === "deployer") continue;
      if (worker.kind === "server") await upload(worker).catch(unfinishedBy(unfinished, "The Cloudflare server isn't deployed"));
      // A part with images as the Cloudflare server has, which GitHub's release has to serve: the network's edge goes on without it.
      else if (worker.containers) await upload(worker).catch(unfinishedBy(unfinished, `${worker.name} isn't deployed`));
      else await upload(worker);
    }
    const why = await step("check", () => checked(api, plan, at, deployed));
    if (why) return back(`The edge at ${at.host} didn't deploy as ${plan.version}: ${why}`);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("The deploy ran out of time")) return { why: error.message };
    return back(error instanceof Error ? error.message : String(error));
  }
  // What the network's Workers did is sent to the part that keeps it by Cloudflare's Logpush, a minute's worth at a time,
  // to its path at the network's address (`apps/greptimedb/edge/worker.ts`): one job for the account.
  if (workers.some(({ kind }) => kind === "logpush"))
    await timed("logpush", () => logpushed(api, plan, at)).catch(unfinishedBy(unfinished, "The Logpush job isn't made (the network's Cloudflare token needs Account › Logs › Edit)"));
  // The registry keeps only the images the Cloudflare server's live Worker and the version before it name: those it
  // pushed for this deploy are named now, and no other deploy runs at once.
  const server = workers.find(({ kind }) => kind === "server");
  if (server) await timed("prune registry", () => pruned(api, plan.account.id, server.name, [server.name, `${server.name}-apps`])).catch(unfinishedBy(unfinished, "The account's image registry isn't pruned"));
  for (const part of workers.filter(({ containers }) => containers)) await timed(`prune ${part.name}'s images`, () => pruned(api, plan.account.id, part.name, [part.name])).catch(unfinishedBy(unfinished, `${part.name}'s images aren't pruned`));
  // The network's deployer once the edge is live, as this deploy may be running in it. So a change to this file first
  // runs in the release after its own (6 Dec: a one-time step ran a release late), and a deploy that fails leaves it.
  const deployer = workers.find(({ kind }) => kind === "deployer");
  if (deployer) await upload(deployer).catch(unfinishedBy(unfinished, "The network's deployer isn't deployed"));
  // Those deployed without a binding to a Worker that wasn't there yet, now that it is: on a new account, the parts and
  // the edge, which are bound to each other, and the edge to the Cloudflare server and the deployer.
  for (const name of again) {
    const worker = workers.find((one) => one.name === name)!;
    await timed(`deploy ${name} again`, () => uploaded(deploy, api, plan, worker, [...there()], true)).catch(unfinishedBy(unfinished, `${name} isn't bound to every Worker`));
  }
  return unfinished.length ? { why: unfinished.join("; ") } : {};
}

class OutOfTime extends Error {}
const unfinishedBy = (unfinished: string[], step: string) => (error: Error) => {
  if (error instanceof OutOfTime || error.message.startsWith("The deploy ran out of time")) throw error;
  unfinished.push(`${step}: ${error.message}`);
};

/** Cloudflare's API, with the network's token. */
class Cloudflare {
  constructor(readonly token: string) {}

  /** Asks Cloudflare's API at `path` and gives its `result`, or throws why not, with the refusal's codes (`"code":10007`). */
  async ask<T = any>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.token}`);
    if (typeof init.body === "string") headers.set("content-type", "application/json");
    const answer = await fetch(`https://api.cloudflare.com/client/v4${path}`, { ...init, headers });
    const said = (await answer.json().catch(() => ({}))) as { success?: boolean; result?: T; errors?: unknown };
    if (!answer.ok || !said.success) throw new Error(`Cloudflare refused ${init.method ?? "GET"} ${path.split("?")[0]} (${answer.status}): ${JSON.stringify(said.errors ?? said)}`);
    return said.result as T;
  }

  /**
   * What Cloudflare says is live of `name` in `account`, or `null` where there's no such Worker (code 10007). A request
   * that failed any other way says nothing of it, so it ends the deploy: taken for "no edge yet" it deployed the edge
   * without its bindings to a live one (PTC, 30 Nov).
   */
  async live(account: string, name: string): Promise<Live | null> {
    const scripts = `/accounts/${account}/workers/scripts/${name}`;
    try {
      const active = (await this.ask(`${scripts}/deployments`)).deployments?.[0]?.versions?.[0];
      if (!active) return null;
      const viewed = await this.ask(`${scripts}/versions/${active.version_id}`);
      const bound = viewed.resources?.bindings?.find((binding: { name: string }) => binding.name === "VERSION");
      return { version: active.version_id, percentage: active.percentage, tag: viewed.annotations?.["workers/tag"], build: bound?.text };
    } catch (error) {
      if (error instanceof Error && error.message.includes('"code":10007')) return null;
      throw error;
    }
  }
}

/** The zone `at` is on, as Cloudflare says to the token, with the account it's in. */
async function zoneOf(api: Cloudflare, at: URL) {
  const labels = at.hostname.split(".");
  let zone: { id: string; name: string; account: { id: string; name: string } } | undefined;
  for (let from = 0; !zone && from < labels.length - 1; from++) zone = (await api.ask(`/zones?name=${labels.slice(from).join(".")}`).catch(() => []))[0];
  if (!zone) throw new Error(`The Cloudflare token for ${at.hostname} reaches no zone it's on, so nothing was deployed: it's another network's token, or it can't read the zone`);
  return zone;
}

/** A Workflow as a Worker's config names it, which a binding to it doesn't make. */
export interface Workflow {
  name: string;
  class_name: string;
  script_name: string;
}

/** Makes `workflow` in the account of `address`'s zone, or leaves it as it is, as Wrangler does at each deploy. */
export async function made(token: string, address: string, workflow: Workflow) {
  const api = new Cloudflare(token);
  const { account } = await zoneOf(api, new URL(address));
  await workflowMade(api, account.id, workflow);
}

async function workflowMade(api: Cloudflare, account: string, { name, class_name, script_name }: Workflow) {
  await api.ask(`/accounts/${account}/workflows/${name}`, { method: "PUT", body: JSON.stringify({ class_name, script_name }) });
}

/** Reads the build, the account and what's live, checks a deploy may go ahead, and makes the network's tunnels. */
async function planned(deploy: Deploy, api: Cloudflare, at: URL): Promise<Plan> {
  // Deployed to the account of the zone the address is on, as Cloudflare says to the token, and nowhere the token can't
  // see the zone: a token taken for another network's once deployed one network's Workers in place of another's (20 Nov).
  const zone = await zoneOf(api, at);
  const built = JSON.parse(decoded((await deploy.files("workers.json")).get("workers.json"))!) as { version: string; releases: string; workers: Built[] };
  // Two deploys at once, from builds apart, left a network's web clients on an older renderer (22 Nov): a deploy reads
  // the build the edge says it is (its window page's update, `edge.js` writes it) before it deploys anything.
  const said = await fetch(new URL("/page/update.signed.json", at), { cache: "no-store" })
    .then(async (answer) => (answer.ok ? (JSON.parse(((await answer.json()) as { update: string }).update) as { version?: string }) : null))
    .catch(() => null);
  if (!deploy.allowDowngrade && said?.version && newer(said.version, built.version))
    throw new Error(`The edge at ${at.host} is ${said.version}, newer than this build, ${built.version}: nothing was deployed`);
  // A deploy to a network's old address would take its name off the edge where it moved (PTC's, 22 Nov): one to an
  // address the edge doesn't answer at, where it answers at another, deploys nothing.
  const edge = built.workers.find(({ kind }) => kind === "edge")!;
  const elsewhere = (await api.ask<{ hostname: string }[]>(`/accounts/${zone.account.id}/workers/domains?service=${edge.name}`)).map(({ hostname }) => hostname).filter((hostname) => hostname !== at.hostname);
  if (elsewhere.length) throw new Error(`The edge answers at ${elsewhere.join(", ")}, not ${at.hostname}: nothing was deployed. Remove that name from the edge first to move the network`);
  const account = zone.account.id;
  const before = Object.fromEntries(await Promise.all(built.workers.map(async ({ name }) => [name, await api.live(account, name)] as const)));
  // A token made before the network's servers ran its tunnels can't make one (PTC's, 2 Dec).
  await Promise.all(["servers", "relay"].map((kind) => tunnel(api, { id: zone.id, name: zone.name, account }, at, kind))).catch((error: Error) => {
    throw new Error(`${error.message}. The network's Cloudflare token needs Account › Cloudflare Tunnel › Edit and Zone › DNS › Edit`);
  });
  // The runtime of this build's own release, not the latest's: GitHub's latest is the one before until the release is
  // published (an edge deployed 20 s early kept the earlier build's server image, 6 Dec), and a newer one's after.
  // The deploy fails until it's listed, and the update tries it again.
  const tags = [`server-v${built.version}`, `edge-v${built.version}`];
  const own = (tag: string) => built.releases.replace("/latest/download", `/download/${encodeURIComponent(tag)}`);
  let listed: Response | undefined;
  for (const one of tags) if ((listed = await fetch(`${own(one)}/linux-x86_64.json?${Date.now()}`)).ok) break;
  if (!listed?.ok) throw new Error(`The core's release of ${built.version} isn't listed yet (${listed?.status}), which has the server runtime and code its image is of`);
  const parts = (await listed.json()) as Record<string, { sha256: string; build: string }>;
  const [runtime, code] = [parts["server-runtime"], parts["server-code"]];
  const server = { build: code.build, image: await hex(`${runtime.sha256} ${code.sha256}`) };
  return { account: zone.account, zone: { id: zone.id, name: zone.name }, version: built.version, workers: built.workers, before, server };
}

/**
 * One of the network's Cloudflare Tunnels, `kind` (`servers`, which every network server runs a replica of, or `relay`,
 * which the one running the network's relay does: `core/runtime/src/serve/tunnel.rs`), made where there's none,
 * with its hostname beside
 * the address (`<kind>.<zone>` for a network at its zone's apex, else `<its first label>-<kind>.<zone>`), under one label
 * so the zone's certificate covers it. Gives the hostname and the token a connector runs with.
 */
async function tunnel(api: Cloudflare, zone: { id: string; name: string; account: string }, at: URL, kind: string) {
  const tunnels = `/accounts/${zone.account}/cfd_tunnel`;
  const name = `${kind}-${at.hostname}`;
  const secret = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  const made = (await api.ask(`${tunnels}?name=${name}&is_deleted=false`))[0] ?? (await api.ask(tunnels, { method: "POST", body: JSON.stringify({ name, config_src: "local", tunnel_secret: secret }) }));
  const host = at.hostname === zone.name ? `${kind}.${zone.name}` : `${at.hostname.split(".")[0]}-${kind}.${zone.name}`;
  const record = { type: "CNAME", name: host, content: `${made.id}.cfargotunnel.com`, proxied: true };
  const [kept] = await api.ask(`/zones/${zone.id}/dns_records?name=${host}`);
  if (!kept) await api.ask(`/zones/${zone.id}/dns_records`, { method: "POST", body: JSON.stringify(record) });
  else if (kept.content !== record.content || !kept.proxied) await api.ask(`/zones/${zone.id}/dns_records/${kept.id}`, { method: "PUT", body: JSON.stringify(record) });
  return { host, token: (await api.ask(`${tunnels}/${made.id}/token`)) as string };
}

/**
 * Deploys `worker` where it isn't live as its build's tag, `again` where it was deployed without a binding to a Worker
 * that wasn't there yet: binding to a Worker that isn't `there` yet are left out, as Cloudflare refuses them, and said
 * (`without`), so it's deployed again once they are. Gives whether it deployed it.
 */
async function uploaded(deploy: Deploy, api: Cloudflare, plan: Plan, worker: Built, there: string[], again = false): Promise<{ deployed: boolean; without?: boolean }> {
  const { name, kind } = worker;
  const account = plan.account.id;
  const at = new URL(deploy.address);
  const folder = `workers/${name}/`;
  const live = plan.before[name];
  let tag = worker.tag;
  const secrets: Record<string, string> = { ...(await deploy.secrets?.(name)) };
  const vars: Record<string, unknown> = {};
  const bindings: { durable_objects?: object[] } = {};
  let containers: { name: string; class_name: string; images: Record<string, string> }[] | undefined;
  let exports: Record<string, unknown> | undefined;
  if (kind === "edge") {
    // The network's deployer, which its update deploys the edge from, and the Cloudflare server, which it tells when a
    // server comes or goes (`relay/presence.ts`), each where it's deployed.
    const deployer = plan.workers.find(({ kind }) => kind === "deployer");
    const server = plan.workers.find(({ kind }) => kind === "server");
    bindings.durable_objects = [
      ...(deployer ? [{ name: "DEPLOYER", class_name: "EdgeDeploy", script_name: deployer.name }] : []),
      ...(server ? [{ name: "SERVER", class_name: "Server", script_name: server.name }] : []),
    ];
  }
  if (kind === "server") {
    const images = await serverImages(deploy, api, plan, name);
    containers = images.containers;
    exports = images.exports;
    // A new image is a new tag, as is an app's, and the Worker deployed again to take it.
    tag = (await hex(`${tag} ${JSON.stringify(containers)}`)).slice(0, 24);
  }
  const pipelineBindings: { name: string; type: "pipelines"; stream: string }[] = [];
  if (kind === "logpush") {
    const bucket = deploy.bucket && new URL(deploy.bucket).pathname.slice(1);
    if (bucket) {
      const bound = await telemetryPipelines(api, account, bucket, deploy.token);
      pipelineBindings.push(...bound);
      vars.ACCOUNT_ID = account;
      vars.TELEMETRY_BUCKET = bucket;
      if (!live) secrets.BASIN_SQL_TOKEN = deploy.token;
      tag = (await hex(`${tag} ${account} ${bucket} ${JSON.stringify(pipelineBindings)}`)).slice(0, 24);
    }
  }
  // A Worker whose containers have no application yet is deployed again, as below: a Durable Object class has a container
  // only in a version uploaded after its application was made (6 Dec: a new script, the Cloudflare server's, ran with none).
  // A part with images is deployed again where its live version has no containers, as one deployed before its images were copied.
  if (!again && live?.tag === tag && live.percentage === 100 && !(containers && (await applicationsMissing(api, account, name, containers))) && !(worker.containers && (await withoutContainers(api, account, name, live.version)))) return { deployed: false };
  // The release is read only for a Worker that's deployed.
  const files = await deploy.files(folder);
  const config = JSON.parse(decoded(files.get(`${folder}wrangler.jsonc`))!);
  if (config.containers) {
    const images = await partImages(api, plan, name, config.containers, config.exports ?? {});
    containers = images.containers;
    exports = images.exports;
  }
  exports ??= config.exports;
  if (kind === "edge" || kind === "server") {
    // The edge reaches the network's servers at its tunnel's address (`origin.ts`), and the Cloudflare server's container
    // runs its connectors, with the tunnels' tokens, the same until a tunnel's made again.
    const [servers, relay] = await Promise.all(["servers", "relay"].map((kind) => tunnel(api, { ...plan.zone, account }, at, kind)));
    Object.assign(secrets, { TUNNEL_TOKEN: servers.token, RELAY_TOKEN: relay.token });
    if (kind === "edge") Object.assign(vars, { ADDRESS: at.origin, ORIGIN: `https://${servers.host}`, RELAY_ORIGIN: `https://${relay.host}` });
    if (kind === "server") vars.ADDRESS = at.origin;
  }
  if (kind === "deployer") {
    vars.ADDRESS = at.origin;
    // It deploys with this deploy's token, which it's given each time it's deployed.
    secrets.CLOUDFLARE_API_TOKEN = deploy.token;
  }
  if (kind === "logpush") secrets.LOGPUSH_SECRET = await logpushSecret(api, plan, at);
  const durable = [...(config.durable_objects?.bindings ?? []), ...(bindings.durable_objects ?? [])];
  const missing = (script?: string) => script !== undefined && script !== name && !there.includes(script);
  const without = durable.some(({ script_name }) => missing(script_name)) || (config.services ?? []).some(({ service }: { service: string }) => missing(service));
  const d1 = await databases(api, account, config.d1_databases ?? []);
  const migrations = await migrationsFor(api, account, name, config.migrations ?? []);
  if (containers) await prepared(api, account, containers);
  const assets = config.assets ? await assetsUploaded(deploy, api, account, name, config, files) : undefined;
  const metadata = {
    main_module: config.main.replace(/^bundle\//, ""),
    bindings: [
      ...Object.entries({ ...config.vars, ...vars }).map(([key, value]) => (typeof value === "string" ? { name: key, type: "plain_text", text: value } : { name: key, type: "json", json: value })),
      ...Object.entries(secrets).map(([key, text]) => ({ name: key, type: "secret_text", text })),
      // Each secret it needs and isn't given here is the live one's, as Wrangler asks (`secrets.required`): a Worker with
      // none fails its upload, where `keep_bindings` alone took them from the newest version uploaded, which may have none.
      ...((config.secrets?.required ?? []) as string[]).filter((key) => !(key in secrets)).map((key) => ({ name: key, type: "inherit" })),
      ...durable.filter(({ script_name }) => !missing(script_name)).map(({ name, class_name, script_name }) => ({ name, type: "durable_object_namespace", class_name, ...(script_name && { script_name }) })),
      ...(config.workflows ?? []).map(({ binding, name, class_name, script_name }: Record<string, string>) => ({ type: "workflow", name: binding, workflow_name: name, class_name, ...(script_name && { script_name }) })),
      ...(config.services ?? []).filter(({ service }: { service: string }) => !missing(service)).map(({ binding, service, entrypoint, props }: Record<string, unknown>) => ({ name: binding, type: "service", service, ...(entrypoint ? { entrypoint } : {}), ...(props ? { props } : {}) })),
      ...d1.map(({ binding, id }) => ({ name: binding, type: "d1", id })),
      ...(config.pipelines ?? []).map(({ binding, stream, pipeline }: Record<string, string>) => ({ name: binding, type: "pipelines", ...(stream ? { stream } : { pipeline }) })),
      ...pipelineBindings,
      ...(config.images ? [{ name: config.images.binding, type: "images" }] : []),
      ...(config.version_metadata ? [{ name: config.version_metadata.binding, type: "version_metadata" }] : []),
      ...(config.assets?.binding ? [{ name: config.assets.binding, type: "assets" }] : []),
      ...(config.worker_loaders ?? []).map(({ binding }: { binding: string }) => ({ name: binding, type: "worker_loader" })),
      ...(config.artifacts ?? []).map(({ binding, namespace }: { binding: string; namespace: string }) => ({ name: binding, type: "artifacts", namespace })),
    ],
    ...(containers && { containers }),
    compatibility_date: config.compatibility_date,
    ...(config.compatibility_flags && { compatibility_flags: config.compatibility_flags }),
    ...(migrations && { migrations }),
    ...(config.durable_objects?.code_update_strategy && { code_update_strategy: config.durable_objects.code_update_strategy }),
    ...(exports && Object.keys(exports).length && { exports }),
    // Its secrets are kept between deploys: a network's first deploy is given them (`deploy.ts`'s `secrets` files).
    keep_bindings: ["secret_text", "secret_key"],
    ...(config.logpush !== undefined && { logpush: config.logpush }),
    ...(config.limits && { limits: config.limits }),
    annotations: { "workers/tag": tag, "workers/message": `${plan.version}${again ? ", bound to every Worker" : ""}` },
    ...(assets && { assets }),
    ...(config.observability && { observability: config.observability }),
  };
  checkConfig(name, config);
  const form = new FormData();
  form.set("metadata", JSON.stringify(metadata));
  for (const [path, bytes] of files) {
    if (!path.startsWith(`${folder}bundle/`)) continue;
    const module = path.slice(`${folder}bundle/`.length);
    form.set(module, new File([bytes], module, { type: moduleType(module, config.rules ?? []) }));
  }
  await api.ask(`/accounts/${account}/workers/scripts/${name}?excludeScript=true&bindings_inherit=strict`, { method: "PUT", body: form });
  // As Wrangler sets them as it deploys: its Cron Triggers, no workers.dev address, and the edge at the network's
  // address, which Cloudflare attaches to it, making its DNS record and certificate.
  await api.ask(`/accounts/${account}/workers/scripts/${name}/schedules`, { method: "PUT", body: JSON.stringify((config.triggers?.crons ?? []).map((cron: string) => ({ cron }))) });
  if (!live) await api.ask(`/accounts/${account}/workers/scripts/${name}/subdomain`, { method: "POST", body: JSON.stringify({ enabled: false, previews_enabled: false }) });
  if (kind === "edge") await api.ask(`/accounts/${account}/workers/domains`, { method: "PUT", body: JSON.stringify({ hostname: at.hostname, service: name, environment: "production", zone_id: plan.zone.id }) });
  if (containers && (await applications(api, account, name, containers)) && !again) return uploaded(deploy, api, plan, worker, there, true);
  // Its Workflows, as Wrangler makes them once the script that runs them is up: a binding names one, and doesn't make it.
  for (const { name: workflow, class_name, script_name } of config.workflows ?? []) await workflowMade(api, account, { name: workflow, class_name, script_name: script_name ?? name });
  // A part's D1 databases are made what they should be by their migrations, as Wrangler applies them, once it's deployed.
  for (const database of d1) await migrated(api, account, database, files, folder);
  return { deployed: true, without };
}

/** The config keys this deploys, which are all a Worker of the edge has: one with more is refused rather than deployed without it. */
const KNOWN = new Set(["name", "main", "base_dir", "no_bundle", "find_additional_modules", "rules", "compatibility_date", "compatibility_flags", "workers_dev", "triggers", "observability", "logpush", "limits", "vars", "secrets", "durable_objects", "migrations", "services", "workflows", "d1_databases", "pipelines", "images", "version_metadata", "assets", "containers", "exports", "worker_loaders", "artifacts"]);
function checkConfig(name: string, config: Record<string, unknown>) {
  const unknown = Object.keys(config).filter((key) => !KNOWN.has(key));
  if (unknown.length) throw new Error(`${name}'s config has ${unknown.join(", ")}, which the deploy doesn't upload: add it to \`deployer/deploy.ts\``);
}

/** A module's type, by Wrangler's rules: the config's own (`Text`, `Data`, `CompiledWasm`) first, then its extension's. */
function moduleType(module: string, rules: { type: string; globs: string[] }[]) {
  const glob = (pattern: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\//g, "(.*/)?").replace(/\*/g, "[^/]*")}$`);
  const ruled = rules.find(({ globs }) => globs.some((pattern) => glob(pattern).test(module)));
  if (ruled) return { Text: "text/plain", Data: "application/octet-stream", CompiledWasm: "application/wasm", ESModule: "application/javascript+module" }[ruled.type] ?? "application/octet-stream";
  return MODULES[module.split(".").pop() ?? ""] ?? "application/octet-stream";
}

/** The migrations Cloudflare is yet to apply to `name`'s Durable Objects, from the tag it's on, as Wrangler gives them. */
async function migrationsFor(api: Cloudflare, account: string, name: string, configured: { tag: string }[]) {
  if (!configured.length) return undefined;
  const steps = (from: number) => configured.slice(from).map(({ tag: _, ...rest }) => rest);
  const newTag = configured.at(-1)!.tag;
  const on = await api.ask(`/accounts/${account}/workers/services/${name}`).then(
    (service) => service.default_environment?.script?.migration_tag as string | undefined,
    (error: Error) => {
      if (error.message.includes("(404)")) return undefined;
      throw error;
    },
  );
  if (!on) return { new_tag: newTag, steps: steps(0) };
  const at = configured.findIndex(({ tag }) => tag === on);
  if (at === configured.length - 1) return undefined;
  return { old_tag: on, new_tag: newTag, steps: steps(at + 1) };
}

/** A part's D1 databases, each by its id, made where the account has none of its name, as Wrangler makes them. */
async function databases(api: Cloudflare, account: string, configured: { binding: string; database_name: string; database_id?: string; migrations_dir?: string }[]) {
  return Promise.all(
    configured.map(async ({ binding, database_name, database_id, migrations_dir }) => {
      const id = database_id ?? (await api.ask(`/accounts/${account}/d1/database?name=${encodeURIComponent(database_name)}`)).find((database: { name: string }) => database.name === database_name)?.uuid ?? (await api.ask(`/accounts/${account}/d1/database`, { method: "POST", body: JSON.stringify({ name: database_name }) })).uuid;
      return { binding, id: id as string, migrations: migrations_dir };
    }),
  );
}

/** Applies the migrations `database` hasn't had yet, in order, each with its record in `d1_migrations`, as Wrangler's `d1 migrations apply` does. */
async function migrated(api: Cloudflare, account: string, database: { binding: string; id: string; migrations?: string }, files: Map<string, Uint8Array>, folder: string) {
  if (!database.migrations) return;
  const query = (sql: string) => api.ask(`/accounts/${account}/d1/database/${database.id}/query`, { method: "POST", body: JSON.stringify({ sql }) });
  await query("CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);");
  const applied = new Set(((await query("SELECT name FROM d1_migrations ORDER BY id"))[0]?.results ?? []).map(({ name }: { name: string }) => name));
  const prefix = `${folder}${database.migrations}/`;
  const pending = [...files.keys()].filter((path) => path.startsWith(prefix) && path.endsWith(".sql")).sort();
  for (const path of pending) {
    const file = path.slice(prefix.length);
    if (applied.has(file)) continue;
    await query(`${decoded(files.get(path))}\nINSERT INTO d1_migrations (name) values ('${file.replaceAll("'", "''")}');`).catch((error: Error) => {
      throw new Error(`${database.binding}'s migration ${file} didn't apply: ${error.message}`);
    });
  }
}

/**
 * Uploads `name`'s static assets as Wrangler does (https://developers.cloudflare.com/workers/static-assets/direct-upload/):
 * their manifest, by each file's hash, then only the files Cloudflare says it hasn't got. Gives the upload's metadata.
 */
async function assetsUploaded(deploy: Deploy, api: Cloudflare, account: string, name: string, config: any, files: Map<string, Uint8Array>) {
  // The edge's are the web client's files (`../../web`), the rest's beside them (`assets`).
  const directory = config.assets.directory === "../../web" ? "web/" : `workers/${name}/${config.assets.directory}/`;
  const assets = directory === "web/" ? await deploy.files("web/") : files;
  const special = ["_headers", "_redirects", ".assetsignore"];
  const manifest: Record<string, { hash: string; size: number }> = {};
  const byHash = new Map<string, { bytes: Uint8Array; type: string }>();
  for (const [path, bytes] of assets) {
    if (!path.startsWith(directory)) continue;
    const file = path.slice(directory.length);
    if (special.includes(file)) continue;
    const extension = file.includes(".") ? file.split(".").pop()! : "";
    // As Wrangler hashes a file, so a file it uploaded is one Cloudflare has.
    const hash = bytesToHex(blake3(new TextEncoder().encode(base64(bytes) + extension))).slice(0, 32);
    manifest[`/${file}`] = { hash, size: bytes.length };
    byHash.set(hash, { bytes, type: mime.getType(file) ?? "application/octet-stream" });
  }
  const session = await api.ask(`/accounts/${account}/workers/scripts/${name}/assets-upload-session`, { method: "POST", body: JSON.stringify({ manifest }) });
  let jwt: string = session.jwt;
  for (const bucket of (session.buckets ?? []) as string[][]) {
    const form = new FormData();
    for (const hash of bucket) {
      const { bytes, type } = byHash.get(hash)!;
      form.append(hash, new File([base64(bytes)], hash, { type }));
    }
    const answer = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/workers/assets/upload?base64=true`, { method: "POST", headers: { authorization: `Bearer ${session.jwt}` }, body: form });
    const said = (await answer.json().catch(() => ({}))) as { result?: { jwt?: string }; errors?: unknown };
    if (!answer.ok) throw new Error(`Cloudflare refused ${name}'s assets (${answer.status}): ${JSON.stringify(said.errors ?? said)}`);
    if (said.result?.jwt) jwt = said.result.jwt;
  }
  const own = (file: string) => decoded(assets.get(`${directory}${file}`));
  return {
    jwt,
    config: {
      ...(config.assets.html_handling && { html_handling: config.assets.html_handling }),
      ...(config.assets.not_found_handling && { not_found_handling: config.assets.not_found_handling }),
      ...(config.assets.run_worker_first !== undefined && { run_worker_first: config.assets.run_worker_first }),
      ...(own("_headers") !== undefined && { _headers: own("_headers") }),
      ...(own("_redirects") !== undefined && { _redirects: own("_redirects") }),
    },
  };
}

function base64(bytes: Uint8Array) {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** What Logpush's job shows to say a request is its own: from the servers' tunnel's token, as the origin secret is (`origin.ts`). */
async function logpushSecret(api: Cloudflare, plan: Plan, at: URL) {
  const { token } = await tunnel(api, { ...plan.zone, account: plan.account.id }, at, "servers");
  return hex(`one-logpush\n${token}`);
}

/** Makes the account's Logpush job, or makes it as it should be. */
async function logpushed(api: Cloudflare, plan: Plan, at: URL) {
  const edge = plan.workers.find(({ kind }) => kind === "edge")!;
  const job = {
    destination_conf: `${at.origin}/telemetry?header_Authorization=Bearer%20${await logpushSecret(api, plan, at)}`,
    enabled: true,
    max_upload_interval_seconds: 60,
    output_options: { output_type: "ndjson", field_names: ["Event", "EventTimestampMs", "EventType", "Exceptions", "Logs", "Outcome", "ScriptName", "Entrypoint", "WallTimeMs"] },
  };
  const name = `${edge.name}-logpush`;
  const jobs = `/accounts/${plan.account.id}/logpush/jobs`;
  const made = (await api.ask(jobs)).find((one: { name: string }) => one.name === name);
  await (made ? api.ask(`${jobs}/${made.id}`, { method: "PUT", body: JSON.stringify(job) }) : api.ask(jobs, { method: "POST", body: JSON.stringify({ ...job, name, dataset: "workers_trace_events" }) }));
  return true;
}

const TELEMETRY_SCHEMAS: Record<"traces" | "logs" | "metrics", { binding: string; table: string; fields: Record<string, unknown>[] }> = {
  traces: {
    binding: "ONE_TRACES",
    table: "opentelemetry_traces",
    fields: [
      { name: "timestamp", type: "timestamp", unit: "microsecond", required: true },
      { name: "timestamp_end", type: "timestamp", unit: "microsecond", required: false },
      { name: "duration_nano", type: "int64", required: false },
      { name: "trace_id", type: "string", required: false },
      { name: "span_id", type: "string", required: false },
      { name: "parent_span_id", type: "string", required: false },
      { name: "span_kind", type: "string", required: false },
      { name: "span_name", type: "string", required: true },
      { name: "span_status_code", type: "string", required: false },
      { name: "span_status_message", type: "string", required: false },
      { name: "service_name", type: "string", required: true },
      { name: "host_name", type: "string", required: false },
      { name: "service_version", type: "string", required: false },
      { name: "os_type", type: "string", required: false },
      { name: "one_app", type: "string", required: false },
      { name: "one_tool", type: "string", required: false },
      { name: "one_outcome", type: "string", required: false },
      { name: "one_for", type: "string", required: false },
      { name: "one_device", type: "string", required: false },
      { name: "one_server", type: "string", required: false },
      { name: "http_status_code", type: "int64", required: false },
      { name: "span_attributes", type: "json", required: false },
      { name: "resource_attributes", type: "json", required: false },
      { name: "span_events", type: "json", required: false },
    ],
  },
  logs: {
    binding: "ONE_LOGS",
    table: "opentelemetry_logs",
    fields: [
      { name: "timestamp", type: "timestamp", unit: "microsecond", required: true },
      { name: "observed_timestamp", type: "timestamp", unit: "microsecond", required: false },
      { name: "trace_id", type: "string", required: false },
      { name: "span_id", type: "string", required: false },
      { name: "severity_number", type: "int64", required: false },
      { name: "severity_text", type: "string", required: false },
      { name: "body", type: "string", required: false },
      { name: "event_name", type: "string", required: false },
      { name: "service_name", type: "string", required: true },
      { name: "host_name", type: "string", required: false },
      { name: "one_app", type: "string", required: false },
      { name: "one_for", type: "string", required: false },
      { name: "one_device", type: "string", required: false },
      { name: "log_attributes", type: "json", required: false },
      { name: "resource_attributes", type: "json", required: false },
    ],
  },
  metrics: {
    binding: "ONE_METRICS",
    table: "opentelemetry_metrics",
    fields: [
      { name: "timestamp", type: "timestamp", unit: "microsecond", required: true },
      { name: "metric_name", type: "string", required: true },
      { name: "value", type: "float64", required: true },
      { name: "le", type: "float64", required: false },
      { name: "service_name", type: "string", required: false },
      { name: "host_name", type: "string", required: false },
      { name: "one_app", type: "string", required: false },
      { name: "one_tool", type: "string", required: false },
      { name: "one_outcome", type: "string", required: false },
      { name: "one_for", type: "string", required: false },
      { name: "one_device", type: "string", required: false },
      { name: "attributes", type: "json", required: false },
    ],
  },
};

/**
 * Ensures Basin Catalog and the three telemetry pipelines (`one_traces`, `one_logs`, `one_metrics`) exist on `bucket`,
 * writes `telemetry/tables.json` into `bucket` so servers can locate each Iceberg table with S3 credentials alone, and
 * returns the Worker pipeline bindings for `network-greptimedb`.
 */
async function telemetryPipelines(api: Cloudflare, account: string, bucket: string, token: string): Promise<{ name: string; type: "pipelines"; stream: string }[]> {
  await api.ask(`/accounts/${account}/r2-catalog/${bucket}/enable`, { method: "POST" }).catch(() => {});
  // Ensure Basin Catalog maintenance credentials, compaction (64 MB target), and snapshot expiration (7d) are active so
  // small 60 s pipeline files don't pile up into hundreds of uncompacted manifests that inflate Basin SQL scan bytes.
  const catalog = await api
    .ask<{ credential_status?: string; maintenance_config?: { compaction?: { state?: string; target_size_mb?: string }; snapshot_expiration?: { state?: string; max_snapshot_age?: string } } }>(`/accounts/${account}/r2-catalog/${bucket}`)
    .catch(() => null);
  if (catalog && catalog.credential_status !== "present") {
    await api.ask(`/accounts/${account}/r2-catalog/${bucket}/credential`, { method: "POST", body: JSON.stringify({ token }) }).catch(() => {});
  }
  const mc = catalog?.maintenance_config;
  if (!mc || mc.compaction?.state !== "enabled" || mc.compaction?.target_size_mb !== "64" || mc.snapshot_expiration?.state !== "enabled" || mc.snapshot_expiration?.max_snapshot_age !== "7d") {
    await api
      .ask(`/accounts/${account}/r2-catalog/${bucket}/maintenance-configs`, {
        method: "POST",
        body: JSON.stringify({
          compaction: { state: "enabled", target_size_mb: "64" },
          snapshot_expiration: { state: "enabled", min_snapshots_to_keep: 5, max_snapshot_age: "7d" },
        }),
      })
      .catch(() => {});
  }
  const [streams, sinks, pipelines] = await Promise.all([
    api.ask<{ id: string; name: string }[]>(`/accounts/${account}/pipelines/v1/streams`),
    api.ask<{ id: string; name: string }[]>(`/accounts/${account}/pipelines/v1/sinks`),
    api.ask<{ id: string; name: string }[]>(`/accounts/${account}/pipelines/v1/pipelines`),
  ]);
  const bindings: { name: string; type: "pipelines"; stream: string }[] = [];
  for (const [signal, spec] of Object.entries(TELEMETRY_SCHEMAS) as [("traces" | "logs" | "metrics"), (typeof TELEMETRY_SCHEMAS)["traces"]][]) {
    const streamName = `one_${signal}`;
    const sinkName = `one_${signal}_sink`;
    const pipelineName = `one_${signal}_pipeline`;
    let stream = streams.find((s) => s.name === streamName);
    if (!stream) {
      stream = await api.ask<{ id: string; name: string }>(`/accounts/${account}/pipelines/v1/streams`, {
        method: "POST",
        body: JSON.stringify({ name: streamName, format: { type: "json" }, http: { enabled: true, authentication: true }, schema: { fields: spec.fields } }),
      });
    }
    if (!sinks.some((s) => s.name === sinkName)) {
      await api.ask(`/accounts/${account}/pipelines/v1/sinks`, {
        method: "POST",
        body: JSON.stringify({
          name: sinkName,
          type: "r2_data_catalog",
          format: { type: "parquet", compression: "zstd" },
          config: { bucket, namespace: "telemetry", table_name: spec.table, token, rolling_policy: { interval_seconds: 60 } },
        }),
      });
    }
    if (!pipelines.some((p) => p.name === pipelineName)) {
      await api.ask(`/accounts/${account}/pipelines/v1/pipelines`, {
        method: "POST",
        body: JSON.stringify({ name: pipelineName, sql: `INSERT INTO ${sinkName} SELECT * FROM ${streamName};` }),
      });
    }
    bindings.push({ name: spec.binding, type: "pipelines", stream: stream.id });
  }
  // Record each Iceberg table's `__r2_data_catalog/<ns>/<tbl>` prefix in `telemetry/tables.json` so servers read them via S3.
  const cfg = await fetch(`https://catalog.cloudflarestorage.com/${account}/${bucket}/v1/config?warehouse=${account}_${bucket}`, {
    headers: { authorization: `Bearer ${token}` },
  }).then((r) => (r.ok ? (r.json() as Promise<{ overrides?: { prefix?: string } }>) : null)).catch(() => null);
  const prefix = cfg?.overrides?.prefix;
  if (prefix) {
    const tables: Record<string, string> = {};
    for (const spec of Object.values(TELEMETRY_SCHEMAS)) {
      const tableUrl = `https://catalog.cloudflarestorage.com/${account}/${bucket}/v1/${prefix}/namespaces/telemetry/tables/${spec.table}`;
      const info = await fetch(tableUrl, {
        headers: { authorization: `Bearer ${token}` },
      })
        .then((r) => (r.ok ? (r.json() as Promise<{ metadata?: { location?: string; "default-spec-id"?: number; snapshots?: unknown[] } }>) : null))
        .catch(() => null);
      // Evolve brand-new empty tables from the default day(__ingest_ts) spec to hour(timestamp) so time-bounded queries
      // prune by hour. Existing tables with snapshots are skipped here because Basin SQL rejects mixed partition specs.
      if (info?.metadata && info.metadata["default-spec-id"] === 0 && !(info.metadata.snapshots?.length)) {
        await fetch(tableUrl, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({
            requirements: [{ type: "assert-default-spec-id", "default-spec-id": 0 }],
            updates: [
              { action: "add-spec", spec: { "spec-id": 1, fields: [{ "source-id": 2, "field-id": 1001, name: "timestamp_hour", transform: "hour" }] } },
              { action: "set-default-spec", "spec-id": -1 },
            ],
          }),
        }).catch(() => {});
      }
      const loc = info?.metadata?.location;
      if (loc) tables[spec.table] = loc.replace(new RegExp(`^s3://${bucket}/`), "");
    }
    if (Object.keys(tables).length) {
      const put = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${bucket}/objects/telemetry/tables.json`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(tables),
      });
      if (!put.ok) throw new Error(`The bucket ${bucket} didn't take telemetry/tables.json (${put.status} ${await put.text()})`);
    }
  }
  return bindings;
}

/**
 * Whether what's deployed is live, by what Cloudflare says, or why not: a deployment is all at once, so a Worker whose
 * deployment is the version just deployed at 100% is live, where the edge's own page can answer with the old build for a
 * while after. The edge is of this build and answers at the network's address.
 */
async function checked(api: Cloudflare, plan: Plan, at: URL, deployed: string[]) {
  const account = plan.account.id;
  for (const { name, kind, tag } of plan.workers) {
    if (!deployed.includes(name)) continue;
    const now = await api.live(account, name);
    const was = plan.before[name];
    const right = kind === "edge" ? now?.build === plan.version : kind === "server" || kind === "logpush" || now?.tag === tag;
    if (!now || now.percentage !== 100 || now.version === was?.version || !right) return `Cloudflare says ${name} runs ${now ? `${now.version} at ${now.percentage}%` : "nothing"}, not the build deployed`;
  }
  const edge = plan.workers.find(({ kind }) => kind === "edge")!;
  const domains = await api.ask<{ hostname: string }[]>(`/accounts/${account}/workers/domains?service=${edge.name}`);
  return domains.some(({ hostname }) => hostname === at.hostname) ? "" : `Cloudflare doesn't say the edge answers at ${at.hostname}`;
}

/** An image registry, by the OCI Distribution API (https://github.com/opencontainers/distribution-spec). */
class Registry {
  constructor(
    readonly at: string,
    readonly authorization: string,
  ) {}

  static MANIFESTS = "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json";

  async ask(path: string, init: RequestInit = {}) {
    const url = path.startsWith("http") ? path : `${this.at}/${path}`;
    const headers = new Headers(init.headers);
    headers.set("authorization", this.authorization);
    const answer = await fetch(url, { ...init, headers });
    // A redirect is where a blob is, which the caller follows (`serverImages`).
    if (!answer.ok && answer.status !== 404 && (answer.status < 300 || answer.status >= 400)) throw Object.assign(new Error(`${new URL(url).host} refused ${init.method ?? "GET"} ${path.split("?")[0]}: ${answer.status} ${await answer.text()}`), { status: answer.status });
    return answer;
  }

  /** Every tag of the repository, its pages followed. */
  async tags() {
    const tags: string[] = [];
    let next: string | null = "tags/list?n=1000";
    while (next) {
      const answer = await this.ask(next);
      tags.push(...(((await answer.json().catch(() => ({}))) as { tags?: string[] }).tags ?? []));
      next = /<([^>]+)>;\s*rel="?next"?/.exec(answer.headers.get("link") ?? "")?.[1] ?? null;
    }
    return tags;
  }

  /** The digest of the image tagged `tag`, or `null`. */
  async has(tag: string) {
    const answer = await this.ask(`manifests/${tag}`, { method: "HEAD", headers: { accept: Registry.MANIFESTS } });
    return answer.ok ? answer.headers.get("docker-content-digest") : null;
  }

  /** The manifest of `reference`, its bytes and media type, and of its linux/amd64 image where it's an index. */
  async manifest(reference: string): Promise<{ bytes: Uint8Array; type: string; parsed: any }> {
    const answer = await this.ask(`manifests/${reference}`, { headers: { accept: Registry.MANIFESTS } });
    if (!answer.ok) throw new Error(`${this.at} has no image ${reference}`);
    const bytes = new Uint8Array(await answer.arrayBuffer());
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (parsed.manifests) return this.manifest(parsed.manifests.find((one: any) => one.platform?.os === "linux" && one.platform?.architecture === "amd64").digest);
    return { bytes, type: answer.headers.get("content-type") ?? parsed.mediaType, parsed };
  }

  /** Whether it has the blob `digest`. */
  async hasBlob(digest: string) {
    return (await this.ask(`blobs/${digest}`, { method: "HEAD" })).ok;
  }

  /** Uploads the blob `digest`, `size` bytes, from `body`. */
  async put(digest: string, size: number, body: () => Promise<ReadableStream<Uint8Array> | Uint8Array>) {
    const started = await this.ask("blobs/uploads/", { method: "POST", headers: { "content-length": "0" } });
    const location = new URL(started.headers.get("location") ?? "", this.at);
    location.searchParams.set("digest", digest);
    const sent = await body();
    // Streamed with its length, as a Worker can't hold an image's layers (`FixedLengthStream`, Cloudflare's own), or as bytes.
    let streamed: ReadableStream<Uint8Array> | Uint8Array = sent;
    if (sent instanceof ReadableStream && typeof FixedLengthStream !== "function") streamed = new Uint8Array(await new Response(sent).arrayBuffer());
    else if (sent instanceof ReadableStream) {
      const sized = new FixedLengthStream(size);
      void sent.pipeTo(sized.writable);
      streamed = sized.readable;
    }
    const answer = await this.ask(location.href, { method: "PUT", body: streamed, headers: { "content-type": "application/octet-stream", "content-length": String(size) } });
    if (!answer.ok) throw new Error(`${this.at} lost the upload of ${digest}`);
  }

  /** Tags `manifest` as `tag`, and gives its digest. */
  async tag(tag: string, manifest: { bytes: Uint8Array; type: string }) {
    const answer = await this.ask(`manifests/${tag}`, { method: "PUT", body: manifest.bytes, headers: { "content-type": manifest.type } });
    if (!answer.ok) throw new Error(`${this.at} didn't take the image ${tag}`);
    return answer.headers.get("docker-content-digest") ?? `sha256:${await hex(manifest.bytes)}`;
  }
}

/**
 * The Cloudflare server's containers, with their images in the account's registry: its own (`server`) is the image of the
 * release's server runtime and code, the network server's image (`tooling/server-image`), copied from GitHub's registry the first time, layer by layer; the
 * apps' (`server/apps.ts`) are those the network's servers built and kept in its bucket. Each by its digest, as a
 * container of Cloudflare's `durable_object` scheduling policy takes no image from another registry.
 */
async function serverImages(deploy: Deploy, api: Cloudflare, plan: Plan, name: string) {
  const account = plan.account.id;
  const { username, password } = await api.ask(`/accounts/${account}/containers/registries/registry.cloudflare.com/credentials`, { method: "POST", body: JSON.stringify({ expiration_minutes: 30, permissions: ["push", "pull"] }) });
  const authorization = `Basic ${btoa(`${username}:${password}`)}`;
  const own = new Registry(`https://registry.cloudflare.com/v2/${account}/${name}`, authorization);
  const tag = `server-${plan.server.image}`;
  let digest = await own.has(tag);
  if (!digest) {
    const pull = (await (await fetch(`https://${IMAGES.registry}/token?scope=repository:${IMAGES.repository}:pull`)).json().catch(() => ({}))) as { token?: string };
    const published = new Registry(`https://${IMAGES.registry}/v2/${IMAGES.repository}`, `Bearer ${pull.token}`);
    if (!pull.token || !(await published.has(plan.server.image))) throw new Error(`the image of the release's server (${plan.server.build}) isn't published yet: \`tooling/server-image\` publishes it`);
    const manifest = await published.manifest(plan.server.image);
    for (const { digest, size } of [manifest.parsed.config, ...manifest.parsed.layers]) {
      if (await own.hasBlob(digest)) continue;
      await own.put(digest, size, async () => {
        // GitHub's registry answers with where the blob is, which takes no authorization of its own.
        const asked = await published.ask(`blobs/${digest}`, { redirect: "manual" });
        const blob = asked.status >= 300 && asked.status < 400 ? await fetch(asked.headers.get("location")!) : asked;
        if (!blob.ok || !blob.body) throw new Error(`${IMAGES.registry} didn't give the blob ${digest} (${blob.status})`);
        return blob.body;
      });
    }
    digest = await own.tag(tag, manifest);
  }
  const containers: { name: string; class_name: string; images: Record<string, string> }[] = [{ name: "server", class_name: "Server", images: { server: `registry.cloudflare.com/${account}/${name}@${digest}` } }];
  const exports = { Server: { type: "durable-object", storage: "sqlite", container: "server" }, AppContainer: { type: "durable-object", storage: "sqlite" } as Record<string, string> };
  // A token that may not read R2 (PTC's, 4 Dec) has no app's container on Cloudflare, and the Cloudflare server all the same.
  const apps = await appImages(deploy, api, account, new Registry(`https://registry.cloudflare.com/v2/${account}/${name}-apps`, authorization)).catch((error: Error & { status?: number }) => {
    if (error.status !== 401 && error.status !== 403) throw error;
    return {};
  });
  // The apps' containers once there's an image for them: Cloudflare takes no container without one.
  if (Object.keys(apps).length) {
    containers.push({ name: "apps", class_name: "AppContainer", images: apps });
    exports.AppContainer.container = "apps";
  }
  return { containers, exports };
}

/**
 * A part's containers (`containers` in the config `edge.js` ships), each from the image `tooling/publish-images` published
 * for its folder, copied the first time from GitHub's release to the account's registry, as an OCI archive
 * (`archived`), tagged by what it was built from and named by its digest, as a container of Cloudflare's `durable_object`
 * scheduling policy takes no image from another registry. Gives its containers and its Durable Object classes' exports, each with its container.
 */
async function partImages(api: Cloudflare, plan: Plan, name: string, wanted: { name: string; class_name: string; image: { hash: string; url: string } }[], exported: Record<string, object>) {
  const account = plan.account.id;
  const { username, password } = await api.ask(`/accounts/${account}/containers/registries/registry.cloudflare.com/credentials`, { method: "POST", body: JSON.stringify({ expiration_minutes: 30, permissions: ["push", "pull"] }) });
  const registry = new Registry(`https://registry.cloudflare.com/v2/${account}/${name}`, `Basic ${btoa(`${username}:${password}`)}`);
  const containers: { name: string; class_name: string; images: Record<string, string> }[] = [];
  const exports: Record<string, object> = { ...exported };
  for (const { name: container, class_name, image } of wanted) {
    const tag = image.hash.slice(0, 16);
    const digest =
      (await registry.has(tag)) ??
      (await archived(registry, tag, async () => {
        const answer = await fetch(image.url);
        if (!answer.ok || !answer.body) throw new Error(`${name}'s image ${image.url} isn't there (${answer.status})`);
        return answer.body;
      }));
    containers.push({ name: container, class_name, images: { [container]: `registry.cloudflare.com/${account}/${name}@${digest}` } });
    exports[class_name] = { ...exported[class_name], container };
  }
  return { containers, exports };
}

/**
 * The apps' container images, each by its name in the Cloudflare server's Worker (`app-<id>`) and its reference in `registry`,
 * where it's copied the first time from the network's bucket, which keeps
 * each as an OCI archive, `containers/<id>.tar`. An image no live Worker names any more goes from the registry
 * after a deploy (`pruned`).
 */
async function appImages(deploy: Deploy, api: Cloudflare, account: string, registry: Registry) {
  const bucket = deploy.bucket && new URL(deploy.bucket).pathname.slice(1);
  if (!bucket) return {};
  const r2 = `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${bucket}`;
  const asked = async (path: string) => {
    const answer = await fetch(`${r2}${path}`, { headers: { authorization: `Bearer ${api.token}` } });
    if (!answer.ok) throw Object.assign(new Error(`Cloudflare's R2 API refused ${path.split("?")[0]}: ${answer.status} ${await answer.text()}`), { status: answer.status });
    return answer;
  };
  const images: Record<string, string> = {};
  let cursor = "";
  do {
    const listed = (await (await asked(`/objects?prefix=containers/&per_page=1000${cursor && `&cursor=${cursor}`}`)).json()) as { result: { key: string }[]; result_info?: { cursor?: string } };
    for (const { key } of listed.result) {
      const id = /^containers\/([0-9a-f]{64})\.tar$/.exec(key)?.[1];
      if (!id) continue;
      const tag = id.slice(0, 16);
      const digest = (await registry.has(tag)) ?? (await archived(registry, tag, () => asked(`/objects/${key}`).then((answer) => answer.body!)));
      images[`app-${tag}`] = `${registry.at.replace("https://", "").replace("/v2/", "/")}@${digest}`;
    }
    cursor = listed.result_info?.cursor ?? "";
  } while (cursor);
  return images;
}

/**
 * Copies the image in an OCI archive (`podman save --format oci-archive`) to `registry` as `tag`, streaming it twice,
 * as a Worker can't hold it: once for its index and manifest, then for its blobs. Gives its digest.
 */
async function archived(registry: Registry, tag: string, archive: () => Promise<ReadableStream<Uint8Array>>) {
  const small = new Map<string, Uint8Array>();
  await untar(await archive(), async (path, size, body) => {
    if (size < 1 << 20) small.set(path.replace(/^\.\//, ""), new Uint8Array(await new Response(body).arrayBuffer()));
    else await body.cancel();
  });
  const index = JSON.parse(decoded(small.get("index.json"))!);
  const blob = (digest: string) => `blobs/${digest.replace(":", "/")}`;
  const manifestBytes = small.get(blob(index.manifests[0].digest))!;
  const manifest = JSON.parse(decoded(manifestBytes)!);
  const wanted = new Map([manifest.config, ...manifest.layers].map((one: { digest: string; size: number }) => [blob(one.digest), one]));
  await untar(await archive(), async (path, size, body) => {
    const one = wanted.get(path.replace(/^\.\//, ""));
    if (!one || (await registry.hasBlob(one.digest))) return body.cancel();
    await registry.put(one.digest, size, async () => body);
  });
  return registry.tag(tag, { bytes: manifestBytes, type: manifest.mediaType ?? "application/vnd.oci.image.manifest.v1+json" });
}

/**
 * Reads a tar stream (ustar, with GNU's long names and pax's paths, as GNU tar and Podman write them), handing each file
 * to `each` as its path, size and contents, which it reads or cancels before the next.
 */
export async function untar(stream: ReadableStream<Uint8Array>, each: (path: string, size: number, body: ReadableStream<Uint8Array>) => Promise<void>) {
  const reader = stream.getReader();
  let held = new Uint8Array(0);
  let ended = false;
  const fill = async (count: number) => {
    while (held.length < count && !ended) {
      const { value, done } = await reader.read();
      if (done) ended = true;
      else {
        const joined = new Uint8Array(held.length + value.length);
        joined.set(held);
        joined.set(value, held.length);
        held = joined;
      }
    }
    return held.length >= count;
  };
  const take = async (count: number) => {
    await fill(count);
    const taken = held.subarray(0, count);
    held = held.subarray(count);
    return taken;
  };
  /** A stream of the next `size` bytes, then the padding to 512 skipped. */
  const body = (size: number) => {
    let left = size;
    let finished!: () => void;
    const done = new Promise<void>((resolve) => (finished = resolve));
    const skip = async () => {
      while (left > 0) left -= (await take(Math.min(left, 1 << 16))).length || left;
      await take((512 - (size % 512)) % 512);
      finished();
    };
    const readable = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (left <= 0) {
          controller.close();
          await take((512 - (size % 512)) % 512);
          return finished();
        }
        if (!held.length) await fill(1);
        if (!held.length) throw new Error("the archive ended inside a file");
        const chunk = held.subarray(0, Math.min(left, held.length)).slice();
        held = held.subarray(chunk.length);
        left -= chunk.length;
        controller.enqueue(chunk);
      },
      cancel: () => skip(),
      // Read only when it's asked to, never ahead, as the archive's one reader can't serve two reads at once.
    }, { highWaterMark: 0 });
    return { readable, done };
  };
  const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes).replace(/\0.*$/s, "");
  let longName: string | undefined;
  while (await fill(512)) {
    const header = await take(512);
    if (header.every((byte) => byte === 0)) break;
    const size = parseInt(text(header.subarray(124, 136)).trim() || "0", 8);
    const type = String.fromCharCode(header[156]);
    const prefix = text(header.subarray(345, 500));
    let path = longName ?? (prefix ? `${prefix}/${text(header.subarray(0, 100))}` : text(header.subarray(0, 100)));
    longName = undefined;
    if (type === "L" || type === "x") {
      const data = text(await take(size));
      await take((512 - (size % 512)) % 512);
      longName = type === "L" ? data : /(?:^|\n)\d+ path=([^\n]*)/.exec(data)?.[1];
      continue;
    }
    const file = body(size);
    if (type === "0" || type === "\0") await each(path, size, file.readable);
    else await file.readable.cancel();
    await file.done;
    path = "";
  }
  await reader.cancel().catch(() => {});
}

/**
 * Deletes from the account's registry the images of the Worker `name`'s repositories (its own and its apps') that neither
 * its live deployment nor the one before names (`unused`), as `wrangler containers images delete` does: each tag, then
 * Cloudflare's garbage collection of the layers (the account's limit is in `checks/assumptions.ts`, `registry-size`).
 */
async function pruned(api: Cloudflare, account: string, name: string, repositories: string[]) {
  const deployments = (await api.ask(`/accounts/${account}/workers/scripts/${name}/deployments`)).deployments as { versions: { version_id: string }[] }[];
  const named = new Map<string, string[]>();
  const images = async (version: string) => {
    if (!named.has(version)) {
      const viewed = await api.ask(`/accounts/${account}/workers/scripts/${name}/versions/${version}`);
      const containers: { images: Record<string, string> }[] = viewed.resources?.script_runtime?.containers ?? [];
      named.set(version, containers.flatMap((container) => Object.values(container.images).map(digestOf)));
    }
    return named.get(version)!;
  };
  const seen = await Promise.all(deployments.map(async ({ versions }) => (await Promise.all(versions.map(({ version_id }) => images(version_id)))).flat()));
  const { username, password } = await api.ask(`/accounts/${account}/containers/registries/registry.cloudflare.com/credentials`, { method: "POST", body: JSON.stringify({ expiration_minutes: 30, permissions: ["push", "pull"] }) });
  const authorization = `Basic ${btoa(`${username}:${password}`)}`;
  let deleted = 0;
  for (const repository of repositories) {
    const registry = new Registry(`https://registry.cloudflare.com/v2/${account}/${repository}`, authorization);
    // Each tag with its digest. A `sha256:` tag is Cloudflare's own (an artifact it made for an image, which a delete refuses: 409), not one to delete.
    const tags = (await Promise.all((await registry.tags()).filter((tag) => !tag.startsWith("sha256:")).map(async (tag) => [tag, await registry.has(tag)] as const))).filter((pair): pair is [string, string] => pair[1] !== null);
    const gone = new Set(unused([...new Set(tags.map(([, digest]) => digest))], seen));
    for (const [tag, digest] of tags) {
      if (!gone.has(digest)) continue;
      await registry.ask(`manifests/${tag}`, { method: "DELETE" });
      deleted++;
    }
  }
  if (deleted) await new Registry(`https://registry.cloudflare.com/v2`, authorization).ask("gc/layers", { method: "PUT" });
}

/** Has Cloudflare make each image ready to run (`image-preparations`), as Wrangler does before it deploys a version that names it. */
async function prepared(api: Cloudflare, account: string, containers: { images: Record<string, string> }[]) {
  for (const image of new Set(containers.flatMap(({ images }) => Object.values(images)))) {
    for (let tries = 0; ; tries++) {
      const { status, reason } = await api.ask(`/accounts/${account}/containers/image-preparations`, { method: "POST", body: JSON.stringify({ image }) });
      if (status === "ready") break;
      if (status === "error") throw new Error(`Cloudflare couldn't prepare ${image}: ${reason}`);
      if (tries > 450) throw new Error(`Cloudflare didn't prepare ${image} in 15 minutes`);
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
}

/** Whether `name`'s version `version` has no containers. */
async function withoutContainers(api: Cloudflare, account: string, name: string, version: string) {
  const viewed = await api.ask(`/accounts/${account}/workers/scripts/${name}/versions/${version}`);
  return !viewed.resources?.script_runtime?.containers?.length;
}

/** Whether some of `name`'s containers have no application on its class's namespace (`applications`). */
async function applicationsMissing(api: Cloudflare, account: string, name: string, containers: { name: string; class_name: string }[]) {
  const namespaces = await api.ask<{ id: string; class: string; script: string }[]>(`/accounts/${account}/workers/durable_objects/namespaces?per_page=1000`);
  const existing = await api.ask<{ id: string }[]>(`/accounts/${account}/containers/applications`);
  return containers.some((container) => {
    const namespace = namespaces.find((one) => one.class === container.class_name && one.script === name);
    return !namespace || !existing.some(({ id }) => id === namespace.id);
  });
}

/**
 * The container application of each of `name`'s containers, made where there's none, as Wrangler makes it: by the
 * namespace of its Durable Object, whose id the application's is. One whose namespace is gone first, as Cloudflare keeps
 * one when its namespace goes (a rollback to a version without its class) and refuses another of its name (3 Dec). Gives
 * whether it made one, which the Worker is then deployed again for.
 */
async function applications(api: Cloudflare, account: string, name: string, containers: { name: string; class_name: string }[]) {
  let made = false;
  const namespaces = await api.ask<{ id: string; class: string; script: string }[]>(`/accounts/${account}/workers/durable_objects/namespaces?per_page=1000`);
  const existing = await api.ask<{ id: string; name: string; durable_objects?: { namespace_id: string } }[]>(`/accounts/${account}/containers/applications`);
  for (const application of existing) {
    if (!containers.some((container) => container.name === application.name) || !application.durable_objects) continue;
    if (!namespaces.some(({ id }) => id === application.durable_objects!.namespace_id)) await api.ask(`/accounts/${account}/containers/applications/${application.id}`, { method: "DELETE" });
  }
  for (const container of containers) {
    const namespace = namespaces.find((one) => one.class === container.class_name && one.script === name);
    if (!namespace) throw new Error(`${name}'s ${container.class_name} has no Durable Object namespace after it was deployed`);
    if (existing.some(({ id }) => id === namespace.id)) continue;
    await api.ask(`/accounts/${account}/containers/applications`, { method: "POST", body: JSON.stringify({ name: container.name, scheduling_policy: "durable_object", durable_objects: { namespace_id: namespace.id } }) });
    made = true;
  }
  return made;
}
