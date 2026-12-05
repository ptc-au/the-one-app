// The network's deployer (`network-deployer`): where the edge deploys itself, as the network's update says
// (`updater/rules.ts`'s `deploy`), with the network's Cloudflare token, `CLOUDFLARE_API_TOKEN`, a secret of this Worker
// alone. No server of the network holds a token that can change the edge, its code or its databases: a server only
// says what it runs.
//
// Its one Durable Object (`EdgeDeploy`) runs a deploy as a Workflow (`EdgeDeployWorkflow`, `deploy.ts`'s steps), one at
// a time, as it's told, and asks it how it's going by its alarm until it ends or its time is up, when it stops it, then
// tells the network's updater how it went (`edge_deploy`), through the relay's Durable Object, as everything the updater
// hears comes. The Workflow deploys the edge in the core's release of the build (`server-code`'s `edge/`, which
// `tooling/release` packs), taken only as the platform signed it (`RELEASE_KEY`), as `one` takes a build.
import { DurableObject, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { hexToBytes } from "@noble/hashes/utils.js";
import { here } from "../relay/common.ts";
import type { Presence } from "../relay/presence.ts";
import { RELEASE_KEY, RELEASES } from "../updater/releases.ts";
import { deploy, made, untar } from "./deploy.ts";

interface DeployerEnv {
  DEPLOY: DurableObjectNamespace<EdgeDeploy>;
  DEPLOYS: Workflow<Asked>;
  PRESENCE: DurableObjectNamespace<Presence>;
  /** The network's address, which the deploy gives it. */
  ADDRESS: string;
  /** The network's Cloudflare token, which deploys the edge: it's set here, and nowhere else the network runs. */
  CLOUDFLARE_API_TOKEN?: string;
}

/** A deploy asked for: the build, until when (ms since 1970), and the network's bucket, which the fallback's apps' images are in. */
interface Asked {
  build: string;
  until: number;
  bucket: string;
}

/** Its Workflow, as `wrangler.jsonc` names it. */
const WORKFLOW = { name: "network-edge-deploy", class_name: "EdgeDeployWorkflow", script_name: "network-deployer" };
/** How often it asks the Workflow how the deploy's going. */
const LOOK = 5_000;
/** How long before its `until` a deploy is stopped here: the Workflow starts no step a minute before (`deploy.ts`'s `MARGIN`). */
const STOP = 30_000;

export class EdgeDeploy extends DurableObject<DeployerEnv> {
  /** Starts deploying the edge of `build` (by its alarm, so the updater isn't held), stopping by `until`. */
  async deploy(asked: Asked) {
    await this.ctx.storage.put("asked", asked);
    await this.ctx.storage.delete("started");
    await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm() {
    const asked = await this.ctx.storage.get<Asked>("asked");
    if (!asked) return;
    if (!this.env.CLOUDFLARE_API_TOKEN) return this.ended(asked, { why: "the network's deployer has no Cloudflare token (its Worker's secret CLOUDFLARE_API_TOKEN)", setup: true });
    const started = await this.ctx.storage.get<string>("started");
    if (!started) {
      // One left from a deploy before, whose time is up, is stopped: two at once undo each other.
      const before = await this.ctx.storage.get<string>("instance");
      if (before) await (await this.env.DEPLOYS.get(before)).terminate().catch(() => {});
      // Its Workflow is made first, where a deploy before this one didn't make it, as it runs the deploy that would.
      await made(this.env.CLOUDFLARE_API_TOKEN, this.env.ADDRESS, WORKFLOW);
      const instance = await this.env.DEPLOYS.create({ params: asked });
      await this.ctx.storage.put({ started: instance.id, instance: instance.id });
      return this.ctx.storage.setAlarm(Date.now() + LOOK);
    }
    const instance = await this.env.DEPLOYS.get(started);
    const { status, error, output } = await instance.status();
    if (status === "complete") return this.ended(asked, (output as { why?: string } | undefined)?.why ? { why: (output as { why: string }).why } : {});
    if (status === "errored" || status === "terminated") return this.ended(asked, { why: error?.message ?? `its Workflow ${status}` });
    if (Date.now() >= asked.until - STOP) {
      await instance.terminate().catch(() => {});
      return this.ended(asked, { why: "it didn't end in its time, so it was stopped where it was, rolled back or not: the next deploy makes the edge whole" });
    }
    await this.ctx.storage.setAlarm(Math.min(Date.now() + LOOK, asked.until - STOP));
  }

  /** Tells the network's updater how the deploy of `asked.build` ended, and forgets it. */
  async ended(asked: Asked, how: { why?: string; setup?: boolean }) {
    await this.ctx.storage.delete(["asked", "started"]);
    await here(this.env.PRESENCE, (presence) => presence.updated({ edge_deploy: { build: asked.build, ...how } }));
  }
}

/** A deploy of the edge of a build, each of `deploy.ts`'s parts a step, none tried again: a failed deploy rolls back, and the network's update tries it again. */
export class EdgeDeployWorkflow extends WorkflowEntrypoint<DeployerEnv, Asked> {
  async run(event: WorkflowEvent<Asked>, step: WorkflowStep) {
    const { build, until, bucket } = event.payload;
    return deploy(
      { address: this.env.ADDRESS, token: this.env.CLOUDFLARE_API_TOKEN!, until, bucket, files: (prefix) => released(build, prefix) },
      (name, run) => step.do(name, { retries: { limit: 0, delay: 0 }, timeout: "15 minutes" }, run),
    );
  }
}

/**
 * The files of the core's release of `build` under `prefix` of its edge, read as it streams in, so only those are held,
 * and given only once the whole release is the one the platform signed.
 */
async function released(build: string, prefix: string) {
  const listed = await fetch(`${RELEASES}/linux-x86_64.json?${Date.now()}`);
  if (!listed.ok) throw new Error(`The core's release didn't answer (${listed.status})`);
  const code = ((await listed.json()) as Record<string, { build: string; sha256: string; signature: string; link: { url: string } }>)["server-code"];
  if (code?.build !== build) throw new Error(`The core's release has ${code?.build ?? "no server-code"}, not ${build}: a newer build's deploy follows`);
  const key = await crypto.subtle.importKey("raw", hexToBytes(RELEASE_KEY), "Ed25519", false, ["verify"]);
  const signature = Uint8Array.from(atob(code.signature), (char) => char.charCodeAt(0));
  const signed = await crypto.subtle.verify("Ed25519", key, signature, new TextEncoder().encode(`server-code ${build} ${code.sha256}`));
  const fetched = await fetch(code.link.url);
  if (!signed || !fetched.ok || !fetched.body) throw new Error(`The core's release of ${build} isn't as the platform signed it, so nothing was deployed`);
  const [hashed, read] = fetched.body.tee();
  const digest = new crypto.DigestStream("SHA-256");
  const hashing = hashed.pipeTo(digest);
  const files = new Map<string, Uint8Array>();
  const wanted = `./edge/${prefix}`;
  await untar(read.pipeThrough(new DecompressionStream("gzip")), async (path, _, body) => {
    if (path.startsWith(wanted)) files.set(path.slice("./edge/".length), new Uint8Array(await new Response(body).arrayBuffer()));
    else await body.cancel();
  });
  await hashing;
  const sha256 = [...new Uint8Array(await digest.digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  if (sha256 !== code.sha256) throw new Error(`The core's release of ${build} isn't as the platform signed it, so nothing was deployed`);
  return files;
}

export default {
  fetch: () => new Response(null, { status: 404 }),
} satisfies ExportedHandler<DeployerEnv>;
