// The schedules (`schedule({ cron })`) of apps whose Actors run on Workers: the one `Schedules` object of the network wakes at the next time any of their
// crons names, as a Durable Object's alarm does, and calls each export whose cron named a time since it last ran, once, as housekeeping
// (`ctx.subject` null). A schedule first seen is marked, not called: as a cron trigger, it runs at the next time its cron names. What the apps
// are, and which run on Workers, is the `Deploy` object's, asked again at each wake, and by the edge's own cron trigger (`edge.ts`) every few minutes, so
// an app moved here, or deployed, is found. A server runs the schedules of the apps still on servers (`serve/timer.rs`).
import { DurableObject } from "cloudflare:workers";
import { Cron } from "croner";
import { durable } from "../durable.ts";
import type { Answer } from "../actor/actor.ts";
import { step } from "../origin.ts";
import { hex } from "../ask.ts";
import type { Built } from "../deploy/deploy.ts";

type Deployed = { apps(): Promise<{ apps: Built[]; workers: string[] }> };

export class Schedules extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => void ctx.storage.sql.exec("create table if not exists scheduled (app text not null, export text not null, at integer not null, primary key (app, export))"));
  }

  /** Looks at every schedule now, and sets the alarm for the next time any is due. */
  async wake() {
    await this.#tick();
  }

  async alarm() {
    await this.#tick();
  }

  async #tick() {
    const now = Date.now();
    const { apps, workers } = await durable(this.env.DEPLOY, "network", (deploy) => (deploy as unknown as Deployed).apps());
    const { sql } = this.ctx.storage;
    let next = Infinity;
    const calls: Promise<void>[] = [];
    for (const app of apps.filter((a) => workers.includes(a.name) && a.trusted && a.described)) {
      for (const trigger of app.described!.triggers.filter((t) => t.kind === "schedule")) {
        const cron = new Cron(String(trigger.cron));
        const due = cron.previousRuns(1, new Date(now + 1))[0]?.getTime();
        const after = cron.nextRun(new Date(now))?.getTime();
        if (after !== undefined) next = Math.min(next, after);
        if (due === undefined) continue;
        const last = sql.exec("select at from scheduled where app = ? and export = ?", app.name, trigger.export).toArray()[0]?.at as number | undefined;
        if (last !== undefined && last >= due) continue;
        sql.exec("insert or replace into scheduled values (?, ?, ?)", app.name, trigger.export, due);
        if (last !== undefined) calls.push(this.#call(app, trigger));
      }
    }
    await Promise.all(calls);
    if (next !== Infinity) await this.ctx.storage.setAlarm(next);
    else await this.ctx.storage.deleteAlarm();
  }

  /** One with `permissions` is housekeeping: once, as nobody. One without runs once, as the app's owner (the network, a group or a person), as it was deployed for. */
  async #call(app: Built, trigger: Record<string, any>) {
    const [subject, caller] = trigger.permissions == null ? [app.owner, { kind: "housekeeping", permissions: [] }] : [null, { kind: "housekeeping", permissions: trigger.permissions }];
    const name = app.described!.app.own === "network" ? "network" : (subject ?? "network");
    const call = { app: app.name, code: app.code, name, prefix: "", export: trigger.export, args: {}, subject, caller };
    const began = Date.now();
    // A schedule is a trace of its own: nothing asked for it.
    const trace = `00-${hex.encode(crypto.getRandomValues(new Uint8Array(16)))}-${hex.encode(crypto.getRandomValues(new Uint8Array(8)))}-01`;
    let error: string | undefined;
    try {
      const answer = await durable(this.env.ACTORS, `${app.name}/${name}`, (actor) => actor.run(call) as unknown as Promise<Answer>, { repeat: false });
      if ("error" in answer) error = answer.error;
    } catch (caught) {
      error = String(caught);
    }
    step(trace, `${app.name} ${trigger.export}`, began, { "one.app": app.name, "one.hook": trigger.export, "one.outcome": error ? "error" : "ok" }, error?.slice(0, 1000));
  }
}
