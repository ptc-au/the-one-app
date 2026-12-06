// Signing in, by a code, an invitation, a phone code or a passkey, checked in every interleaving its D1 statements could run: `bun tooling/explore/explore.ts
// apps/sign-in/edge/checks/qr.ts`. Each scenario runs `auth.ts` as it is, on a D1 database made by `migrations/`,
// with fakes for what the Worker's bindings do. What the environment may and may not do is `assumptions.ts`.
import { bytesToHex } from "@noble/hashes/utils.js";
import { betterAuth } from "better-auth";
import { serializeSignedCookie } from "better-call";
import { join } from "node:path";
import { clock, step } from "../../../../tooling/explore/explore.ts";
import { d1 } from "../../../../tooling/explore/d1.ts";
import type { Run, Scenario } from "../../../../tooling/explore/explore.ts";

/** The edge's `Network`, as a world starts with it: Alice owns the network, which has no servers. */
const NETWORK = { verifiedKey: async (_url: string, _headers: unknown, body: string) => new URLSearchParams(body).get("client_id"), servers: async () => [] as string[], addServer: async (_key: string) => {}, notify: async () => {}, presence: async () => ({ [Symbol.dispose]: () => {} }) };
/** The Worker's bindings, which each world sets its database and `Network` in. */
export const env: Record<string, any> = { ANDROID_KEYS: [] };
Bun.plugin({
  name: "cloudflare:workers",
  setup(build) {
    build.module("cloudflare:workers", () => ({ loader: "object", exports: { env, waitUntil: (p: Promise<unknown>) => p?.catch?.(() => {}), WorkerEntrypoint: class {} } }));
  },
});
// What a Worker says to Telemetry (`traced.ts`) goes nowhere here.
const log = console.log;
console.log = (...said: unknown[]) => void (typeof said[0] === "string" && said[0].startsWith('{"telemetry"') ? null : log(...said));
const { options, asked, expire } = await import("../auth.ts");
const { SIGNED, edgeKey, verifySnapshot } = await import("../signed.ts");
const { default: worker } = await import("../worker.ts");
/** The ten minutes' jobs, as the cron trigger runs them. */
const scheduled = worker.scheduled as () => Promise<void>;

const ORIGIN = "https://net.example";
const SECRET = "x".repeat(32);
const DEVICE_CODE = "only-the-browser-knows";
const MIGRATIONS = join(import.meta.dir, "..", "migrations");

/** Where the sign-in page's requests come from, and what it sends Better Auth (`post`). */
const ADDRESS = "203.0.113.7";
const POSTED = ["/browser/token", "/one-time-token/sign-in", "/device/approve"] as const;

/** A phone of someone's, by its Ed25519 key, which signs a call as `client::signed` does. */
type Phone = { key: string; sign: (call: string, args: Record<string, unknown>) => Promise<unknown> };
export type World = { auth: any; db: ReturnType<typeof d1>; own: Map<string, { data: string }>; phones?: Record<string, Phone>; token?: string; link?: string; cookie?: string };

/**
 * The app's own blobs, as the edge's `Own` keeps them (`core/edge/network.ts`): `update` reads one, has
 * `change` say what's to be there, and writes it only over what it read, asking `change` again where another wrote
 * meanwhile, as R2 writes on a condition. Reading and writing a blob in `contended` is a step, as a table's statement is.
 */
function own(blobs: Map<string, { data: string }>, contended: string[]) {
  const at = (what: string, name: string) =>
    contended.includes(name) ? step(`${what} ${name}`, what === "read" ? { reads: [`blob ${name}`] } : { writes: [`blob ${name}`] }) : Promise.resolve();
  return {
    write: async (name: string, data: string) => {
      await at("write", name);
      return !blobs.has(name) && !!blobs.set(name, { data });
    },
    update: async (name: string, change: (was: string | null) => string | null | Promise<string | null>) => {
      for (;;) {
        await at("read", name);
        const got = blobs.get(name);
        const was = got?.data ?? null;
        const now = await change(was);
        if (now === was || now === null) return now;
        await at("write", name);
        if (blobs.get(name) !== got) continue;
        blobs.set(name, { data: now });
        return now;
      }
    },
    remove: async (name: string) => {
      await at("remove", name);
      blobs.delete(name);
    },
  };
}

