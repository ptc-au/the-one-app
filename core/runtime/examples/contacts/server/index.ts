// Contacts: people and how to reach them, a list with a page for each.
import { defineApp, query, RefusedError, type Env } from "one";

type Contact = { id: string; name: string; role: string; email: string; phone: string; city: string };

export const list = query({
  description: "Lists the people in the contacts.",
  args: { type: "object", properties: {} },
  returns: { type: "object", required: ["contacts"], properties: { contacts: { type: "array", items: { type: "object", required: ["id", "name", "role", "email", "phone", "city"], properties: { id: { type: "string" }, name: { type: "string" }, role: { type: "string" }, email: { type: "string" }, phone: { type: "string" }, city: { type: "string" } } } } } },
  async handler(_args, env: Env<"DB">) {
    const contacts = env.DB.sql.exec<Contact>("select * from contacts order by name").toArray();
    return { contacts };
  },
});

export const get = query({
  description: "One person's details.",
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  returns: { type: "object", required: ["id", "name", "role", "email", "phone", "city"], properties: { id: { type: "string" }, name: { type: "string" }, role: { type: "string" }, email: { type: "string" }, phone: { type: "string" }, city: { type: "string" } } },
  async handler(args, env: Env<"DB">) {
    const contact = env.DB.sql.exec<Contact>("select * from contacts where id = ?", args.id).toArray()[0];
    if (!contact) throw new RefusedError(`No contact ${args.id}.`);
    return contact;
  },
});

export const app = defineApp({
  name: "contacts",
  title: "Contacts",
  subtitle: "People and how to reach them",
  about: "A list of people, and a page for each with their email, phone and city.",
  category: "Utilities",
  icon: "client/icon.svg",
  migrations: [
    "create table contacts (id text primary key, name text not null, role text not null, email text not null, phone text not null, city text not null)",
    "insert into contacts (id, name, role, email, phone, city) values ('c1', 'Amelia Hart', 'Designer', 'amelia@example.com', '+1 555 0101', 'Melbourne'), ('c2', 'Ben Okafor', 'Engineer', 'ben@example.com', '+1 555 0102', 'Lagos'), ('c3', 'Chloe Tran', 'Product manager', 'chloe@example.com', '+1 555 0103', 'Sydney'), ('c4', 'Diego Alvarez', 'Photographer', 'diego@example.com', '+1 555 0104', 'Madrid'), ('c5', 'Eun-ji Park', 'Researcher', 'eunji@example.com', '+1 555 0105', 'Seoul')",
  ],
});
