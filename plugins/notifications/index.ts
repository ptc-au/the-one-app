/// <reference path="../plugin-api.d.ts" />

const KEPT_PER_USER = 1000;

export default {
  id: "notifications",
  async setup(ctx) {
    await ctx.db.exec(`CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, thing_id TEXT, topic TEXT, title TEXT NOT NULL, body TEXT NOT NULL,
      at INTEGER NOT NULL, read_at INTEGER)`);
    await ctx.db.exec("CREATE INDEX IF NOT EXISTS items_by_user ON items (user_id, id)");
    // A rule with no Thing mutes every Thing. A rule with no topic mutes every topic.
    await ctx.db.exec(`CREATE TABLE IF NOT EXISTS mutes (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, thing_id TEXT, topic TEXT, until INTEGER)`);

    async function isMuted(user_id: string, thing_id: string | null, topic: string | null) {
      const rules = await ctx.db.query(`SELECT thing_id FROM mutes WHERE user_id = ? AND (until IS NULL OR until > ?) AND (topic IS NULL OR topic = ?)`,
        [user_id, Date.now(), topic],
      );
      if (rules.some((rule) => rule.thing_id === null)) return true;
      if (!rules.length || !thing_id) return false;
      // Muting a workspace mutes everything in it.
      const places = (await ctx.thing.path(thing_id)).map((place) => place.id);
      return rules.some((rule) => places.includes(rule.thing_id));
    }

    async function unread(user_id: string): Promise<number> {
      const [row] = await ctx.db.query("SELECT count(*) AS unread FROM items WHERE user_id = ? AND read_at IS NULL", [user_id]);
      return row.unread;
    }

    async function list(user_id: string, unread_only: boolean, limit: number) {
      return ctx.db.query(`SELECT id, thing_id, topic, title, body, at, read_at FROM items
         WHERE user_id = ? ${unread_only ? "AND read_at IS NULL" : ""} ORDER BY id DESC LIMIT ?`,
        [user_id, limit],
      );
    }

    async function markRead(user_id: string, ids: number[] | null) {
      const chosen = ids ? `AND id IN (${ids.map(() => "?").join(", ")})` : "";
      await ctx.db.exec(`UPDATE items SET read_at = ? WHERE user_id = ? AND read_at IS NULL ${chosen}`,
        [Date.now(), user_id, ...(ids ?? [])],
      );
      await ctx.event.emit("notifications.changed", { user_id });
      return { unread: await unread(user_id) };
    }

    // A muted notification is still in the inbox, already read, so nothing is lost.
    ctx.hook.on("notify.before", async ({ input_json }) => {
      const { user_id, thing_id, topic, title, body } = JSON.parse(input_json);
      const muted = await isMuted(user_id, thing_id ?? null, topic ?? null);
      const now = Date.now();
      await ctx.db.exec("INSERT INTO items (user_id, thing_id, topic, title, body, at, read_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [user_id, thing_id ?? null, topic ?? null, title, body, now, muted ? now : null],
      );
      await ctx.db.exec("DELETE FROM items WHERE user_id = ? AND id NOT IN (SELECT id FROM items WHERE user_id = ? ORDER BY id DESC LIMIT ?)",
        [user_id, user_id, KEPT_PER_USER],
      );
      await ctx.event.emit("notifications.changed", { user_id });
      if (muted) return { veto: "muted" };
    });

    ctx.surface.register({
      id: "inbox",
      title: "Inbox",
      icon: "bell",
      placement: "sidebar",
      view: "layout",
      badge: (_input, { call: { actor } }) => unread(actor.id),
      async render(_input, { call: { actor } }) {
        const items = await list(actor.id, false, 100);
        if (!items.length) return { type: "text", text: "Nothing new", style: "body" };
        return {
          type: "column",
          children: [
            { type: "button", title: "Mark all as read", action: "read:all" },
            ...items.map((item): LayoutTree => ({
              type: "row_item", title: item.title, subtitle: item.body, unread: item.read_at === null, action: `read:${item.id}`,
            })),
          ],
        };
      },
      async on_action(action, { call: { actor } }) {
        const id = action.slice("read:".length);
        await markRead(actor.id, id === "all" ? null : [Number(id)]);
      },
    });

    ctx.tool.register({
      name: "notifications_list",
      description: "List your notifications, newest first.",
      permission: "viewer",
      input_schema: {
        type: "object",
        properties: { unread_only: { type: "boolean" }, limit: { type: "integer", minimum: 1, maximum: KEPT_PER_USER } },
      },
      handler: async ({ unread_only, limit }, { call: { actor } }) => ({
        unread: await unread(actor.id),
        items: await list(actor.id, unread_only === true, limit ?? 50),
      }),
    });

    ctx.tool.register({
      name: "notifications_read",
      description: "Mark notifications as read. Leave ids out to mark them all.",
      permission: "viewer",
      input_schema: { type: "object", properties: { ids: { type: "array", items: { type: "integer" }, minItems: 1, maxItems: 500 } } },
      handler: ({ ids }, { call: { actor } }) => markRead(actor.id, ids ?? null),
    });

    ctx.tool.register({
      name: "notifications_send",
      description: "Notify someone in this workspace.",
      permission: "member",
      input_schema: {
        type: "object",
        properties: { user_id: { type: "string" }, title: { type: "string" }, body: { type: "string" }, topic: { type: "string" } },
        required: ["user_id", "title", "body"],
      },
      handler: ({ user_id, title, body, topic }, { call: { thing } }) => ctx.notify.send({ user_id, title, body, topic, thing_id: thing.id }),
    });

    ctx.tool.register({
      name: "notifications_mute",
      description: "Mute a Thing, a workspace, a topic, or everything. Leave until out to mute for good.",
      permission: "viewer",
      input_schema: {
        type: "object",
        properties: {
          thing_id: { type: "string" }, topic: { type: "string" }, until: { type: "integer", description: "Milliseconds since 1970." },
        },
      },
      async handler({ thing_id, topic, until }, { call: { actor } }) {
        if (until !== undefined && until <= Date.now()) throw new Error("That time has already passed.");
        const id = crypto.randomUUID();
        await ctx.db.exec("INSERT INTO mutes (id, user_id, thing_id, topic, until) VALUES (?, ?, ?, ?, ?)",
          [id, actor.id, thing_id ?? null, topic ?? null, until ?? null],
        );
        return { id };
      },
    });

    ctx.tool.register({
      name: "notifications_mutes",
      description: "List what you've muted.",
      permission: "viewer",
      input_schema: { type: "object", properties: {} },
      handler: (_input, { call: { actor } }) =>
        ctx.db.query("SELECT id, thing_id, topic, until FROM mutes WHERE user_id = ? AND (until IS NULL OR until > ?)",
          [actor.id, Date.now()],
        ),
    });

    ctx.tool.register({
      name: "notifications_unmute",
      description: "Remove a mute rule.",
      permission: "viewer",
      input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      async handler({ id }, { call: { actor } }) {
        const changes = await ctx.db.exec("DELETE FROM mutes WHERE id = ? AND user_id = ?", [id, actor.id]);
        return { removed: changes === 1 };
      },
    });
  },
} satisfies OnePlugin;
