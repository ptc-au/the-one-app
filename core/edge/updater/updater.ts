// Coordinates automatic edge deploys when a newer release is published.
import { DurableObject } from "cloudflare:workers";
import type { EdgeDeploy } from "../deployer/deployer.ts";
import { durable } from "../durable.ts";
import { expire, initial, update, type Input, type State } from "./rules.ts";

declare global {
  interface Env {
    DEPLOYER?: DurableObjectNamespace<EdgeDeploy>;
  }
}

export class NetworkUpdater extends DurableObject<Env> {
  async update(input: Input): Promise<{ status: object }> {
    const [state, now] = [(await this.ctx.storage.get<State>("state")) ?? initial(), Date.now()];
    const decided = update(state, input, this.env.VERSION, now);
    await this.ctx.storage.put("state", decided.state);
    if (decided.alarm !== null) await this.ctx.storage.setAlarm(decided.alarm);
    else await this.ctx.storage.deleteAlarm();
    if (decided.deploy) await this.deploy(decided.deploy);
    return { status: decided.status };
  }

  async alarm() {
    const state = await this.ctx.storage.get<State>("state");
    if (!state) return;
    const { timedOut, due } = expire(state, Date.now());
    const input: Input = timedOut ? { expired: true } : due ? { now: true } : { status: true };
    await durable(this.env.PRESENCE, "network", (presence) => presence.updated(input));
  }

  async deploy({ build, until }: { build: string; until: number }) {
    if (this.env.DEPLOYER) return durable(this.env.DEPLOYER, "edge", (deployer) => deployer.deploy({ build, until, bucket: this.env.BUCKET }));
    const why = "the network has no deployer yet: its owner deploys the edge once from where releases are made (`bun edge.js deploy`)";
    this.ctx.waitUntil(durable(this.env.PRESENCE, "network", (presence) => presence.updated({ edge_deploy: { build, why, setup: true } })));
  }
}