/** A network with Alice and Mallory in it, each with a phone, and whatever `seed` adds, its statements on `contended` tables steps. */
export function network(contended: string[], seed: (w: World) => Promise<void> = async () => {}) {
  return async (): Promise<World> => {
    const db = d1(MIGRATIONS, contended);
    // The network's picture is kept, as the edge's first ten minutes made it (`pictures`).
    const blobs = new Map([["pictures/network", { data: "{}" }]]);
    env.DB = db;
    env.OWN = own(blobs, contended);
    env.NETWORK = { ...NETWORK };
    const auth = betterAuth({ ...options(ORIGIN, SECRET, db), logger: { disabled: true } });
    const { adapter } = await auth.$context;
    const now = new Date();
    // Each phone is an app by its key, as the edge keeps one (`device`): a scenario names it `d-<name>`, which `ask` translates.
    const phones: Record<string, Phone> = {};
    for (const name of ["alice", "mallory"]) {
      const pair = (await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"])) as CryptoKeyPair;
      const key = bytesToHex(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
      phones[`d-${name}`] = {
        key,
        sign: async (call, args) => {
          const payload = JSON.stringify({ name: call, arguments: args, at: Date.now(), nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(16))) });
          const signature = bytesToHex(new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(SIGNED + payload))));
          return { by: key, payload, signature };
        },
      };
      await adapter.create({ model: "user", data: { id: `u-${name}`, name, email: `${name}@x`, emailVerified: true, createdAt: now, updatedAt: now }, forceAllowId: true });
      await adapter.create({ model: "device", data: { id: key, userId: `u-${name}`, kind: "app", name: `${name}'s phone`, createdAt: now }, forceAllowId: true });
    }
    await db.prepare(`insert into owner ("userId", "createdAt") values ('u-alice', ?)`).bind(now.toISOString()).run();
    // The sign-in page asked each of these an hour ago, as Better Auth's rate limiter counts it (`post`).
    for (const path of POSTED) await adapter.create({ model: "rateLimit", data: { key: `${ADDRESS}|${path}`, count: 1, lastRequest: now.getTime() - 60 * 60_000 } });
    const world: World = { auth, db, own: blobs, phones };
    await seed(world);
    return world;
  };
}

/** A browser's sign-in page showing its code, as `/device/code` makes it. */
const browserCode = (w: World, extra: Record<string, unknown> = {}) =>
  w.auth.$context.then(({ adapter }: any) =>
    adapter.create({
      model: "deviceCode",
      forceAllowId: true,
      data: { id: "c1", deviceCode: DEVICE_CODE, userCode: "ABCD2345", clientId: `browser-${"0".repeat(32)}`, status: "pending", expiresAt: new Date(Date.now() + 30 * 60_000), scope: "browser", name: "Chrome on Mac", createdAt: new Date(), updatedAt: new Date(), ...extra },
    }),
  );

/**
 * What the sign-in page sends to Better Auth (`/sign-in/auth/…`), as a request from one address, as Cloudflare says it
 * (`cf-connecting-ip`): so its rate limiter counts it in the database, as it does live. An error is `{ error }`.
 */
async function post(w: World, path: (typeof POSTED)[number], body: unknown, headers: Record<string, string> = {}) {
  const answer: Response = await w.auth.handler(
    new Request(`${ORIGIN}/sign-in/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": ADDRESS, ...headers }, body: JSON.stringify(body) }),
  );
  const json = await answer.json().catch(() => null);
  return { answer, json: answer.ok ? json : { error: json?.message ?? answer.status } };
}

/** The browser's poll: what it's told, and the session token its cookie carries, if it was given one. */
async function poll(w: World) {
  const { answer, json } = await post(w, "/browser/token", { device_code: DEVICE_CODE });
  const token = /one\.session_token=([^.;]+)/.exec(answer.headers.get("set-cookie") ?? "")?.[1];
  return { ...json, token: token ? decodeURIComponent(token) : undefined };
}

export const query = (r: Run, sql: string) => (r.world as World).db.query(sql);

/** Alice's own browser, signed in with her passkey just now, as its cookie says. */
async function signedIn(w: World) {
  const { internalAdapter } = await w.auth.$context;
  const session = await internalAdapter.createSession("u-alice", false, { passkey: "credential-alice" }, true);
  w.cookie = (await serializeSignedCookie("__Secure-one.session_token", session.token, SECRET)).split(";")[0];
}

/** The laptop asks for its answer, as it does every few seconds, and, told one, whether it's its person's (`one/token`). */
async function laptop(w: World) {
  const form = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: DEVICE_CODE, client_id: "laptop-key" });
  const answer = await w.auth.handler(new Request(`${ORIGIN}/sign-in/auth/oauth2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form }));
  const told = { status: answer.status, ...(await answer.json()) };
  if (told.error === "authorization_pending") return { told };
  return { told, in: !!(await w.db.prepare("select id from device where id = 'laptop-key'").first()) };
}

