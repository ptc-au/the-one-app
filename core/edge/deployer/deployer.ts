// The network's deployer (`network-deployer`): where the edge deploys itself, as the network's update says
// (`updater/rules.ts`'s `deploy`), with the network's Cloudflare token, `CLOUDFLARE_API_TOKEN`, a secret of this Worker
// alone, as its owner sets it where the network's releases are made. No server of the network holds a token that can
// change the edge, its code or its databases: a server only says what it runs.
//
// Its one Durable Object (`EdgeDeploy`) runs a deploy in its Container (`run.js`), one at a time, as it's told, and
// asks it how it's going by its alarm until it ends or its time is up, then tells the network's updater how it went
// (`edge_deploy`), through the relay's Durable Object, as everything the updater hears comes.
import { DurableObject } from "cloudflare:workers";
import { here } from "../relay/common.ts";
import type { Presence } from "../relay/presence.ts";
import { RELEASE_KEY, RELEASES } from "../updater/releases.ts";
import run from "./run.js";

interface DeployerEnv {
  DEPLOY: DurableObjectNamespace<EdgeDeploy>;
  PRESENCE: DurableObjectNamespace<Presence>;
  /** The network's address, which `deploy.js` gives it. */
  ADDRESS: string;
  /** The network's Cloudflare token, which deploys the edge: its owner sets it here, and nowhere else the network runs. */
  CLOUDFLARE_API_TOKEN?: string;
}

/** A deploy asked for: the build, until when (ms since 1970), the network's bucket, which the fallback's apps' images are in, and whether it's started. */
interface Asked {
  build: string;
  until: number;
  bucket: string;
  started?: boolean;
}

/**
 * Its Container's size: Cloudflare's most CPU, 4 vCPU, which is billed only as it's used, and 4 GiB of memory, which is
 * billed by the second it's on, whatever's used. A deploy used 2.7 GiB at most, with the page cache, on Cloudflare's
 * `standard-2` (6 GiB), about 6 minutes a deploy (PTC, 5 Dec: 4.6 hours of every 12 deploying, about $8 a month on
 * each network).
 */
const INSTANCE = { vcpu: 4, memoryMib: 4096, diskMb: 8000 };

/** How often it asks the Container how the deploy's going. */
const LOOK = 15_000;
/**
 * How long before its `until` a deploy is stopped here, whatever its Container's clock says: `deploy.js` stops itself a
 * minute before by that clock (`MARGIN`), and the network's update starts the next deploy only at `until`.
 */
const STOP = 30_000;

export class EdgeDeploy extends DurableObject<DeployerEnv> {
  /** Starts deploying the edge of `build` (by its alarm, so the updater isn't held), stopping by `until`. */
  async deploy(asked: Asked) {
    await this.ctx.storage.put("asked", { build: asked.build, until: asked.until, bucket: asked.bucket });
    await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm() {
    const asked = await this.ctx.storage.get<Asked>("asked");
    if (!asked) return;
    const container = this.ctx.container!;
    if (!this.env.CLOUDFLARE_API_TOKEN) return this.ended(asked, { why: "the network's deployer has no Cloudflare token (its Worker's secret CLOUDFLARE_API_TOKEN)", setup: true });
    if (!asked.started) {
      // One left from a deploy before, whose time is up, is stopped: two at once undo each other.
      if (container.running) await container.destroy("A new deploy starts");
      await this.ctx.storage.delete("stopped");
      // It returns before the Container is up, and one Cloudflare can't start, or that stops, says so only to `monitor`,
      // which can't be asked of one that isn't running: so it's asked now, and what it says is kept for the next look.
      container.start({
        instance: INSTANCE,
        entrypoint: ["bun", "-e", run],
        env: { BUILD: asked.build, UNTIL: String(asked.until), ADDRESS: this.env.ADDRESS, RELEASES, RELEASE_KEY, BUCKET: asked.bucket, CLOUDFLARE_API_TOKEN: this.env.CLOUDFLARE_API_TOKEN },
        enableInternet: true,
      });
      await this.ctx.storage.put("asked", { ...asked, started: true });
      this.ctx.waitUntil(container.monitor().then(() => undefined, (error: Error & { exitCode?: number }) => this.ctx.storage.put("stopped", `${error?.message ?? error}${error?.exitCode === undefined ? "" : ` (exit code ${error.exitCode})`}`)));
      return this.ctx.storage.setAlarm(Date.now() + LOOK);
    }
    try {
      const said = await (await container.getTcpPort(8080).fetch("http://deployer/")).json<{ ended: boolean; why?: string }>();
      if (said.ended) return this.ended(asked, said.why === undefined ? {} : { why: said.why });
    } catch (error) {
      if (!container.running) return this.ended(asked, { why: `its Container stopped without saying how it went: ${(await this.ctx.storage.get<string>("stopped")) ?? error}` });
    }
    if (Date.now() >= asked.until - STOP) {
      await container.destroy("Its time is up");
      return this.ended(asked, { why: "it didn't end in its time, so it was stopped where it was, rolled back or not: the next deploy makes the edge whole" });
    }
    await this.ctx.storage.setAlarm(Math.min(Date.now() + LOOK, asked.until - STOP));
  }

  /** Tells the network's updater how the deploy of `asked.build` ended, and forgets it. */
  async ended(asked: Asked, how: { why?: string; setup?: boolean }) {
    await this.ctx.storage.delete("asked");
    await here(this.env.PRESENCE, (presence) => presence.updated({ edge_deploy: { build: asked.build, ...how } }));
  }
}

export default {
  fetch: () => new Response(null, { status: 404 }),
} satisfies ExportedHandler<DeployerEnv>;
