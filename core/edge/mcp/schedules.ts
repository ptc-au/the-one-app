// Runs cron schedules (`schedule({ cron })`) for all trusted apps and core services (Encryption's check) from one network-scoped Durable Object alarm.
// A schedule without `permissions` runs once for each subject with data, as that subject: the subjects an Actor has told `list` it
// has data for (its first write), and the app's owner. One with `permissions` runs once, with no subject.
import { DurableObject } from "cloudflare:workers";
import { Cron } from "croner";
import { durable } from "../durable.ts";
import type { Answer } from "../actor/actor.ts";
import { failing, hex } from "../ask.ts";
import { step } from "../trace.ts";
import type { Built } from "../deploy/deploy.ts";
import { service } from "../service.ts";
import { stored } from "../platform.ts";
import { notifyDevices } from "../notices.ts";

type Deployed = { apps(): Promise<{ apps: Built[]; workers: string[] }> };

const CORE_SCHEDULES: readonly { service: "encryption"; export: string; tool: string; cron: string }[] = [
  { service: "encryption", export: "checkEvery10Minutes", tool: "check", cron: "*/10 * * * *" },
];

/** The network's one Schedules object. */
export const SCHEDULES = "network-oc";

/** The one before it, made in London (PTC) and Dallas (personal) by cron. Its rows were copied to `SCHEDULES`. */
const OLD = "network";

type Rows = { scheduled: { app: string; export: string; at: number }[]; subjects: { app: string; subject: string }[] };