/** What a phone signs for each ask only a person's own device makes (`PROVEN` in `auth.ts`). */
const SIGNS: Record<string, (what: any) => [string, Record<string, unknown>]> = {
  approve: ({ code }) => ["sign-in_approve", { code }],
  scanned: ({ code }) => ["sign-in_scanned", { code }],
  phone_code: () => ["sign-in_phone_code", {}],
  encrypt_for_passkeys: ({ passkey }) => ["sign-in_encrypt_for_passkeys", { passkey }],
};

/** An ask of the edge, as the person's phone `d-<who>` makes it, signed where it must be, and its `device` a phone's name or a device's id. */
export async function ask(w: World, what: Record<string, unknown>) {
  const phone = w.phones?.[`d-${what.who}`];
  const sign = SIGNS[what.ask as string];
  const device = w.phones?.[what.device as string]?.key ?? what.device;
  return asked(w.auth, ORIGIN, { ...what, ...(device !== undefined && { device }), ...(phone && sign && { signed: await phone.sign(...sign(what)) }) } as any);
}

/** Whether `who` stopped partway, or failed where the network lost one of its calls: what it did is anyone's guess. */
const unsure = (r: Run, who: string) =>
  who in r.cut || (!!(r.results[who]?.threw ?? r.results[who]?.error) && r.trace.some((t) => t.startsWith(`${who} `) && /, (dropped|lost|late)$/.test(t)));

