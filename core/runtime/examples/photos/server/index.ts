// Site Photos: pictures from site visits, picked from the device and shown in a grid.
import { defineApp, mutation, query, type Env } from "one";

type Photo = { id: string; name: string; src: string };

export const list = query({
  description: "Lists the photos, newest first.",
  args: { type: "object", properties: {} },
  returns: { type: "object", required: ["photos"], properties: { photos: { type: "array", items: { type: "object", required: ["id", "name", "src"], properties: { id: { type: "string" }, name: { type: "string" }, src: { type: "string" } } } } } },
  async handler(_args, env: Env<"DB">) {
    const photos = env.DB.sql.exec<Photo>("select id, name, src from photos order by created_at desc").toArray();
    return { photos };
  },
});

export const add = mutation({
  description: "Adds a photo, as a `data:` address.",
  args: { type: "object", properties: { name: { type: "string" }, src: { type: "string" } }, required: ["name", "src"] },
  returns: { type: "object", required: ["id", "name", "src"], properties: { id: { type: "string" }, name: { type: "string" }, src: { type: "string" } } },
  async handler(args, env: Env<"DB">) {
    const id = `photo_${crypto.randomUUID()}`;
    env.DB.sql.exec("insert into photos (id, name, src, created_at) values (?, ?, ?, ?)", id, args.name, args.src, Date.now());
    return { id, name: args.name, src: args.src };
  },
});

export const app = defineApp({
  name: "photos",
  title: "Site Photos",
  subtitle: "Pictures from site visits",
  about: "Pick a photo from your device and see it here.",
  category: "Utilities",
  icon: "client/icon.svg",
  migrations: ["create table photos (id text primary key, name text not null, src text not null, created_at integer not null)"],
});
