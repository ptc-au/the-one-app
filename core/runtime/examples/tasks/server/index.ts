// Tasks: things to do, which a form adds to and a checkbox ticks off.
import { defineApp, mutation, query, type Env } from "one";

type Task = { id: string; title: string; done: number };

export const list = query({
  description: "Lists the tasks, newest first.",
  args: { type: "object", properties: {} },
  returns: { type: "object", required: ["tasks"], properties: { tasks: { type: "array", items: { type: "object", required: ["id", "title", "done"], properties: { id: { type: "string" }, title: { type: "string" }, done: { type: "boolean" } } } } } },
  async handler(_args, env: Env<"DB">) {
    const tasks = env.DB.sql.exec<Task>("select id, title, done from tasks order by created_at desc").toArray();
    return { tasks: tasks.map((task) => ({ ...task, done: task.done === 1 })) };
  },
});

export const add = mutation({
  description: "Adds a task.",
  args: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
  returns: { type: "object", required: ["id", "title", "done"], properties: { id: { type: "string" }, title: { type: "string" }, done: { type: "boolean" } } },
  async handler(args, env: Env<"DB">) {
    const id = `task_${crypto.randomUUID()}`;
    env.DB.sql.exec("insert into tasks (id, title, done, created_at) values (?, ?, 0, ?)", id, args.title, Date.now());
    return { id, title: args.title, done: false };
  },
});

export const set_done = mutation({
  description: "Ticks a task off, or puts it back.",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" }, done: { type: "boolean" } }, required: ["id", "done"] },
  returns: { type: "object", required: ["id", "done"], properties: { id: { type: "string" }, done: { type: "boolean" } } },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec("update tasks set done = ? where id = ?", args.done ? 1 : 0, args.id);
    return { id: args.id, done: args.done };
  },
});

export const app = defineApp({
  name: "tasks",
  title: "Tasks",
  subtitle: "Things to do",
  about: "Add a task, tick it off when it's done.",
  category: "Utilities",
  icon: "client/icon.svg",
  migrations: [
    "create table tasks (id text primary key, title text not null, done integer not null default 0, created_at integer not null)",
    "insert into tasks (id, title, done, created_at) values ('t1', 'Plan the week', 0, 1), ('t2', 'Book a table for Friday', 0, 2), ('t3', 'Water the plants', 0, 3)",
  ],
});