export class Schedules extends DurableObject<Env> {
  #old: boolean;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#old = ctx.id.equals(env.SCHEDULES.idFromName(OLD));
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec("create table if not exists scheduled (app text not null, export text not null, at integer not null, primary key (app, export))");
      ctx.storage.sql.exec("create table if not exists subjects (app text not null, subject text not null, primary key (app, subject))");
      if (this.#old || ctx.storage.kv.get("cleared")) return;
      // Copied again, for any row the old one took after the first copy, then cleared once every row of it is here.
      const rows = await durable(env.SCHEDULES, OLD, (old) => old.rows());
      for (const row of rows.scheduled) ctx.storage.sql.exec("insert or ignore into scheduled values (?, ?, ?)", row.app, row.export, row.at);
      for (const row of rows.subjects) ctx.storage.sql.exec("insert or ignore into subjects values (?, ?)", row.app, row.subject);
      const missing =
        rows.scheduled.filter((row) => !ctx.storage.sql.exec("select 1 from scheduled where app = ? and export = ?", row.app, row.export).toArray().length).length +
        rows.subjects.filter((row) => !ctx.storage.sql.exec("select 1 from subjects where app = ? and subject = ?", row.app, row.subject).toArray().length).length;
      if (missing) throw new Error(`${missing} of the old Schedules' rows aren't here, so it isn't cleared`);
      await durable(env.SCHEDULES, OLD, (old) => old.clear());
      ctx.storage.kv.delete("copied");
      ctx.storage.kv.put("cleared", Date.now());
      const held = (table: string) => ctx.storage.sql.exec<{ n: number }>(`select count(*) as n from ${table}`).one().n;
      console.log(JSON.stringify({ schedules: "old cleared", old: { scheduled: rows.scheduled.length, subjects: rows.subjects.length }, now: { scheduled: held("scheduled"), subjects: held("subjects") } }));
    });
  }

  /** An app's Actor for `subject` has data, so the app's schedules run for it. */
  list(app: string, subject: string) {
    this.ctx.storage.sql.exec("insert or ignore into subjects values (?, ?)", app, subject);
  }

  /** The old object's rows, for the new one to copy before it clears them. */
  rows(): Rows {
    const { sql } = this.ctx.storage;
    return {
      scheduled: sql.exec<Rows["scheduled"][number]>("select app, export, at from scheduled").toArray(),
      subjects: sql.exec<Rows["subjects"][number]>("select app, subject from subjects").toArray(),
    };
  }

  /** Deletes the old object's rows and alarm. */
  async clear() {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /** Evaluates due schedules and arms the alarm for the next run. */
  async wake() {
    await this.#tick();
  }

  async alarm() {
    // Cloudflare tries an alarm again where it throws, so what it throws stays thrown; its stack is the Worker's to log.
    await this.#tick().catch((error) => {
      failing(error);
      throw error;
    });
  }

  async #tick() {
    const now = Date.now();
    const { apps } = await durable(this.env.DEPLOY, "network", (deploy) => (deploy as unknown as Deployed).apps());
    const { sql } = this.ctx.storage;
    let next = Infinity;
    const runs: (() => Promise<void>)[] = [];

    const checkDue = (appName: string, exportName: string, expr: string, run: () => Promise<void>) => {
      const cron = new Cron(expr);
      const due = cron.previousRuns(1, new Date(now + 1))[0]?.getTime();
      const after = cron.nextRun(new Date(now))?.getTime();
      if (after !== undefined) next = Math.min(next, after);
      if (due === undefined) return;
      const last = sql.exec("select at from scheduled where app = ? and export = ?", appName, exportName).toArray()[0]?.at as number | undefined;
      if (last !== undefined && last >= due) return;
      sql.exec("insert or replace into scheduled values (?, ?, ?)", appName, exportName, due);
      if (last !== undefined) runs.push(run);
    };

    for (const app of apps.filter((a) => !stored(a) && a.trusted && a.described)) {
      for (const trigger of app.described!.triggers.filter((t) => t.kind === "schedule")) {
        checkDue(app.id, String(trigger.export), String(trigger.cron), () => this.#run(app, trigger));
      }
    }

    for (const job of CORE_SCHEDULES) {
      checkDue(job.service, job.export, job.cron, () => this.#callCore(job));
    }

    // Armed before the calls run, so a run that's cut short (a deploy) still leaves the next one set.
    if (next !== Infinity) await this.ctx.storage.setAlarm(next);
    else await this.ctx.storage.deleteAlarm();
    // Started here and not waited for, so a run whose device doesn't answer holds no other run, nor the next alarm,
    // behind it. It ends where its device's link does (`relay/link.ts`), or at the timeout its own call gives it.
    for (const run of runs) this.ctx.waitUntil(run().catch((error) => failing(error)));
  }

  /** One call for each subject with data, or one for housekeeping or an app whose data is the network's. */
  async #run(app: Built, trigger: Record<string, any>) {
    if (trigger.permissions != null) return this.#call(app, trigger, null);
    if (app.described!.app.own === "network") return this.#call(app, trigger, app.owner);
    const subjects = new Set(this.ctx.storage.sql.exec("select subject from subjects where app = ?", app.id).toArray().map((r) => r.subject as string));
    if (app.owner !== "network") subjects.add(app.owner);
    await Promise.all([...subjects].map((subject) => this.#call(app, trigger, subject)));
  }

  async #call(app: Built, trigger: Record<string, any>, subject: string | null) {
    // As that person, as a webhook is: an app reaches their devices only as they, or it has no devices.
    const caller = subject?.startsWith("users/") && trigger.permissions == null ? { kind: "person", user: subject } : { kind: "housekeeping", permissions: trigger.permissions ?? [] };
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
      // A person's open screens read again what the run wrote, as they do after a call of their own.
      else if (answer.wrote) await notifyDevices(this.env, subject && app.described!.app.own !== "network" ? { subject } : { all: true }, { app: app.id }).catch(() => {});
    } catch (caught) {
      error = String(caught);
    }
    step(trace, `${app.id} ${trigger.export}`, began, { "one.app": app.id, "one.hook": trigger.export, ...(subject && { "one.for": subject }), "one.outcome": error ? "error" : "ok" }, error?.slice(0, 1000));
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
