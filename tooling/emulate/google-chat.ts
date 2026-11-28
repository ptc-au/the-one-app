// Google Chat, Google Workspace Events and the Pub/Sub push that carries a space's events, as the Chat apps
// (`google-chat`, `google-chat-app`) reach them, and the service account's token (`jwt-bearer`) a Chat app signs in
// with. emulate has no Chat or Pub/Sub, so this is one of its custom emulators (https://emulate.dev/docs/custom-emulators).
//
// What a test sets, over HTTP at its address:
//   POST /_chat/spaces      {name, displayName}       adds a space
//   POST /_chat/messages    {space, text, sender?}    a person writes in a space: its watchers get the event
//   POST /_chat/push        {topic, url}              where a Pub/Sub topic's push subscription sends events
//   POST /_chat/expire      {subscription?}           ends a subscription (all, if none is named), as Google does after its time
//   POST /_chat/forget      {subscription?}           forgets one without a word: its renewal then answers 404
//   POST /_chat/fault       {down?, status?, ttl?}    every Chat and Workspace Events call answers `status` (503) while down;
//                                                     a subscription made or renewed from now on lasts `ttl` seconds (4 hours)
//   GET  /_chat/state                                 spaces, messages, subscriptions and the pushes sent
import { defineEmulator } from "emulate";

type Message = { name: string; text: string; createTime: string; sender: { name: string; displayName: string; type: string }; thread: { name: string }; space: { name: string } };
type Subscription = { name: string; targetResource: string; topic: string; eventTypes: string[]; expireTime: string };
type Push = { subscription: string; type: string; url: string | null; status: number | null };

// Chat's limit on a message's text, which Google answers 400 for.
const LIMIT = 4096;
// Workspace Events keeps a subscription whose events include the resource for four hours at most.
const FOUR_HOURS = 4 * 3600;

