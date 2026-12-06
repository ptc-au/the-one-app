// The network update: one per network (`NetworkUpdater`), which takes the network's servers to the latest builds
// the core released (`core.ts`), by itself, as self-updating software and a small cluster that holds leases do
// (Tailscale, CockroachDB's rolling upgrades). Nobody runs `one update`: releasing a build is all. What it decides,
// and when, is `rules.ts`'s: this keeps what it decides and does what that says.
//
// It hears only through the relay's Durable Object, which calls it: a build released (`core.ts`) or Update Now (`/relay/update`), what each server says of itself as it changes (`/presence`), and a
// server coming or going there. Each time it's given who's here (`Presence`), and answers with what it is, and what
// every server is to do, which the relay tells them all (`notifications/one/update`). So it decides only as it's
// told something, and its alarm only marks what didn't finish in time, and when one behind tries again: a server that
// hears nothing new from it has nothing to do.
import { DurableObject } from "cloudflare:workers";
import type { EdgeDeploy } from "../deployer/deployer.ts";
import { changes } from "../presigner/presigner.ts";
import { durable } from "../durable.ts";
import { digest, expire, hidden, initial, pseudonymous, said, statusOf, update, type ActsFor, type Input, type Presence, type Reported, type Said, type State } from "./rules.ts";

declare global {
  interface Env {
    /** The network's deployer (`deployer/deployer.ts`), which `../deployer/deploy.ts` binds once it's deployed. */
    DEPLOYER?: DurableObjectNamespace<EdgeDeploy>;
  }
}

export class NetworkUpdater extends DurableObject<Env> {
  async update(input: Input, presence: Record<string, Presence | null>): Promise<{ status: object; broadcast?: string }> {
    const [state, reported, actsFor, now] = [(await this.ctx.storage.get<State>("state")) ?? initial(), await this.reported(), await this.actsFor(presence), Date.now()];
    const decided = update(state, reported, input, presence, actsFor, this.env.VERSION, now);
    if (decided.forget.length) await this.ctx.storage.delete(decided.forget.map((key) => `reported ${key}`));
    for (const key of decided.keep) await this.ctx.storage.put(`reported ${key}`, decided.reported[key]);
    await this.ctx.storage.put("state", decided.state);
    if (decided.alarm !== null) await this.ctx.storage.setAlarm(decided.alarm);
    else await this.ctx.storage.deleteAlarm();
    // The edge deploys itself, from its deployer, which says how it went (`edge_deploy`) as it ends.
    if (decided.deploy) await this.deploy(decided.deploy);
    // A step that moved nothing, nor told anyone anything, isn't said: the next that does says what it was given whole.
    if (decided.broadcast)
      step(decided.said, decided.state, decided.reported, now, "update", {
        was: hidden(state),
        reported: hidden(reported),
        input: hidden(input),
        presence,
        acts_for: actsFor && pseudonymous(actsFor),
        edge: this.env.VERSION ?? null,
        decided: digest(decided.state, decided.reported),
        alarm: decided.alarm,
      });
    say(decided.said);
    return { status: decided.status, ...(decided.broadcast && { broadcast: decided.broadcast }) };
  }

  /** What didn't finish in time is behind (`expire`), and the relay asks it again with who's here, or as Update Now once one behind is due. */
  async alarm() {
    const state = await this.ctx.storage.get<State>("state");
    if (!state) return;
    const [reported, now] = [await this.reported(), Date.now()];
    const expired = expire(state, reported, now);
    if (expired.changed) await this.ctx.storage.put("state", expired.state);
    step(expired.said, expired.state, reported, now, "expire", {
      was: hidden(state),
      reported: hidden(reported),
      edge: this.env.VERSION ?? null,
      decided: digest(expired.state, reported),
      due: expired.due,
      changed: expired.changed,
    });
    say(expired.said);
    await durable(this.env.PRESENCE, "network", (presence) => presence.updated(expired.due ? { now: true } : expired.changed ? { expired: true } : { status: true }));
  }

  /** Has the deployer deploy the edge of `build` by `until`, or says at once that it can't, as where it isn't deployed yet. */
  async deploy({ build, until }: { build: string; until: number }) {
    if (this.env.DEPLOYER) return durable(this.env.DEPLOYER, "edge", (deployer) => deployer.deploy({ build, until, bucket: this.env.BUCKET }));
    const why = "the network has no deployer yet: its owner deploys the edge once from where releases are made (`bun edge.js deploy`)";
    this.ctx.waitUntil(durable(this.env.PRESENCE, "network", (presence) => presence.updated({ edge_deploy: { build, why, setup: true } })));
  }

  async reported(): Promise<Record<string, Reported>> {
    const kept = await this.ctx.storage.list<Reported>({ prefix: "reported " });
    return Object.fromEntries([...kept].map(([at, said]) => [at.slice("reported ".length), said]));
  }

  /**
   * Whom each server acts for, as the edge sends calls by, which restarts only a server whose people have another
   * (`covered` in `rules.ts`). Where the bucket doesn't answer, none is known, and none restarts while another is still preparing.
   */
  async actsFor(presence: Record<string, Presence | null>): Promise<ActsFor> {
    try {
      return await changes(this.env, (lists) => lists.actsFor(Object.keys(presence)));
    } catch (error) {
      console.log(JSON.stringify({ telemetry: { name: "network update", start: Date.now(), end: Date.now(), attributes: {}, error: `Whom each server acts for wasn't read: ${error}` } }));
      return undefined;
    }
  }
}

/**
 * Says what a step of `rules.ts` (`update` or `expire`) was given and decided, as an event of its `network update` span
 * (the first line it says, or one saying the status where it says none), so `checks/trace-validation.ts` runs it again through
 * the same functions and the check's invariants. It holds nobody's data: a machine's name is left out (`hidden`), as nothing
 * decides by it, and whom a server acts for is a pseudonym, the same for the same (`pseudonymous`).
 */
function step(lines: Said[], state: State, reported: Record<string, Reported>, now: number, name: "update" | "expire", given: Record<string, unknown>) {
  if (!lines.length) lines.push(said(state, statusOf(state, reported), now));
  const attributes = Object.fromEntries(Object.entries({ step: name, now, ...given }).map(([key, value]) => [`one.update.${key}`, typeof value === "string" ? value : JSON.stringify(value ?? null)]));
  (lines[0].telemetry.events ??= []).push({ name: `network update ${name}`, time: now, attributes });
}

/** Says each line in GreptimeDB's Tail Worker (`apps/greptimedb/edge/worker.ts`). */
function say(lines: Said[]) {
  for (const line of lines) console.log(JSON.stringify(line));
}