export const scenarios: Scenario<World>[] = [
  {
    // What `assumptions.ts` pins of Better Auth (S4): its conditional change is one D1 statement, which changes a row only
    // where the conditions still hold; using up a row is one statement, which gives it to one caller; and a delete says
    // how many rows it deleted, as D1 does. Its lock around using up a code is per isolate, so nothing else keeps two
    // Workers from using up one code twice.
    name: "Better Auth's conditional changes are one statement each, and a delete counts what it deleted",
    world: network([], async (w) => {
      await browserCode(w);
      await browserCode(w, { id: "c2", deviceCode: "another", userCode: "EFGH2345" });
    }),
    requests: {
      adapter: async (w) => {
        const { adapter } = await w.auth.$context;
        const c = (id: string) => [{ field: "id", value: id }];
        const change = () => adapter.incrementOne({ model: "deviceCode", where: [...c("c1"), { field: "status", value: "pending" }], increment: {}, set: { status: "denied" } });
        const use = () => adapter.consumeOne({ model: "deviceCode", where: c("c1") });
        const remove = () => adapter.deleteMany({ model: "deviceCode", where: c("c2") });
        return { changed: !!(await change()), again: !!(await change()), used: !!(await use()), usedAgain: !!(await use()), deleted: await remove(), none: await remove() };
      },
    },
    crashes: 1,
    loses: 1,
    always: (r) => {
      const said = (r.world as World).db.log.filter((s) => s.who === "adapter").map((s) => s.sql);
      const answers = JSON.stringify(r.results.adapter);
      if (answers !== JSON.stringify({ changed: true, again: false, used: true, usedAgain: false, deleted: 1, none: 0 })) return `Better Auth's adapter answered ${answers}`;
      if (said.length !== 6) return `six changes took ${said.length} statements:\n${said.join("\n")}`;
      if (!/^update .*"status" = \? .*returning/is.test(said[0])) return `a conditional change is ${said[0]}`;
      if (!/^delete .*returning/is.test(said[2])) return `using up a row is ${said[2]}`;
      return null;
    },
  },
  {
    // A browser shows its QR. Alice scans it and lets it in; Mallory, who photographed the screen, scans it too.
    name: "two people scan one browser's code",
    world: network(["deviceCode", "session"], (w) => browserCode(w)),
    requests: {
      alice: async (w) => {
        const scanned = await ask(w, { ask: "scanned", who: "alice", code: "ABCD-2345", device: "d-alice" });
        if ("error" in scanned) return { scanned };
        return { approve: await ask(w, { ask: "approve", who: "alice", code: "ABCD-2345", device: "d-alice" }) };
      },
      mallory: (w) => ask(w, { ask: "scanned", who: "mallory", code: "ABCD-2345", device: "d-mallory" }),
      // Alice asks what she scanned and hasn't answered.
      waiting: (w) => ask(w, { ask: "waiting", who: "alice" }),
    },
    after: async (w, results) => void (results.browser = await poll(w)),
    crashes: 1,
    loses: 1,
    always: (r) => {
      // Alice's scan is refused where Mallory's came first.
      if (r.results.waiting?.mine?.length && r.results.alice?.scanned) return "Alice was asked to answer a code Mallory scanned";
      // Alice's approval may have landed where her request stopped, or wasn't answered: she let it in, unsure.
      const approved = !!r.results.alice?.approve?.approved || unsure(r, "alice");
      for (const s of query(r, "select * from session")) if (!approved || s.userId !== "u-alice") return `the browser was signed in as ${s.userId}, though ${approved ? "Alice" : "nobody"} let it in`;
      return null;
    },
  },
  {
    // Alice let the browser in; its page asks again before the last answer came (a slow network, a resent request).
    name: "the browser's poll arrives twice",
    world: network(["deviceCode", "session"], (w) => browserCode(w, { status: "approved", userId: "u-alice", letInBy: "d-alice" })),
    requests: { poll: poll, again: poll },
    crashes: 1,
    loses: 1,
    always: (r) => {
      const made = query(r, "select * from session");
      if (made.length > 1) return `one approval made ${made.length} sessions`;
      for (const name of ["poll", "again"]) if (r.results[name]?.state === "approved" && r.results[name].token !== made[0]?.token) return `${name} was given a session that isn't the one made`;
      return null;
    },
  },
  {
    // The answer to the browser's poll is lost: its request ends with nothing, or the Worker stops partway. It asks again.
    name: "the answer to the browser's poll is lost",
    world: network(["deviceCode", "session"], (w) => browserCode(w, { status: "approved", userId: "u-alice", letInBy: "d-alice" })),
    requests: { lost: poll },
    crashes: 1,
    loses: 1,
    after: async (w, results) => void (results.again = await poll(w)),
    always: (r) => {
      const made = query(r, "select * from session");
      if (made.length > 1) return `one approval made ${made.length} sessions`;
      if (made.length && r.results.again?.token !== made[0].token) return "a session was made that the browser never gets";
      if (!r.cut.lost && r.results.again?.state !== "approved") return `the browser asked again and was told ${r.results.again?.state}`;
      return null;
    },
  },
  {
    // Alice lets the browser in from her phone while saying Not Me from another device, as its code's time runs out.
    name: "approve, deny and the code ending at once",
    world: network(["deviceCode", "session"], (w) => browserCode(w, { userId: "u-alice" })),
    requests: {
      approve: (w) => ask(w, { ask: "approve", who: "alice", code: "ABCD-2345", device: "d-alice" }),
      deny: (w) => ask(w, { ask: "deny", who: "alice", code: "ABCD-2345" }),
      clock: async () => {
        await step("31 minutes pass");
        clock.jump(31 * 60_000);
      },
    },
    after: async (w, results) => void (results.browser = await poll(w)),
    crashes: 1,
    loses: 1,
    always: (r) => {
      const [approved, denied] = [!!r.results.approve?.approved, !!r.results.deny?.denied];
      if (approved && denied) return "the code was both approved and denied";
      const made = query(r, "select * from session");
      if (denied && made.length) return "a denied code signed the browser in";
      if (approved && made.length !== 1) return `an approval made ${made.length} sessions`;
      // A request's clock moves only between its statements, so it answers by the time it read the code at.
      const ended = r.trace.indexOf("clock 31 minutes pass");
      for (const who of ["approve", "deny"]) {
        const read = r.trace.indexOf(`${who} select deviceCode`);
        if (r.results[who]?.[who === "approve" ? "approved" : "denied"] && ended >= 0 && ended < read) return `the code was ${who === "approve" ? "approved" : "denied"} after it ended`;
      }
      return null;
    },
  },
  {
    // Alice's phone shows a code for her laptop's browser; the page opens it twice (two tabs, a resent request).
    name: "one phone code opened twice",
    world: network(["verification", "session"], async (w) => {
      const { link } = (await ask(w, { ask: "phone_code", who: "alice", device: "d-alice" })) as { link: string };
      w.token = link.split("#phone=")[1];
    }),
    requests: {
      one: async (w) => (await post(w, "/one-time-token/sign-in", { token: w.token })).json,
      two: async (w) => (await post(w, "/one-time-token/sign-in", { token: w.token })).json,
    },
    crashes: 1,
    loses: 1,
    always: (r) => {
      const made = query(r, "select * from session");
      return made.length > 1 ? `one phone code made ${made.length} sessions` : null;
    },
  },
  {
    // Someone opens an invitation on two devices and makes a passkey on each at once.
    name: "one invitation used twice",
    world: network(["invite", "user"], async (w) => {
      const { link } = (await ask(w, { ask: "invite" })) as { link: string };
      w.link = link.split("#invite=")[1];
    }),
    requests: Object.fromEntries(
      ["laptop", "phone"].map((device) => [
        device,
        async (w: World) => {
          const { adapter } = await w.auth.$context;
          const registration = w.auth.options.plugins.find((p: { id: string }) => p.id === "passkey").options.registration;
          // What Better Auth's `/passkey/verify-registration` does once it's verified the new passkey, then makes it.
          return registration
            .afterVerification({ ctx: { context: { adapter } }, user: { id: `new-${device}`, name: "Bob" }, context: `${w.link}:Bob`, verification: { registrationInfo: { credential: { id: `credential-${device}` } } } })
            .catch((e: Error) => ({ error: e.message }));
        },
      ]),
    ),
    crashes: 1,
    loses: 1,
    always: (r) => {
      const joined = query(r, "select * from user where id like 'new-%'");
      return joined.length > 1 ? `one invitation made ${joined.length} people` : null;
    },
  },
  {
    // Alice lets in a new laptop by its code while the laptop asks whether it's in, as it does every few seconds.
    name: "an app asks while it's approved",
    world: network(["deviceCode", "device"], (w) => browserCode(w, { clientId: "laptop-key", scope: null, name: "Alice's laptop" })),
    requests: {
      approve: (w) => ask(w, { ask: "approve", who: "alice", code: "ABCD-2345", device: "d-alice" }),
      laptop: async (w) => {
        const form = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: DEVICE_CODE, client_id: "laptop-key" });
        const answer = await w.auth.handler(new Request(`${ORIGIN}/sign-in/auth/oauth2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form }));
        return { status: answer.status, ...(await answer.json()) };
      },
    },
    crashes: 1,
    loses: 1,
    always: (r) => {
      // Told it's approved, the laptop asks next whether it's its person's (`one/token`): it has to be by then.
      if (r.results.laptop?.status !== 200) return null;
      const told = r.trace.findLastIndex((line) => line.startsWith("laptop "));
      const placed = r.trace.findIndex((line) => line.startsWith("approve ") && line.includes("insert device"));
      return placed < 0 || placed > told ? "the laptop was told it's approved before it was its person's" : null;
    },
  },
  {
    // Alice lets in her new laptop by its code just as the code's time runs out, and the request that approves it stalls
    // there: no assumption says it doesn't. The edge forgets codes that ended (`expire`), and the laptop asks again.
    name: "an app approved as its code ends",
    world: network(["deviceCode", "device"], (w) => browserCode(w, { clientId: "laptop-key", scope: null, name: "Alice's laptop" })),
    requests: {
      approve: (w) => ask(w, { ask: "approve", who: "alice", code: "ABCD-2345", device: "d-alice" }),
      clock: async () => {
        await step("31 minutes pass");
        clock.jump(31 * 60_000);
        await expire();
      },
      laptop,
    },
    crashes: 1,
    loses: 1,
    always: (r) => {
      // Told an answer and not in, the laptop shows a new code: it has to stay out.
      const placed = query(r, "select id from device where id = 'laptop-key'").length > 0;
      return r.results.laptop?.in === false && placed ? "the laptop shows a new code while it's in" : null;
    },
  },
  {
    // Alice types her laptop browser's code on the sign-in page of a browser she just signed in on with her passkey, and
    // approves it there, while the laptop's page asks whether it's in.
    name: "a browser approved on the sign-in page while its page asks",
    world: network(["deviceCode", "session"], async (w) => {
      await browserCode(w, { userId: "u-alice" });
      await signedIn(w);
    }),
    requests: {
      approve: async (w) => (await post(w, "/device/approve", { userCode: "ABCD2345" }, { cookie: w.cookie! })).json,
      browser: poll,
    },
    after: async (w, results) => void (results.again = await poll(w)),
    crashes: 1,
    loses: 1,
    always: (r) => {
      // A browser a code signed in lets nothing in (`letsIn`), so it says which browser let it in.
      const made = query(r, `select * from session where passkey is null`);
      return made.some((s) => !s.codeFrom) ? "the browser was signed in by its code, but as one that lets other devices in" : null;
    },
  },
  {
    // Alice's old passkey can't unlock her key, so she made one to replace it. As the new one unlocks it, which removes
    // the old one, she removes the new one from another device.
    name: "a passkey removed as the one it was made to replace goes",
    world: network(["passkey"], async (w) => {
      const { adapter } = await w.auth.$context;
      const passkey = (id: string, extra: object) => ({ id, userId: "u-alice", credentialID: `credential-${id}`, publicKey: "-", counter: 0, deviceType: "multiDevice", backedUp: true, createdAt: new Date(), ...extra });
      await adapter.create({ model: "passkey", forceAllowId: true, data: passkey("old", {}) });
      await adapter.create({ model: "passkey", forceAllowId: true, data: passkey("new", { prfKey: "k", replaces: "old" }) });
    }),
    requests: {
      unlock: (w) => ask(w, { ask: "encrypt_for_passkeys", who: "alice", passkey: "new", keys: { "credential-new": { prf_key: "k", key: "sealed" } } }),
      remove: (w) => ask(w, { ask: "remove_passkey", who: "alice", passkey: "new" }),
    },
    crashes: 1,
    loses: 1,
    always: (r) => (query(r, "select * from passkey").length ? null : "Alice was left with no passkey"),
  },
  {
    // Alice removes one of her two passkeys while Sign In & Security lists them, which reads her devices, browsers and
    // passkeys at once, in any order.
    name: "a passkey removed while Sign In & Security lists them",
    world: network(["passkey", "device", "session"], async (w) => {
      const { adapter } = await w.auth.$context;
      for (const id of ["one", "two"])
        await adapter.create({ model: "passkey", forceAllowId: true, data: { id, userId: "u-alice", credentialID: `credential-${id}`, publicKey: "-", counter: 0, deviceType: "multiDevice", backedUp: true, createdAt: new Date() } });
    }),
    requests: {
      remove: (w) => ask(w, { ask: "remove_passkey", who: "alice", passkey: "two" }),
      devices: (w) => ask(w, { ask: "devices", who: "alice" }),
    },
    crashes: 1,
    loses: 1,
    always: (r) => {
      const listed = r.results.devices?.passkeys?.map((p: { id: string }) => p.id) ?? [];
      const removed = r.trace.indexOf("remove delete passkey");
      const read = r.trace.indexOf("devices select passkey");
      // A listing that stopped, or wasn't answered, shows nothing.
      if (!listed.includes("one") && !unsure(r, "devices")) return `Sign In & Security listed ${JSON.stringify(r.results.devices)}`;
      return removed >= 0 && removed < read && listed.includes("two") ? "a passkey was listed after it was removed" : null;
    },
  },
  {
    // Alice lets a browser in from her phone while she removes that phone from another device.
    name: "a device removed while it lets a browser in",
    world: network(["deviceCode", "session", "device"], (w) => browserCode(w, { userId: "u-alice", letInBy: "d-alice" })),
    requests: {
      approve: (w) => ask(w, { ask: "approve", who: "alice", code: "ABCD-2345", device: "d-alice" }),
      remove: (w) => ask(w, { ask: "remove_device", who: "alice", device: "d-alice" }),
      // A server asks whose the phone is, as each does of a device that calls it.
      whose: (w) => ask(w, { ask: "whose", device: "d-alice" }),
    },
    after: async (w, results) => void (results.browser = await poll(w)),
    crashes: 1,
    loses: 1,
    always: (r) => {
      const whose = r.results.whose;
      if (whose?.who !== undefined && whose.who !== "users/alice") return `the phone was said to be ${JSON.stringify(whose)}`;
      const made = query(r, "select * from session");
      if (made.length > 1) return `one approval made ${made.length} sessions`;
      if (made.some((s) => s.userId !== "u-alice")) return "the browser was signed in as someone else";
      const read = r.trace.indexOf("approve select device");
      const removed = r.trace.indexOf("remove delete device");
      if (r.results.approve?.approved && removed >= 0 && removed < read) return "a phone let the browser in after it was removed";
      return null;
    },
  },
  {
    // The ten minutes' jobs (`scheduled`) run as Alice removes her laptop. What's kept in the bucket of who's in
    // (`keep`, `accounts.json`) holds every person and device the database held throughout, and once the jobs run again
    // it's what the database holds.
    name: "the ten minutes' jobs as a device is removed",
    world: network(["user", "device", "session", "deviceCode", "accounts.json"], async (w) => {
      const { adapter } = await w.auth.$context;
      await adapter.create({ model: "device", data: { id: "d-laptop", userId: "u-alice", kind: "app", name: "Alice's laptop", createdAt: new Date() }, forceAllowId: true });
    }),
    requests: {
      cron: async (w) => {
        await scheduled();
        return verifySnapshot(w.own.get("accounts.json")!.data, (await edgeKey()).public);
      },
      remove: (w) => ask(w, { ask: "remove_device", who: "alice", device: "d-laptop" }),
    },
    after: async (w, results) => {
      await scheduled();
      results.again = await verifySnapshot(w.own.get("accounts.json")!.data, (await edgeKey()).public);
    },
    crashes: 1,
    loses: 1,
    always: (r) => {
      const { cron, again } = r.results;
      if (cron?.threw && !unsure(r, "cron")) return `the ten minutes' jobs failed: ${cron.threw}`;
      if (!unsure(r, "cron") && !cron) return "the bucket's copy didn't verify against the edge's signing key";
      if (!again) return "the jobs run again didn't write a verified snapshot";
      const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort().join(", ");
      // Jobs that stopped, or weren't answered by D1, kept what they kept, and the next run keeps the rest.
      for (const [table, held] of [["user", ["u-alice", "u-mallory"]], ["device", ["d-alice", "d-mallory"].map((name) => (r.world as World).phones![name].key)]] as const)
        if (!unsure(r, "cron") && held.some((id) => !cron[table].some((row: { id: string }) => row.id === id))) return `the bucket's copy lost one of ${held.join(", ")}: it has ${ids(cron[table])}`;
      if (ids(again.device) !== ids(query(r, "select id from device"))) return `the jobs run again kept devices ${ids(again.device)}`;
      if (again.owner.map((row: { userId: string }) => row.userId).join(",") !== "u-alice") return `the bucket's copy lost owner: ${JSON.stringify(again.owner)}`;
      return null;
    },
  },
  {
    // A server asks whose Alice's phone is, as each does of a device that calls it, while the ten minutes' jobs delete
    // what ended.
    name: "a server asks whose a phone is during the ten minutes' jobs",
    world: network(["user", "device", "session", "deviceCode"]),
    requests: {
      cron: () => scheduled(),
      whose: (w) => ask(w, { ask: "whose", device: "d-alice" }),
    },
    crashes: 1,
    loses: 1,
    always: (r) => {
      if (r.results.cron?.threw && !unsure(r, "cron")) return `the ten minutes' jobs failed: ${r.results.cron.threw}`;
      return r.results.whose?.who === "users/alice" || unsure(r, "whose") ? null : `Alice's phone was said to be ${JSON.stringify(r.results.whose)}`;
    },
  },
];