const id = (n = 11) => Array.from({ length: n }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join("");
const error = (status: number, code: string, message: string) => ({ error: { code: status, status: code, message } });

export default defineEmulator({
  name: "google-chat",
  state: () => ({
    spaces: [{ name: "spaces/AAAAteam", displayName: "Team", type: "SPACE" }] as { name: string; displayName: string; type: string }[],
    messages: [] as Message[],
    reactions: [] as { name: string; emoji: { unicode: string }; user: { name: string; type: string } }[],
    subscriptions: [] as Subscription[],
    push: {} as Record<string, string>,
    pushes: [] as Push[],
    down: false,
    status: 503,
    ttl: FOUR_HOURS,
    seen: [] as string[],
  }),
  setup({ app, state }) {
    const person = { name: "users/100000000000000000001", displayName: "Test User", type: "HUMAN" };
    const bot = { name: "users/200000000000000000002", displayName: "Chat app", type: "BOT" };

    // A service account's token, for the Chat app. Any assertion is let in: only the shape is checked.
    app.post("/token", async (c) => {
      if (state.down) return c.json(error(state.status, "UNAVAILABLE", "The service is currently unavailable."), state.status as never);
      const raw = await c.req.text();
      const form = Object.fromEntries(new URLSearchParams(raw));
      // Any other grant is a person's sign-in, which Google's emulator answers.
      if (form.grant_type !== "urn:ietf:params:oauth:grant-type:jwt-bearer") {
        const hand = await fetch(process.env.GOOGLE_EMULATOR + "/oauth2/token", { method: "POST", headers: { "content-type": c.req.header("content-type") ?? "", authorization: c.req.header("authorization") ?? "" }, body: raw });
        return new Response(await hand.text(), { status: hand.status, headers: { "content-type": hand.headers.get("content-type") ?? "application/json" } });
      }
      if (form.assertion?.split(".").length !== 3) return c.json({ error: "invalid_grant", error_description: "Invalid JWT" }, 400);
      return c.json({ access_token: "emulated-" + id(24), token_type: "Bearer", expires_in: 3600 });
    });

    // What Google's emulator lacks of what Gmail and Calendar answer, which the apps' tools need: it's asked, and
    // answers with that added. The rest of Calendar goes to it as it is.
    const google = (c: { req: { raw: Request } }, path = new URL(c.req.raw.url).pathname, search = new URL(c.req.raw.url).search) => {
      const { method, headers } = c.req.raw;
      return fetch(process.env.GOOGLE_EMULATOR + path + search, {
        method,
        headers: { authorization: headers.get("authorization") ?? "", "content-type": headers.get("content-type") ?? "" },
        body: method === "GET" || method === "HEAD" ? undefined : c.req.raw.clone().body,
        // @ts-expect-error Node's fetch needs this to send a stream.
        duplex: "half",
      });
    };
    app.get("/gmail/v1/users/me/profile", async (c) => {
      const who = await (await google(c, "/oauth2/v2/userinfo")).json();
      if (!who.email) return c.json(error(401, "UNAUTHENTICATED", "Request had invalid authentication credentials."), 401);
      return c.json({ emailAddress: who.email, messagesTotal: 0, threadsTotal: 0, historyId: "1" });
    });
    app.get("/calendar/v3/calendars/:calendar/events", async (c) => {
      const answer = await google(c);
      return c.json({ timeZone: "UTC", ...(await answer.json()) }, answer.status as never);
    });
    // An event by its id, which Google's emulator doesn't give, found in the list.
    app.get("/calendar/v3/calendars/:calendar/events/:event", async (c) => {
      const list = await google(c, `/calendar/v3/calendars/${c.req.param("calendar")}/events`, "?maxResults=2500");
      const found = list.ok && ((await list.json()).items ?? []).find((event: { id: string }) => event.id === c.req.param("event"));
      return found ? c.json(found) : c.json(error(404, "NOT_FOUND", "Not Found"), 404);
    });
    const through = async (c: { req: { raw: Request } }) => {
      const answer = await google(c);
      return new Response(answer.body, { status: answer.status, headers: { "content-type": answer.headers.get("content-type") ?? "application/json" } });
    };
    for (const method of ["get", "post", "put", "patch", "delete"] as const) app[method]("/calendar/*", through);

    app.use("/v1/*", async (c, next) => {
      if (state.down) return c.json(error(state.status, "UNAVAILABLE", "The service is currently unavailable."), state.status as never);
      await next();
    });

    app.get("/v1/spaces", (c) => c.json({ spaces: state.spaces }));
    app.get("/v1/spaces/:space/messages", (c) => {
      const space = "spaces/" + c.req.param("space");
      if (!state.spaces.some((s) => s.name === space)) return c.json(error(404, "NOT_FOUND", `Requested entity was not found.`), 404);
      const size = Number(c.req.query("pageSize") || 25);
      const from = Number(c.req.query("pageToken") || 0);
      const all = state.messages.filter((m) => m.space.name === space).reverse();
      const messages = all.slice(from, from + size);
      return c.json({ messages, ...(from + size < all.length ? { nextPageToken: String(from + size) } : {}) });
    });
    app.post("/v1/spaces/:space/messages", async (c) => {
      const space = "spaces/" + c.req.param("space");
      if (!state.spaces.some((s) => s.name === space)) return c.json(error(404, "NOT_FOUND", "Requested entity was not found."), 404);
      const body = await c.req.json();
      if (typeof body.text !== "string" || body.text === "") return c.json(error(400, "INVALID_ARGUMENT", "Message cannot be empty."), 400);
      if (body.text.length > LIMIT) return c.json(error(400, "INVALID_ARGUMENT", `Message text is too long: the limit is ${LIMIT} characters.`), 400);
      return c.json(await write(space, body.text, bot, body.thread?.name), 200);
    });
    app.patch("/v1/spaces/:space/messages/:message", async (c) => {
      const name = `spaces/${c.req.param("space")}/messages/${c.req.param("message")}`;
      const found = state.messages.find((m) => m.name === name);
      if (!found) return c.json(error(404, "NOT_FOUND", "Requested entity was not found."), 404);
      const body = await c.req.json();
      if (body.text.length > LIMIT) return c.json(error(400, "INVALID_ARGUMENT", `Message text is too long: the limit is ${LIMIT} characters.`), 400);
      found.text = body.text;
      await publish("google.workspace.chat.message.v1.updated", found.space.name, { message: found });
      return c.json(found);
    });
    app.delete("/v1/spaces/:space/messages/:message", async (c) => {
      const name = `spaces/${c.req.param("space")}/messages/${c.req.param("message")}`;
      const at = state.messages.findIndex((m) => m.name === name);
      if (at < 0) return c.json(error(404, "NOT_FOUND", "Requested entity was not found."), 404);
      const [gone] = state.messages.splice(at, 1);
      await publish("google.workspace.chat.message.v1.deleted", gone.space.name, { message: { name } });
      return c.json({});
    });
    app.post("/v1/spaces/:space/messages/:message/reactions", async (c) => {
      const message = `spaces/${c.req.param("space")}/messages/${c.req.param("message")}`;
      const body = await c.req.json();
      const reaction = { name: `${message}/reactions/${id()}`, emoji: body.emoji, user: person };
      state.reactions.push(reaction);
      await publish("google.workspace.chat.reaction.v1.created", "spaces/" + c.req.param("space"), { reaction });
      return c.json(reaction);
    });
    app.delete("/v1/spaces/:space/messages/:message/reactions/:reaction", async (c) => {
      const name = `spaces/${c.req.param("space")}/messages/${c.req.param("message")}/reactions/${c.req.param("reaction")}`;
      const at = state.reactions.findIndex((r) => r.name === name);
      if (at < 0) return c.json(error(404, "NOT_FOUND", "Requested entity was not found."), 404);
      const [gone] = state.reactions.splice(at, 1);
      await publish("google.workspace.chat.reaction.v1.deleted", "spaces/" + c.req.param("space"), { reaction: gone });
      return c.json({});
    });

    // Workspace Events: a subscription is made by a long-running operation, which is done at once.
    const live = (name: string) => {
      const found = state.subscriptions.find((s) => s.name === name);
      return found && Date.parse(found.expireTime) > Date.now() ? found : undefined;
    };
    const done = (subscription: Subscription) => ({
      name: "operations/" + id(),
      done: true,
      response: { "@type": "type.googleapis.com/google.apps.events.subscriptions.v1.Subscription", ...subscription, state: "ACTIVE" },
    });
    app.post("/v1/subscriptions", async (c) => {
      const body = await c.req.json();
      const topic = body.notificationEndpoint?.pubsubTopic;
      if (typeof topic !== "string" || !/^projects\/[^/]+\/topics\/[^/]+$/.test(topic))
        return c.json(error(400, "INVALID_ARGUMENT", "notificationEndpoint.pubsubTopic is projects/<project>/topics/<topic>."), 400);
      const space = String(body.targetResource || "").replace("//chat.googleapis.com/", "");
      if (!state.spaces.some((s) => s.name === space)) return c.json(error(404, "NOT_FOUND", "Requested entity was not found."), 404);
      const subscription: Subscription = {
        name: "subscriptions/" + id(),
        targetResource: body.targetResource,
        topic,
        eventTypes: body.eventTypes || [],
        expireTime: new Date(Date.now() + state.ttl * 1000).toISOString(),
      };
      state.subscriptions.push(subscription);
      return c.json(done(subscription));
    });
    app.patch("/v1/subscriptions/:subscription", async (c) => {
      const found = live("subscriptions/" + c.req.param("subscription"));
      if (!found) return c.json(error(404, "NOT_FOUND", "Requested entity was not found."), 404);
      found.expireTime = new Date(Date.now() + state.ttl * 1000).toISOString();
      return c.json(done(found));
    });
    app.delete("/v1/subscriptions/:subscription", (c) => {
      const name = "subscriptions/" + c.req.param("subscription");
      const at = state.subscriptions.findIndex((s) => s.name === name);
      if (at < 0) return c.json(error(404, "NOT_FOUND", "Requested entity was not found."), 404);
      state.subscriptions.splice(at, 1);
      return c.json({ name: "operations/" + id(), done: true, response: {} });
    });
    app.get("/v1/subscriptions/:subscription", (c) => {
      const found = live("subscriptions/" + c.req.param("subscription"));
      return found ? c.json({ ...found, state: "ACTIVE" }) : c.json(error(404, "NOT_FOUND", "Requested entity was not found."), 404);
    });

    // What a message's author sends to a Pub/Sub topic's push subscription: Google's push envelope, whose data is the
    // CloudEvent's payload and whose attributes carry its type and source.
    async function publish(type: string, space: string, data: object) {
      for (const subscription of state.subscriptions) {
        if (!live(subscription.name) || subscription.targetResource !== "//chat.googleapis.com/" + space || !subscription.eventTypes.includes(type)) continue;
        const url = state.push[subscription.topic] ?? null;
        const push: Push = { subscription: subscription.name, type, url, status: null };
        state.pushes.push(push);
        if (!url) continue;
        const messageId = id(16);
        const body = JSON.stringify({
          message: {
            data: Buffer.from(JSON.stringify(data)).toString("base64"),
            attributes: { "ce-type": type, "ce-source": "//workspaceevents.googleapis.com/" + subscription.name, "ce-id": messageId, "ce-specversion": "1.0" },
            messageId,
            publishTime: new Date().toISOString(),
          },
          subscription: "projects/emulated/subscriptions/push",
        });
        // Pub/Sub sends again, with the same message id, until the endpoint answers 2xx: the first try is waited for
        // here, so a test sees how it went, and the rest follow in the background.
        const attempt = async (n: number): Promise<void> => {
          push.status = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body }).then((r) => r.status, () => 0);
          if (push.status >= 200 && push.status < 300) return;
          if (n < 5) setTimeout(() => void attempt(n + 1), 500 * n);
        };
        await attempt(1);
      }
    }

    async function write(space: string, text: string, sender: typeof person, thread?: string) {
      const message: Message = {
        name: `${space}/messages/${id()}`,
        text,
        createTime: new Date().toISOString(),
        sender,
        thread: { name: thread ?? `${space}/threads/${id()}` },
        space: { name: space },
      };
      state.messages.push(message);
      await publish("google.workspace.chat.message.v1.created", space, { message });
      return message;
    }

    app.post("/_chat/spaces", async (c) => {
      const body = await c.req.json();
      state.spaces.push({ type: "SPACE", ...body });
      return c.json(body);
    });
    app.post("/_chat/messages", async (c) => {
      const body = await c.req.json();
      const message = await write(body.space, body.text, body.sender ?? person);
      return c.json(message);
    });
    app.post("/_chat/push", async (c) => {
      const body = await c.req.json();
      state.push[body.topic] = body.url;
      return c.json({});
    });
    app.post("/_chat/expire", async (c) => {
      const { subscription } = await c.req.json().catch(() => ({}));
      for (const s of state.subscriptions) if (!subscription || s.name === subscription) s.expireTime = new Date(Date.now() - 1000).toISOString();
      return c.json({});
    });
    app.post("/_chat/forget", async (c) => {
      const { subscription } = await c.req.json().catch(() => ({}));
      state.subscriptions = state.subscriptions.filter((s) => subscription && s.name !== subscription);
      return c.json({});
    });
    app.post("/_chat/fault", async (c) => {
      const body = await c.req.json();
      state.down = body.down ?? state.down;
      state.status = body.status ?? state.status;
      state.ttl = body.ttl ?? state.ttl;
      return c.json({ down: state.down, status: state.status, ttl: state.ttl });
    });
    app.get("/_chat/state", (c) => c.json(state));
  },
});
