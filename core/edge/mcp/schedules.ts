// Runs cron schedules (`schedule({ cron })`) for all trusted apps and core services (Encryption's check) from one network-scoped Durable Object alarm.
import { DurableObject } from "cloudflare:workers";
import { Cron } from "croner";
import { durable } from "../durable.ts";
import type { Answer } from "../actor/actor.ts";
import { step } from "../ask.ts";
import { hex } from "../ask.ts";
import type { Built } from "../deploy/deploy.ts";
import { service } from "../service.ts";
import { stored } from "../platform.ts";

type Deployed = { apps(): Promise<{ apps: Built[]; workers: string[] }> };

const CORE_SCHEDULES: readonly { service: "encryption"; export: string; tool: string; cron: string }[] = [
  { service: "encryption", export: "checkEvery10Minutes", tool: "check", cron: "*/10 * * * *" },
];

export class Schedules extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => void ctx.storage.sql.exec("create table if not exists scheduled (app text not null, export text not null, at integer not null, primary key (app, export))"));
  }

  /** Evaluates due schedules and arms the alarm for the next run. */
  async wake() {
    await this.#tick();
  }

  async alarm() {
    await this.#tick();
  }

  async #tick() {
    const now = Date.now();
    const { apps } = await durable(this.env.DEPLOY, "network", (deploy) => (deploy as unknown as Deployed).apps());
    const { sql } = this.ctx.storage;
    let next = Infinity;
    const calls: Promise<void>[] = [];

    const checkDue = (appName: string, exportName: string, expr: string, run: () => Promise<void>) => {
      const cron = new Cron(expr);
      const due = cron.previousRuns(1, new Date(now + 1))[0]?.getTime();
      const after = cron.nextRun(new Date(now))?.getTime();
      if (after !== undefined) next = Math.min(next, after);
      if (due === undefined) return;
      const last = sql.exec("select at from scheduled where app = ? and export = ?", appName, exportName).toArray()[0]?.at as number | undefined;
      if (last !== undefined && last >= due) return;
      sql.exec("insert or replace into scheduled values (?, ?, ?)", appName, exportName, due);
      if (last !== undefined) calls.push(run());
    };

    for (const app of apps.filter((a) => !stored(a) && a.trusted && a.described)) {
      for (const trigger of app.described!.triggers.filter((t) => t.kind === "schedule")) {
        checkDue(app.id, String(trigger.export), String(trigger.cron), () => this.#call(app, trigger));
      }
    }

    for (const job of CORE_SCHEDULES) {
      checkDue(job.service, job.export, job.cron, () => this.#callCore(job));
    }

    // Armed before the calls run, so a run that's cut short (a deploy) still leaves the next one set.
    if (next !== Infinity) await this.ctx.storage.setAlarm(next);
    else await this.ctx.storage.deleteAlarm();
    await Promise.all(calls);
  }

  async #call(app: Built, trigger: Record<string, any>) {
    const [subject, caller] = trigger.permissions == null ? [app.owner, { kind: "housekeeping", permissions: [] }] : [null, { kind: "housekeeping", permissions: trigger.permissions }];
    const name = app.described!.app.own === "network" ? "network" : (subject ?? "network");
    const call = {
      app: app.id,
      owner: app.owner,
      own: typeof app.described?.app.own === "string" ? app.described.app.own : undefined,
      code: app.code,
      ui: app.ui,
      trusted: app.trusted,
      name,
      prefix: "",
      export: trigger.export,
      args: {},
      subject,
      caller,
    };
    const began = Date.now();
    const trace = `00-${hex.encode(crypto.getRandomValues(new Uint8Array(16)))}-${hex.encode(crypto.getRandomValues(new Uint8Array(8)))}-01`;
    let error: string | undefined;
    try {
      const answer = await durable(this.env.ACTORS, `${app.id}/${name}`, (actor) => actor.run(call) as unknown as Promise<Answer>, { repeat: false });
      if ("error" in answer) error = answer.error;
    } catch (caught) {
      error = String(caught);
    }
    step(trace, `${app.id} ${trigger.export}`, began, { "one.app": app.id, "one.hook": trigger.export, "one.outcome": error ? "error" : "ok" }, error?.slice(0, 1000));
  }

  async #callCore(job: (typeof CORE_SCHEDULES)[number]) {
    const began = Date.now();
    const trace = `00-${hex.encode(crypto.getRandomValues(new Uint8Array(16)))}-${hex.encode(crypto.getRandomValues(new Uint8Array(8)))}-01`;
    let error: string | undefined;
    try {
      const answer = (await service(this.env, false, {
        service: job.service,
        tool: job.tool,
        args: {},
        subject: "network",
        caller: { kind: "housekeeping", permissions: [] },
        prefix: "",
      } as Parameters<typeof service>[2])) as { error?: string };
      if (typeof answer?.error === "string") error = answer.error;
    } catch (caught) {
      error = String(caught);
    }
    step(trace, `${job.service} ${job.export}`, began, { "one.app": job.service, "one.hook": job.export, "one.outcome": error ? "error" : "ok" }, error?.slice(0, 1000));
  }
}
