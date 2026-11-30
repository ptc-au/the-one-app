// The network update: one per network (`NetworkUpdater`), which takes the network's servers to the latest builds
// the core released (`core.ts`), by itself, as self-updating software and a small cluster that holds leases do
// (Tailscale, CockroachDB's rolling upgrades). Nobody runs `one update`: releasing a build is all. What it decides,
// and when, is `rules.ts`'s: this keeps what it decides and does what that says.
//
// It hears only through the relay's Durable Object, which calls it: a build released (`core.ts`) or Update Now (`/relay/update`), what each server says of itself as it changes (`/relay/seen`), and a
// server coming or going there. Each time it's given who's here (`Presence`), and answers with what it is, and what
// every server is to do, which the relay tells them all (`notifications/one/update`). So it decides only as it's
// told something, and its alarm only marks what didn't finish in time, and when one behind tries again: a server that
// hears nothing new from it has nothing to do.
import { DurableObject } from "cloudflare:workers";
import { changes } from "../presigner/presigner.ts";
import { relay } from "../relay/common.ts";
import { expire, initial, update, type ActsFor, type Input, type Presence, type Reported, type Said, type State } from "./rules.ts";

export class NetworkUpdater extends DurableObject<Env> {
  async update(input: Input, presence: Record<string, Presence | null>): Promise<{ status: object; broadcast?: string }> {
    const state = (await this.ctx.storage.get<State>("state")) ?? initial();
    const decided = update(state, await this.reported(), input, presence, await this.actsFor(presence), this.env.VERSION, Date.now());
    if (decided.forget.length) await this.ctx.storage.delete(decided.forget.map((key) => `reported ${key}`));
    for (const key of decided.keep) await this.ctx.storage.put(`reported ${key}`, decided.reported[key]);
    await this.ctx.storage.put("state", decided.state);
    if (decided.alarm !== null) await this.ctx.storage.setAlarm(decided.alarm);
    else await this.ctx.storage.deleteAlarm();
    say(decided.said);
    return { status: decided.status, ...(decided.broadcast && { broadcast: decided.broadcast }) };
  }

  /** What didn't finish in time is behind (`expire`), and the relay asks it again with who's here, or as Update Now once one behind is due. */
  async alarm() {
    const state = await this.ctx.storage.get<State>("state");
    if (!state) return;
    const expired = expire(state, await this.reported(), Date.now());
    if (expired.changed) await this.ctx.storage.put("state", expired.state);
    say(expired.said);
    await relay(this.env.RELAY, (relay) => relay.updated(expired.due ? { now: true } : expired.changed ? { expired: true } : { status: true }));
  }

  async reported(): Promise<Record<string, Reported>> {
    const kept = await this.ctx.storage.list<Reported>({ prefix: "reported " });
    return Object.fromEntries([...kept].map(([at, said]) => [at.slice("reported ".length), said]));
  }

  /**
   * Whom each server acts for, as the edge sends calls by, which restarts only a server whose people have another
   * (`covered` in `rules.ts`). Where the bucket doesn't answer, none is known, and none restarts but in a quiet moment.
   */
  async actsFor(presence: Record<string, Presence | null>): Promise<ActsFor> {
    try {
      return await changes(this.env).actsFor(Object.keys(presence));
    } catch (error) {
      console.log(JSON.stringify({ telemetry: { name: "network update", start: Date.now(), end: Date.now(), attributes: {}, error: `Whom each server acts for wasn't read: ${error}` } }));
      return undefined;
    }
  }
}

/** Says each line in Telemetry's Tail Worker (`apps/telemetry/edge/worker.ts`). */
function say(lines: Said[]) {
  for (const line of lines) console.log(JSON.stringify(line));
}
