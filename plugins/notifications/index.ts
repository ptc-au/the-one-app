/// <reference path="../plugin-api.d.ts" />

const KEPT_PER_USER = 1000;
const MAX_LISTED = 200;
// Each id is one SQL parameter, and SQLite only takes so many.
const MAX_IDS = 500;
const MAX_MUTES = 200;
const MAX_TITLE = 200;
const MAX_BODY = 4000;
const MAX_TOPIC = 200;
// From one sender to one person. Without a limit, a loop would push everything else out of their inbox. It isn't for
// a whole workspace, because then one noisy member could use up everyone's turns.
const MAX_PER_MINUTE = 30;

// Core checks that `ids` is a list and how long it is, but not what's in it.
function checkIds(ids: Json[]): number[] {
  if (!ids.every((id) => Number.isSafeInteger(id))) throw new Error("ids must be a list of whole numbers.");
  return ids;
}

// Core doesn't check maxLength.
function checkTopic(topic: Json) {
  if (topic != null && (typeof topic !== "string" || topic.length > MAX_TOPIC)) throw new Error(`The topic must be text with up to ${MAX_TOPIC} characters.`);
}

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
    // What each sender sent in the last minute, from every workspace together.
    await ctx.db.exec("CREATE TABLE IF NOT EXISTS sends (sender TEXT NOT NULL, user_id TEXT NOT NULL, at INTEGER NOT NULL)");

    const forgetOldMutes = () => ctx.db.exec("DELETE FROM mutes WHERE until <= ?", [Date.now()]);

    // Counts and saves in one statement, so many at once can't slip past the limit.
    async function takeTurn(sender: string, user_id: string): Promise<boolean> {
      const now = Date.now();
      await ctx.db.exec("DELETE FROM sends WHERE at <= ?", [now - 60_000]);
      const added = await ctx.db.exec(`INSERT INTO sends (sender, user_id, at) SELECT ?, ?, ?
         WHERE (SELECT count(*) FROM sends WHERE sender = ? AND user_id = ?) < ?`,
        [sender, user_id, now, sender, user_id, MAX_PER_MINUTE],
      );
      return added === 1;
    }

    async function isMuted(user_id: string, thing_id: string | null, topic: string | null) {
      const rules = await ctx.db.query(`SELECT thing_id FROM mutes WHERE user_id = ? AND (until IS NULL OR until > ?) AND (topic IS NULL OR topic = ?)`,
        [user_id, Date.now(), topic],
      );
      if (rules.some((rule) => rule.thing_id === null)) return true;
      if (!rules.length || !thing_id) return false;
      // Muting a workspace mutes everything in it. This runs as the sender, who may not be allowed to see where the
      // Thing is. Then only a rule for the Thing itself counts.
      const places = await ctx.thing.path(thing_id).then((path) => path.map((place) => place.id), () => [thing_id]);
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
      if (ids?.length === 0) return { unread: await unread(user_id) };
      const chosen = ids ? `AND id IN (${ids.map(() => "?").join(", ")})` : "";
      await ctx.db.exec(`UPDATE items SET read_at = ? WHERE user_id = ? AND read_at IS NULL ${chosen}`,
        [Date.now(), user_id, ...(ids ?? [])],
      );
      await ctx.event.emit("notifications.changed", { user_id });
      return { unread: await unread(user_id) };
    }

    // A muted notification is still in the inbox, already read, so nothing is lost.
    ctx.hook.on("notify.before", async ({ input_json }) => {
      const { user_id, title, body, ...about } = JSON.parse(input_json);
      const thing_id = about.thing_id || null;
      const topic = about.topic || null;
      const muted = await isMuted(user_id, thing_id, topic);
      const now = Date.now();
      await ctx.db.exec("INSERT INTO items (user_id, thing_id, topic, title, body, at, read_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [user_id, thing_id, topic, title, body, now, muted ? now : null],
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
        if (action === "read:all") {
          await markRead(actor.id, null);
          return;
        }
        const id = /^read:([1-9]\d*)$/.exec(action)?.[1];
        if (!id || !Number.isSafeInteger(Number(id))) throw new Error(`The inbox has no action "${action}".`);
        await markRead(actor.id, [Number(id)]);
      },
    });

    ctx.tool.register({
      name: "notifications_list",
      description: "List your notifications, newest first.",
      permission: "viewer",
      input_schema: {
        type: "object",
        properties: { unread_only: { type: "boolean" }, limit: { type: "integer", minimum: 1, maximum: MAX_LISTED } },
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
      input_schema: { type: "object", properties: { ids: { type: "array", items: { type: "integer" }, minItems: 1, maxItems: MAX_IDS } } },
      handler: ({ ids }, { call: { actor } }) => markRead(actor.id, ids == null ? null : checkIds(ids)),
    });

    ctx.tool.register({
      name: "notifications_send",
      description: "Notify someone in this workspace. It's in their inbox when delivered is true, when saved is true, or when reason is muted: then it was saved quietly, already read. Don't send it again in any of those cases.",
      permission: "member",
      input_schema: {
        type: "object",
        properties: { user_id: { type: "string" }, title: { type: "string" }, body: { type: "string" }, topic: { type: "string", maxLength: MAX_TOPIC } },
        required: ["user_id", "title", "body"],
      },
      async handler({ user_id, title, body, topic }, { call: { thing, actor } }) {
        if (typeof user_id !== "string" || !user_id || /\s/.test(user_id)) throw new Error("Pick one person to notify, by their user id.");
        for (const [name, text, most] of [["title", title, MAX_TITLE], ["body", body, MAX_BODY]] as const) {
          if (typeof text !== "string" || !text.trim()) throw new Error(`A notification needs a ${name}.`);
          if (text.length > most) throw new Error(`The ${name} can have up to ${most} characters.`);
        }
        checkTopic(topic);
        const [recent] = await ctx.db.query("SELECT max(id) AS last FROM items WHERE user_id = ? AND thing_id = ?", [user_id, thing.id]);
        // The person behind the call, so their agents share the limit.
        if (!(await takeTurn(actor.user || actor.id, user_id))) throw new Error(`You already sent ${user_id} ${MAX_PER_MINUTE} notifications in the last minute. Wait a bit.`);

        const result = await ctx.notify.send({ user_id, title, body, topic: topic || undefined, thing_id: thing.id });
        if (result.delivered || result.reason === "muted") return result;
        // No device showed it, but the hook above may have put it in the inbox.
        const [saved] = await ctx.db.query("SELECT 1 FROM items WHERE user_id = ? AND thing_id = ? AND id > ?", [user_id, thing.id, recent.last ?? 0]);
        return { saved: !!saved, ...result };
      },
    });

    ctx.tool.register({
      name: "notifications_mute",
      description: "Mute a Thing, a workspace, a topic, or everything. Leave until out to mute for good.",
      permission: "viewer",
      input_schema: {
        type: "object",
        properties: {
          thing_id: { type: "string" }, topic: { type: "string", maxLength: MAX_TOPIC }, until: { type: "integer", description: "Milliseconds since 1970." },
        },
      },
      async handler({ thing_id, topic, until }, { call: { actor } }) {
        checkTopic(topic);
        if (until != null && until <= Date.now()) throw new Error("That time has already passed.");
        await forgetOldMutes();
        const id = crypto.randomUUID();
        // Counts and saves in one statement, so many at once can't slip past the limit.
        const added = await ctx.db.exec(`INSERT INTO mutes (id, user_id, thing_id, topic, until) SELECT ?, ?, ?, ?, ?
           WHERE (SELECT count(*) FROM mutes WHERE user_id = ?) < ?`,
          [id, actor.id, thing_id || null, topic || null, until ?? null, actor.id, MAX_MUTES],
        );
        if (added !== 1) throw new Error(`You already have ${MAX_MUTES} mute rules. Remove one with notifications_unmute first.`);
        return { id };
      },
    });

    ctx.tool.register({
      name: "notifications_mutes",
      description: "List what you've muted.",
      permission: "viewer",
      input_schema: { type: "object", properties: {} },
      async handler(_input, { call: { actor } }) {
        await forgetOldMutes();
        return ctx.db.query("SELECT id, thing_id, topic, until FROM mutes WHERE user_id = ?", [actor.id]);
      },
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
