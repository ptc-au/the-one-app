// Site Visits: where staff have been or are going, which a form adds to and a checkbox ticks off once done.
import { defineApp, mutation, query, RefusedError, type Env } from "one";

type Visit = { id: string; site: string; notes: string; done: number; created_at: number };
const visit = { type: "object", required: ["id", "site", "notes", "done"], properties: { id: { type: "string" }, site: { type: "string" }, notes: { type: "string" }, done: { type: "boolean" } } } as const;

const shown = ({ id, site, notes, done }: Visit) => ({ id, site, notes, done: done === 1 });

export const list = query({
  description: "Lists the site visits, newest first.",
  args: { type: "object", properties: {} },
  returns: { type: "object", required: ["visits"], properties: { visits: { type: "array", items: visit } } },
  async handler(_args, env: Env<"DB">) {
    return { visits: env.DB.sql.exec<Visit>("select * from visits order by created_at desc").toArray().map(shown) };
  },
});

export const get = query({
  description: "One site visit.",
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  returns: visit,
  async handler(args, env: Env<"DB">) {
    const found = env.DB.sql.exec<Visit>("select * from visits where id = ?", args.id).toArray()[0];
    if (!found) throw new RefusedError(`No visit ${args.id}.`);
    return shown(found);
  },
});

export const add = mutation({
  description: "Adds a site visit.",
  args: { type: "object", properties: { site: { type: "string" }, notes: { type: "string" } }, required: ["site"] },
  returns: visit,
  async handler(args, env: Env<"DB">) {
    const id = `visit_${crypto.randomUUID()}`;
    const notes = args.notes ?? "";
    env.DB.sql.exec("insert into visits (id, site, notes, done, created_at) values (?, ?, ?, 0, ?)", id, args.site, notes, Date.now());
    return { id, site: args.site, notes, done: false };
  },
});

export const set_done = mutation({
  description: "Ticks a site visit off, or puts it back.",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" }, done: { type: "boolean" } }, required: ["id", "done"] },
  returns: { type: "object", required: ["id", "done"], properties: { id: { type: "string" }, done: { type: "boolean" } } },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec("update visits set done = ? where id = ?", args.done ? 1 : 0, args.id);
    return { id: args.id, done: args.done };
  },
});

export const app = defineApp({
  name: "visits",
  title: "Site Visits",
  subtitle: "Where the team is going",
  about: "Log a site visit with notes, and tick it off once it's done.",
  category: "Utilities",
  icon: "client/icon.svg",
  migrations: [
    "create table visits (id text primary key, site text not null, notes text not null, done integer not null default 0, created_at integer not null)",
    "insert into visits (id, site, notes, done, created_at) values ('v1', 'Harbour Street warehouse', 'Safety walk-through of docks 3 and 4. Bring the checklist.', 0, 3), ('v2', 'Northgate office', 'Quarterly fire-door inspection, ground and first floors.', 0, 2), ('v3', 'Eastside depot', 'Check the new racking is signed off before stock goes in.', 1, 1)",
  ],
});
