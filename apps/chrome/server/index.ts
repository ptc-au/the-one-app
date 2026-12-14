// Chrome: a Google Chrome of the person's own, on their computer where the One App is open, driven over the Chrome
// DevTools Protocol (`env.CHROME`, on the device: this app's functions that use a device's bindings run beside it, so each
// tool's many DevTools commands cost no round trip). It runs hidden, nothing drawn on anyone's screen, or as Chrome's own
// window: an agent's, which is driven as any browser is, or its person's own, which has no DevTools at all and which
// nothing drives, so a site can't tell it from one they opened themselves. Its tools are Playwright MCP's, named as it
// names them without `browser_`, and each takes the browser's `session`.
//
// A browser's record, in the app's database, says which device it's on. A browser is stopped with `close`, its folder
// with it, and left alone to stop by itself once it's gone unused (the device's Chrome does that, keeping its folder).
//
// A profile's browser can have several users at once: a session's record names the browser (its `browser`) and the
// tab it acts on (its `tab`), a DevTools target, so a tool touches only that user's page. A user with no note of its
// own is a plain browser, one Chrome with one session as the folder's name. A profile's browser closes when its last
// user leaves, and is saved once, by whoever is last.
//
// A profile, like Personal or Work, is a whole Chrome user data dir that a browser starts from, signed in to what its
// person signed in to. It's an item in its person's own Vault, `Chrome profile: <name>`, which this app keeps: a gzipped
// tar without caches, as Chrome hands it over (`quit`), which the Vault keeps as 1Password keeps a file
// (`contents_write`, `contents_keep`, `contents_read`), a blob in an artifact the Vault gives for that save. The tar goes
// from the browser's device into it (`sendPacked`) and back to another as the `userData` a new browser starts with, a
// stream each way, so a profile of any size is saved and never passes through a tool's result. The Vault says when it
// was kept, which is when it was last saved: nothing of what's in the profile is read out of it.
//
// Which browser is on which profile is a note in the person's database, `notes`, written as `open` or `update_profile`
// joins or starts it. A save or a discard closes only that user's tab; as the last one, it saves or discards the
// browser. `close` refuses to close a browser on a profile until it's saved or discarded, unless the note says not to
// save it. An update's note says when it ends: `save_updates`, run every minute, saves and closes any past it, once.
// A profile's browser that only agents are in is hidden, so there's no window for a person to use. Their update is their
// own window, which no agent is in: the browser already on the profile is quit, and their window starts on the folder it
// leaves, so what it holds is there, and every other note of the profile goes. While it's open the profile is theirs, and
// an agent's next call on it says so.
//
// An update's note also holds its `state`, so every app and agent sees the same one. It changes only as `STEPS` says:
// `starting` (its browser started, which may mean fetching Chrome), `opening` (the profile going in), `ready`, then
// `saving` or `discarding`, and the note is gone once it's closed. `failed`, with `why`, is one that couldn't start, and
// `closed` is one whose browser is gone, which `save_updates` finds, and its person can Open Again (`update_profile`) or
// Discard. A browser's window its person closes ends it where the system ends Chrome with it; a Mac's Chrome stays
// running with no window, so there their window ends with the update's own time. Each
// call is one step from the state it finds, so a step that isn't one (Save while it's starting, Update while it's
// saving) is refused. A save that fails leaves the browser as it was, with why, so nothing in it is lost, and it's saved
// once its person tries again. A save that stops moving was cut off with its device or with this app restarting, so
// `save_updates` finishes it from what its browser's folder holds, and one whose Chrome its device has quit already is
// started again from that folder to be quit properly, so the next call finishes it. A browser an agent `open`s is
// `ready` from the start and has no end.
//
// What goes into an artifact from the device that runs `sendPacked` or `upload`, and what `launch` is handed, is
// encrypted or opened on that device (`env.BLOBS` there), with the key its person's devices hold: no server has it. A
// secret on a page, or in a file the browser downloaded, goes to whoever keeps it by `upload`: only the gathered file
// leaves the device, into an artifact, never in a tool's result. `snapshot` blots out what password fields and the
// elements taken hold, and every tool that answers with the page's text what's shaped like a secret (`secrets.ts`).
import {
  defineApp,
  fn,
  mutation,
  onHook,
  query,
  RefusedError,
  schedule,
  ToolResult,
  type CallContext,
  type Env,
  type JsonObject,
} from "one";
import { ask as askMachine, machines, type About } from "../../containers/server/machines.ts";
import { act, host, screen as screenAction, taken, type Cdp } from "./page.ts";

export const app = defineApp({
  name: "chrome",
  title: "Chrome",
  subtitle: "A browser for your AI",
  about: "Gives your AI a Chrome of its own on your machine, to open pages, click and fill in forms, and Chrome profiles of yours, like Personal and Work, signed in as you. You can watch it as it goes.",
  category: "Agent tools",
  icon: "icon.png",
  migrations: [
    "CREATE TABLE browsers (session TEXT PRIMARY KEY, device TEXT NOT NULL, machine TEXT NOT NULL, description TEXT, headed INTEGER NOT NULL, created INTEGER NOT NULL)",
    "CREATE TABLE notes (session TEXT PRIMARY KEY, profile TEXT NOT NULL, save INTEGER NOT NULL, until INTEGER, state TEXT NOT NULL, stage TEXT, why TEXT, window TEXT, at INTEGER NOT NULL)",
    "ALTER TABLE browsers ADD COLUMN browser TEXT",
    "ALTER TABLE browsers ADD COLUMN owed INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE notes ADD COLUMN browser TEXT",
    "ALTER TABLE notes ADD COLUMN tab TEXT",
    "ALTER TABLE notes ADD COLUMN restarted TEXT",
  ],
  vault: true,
});

// ---- On the device ----

/** Whether this device has Google Chrome, and what it lacks if not. */
export const about = query({
  internal: true,
  args: { type: "object" },
  handler: async (_args, env: Env<"CHROME">): Promise<About> => ({ lacks: (await env.CHROME.version()) ? null : "Google Chrome isn't installed" }),
});

/** The browsers with a folder here. */
export const folders = query({
  internal: true,
  args: { type: "object" },
  handler: (_args, env: Env<"CHROME">) => env.CHROME.list(),
});

const sessionArg = { type: "string" } as const;

// Starts a browser here, from `userData`'s blob if it's new, and says whether its Chrome is a window of its person's
// own, which nothing drives.
export const launch = fn({
  internal: true,
  placement: "device",
  args: {
    type: "object",
    required: ["session", "headed"],
    properties: {
      session: sessionArg,
      headed: { type: "boolean" },
      own: { type: "boolean", description: "a window of its person's own: a plain Chrome on the folder, with no DevTools" },
      url: { type: "string", description: "the page a window of its person's own starts at" },
      userData: { type: "object", properties: { artifact: { type: "string" }, key: { type: "string" } }, required: ["artifact", "key"] },
      cookies: { type: "object", properties: { artifact: { type: "string" }, key: { type: "string" } }, required: ["artifact", "key"] },
    },
  },
  run: async (args, env: Env<"CHROME" | "BLOBS">) => {
    let userData: ReadableStream<Uint8Array> | undefined;
    if (args.userData) {
      const stored = await (await env.BLOBS.open(args.userData.artifact, "viewer")).get(args.userData.key);
      if (!stored) throw new RefusedError("The user data dir to start from isn't where it was kept.");
      userData = stored.body;
    }
    let cookies: JsonObject[] | undefined;
    if (args.cookies) {
      const stored = await (await env.BLOBS.open(args.cookies.artifact, "viewer")).get(args.cookies.key);
      if (!stored) throw new RefusedError("The sign-ins to start from aren't where they were kept.");
      cookies = (JSON.parse(await stored.text()) as JsonObject[]).map(cookieIn);
    }
    const own = args.own === true;
    const url = args.url === undefined ? {} : { url: args.url };
    if (own && cookies) {
      // Nothing drives their window, so a hidden Chrome on the same folder puts the sign-ins in first, writes them down,
      // and ends: their window starts from the folder it leaves.
      await env.CHROME.launch(args.session, { headed: false, ...(userData ? { userData } : {}) });
      await env.CHROME.send(args.session, "Storage.setCookies", { cookies }, { target: "browser" });
      await env.CHROME.quit(args.session, { pack: false });
      await env.CHROME.launch(args.session, { headed: true, own: true, ...url });
    } else {
      await env.CHROME.launch(args.session, { headed: args.headed, ...(own ? { own: true } : {}), ...url, ...(userData ? { userData } : {}) });
      if (cookies) await env.CHROME.send(args.session, "Storage.setCookies", { cookies }, { target: "browser" });
    }
    const started = (await env.CHROME.list()).find((browser) => browser.session === args.session);
    return { own: started?.own === true };
  },
});

// DevTools' cookies as `Storage.setCookies` takes them: a host-only cookie by the URL it's for, a domain cookie by its
// domain, a session cookie with no expiry.
function cookieIn(c: JsonObject): JsonObject {
  const domain = String(c.domain);
  const path = String(c.path ?? "/");
  const secure = c.secure === true || c.sourceScheme === "Secure";
  return {
    name: c.name, value: c.value, path: c.path, secure: c.secure, httpOnly: c.httpOnly, priority: c.priority,
    ...(domain.startsWith(".") ? { domain } : { url: `${secure ? "https" : "http"}://${domain}${path}` }),
    ...(c.session !== true && { expires: c.expires }),
    ...Object.fromEntries(["sameSite", "sourceScheme", "sourcePort", "partitionKey"].filter((f) => c[f] != null).map((f) => [f, c[f]])),
  };
}

// A session is a tab in its browser: `tab` is that tab's target, and a browser with several users is driven by one tab
// each, so nobody else's page is touched.
const cdpOf = (env: Env<"CHROME">, session: string, tab?: string): Cdp => (method, params) =>
  env.CHROME.send(session, method, params, tab ? { target: tab } : undefined);

/** One DevTools Protocol `method` on a browser, by `session`: `target` is `"browser"` or a page's target. */
export const command = fn({
  internal: true,
  placement: "device",
  args: {
    type: "object",
    required: ["session", "method"],
    properties: { session: sessionArg, method: { type: "string" }, params: { type: "object" }, target: { type: "string" } },
  },
  run: (args, env: Env<"CHROME">) =>
    env.CHROME.send(args.session, args.method, (args.params ?? {}) as JsonObject, args.target ? { target: args.target } : undefined),
});

/** One tool, `tool`, done to the page, as `page.ts` says. */
export const drive = mutation({
  internal: true,
  args: {
    type: "object",
    required: ["session", "tool"],
    properties: { session: sessionArg, tab: { type: "string" }, tool: { type: "string" }, args: { type: "object" }, format: { type: "string" } },
  },
  handler: async (args, env: Env<"CHROME">) => {
    const raw = args as JsonObject;
    let toolArgs: JsonObject;
    if (raw.args !== undefined && typeof raw.args === "object" && raw.args !== null) {
      toolArgs = raw.args as JsonObject;
    } else {
      const { session: _s, tool: _t, format: _f, ...rest } = raw;
      toolArgs = rest;
    }
    const result = await act(cdpOf(env, args.session, args.tab), args.tool, { ...toolArgs, session: args.session });
    if (args.format === "screenshot") {
      const shot = result as { png: string; mimeType: string };
      return new ToolResult({ mimeType: shot.mimeType, size: Math.floor((shot.png.length * 3) / 4) }, [{ data: shot.png, mimeType: shot.mimeType }]);
    }
    return result;
  },
});

/** One of a browser's screen's actions, by pixels. */
export const pixels = mutation({
  internal: true,
  args: {
    type: "object",
    required: ["session", "action", "inputs"],
    properties: { session: sessionArg, tab: { type: "string" }, action: { type: "string" }, inputs: { type: "object" } },
  },
  handler: (args, env: Env<"CHROME">) => screenAction(cdpOf(env, args.session, args.tab), args.action, args.inputs as JsonObject),
});

export const stop = mutation({
  internal: true,
  args: { type: "object", required: ["session", "pack"], properties: { session: sessionArg, pack: { type: "boolean" } } },
  handler: async (args, env: Env<"CHROME">) => {
    if (args.pack) return { ...(await env.CHROME.quit(args.session)) };
    await env.CHROME.close(args.session);
    return {};
  },
});

/** Puts the tarball `quit` packed in the artifact as `key`. */
export const sendPacked = fn({
  internal: true,
  placement: "device",
  args: { type: "object", required: ["session", "artifact", "key"], properties: { session: sessionArg, artifact: { type: "string" }, key: { type: "string" } } },
  run: async (args, env: Env<"CHROME" | "BLOBS">) => {
    const artifact = await env.BLOBS.open(args.artifact, "editor");
    const put = await artifact.put(args.key, await env.CHROME.packed(args.session));
    return { size: put?.size ?? 0 };
  },
});

/** Puts the browser's cookies as DevTools gives them (the sign-ins Google renews as it's used) in the artifact as `key`. */
export const sendCookies = fn({
  internal: true,
  placement: "device",
  args: { type: "object", required: ["session", "artifact", "key"], properties: { session: sessionArg, artifact: { type: "string" }, key: { type: "string" } } },
  run: async (args, env: Env<"CHROME" | "BLOBS">) => {
    const { cookies } = await env.CHROME.send<{ cookies: JsonObject[] }>(args.session, "Storage.getCookies", {}, { target: "browser" });
    const put = await (await env.BLOBS.open(args.artifact, "editor")).put(args.key, JSON.stringify(cookies));
    return { size: put?.size ?? 0 };
  },
});

// Gathers what `upload` sends into one JSON object, {site, values}: each field from what the element holds, or from the
// download, the whole of it or a value in its JSON at a dotted path. It says only what's wrong in its own words, never
// what it read, and leaves only the gathered blob.
export const gather = fn({
  internal: true,
  placement: "device",
  args: {
    type: "object",
    required: ["session", "artifact", "key", "fields"],
    properties: {
      session: sessionArg,
      tab: { type: "string" },
      artifact: { type: "string" },
      key: { type: "string" },
      download: { type: "string" },
      fields: {
        type: "object",
        additionalProperties: { type: "object", properties: { target: { type: "string" }, json: { type: "string" } } },
      },
    },
  },
  run: async (args, env: Env<"CHROME" | "BLOBS">) => {
    const cdp = cdpOf(env, args.session, args.tab);
    const values: Record<string, string> = {};
    let whole: string | undefined;
    if (args.download !== undefined) {
      const there = await env.CHROME.downloads(args.session);
      if (!there.includes(args.download))
        throw new RefusedError(`There's no ${args.download} in the browser's downloads. ${there.length > 0 ? `There's ${there.join(", ")}.` : "It has none."}`);
      whole = await env.CHROME.download(args.session, args.download);
    }
    for (const [name, field] of Object.entries(args.fields as Record<string, { target?: string; json?: string }>)) {
      let value: unknown;
      if (whole !== undefined) {
        value = whole;
        if (field.json) {
          try {
            value = JSON.parse(whole);
          } catch {
            throw new RefusedError(`${args.download} isn't JSON.`);
          }
          for (const part of field.json.split(".")) value = (value as Record<string, unknown> | undefined)?.[part];
          if (value === undefined || value === null) throw new RefusedError(`${args.download} has no ${field.json}.`);
          if (typeof value !== "string") value = JSON.stringify(value);
        }
      } else {
        if (!field.target) throw new RefusedError(`Say which element holds ${name}, as its \`target\`, or take it from a \`download\`.`);
        value = await taken(cdp, field.target);
      }
      if (typeof value !== "string" || value.trim() === "") throw new RefusedError(`What's there for ${name} is empty.`);
      values[name] = value;
    }
    const all = JSON.stringify({ site: await host(cdp), values });
    if (new TextEncoder().encode(all).length > 65536) throw new RefusedError("That's more than 64 KB, more than a secret is.");
    const put = await (await env.BLOBS.open(args.artifact, "editor")).put(args.key, all);
    if (args.download !== undefined) await env.CHROME.download(args.session, args.download, { remove: true });
    return { size: put?.size ?? 0 };
  },
});

// ---- On the server ----

interface Browser {
  readonly session: string;
  readonly device: string;
  readonly machine: string;
  readonly description: string | null;
  readonly headed: number;
  readonly created: number;
  /** The Chrome process it's a tab in: itself for a browser, or the session that started it. */
  readonly browser: string | null;
  /** Whether a user who left asked for the profile to be saved when its last one does. */
  readonly owed: number;
}

const session = { type: "string", pattern: "^[a-z0-9][a-z0-9_.-]*$", description: "the browser, by the name `open` gave it" } as const;
const target = { type: "string", description: "the element: its ref from the snapshot, like e12, or a unique selector" } as const;
const element = { type: "string", description: "the element in a few words, as a person would name it" } as const;
const said = {
  type: "object",
  properties: { text: { type: "string", description: "What Playwright said, the page's state and the result among it" } },
  required: ["text"],
} as const;

const record = (env: Env<"DB">, name: string): Browser | undefined =>
  env.DB.sql.exec<Record<string, string | number | null>>("SELECT * FROM browsers WHERE session = ?", name).toArray()[0] as unknown as Browser | undefined;

// The Chrome process a session's tab is in: the session's own browser, or the one it joined. A join leaves the
// session's own record, which names the process.
function processOf(env: Env<"DB">, name: string): Browser {
  const own = record(env, name);
  if (!own) throw new RefusedError(`You have no browser called ${name}. \`open\` starts one.`);
  // A profile's browser keeps its folder's name after the session that made it leaves; that name isn't a user's.
  if (own.browser === own.session && !noteOf(env, name) && sharing(env, own).length > 0)
    throw new RefusedError(`You have no browser called ${name}. \`open\` starts one.`);
  if (!own.browser || own.browser === own.session) return own;
  const process = record(env, own.browser);
  if (!process) throw new RefusedError(`${name}'s browser is gone. \`open\` starts one again.`);
  return process;
}

// The sessions sharing a browser: its profile's users, its own included.
const sharing = (env: Env<"DB">, process: Browser): Note[] =>
  notes(env).filter((n) => (n.browser ?? n.session) === process.session);

const ask = <T>(env: Env<"DEVICES">, browser: Pick<Browser, "device" | "machine">, tool: string, args: JsonObject = {}): Promise<T> =>
  askMachine<T>(env, { id: browser.device, name: browser.machine }, tool, args);

// Where a new browser starts: the computer named, else the one the caller is asking from where it has Chrome, else the
// first of theirs that does. A headed window needs a screen, which a Mac or a Windows computer has while the One App is
// open on it, and its person is shown it in Vault wherever they are; a Linux computer may have none.
async function place(env: Env<"DEVICES">, ctx: CallContext, name: string | undefined, headed: boolean) {
  const all = (await machines<About>(env, ["macos", "linux", "windows"])).ready;
  const asking = ctx.caller.kind === "person" ? ctx.caller.device : undefined;
  const linux = new Set((await env.DEVICES.list()).filter((d) => d.os === "linux").map((d) => d.id));
  const screens = headed ? all.filter((d) => !linux.has(d.id)) : all;
  const found =
    name !== undefined
      ? all.find((d) => d.name.toLowerCase() === name.toLowerCase())
      : (screens.find((d) => d.id === asking) ?? screens[0]);
  if (found) return found;
  throw new RefusedError(
    name !== undefined
      ? `None of your computers with the One App open and Google Chrome is called ${name}${all.length > 0 ? `: they're ${all.map((d) => d.name).join(", ")}` : ""}.`
      : headed
        ? "A window needs a screen: none of your Macs or Windows computers with the One App open has Google Chrome."
        : "None of your computers with the One App open has Google Chrome.",
  );
}

/** Calls a tool of Chrome's on the device the browser is on, on the session's own tab. */
async function drives<T = JsonObject>(env: Env<"DB" | "DEVICES">, name: string, tool: string, args: JsonObject): Promise<T> {
  const { session: _, ...rest } = args;
  return onTab(env, name, (process, tab) => ask<T>(env, process, "drive", { session: process.session, ...(tab ? { tab } : {}), tool, args: rest }));
}

// ---- Profiles ----

const ITEM = "Chrome profile: ";
const UPDATE_MINUTES = 15;
// A save or a close says each stage it reaches, and a profile of hundreds of MB saves in a minute or so, so one at a stage
// longer than this was lost with the device running it, which says nothing as it goes: `save_updates` ends a save like
// that as one that couldn't be, and tries again one that couldn't be saved.
const LOST_MINUTES = 10;

// An update's states, by the state it's in and what happens. `update` is `update` on a browser that's ready, `start` on
// any other, and `expire` and `closed` are `save_updates`.
const STEPS: Readonly<Record<string, string>> = {
  "-/start": "starting",
  "failed/start": "starting",
  "ready/start": "starting",
  "closed/start": "starting",
  "ready/update": "ready",
  "starting/opening": "opening",
  "starting/opened": "ready",
  "opening/opened": "ready",
  "ready/opened": "ready",
  "starting/fail": "failed",
  "opening/fail": "failed",
  "ready/save": "saving",
  // A save that was cut off is finished by saving the same session again.
  "saving/save": "saving",
  "ready/discard": "discarding",
  "closed/discard": "discarding",
  "ready/closed": "closed",
  "failed/discard": "discarding",
  "saving/fail": "ready",
  "discarding/fail": "ready",
  "ready/expire": "saving",
  "starting/expire": "discarding",
  "opening/expire": "discarding",
  "failed/expire": "discarding",
  "closed/expire": "discarding",
  "saving/expire": "saving",
  "discarding/expire": "discarding",
};
const STATES = [...new Set(Object.values(STEPS))];

const profileArg = { type: "string", description: "the profile, by its name, like Personal or Work" } as const;
const browserArg = { type: "string", description: "the browser on it, by its session: yours, or the one your person is updating it in (`profiles` gives its session) only when they ask you to finish it" } as const;
const profileOut = { type: "object", properties: { profile: profileArg }, required: ["profile"] } as const;

interface Note {
  readonly session: string;
  readonly profile: string;
  readonly save: number;
  readonly until: number | null;
  readonly state: string;
  readonly stage: string | null;
  readonly why: string | null;
  readonly window: string | null;
  readonly at: number;
  /** The Chrome process its tab is in. */
  readonly browser: string | null;
  /** Its tab, by DevTools' target id: the only page this session's tools act on. */
  readonly tab: string | null;
  /** What it's told the next time it acts on its tab, for a browser that restarted for its person. */
  readonly restarted: string | null;
}

interface VaultItem {
  readonly name: string;
  readonly contents: Readonly<Record<string, { readonly at: number; readonly size: number }>>;
}

type Dependencies = Env<"DB" | "DEVICES" | "APPS">;

const notes = (env: Env<"DB">): Note[] => env.DB.sql.exec("SELECT * FROM notes ORDER BY session").toArray() as unknown as Note[];
const noteOf = (env: Env<"DB">, session: string): Note | undefined => notes(env).find((n) => n.session === session);

const vault = <T>(env: Env<"APPS">, tool: string, args: JsonObject = {}) => env.APPS.call<T>("vault", tool, args);

// The profiles' names, by their items in whoever this call is for's Vault, which this app keeps.
async function items(env: Env<"APPS">): Promise<VaultItem[]> {
  return (await vault<{ items: VaultItem[] }>(env, "items")).items.filter((i) => i.name.startsWith(ITEM));
}

const profileNames = async (env: Env<"APPS">) => (await items(env)).map((i) => i.name.slice(ITEM.length));

async function profileOf(env: Env<"APPS">, name: string): Promise<string> {
  const found = (await profileNames(env)).find((p) => p.toLowerCase() === name.trim().toLowerCase());
  if (!found) throw new RefusedError(`You have no profile called ${name}.\n\n\`profiles\` shows yours, and \`create_profile\` makes one.`);
  return found;
}

// The browser a person updates a profile in.
const updateSession = (name: string) => `update-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`;

function write(env: Env<"DB">, session: string, changes: Partial<Note>) {
  const was = noteOf(env, session);
  const next = { ...(was ?? { profile: "", save: 1, until: null, state: "ready", stage: null, why: null, window: null, browser: null, tab: null, restarted: null }), ...changes, session, at: Date.now() } as Note;
  env.DB.sql.exec(
    "INSERT OR REPLACE INTO notes (session, profile, save, until, state, stage, why, window, at, browser, tab, restarted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    next.session, next.profile, next.save, next.until, next.state, next.stage, next.why, next.window, next.at, next.browser, next.tab, next.restarted,
  );
  return next;
}

// Takes an update one step (`event`, by STEPS) from the state its note is in, with `changes` to the note, and gives the
// note. A stage is of the state it's said in, and when it was said is when the note last moved.
async function step(env: Dependencies, ctx: CallContext, session: string, event: string, changes: Partial<Note> = {}): Promise<Note> {
  const was = noteOf(env, session);
  const to = STEPS[`${was?.state ?? "-"}/${event}`];
  if (!to) throw new RefusedError(`${was?.profile ?? changes.profile} can't ${event} while it's ${was?.state ?? "not being updated"}`);
  const note = write(env, session, {
    stage: null,
    ...changes,
    state: to,
    ...(["starting", "ready", "saving", "discarding"].includes(to) && event !== "fail" ? { why: null } : {}),
  });
  await shown(env, note);
  ctx.changed();
  return note;
}

// Which of the Vault's three states the profile is in, from its update's own, said only of a profile that's there: busy
// while its browser starts, is open for its person, saves or closes; needs_action, with Try Again, where it couldn't
// start or couldn't save, or where it's closed, with Open Again; ready with no update. Its person isn't notified: they're in the update, which shows what went wrong.
async function shown(env: Dependencies, note: Note) {
  if (note.until === null) return;
  const item = ITEM + note.profile;
  if (note.state === "failed") await vault(env, "state", { item, state: "needs_action", message: "Couldn't start its browser", action: { label: "Try Again", tool: "update_profile", inputs: { profile: note.profile } } });
  else if (note.state === "closed") await vault(env, "state", { item, state: "needs_action", message: "Chrome was closed", action: { label: "Open Again", tool: "update_profile", inputs: { profile: note.profile } } });
  else if (note.state === "ready" && note.why !== null) await vault(env, "state", { item, state: "needs_action", message: "Couldn't save", action: { label: "Try Again", tool: "save_profile", inputs: { profile: note.profile } } });
  else await vault(env, "state", { item, state: "busy", message: note.state === "ready" ? "Updating" : note.state === "saving" ? "Saving…" : note.state === "discarding" ? "Closing…" : "Starting…" });
}

async function stage(env: Dependencies, ctx: CallContext, session: string, text: string, changes: Partial<Note> = {}) {
  ctx.progress(text);
  write(env, session, { ...changes, stage: text });
  ctx.changed();
}

// A user's note and its own record go as its tab closes; the browser stays for its other users. Its profile is ready
// again when it was an update.
async function forget(env: Dependencies, ctx: CallContext, session: string) {
  const note = noteOf(env, session);
  const own = record(env, session);
  if (own && own.browser && own.browser !== session) env.DB.sql.exec("DELETE FROM browsers WHERE session = ?", session);
  if (!note) return;
  env.DB.sql.exec("DELETE FROM notes WHERE session = ?", session);
  if (note.until !== null && (await profileNames(env)).includes(note.profile)) await vault(env, "state", { item: ITEM + note.profile, state: "ready" });
  ctx.changed();
}

// What a new browser on a profile starts from: the profile's last save, if it has one, which the device fetches from the
// artifact and key, and the sign-ins kept since (`checkpoint`), if they're newer than that save's.
async function startFrom(env: Dependencies, ctx: CallContext, session: string): Promise<JsonObject | undefined> {
  const note = noteOf(env, session);
  const item = note && (await items(env)).find((i) => i.name === ITEM + note.profile);
  if (!note || !item) return undefined;
  if (note.state === "starting") await step(env, ctx, session, "opening");
  const read = (name: string) => vault<{ artifact: string; key: string } | null>(env, "contents_read", { item: ITEM + note.profile, name });
  const { profile, cookies } = item.contents;
  const saved = profile ? await read("profile") : null;
  const kept = cookies && cookies.at > (profile?.at ?? 0) ? await read("cookies") : null;
  if (!saved && !kept) return undefined;
  return { ...(saved ? { userData: { artifact: saved.artifact, key: saved.key } } : {}), ...(kept ? { cookies: { artifact: kept.artifact, key: kept.key } } : {}) };
}

// Google renews a sign-in in whichever browser is using it, and only the renewed one keeps working: the copy a profile's
// last save holds stops. So a browser's cookies are kept as it goes (every CHECKPOINT_MINUTES, by `save_updates`), and
// the next browser on the profile starts from them, whether the last one was saved, discarded or lost with its device.
const CHECKPOINT_MINUTES = 5;
// Once per browser, whichever of its users keeps what it closes with: they share one set of cookies.
async function checkpoint(env: Dependencies, process: Browser, name: string) {
  const item = ITEM + name;
  const to = await vault<{ artifact: string; key: string }>(env, "contents_write", { item, name: "cookies" });
  const sent = await ask<{ size: number }>(env, process, "sendCookies", { session: process.session, artifact: to.artifact, key: to.key });
  await vault(env, "contents_keep", { item, name: "cookies", artifact: to.artifact, key: to.key, size: sent.size });
}

// ---- Sharing a browser ----

// The states in which a profile's browser is on its way somewhere, so nobody else may take it.
const BUSY = ["starting", "opening", "saving", "discarding"];
const busy = (env: Env<"DB">, name: string): Note | undefined =>
  notes(env).find((n) => n.profile === name && BUSY.includes(n.state));

// The profile's running browser, if one is: a user's tab is in it.
async function holding(env: Dependencies, name: string): Promise<Browser | undefined> {
  const owners = [...new Set(notes(env).filter((n) => n.profile === name).map((n) => n.browser ?? n.session))];
  if (owners.length === 0) return undefined;
  const live = await browsers(env);
  const owner = owners.find((s) => live.some((l) => l.session === s && l.state === "running" && l.reached));
  return owner ? record(env, owner) : undefined;
}

// A DevTools Protocol command the app itself makes on a browser: a tab's target is created, closed or brought forward
// with it, which a page tool has no way to do.
const devtools = <T>(env: Env<"DEVICES">, process: Pick<Browser, "device" | "machine" | "session">, method: string, params: JsonObject = {}, target?: string): Promise<T> =>
  ask<T>(env, process, "command", { session: process.session, method, params, ...(target ? { target } : {}) });

const isGone = (why: unknown) => /No target with given id/i.test(why instanceof Error ? why.message : String(why));

// The page Chrome starts a browser with, which is its first user's tab.
async function firstTab(env: Env<"DEVICES">, process: Pick<Browser, "device" | "machine" | "session">): Promise<string | undefined> {
  const { targetInfos } = await devtools<{ targetInfos: readonly { targetId: string; type: string }[] }>(env, process, "Target.getTargets", {}, "browser");
  return targetInfos.find((t) => t.type === "page")?.targetId;
}

// Whether a session's tab is still there, which a person may close in their window, or Chrome lose as it restarts.
async function tabThere(env: Env<"DEVICES">, process: Browser, tab: string): Promise<boolean> {
  try {
    const { targetInfos } = await devtools<{ targetInfos: readonly { targetId: string; type: string }[] }>(env, process, "Target.getTargets", {}, "browser");
    return targetInfos.some((t) => t.targetId === tab && t.type === "page");
  } catch (why) {
    if (/Chrome has ended/.test(String(why))) return false;
    throw why;
  }
}

type TabWindow = "same" | "quiet" | "window";

// A new tab for a user: in the window the browser has, or a window of its own, which `quiet` minimises so a person at
// that computer isn't shown it.
async function createTab(env: Env<"DEVICES">, process: Browser, url: string, window: TabWindow): Promise<string> {
  const { targetId } = await devtools<{ targetId: string }>(env, process, "Target.createTarget", { url, newWindow: window !== "same" }, "browser");
  if (window === "quiet") {
    const { windowId } = await devtools<{ windowId: number }>(env, process, "Browser.getWindowForTarget", { targetId }, "browser");
    await devtools(env, process, "Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } }, "browser");
  }
  return targetId;
}

const activate = (env: Env<"DEVICES">, process: Browser, tab: string) => devtools(env, process, "Target.activateTarget", { targetId: tab }, "browser");

async function closeTab(env: Env<"DEVICES">, process: Browser, tab: string | null) {
  if (!tab) return;
  try {
    await devtools(env, process, "Target.closeTarget", { targetId: tab }, "browser");
  } catch (why) {
    // A tab that's gone, or a browser that's stopped, is closed already.
    if (!/No target with given id|isn't running|Chrome has ended/i.test(String(why))) throw why;
  }
}

// A save someone asked for before they left: the last user's closing the browser saves it for them.
function owe(env: Env<"DB">, process: Browser) {
  env.DB.sql.exec("UPDATE browsers SET owed = 1 WHERE session = ?", process.session);
}

// What a browser restarted for its person says, once, to each other user before it acts on its new tab.
function claim(env: Env<"DB">, session: string) {
  const note = noteOf(env, session);
  if (!note?.restarted) return;
  write(env, session, { restarted: null });
  throw new RefusedError(note.restarted);
}

// A browser's users act on one tab each, by its target. A target that's gone (its tab closed, or Chrome restarted) is
// started again, so the session carries on.
async function onTab<T>(env: Env<"DB" | "DEVICES">, session: string, run: (process: Browser, tab: string | undefined) => Promise<T>): Promise<T> {
  claim(env, session);
  const note = noteOf(env, session);
  const process = processOf(env, session);
  const tab = note?.tab ?? undefined;
  try {
    return await run(process, tab);
  } catch (why) {
    if (!tab || !isGone(why)) throw why;
    const fresh = await createTab(env, process, "about:blank", note?.until !== null ? "window" : process.headed === 1 ? "quiet" : "same");
    write(env, session, { tab: fresh });
    return run(process, fresh);
  }
}

// Quits the browser and packs its user data dir, giving the tarball's size. Chrome its device has quit already (a save
// cut off after the quit, or one the device quit for being unused) is started again from its folder, so what the folder
// holds is what's packed; a folder its device no longer has holds nothing to save.
async function quitAndPack(env: Dependencies, process: Browser): Promise<number> {
  const folder = await folderOf(env, process);
  if (!folder) throw new RefusedError(`${process.machine} has no folder of ${process.session}'s left, so there's nothing to save.`);
  if (!folder.running) await ask(env, process, "launch", { session: process.session, headed: false });
  const { size } = await ask<{ size: number }>(env, process, "stop", { session: process.session, pack: true });
  return size;
}

/** The browser's folder on its device, if it still has one: it's what a save packs, and what a browser put back on a profile starts from. */
const folderOf = async (env: Env<"DEVICES">, browser: Pick<Browser, "device" | "machine" | "session">) =>
  (await ask<readonly { session: string; running: boolean; own?: boolean }[]>(env, browser, "folders")).find((f) => f.session === browser.session);

// Saves a profile from its browser, saying each stage as it goes: Chrome quit and the user data dir packed, then sent
// as its contents in the Vault, which keeps the last save until this one is whole. Interrupted after the quit, it is
// finished by the next save of the same session, which starts the browser again from what it left.
async function saveProfile(env: Dependencies, ctx: CallContext, name: string, process: Browser, session: string) {
  const to = await vault<{ artifact: string; key: string }>(env, "contents_write", { item: ITEM + name, name: "profile" });
  ctx.progress("Quitting Chrome");
  const size = await quitAndPack(env, process);
  await stage(env, ctx, session, `Saving ${(size / 1_000_000).toFixed(1)} MB to your Vault`);
  const sent = await ask<{ size: number }>(env, process, "sendPacked", { session: process.session, artifact: to.artifact, key: to.key });
  await vault(env, "contents_keep", { item: ITEM + name, name: "profile", artifact: to.artifact, key: to.key, size: sent.size });
}

// Saves or discards a browser on a profile (`event`) for one of its users. With others still in it, only that user's
// tab closes, and a save they asked for waits for the last user. As the last one, the browser is saved or discarded
// once, then closed. One that couldn't be saved or closed is ready again, saying why, and kept as it is.
async function finish(env: Dependencies, ctx: CallContext, name: string, session: string, event: "save" | "discard" | "expire") {
  const note = noteOf(env, session);
  if (note?.profile !== name) throw new RefusedError(`${name} has no browser called ${session}.`);
  // A save that's still moving is left to itself, so two of them can't pack the same folder; one that stopped moving was
  // cut off with its device or with this app restarting, and this call, or `save_updates`, finishes it.
  if (event === "save" && note.state === "saving" && note.at >= Date.now() - LOST_MINUTES * 60_000)
    throw new RefusedError(`${name} is saving now. A save that stops moving is finished by the next try.`);
  const process = processOf(env, session);
  const others = sharing(env, process).filter((n) => n.session !== session);
  if (others.length > 0) {
    if (event === "save" || event === "expire") owe(env, process);
    // Out of the browser before anything waits, so another user leaving at the same time finds they're the last.
    await forget(env, ctx, session);
    await closeTab(env, process, note.tab);
    return;
  }
  // A save another user asked for before they left outlives them, where this user's state can still save.
  const saves = event === "save" || (event !== "expire" && process.owed === 1 && ["ready", "saving"].includes(note.state));
  // A save's first word to its note is its first stage.
  const { state } = await step(env, ctx, session, saves ? "save" : event, saves ? { stage: "Quitting Chrome" } : {});
  try {
    if (state === "saving") await saveProfile(env, ctx, name, process, session);
    await stage(env, ctx, session, "Closing its browser");
    await stopBrowser(env, process.session);
  } catch (why) {
    if (noteOf(env, session)) await step(env, ctx, session, "fail", { why: why instanceof Error ? why.message : String(why) });
    throw why;
  }
  // A browser that was gone already closes with nothing to stop, so its note goes here.
  await forget(env, ctx, session);
}

/** A browser's own steps: starts it if it isn't running (from the profile it's on, if it has one), then goes to `url`. */
async function openBrowser(
  env: Env<"DB" | "DEVICES" | "APPS">,
  ctx: CallContext,
  args: { session: string; description: string; url?: string; machine?: string; headed?: boolean },
) {
  let browser = record(env, args.session);
  if (browser && ((browser.browser && browser.browser !== browser.session) || (!noteOf(env, args.session) && sharing(env, browser).length > 0)))
    throw new RefusedError(`${args.session} is a tab in the browser ${browser.browser ?? browser.session}, on the profile it's in.\n\n\`save_profile\` or \`discard_profile\` closes it, or open another session.`);
  const fresh = browser === undefined;
  const headed = browser?.headed === 1 || args.headed === true;
  if (!browser) {
    const where = await place(env, ctx, args.machine, headed);
    browser = { session: args.session, device: where.id, machine: where.name, description: args.description, headed: headed ? 1 : 0, created: Date.now(), browser: args.session, owed: 0 };
    env.DB.sql.exec(
      "INSERT INTO browsers (session, device, machine, description, headed, created, browser, owed) VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
      browser.session, browser.device, browser.machine, browser.description, browser.headed, browser.created, browser.browser,
    );
  }
  const there = browser;
  try {
    const known = (await ask<readonly { session: string; running: boolean; own?: boolean }[]>(env, there, "folders")).find((f) => f.session === args.session);
    if (!known?.running) {
      const from = known ? undefined : await startFrom(env, ctx, args.session);
      ctx.progress(`Starting Chrome on ${there.machine}`);
      await ask(env, there, "launch", { session: args.session, headed, ...from });
    }
    const opened = args.url === undefined ? {} : await drives<{ text: string }>(env, args.session, "navigate", { url: args.url });
    return { session: args.session, device: there.device, ...opened, ...(headed ? { window: there.machine } : {}) };
  } catch (why) {
    // A browser that couldn't start has nothing in it to carry on, so none is left, and `open` with the same session starts again.
    if (fresh) {
      await ask(env, there, "stop", { session: args.session, pack: false }).catch(() => undefined);
      env.DB.sql.exec("DELETE FROM browsers WHERE session = ?", args.session);
    }
    throw why;
  }
}

// ---- A profile's browser, shared ----

interface Opening {
  readonly session: string;
  readonly description: string;
  readonly profile: string;
  readonly save: number;
  readonly until: number | null;
  readonly url?: string;
  readonly machine?: string;
  readonly headed: boolean;
}

// Starts the profile's browser under `o.session`, from its last save and the sign-ins kept since. A person's update is
// their own window (`own`), which nothing drives: the device says whether the client that started it can leave DevTools
// out, and one that can't is driven as any browser is.
async function startProfile(env: Dependencies, ctx: CallContext, o: Opening) {
  // Its note first, so another `open` of the profile waits rather than starting a second Chrome.
  write(env, o.session, { profile: o.profile, browser: o.session, tab: null, restarted: null, save: o.save, until: o.until, state: "starting", stage: null, why: null, window: null });
  let there: { device: string; machine: string; session: string } | undefined;
  try {
    const where = await place(env, ctx, o.machine, o.headed);
    there = { device: where.id, machine: where.name, session: o.session };
    env.DB.sql.exec(
      "INSERT OR REPLACE INTO browsers (session, device, machine, description, headed, created, browser, owed) VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
      o.session, where.id, where.name, o.description, o.headed ? 1 : 0, Date.now(), o.session,
    );
    const known = (await ask<readonly { session: string; running: boolean; own?: boolean }[]>(env, there, "folders")).find((f) => f.session === o.session);
    // A person's window is the profile's, so it starts from the profile's save and the sign-ins kept since: a folder a
    // window before it left is a copy from back then, without an extension or a setting saved after it.
    const from = known && o.until === null ? undefined : await startFrom(env, ctx, o.session);
    ctx.progress(`Starting Chrome on ${where.name}`);
    const { own } = await ask<{ own?: boolean }>(env, there, "launch", {
      session: o.session,
      headed: o.headed,
      ...(o.until === null ? {} : { own: true }),
      ...(o.url === undefined ? {} : { url: o.url }),
      ...from,
    });
    write(env, o.session, { tab: own ? null : ((await firstTab(env, there)) ?? null) });
    if (o.until !== null) await step(env, ctx, o.session, "opened", { window: o.headed ? where.name : null });
    else write(env, o.session, { state: "ready" });
    // Their own window went to the page as it started; one that's driven goes there now.
    const opened = o.url === undefined || own ? {} : await drives<{ text: string }>(env, o.session, "navigate", { url: o.url });
    return { session: o.session, device: where.id, profile: o.profile, ...opened, ...(o.headed ? { window: where.name } : {}) };
  } catch (why) {
    // A browser that couldn't start has nothing to carry on with. Its folder, if there was one, stays.
    if (there) await ask(env, there, "stop", { session: o.session, pack: true }).catch(() => undefined);
    env.DB.sql.exec("DELETE FROM browsers WHERE session = ?", o.session);
    if (o.until === null) env.DB.sql.exec("DELETE FROM notes WHERE session = ?", o.session);
    else await shown(env, write(env, o.session, { state: "failed", stage: null, why: why instanceof Error ? why.message : String(why), window: null }));
    throw why;
  }
}

// A hidden browser is a windowless Chrome, so a person can't be shown a tab of it: an agent's window on the profile
// starts it again as a window on its own profile (its folder, so everything in it is carried), and every other user's
// page is opened again at its URL, in a window of its own kept out of the way.
async function restartHeaded(env: Dependencies, ctx: CallContext, process: Browser, name: string, caller: { session: string; url?: string }): Promise<string | undefined> {
  const others = sharing(env, process).filter((n) => n.session !== caller.session);
  const { targetInfos } = await devtools<{ targetInfos: readonly { targetId: string; type: string; url: string }[] }>(env, process, "Target.getTargets", {}, "browser");
  const at = new Map(targetInfos.filter((t) => t.type === "page").map((t) => [t.targetId, t.url]));
  const reopen = others.map((n) => ({ session: n.session, url: (n.tab && at.get(n.tab)) || "about:blank" }));
  ctx.progress("Quitting the hidden browser");
  await ask(env, process, "stop", { session: process.session, pack: true });
  ctx.progress(`Opening Chrome on ${process.machine}`);
  await ask(env, process, "launch", { session: process.session, headed: true });
  env.DB.sql.exec("UPDATE browsers SET headed = 1 WHERE session = ? OR browser = ?", process.session, process.session);
  const first = await firstTab(env, { ...process, session: process.session });
  for (const other of reopen) {
    const tab = await createTab(env, process, other.url, "quiet");
    write(env, other.session, {
      tab,
      restarted:
        `${name} was restarted as a Chrome window on ${process.machine}. Your page is open again at ${other.url}. ` +
        "Check that page and redo any input that wasn't saved.",
    });
  }
  return first;
}

// Joins a user to a running browser with a tab of their own: an agent's, in a window of its own so its person's window
// isn't disturbed; one in a hidden browser shares its window.
async function joinRow(env: Dependencies, ctx: CallContext, o: Opening, process: Browser, headed: boolean, tab?: string | null) {
  const how: TabWindow = o.headed ? "window" : headed ? "quiet" : "same";
  const target = tab ?? (await createTab(env, process, o.url ?? "about:blank", how));
  // The process's own row keeps what it had: a save another user asked for, and when the folder was made.
  const own = record(env, o.session);
  const isProcess = o.session === process.session;
  env.DB.sql.exec(
    "INSERT OR REPLACE INTO browsers (session, device, machine, description, headed, created, browser, owed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    o.session, process.device, process.machine, o.description, headed ? 1 : 0, isProcess ? (own?.created ?? Date.now()) : Date.now(), process.session, isProcess ? (own?.owed ?? 0) : 0,
  );
  const note = write(env, o.session, {
    profile: o.profile,
    browser: process.session,
    tab: target,
    restarted: null,
    save: o.save,
    until: o.until,
    state: "ready",
    stage: null,
    why: null,
    window: o.headed || headed ? process.machine : null,
  });
  await shown(env, note);
  if (o.headed) await activate(env, process, target).catch(() => undefined);
  const opened = o.url === undefined ? {} : await drives<{ text: string }>(env, o.session, "navigate", { url: o.url });
  return { session: o.session, device: process.device, profile: o.profile, ...opened, ...(headed || o.headed ? { window: process.machine } : {}) };
}

// Opens a person's window on a profile: their own Chrome, which nothing drives, so it's never a tab in a browser agents
// are in, and no agent is ever in it. The profile's browser, if one is running on a computer with a screen, is quit and
// their window starts from its folder, so everything in it is there; one on a computer with no screen (a server's
// container) has its work saved to the profile first, and their window starts from that where they are. Every other
// note of the profile goes either way, so an agent's next call on it says it's their person's window.
async function openPersonWindow(env: Dependencies, ctx: CallContext, o: Opening, process: Browser | undefined) {
  const session = process?.session ?? o.session;
  const theirs = process && sharing(env, process).find((n) => n.until !== null && n.state === "ready");
  if (process && theirs) {
    // Their window is up already: this carries on with it, moving only when it ends.
    await shown(env, write(env, theirs.session, { save: o.save, until: o.until, state: "ready", stage: null, why: null, window: process.machine }));
    return { session: theirs.session, device: process.device, profile: o.profile, window: process.machine };
  }
  const onScreen = process ? await hasScreen(env, process.device) : false;
  if (process && !onScreen) {
    // Nothing of a window can be shown on a computer with no screen, so what its browser holds is saved to the profile,
    // and their window starts from that on a computer of theirs that has one.
    const user = sharing(env, process).find((n) => n.session === process.session) ?? sharing(env, process)[0];
    if (user) await saveProfile(env, ctx, o.profile, process, user.session);
    await stopBrowser(env, process.session);
  }
  for (const old of notes(env).filter((n) => n.profile === o.profile)) {
    await forget(env, ctx, old.session);
    env.DB.sql.exec("DELETE FROM browsers WHERE session = ?", old.browser ?? old.session);
  }
  if (process && onScreen) {
    // Their window has no DevTools to hand a browser over through, so the browser agents were in is quit, and their
    // window is the folder it leaves.
    env.DB.sql.exec("DELETE FROM browsers WHERE session = ?", process.session);
    ctx.progress("Quitting the browser");
    await ask(env, process, "stop", { session: process.session, pack: true });
  }
  return startProfile(env, ctx, { ...o, session, headed: true, ...(process && onScreen ? { machine: process.machine } : {}) });
}

// Whether a computer has a screen its person is at: a Mac or a Windows PC. A Linux machine is a server's container, with
// no one in front of it.
async function hasScreen(env: Env<"DEVICES">, device: string): Promise<boolean> {
  return (await env.DEVICES.list()).find((d) => d.id === device)?.os !== "linux";
}

// Opens a profile for a user: joins the browser it's in, or starts one. A person's update is their own window, which an
// agent never joins: while it's open, the profile is theirs.
async function openOnProfile(env: Dependencies, ctx: CallContext, o: Opening) {
  const note = noteOf(env, o.session);
  if (note && note.profile !== o.profile)
    throw new RefusedError(`${o.session} is open already, not on ${o.profile}.\n\nChrome's \`close\` closes it, or open another session.`);
  const own = record(env, o.session);
  // A browser nobody else is in is its folder's, whether a plain one or one a profile's last user left: a folder its
  // device still has goes on the profile here, where it already is, so what it holds is saved back to it, and one
  // that's gone, or that other users are still in, is another session's.
  let adopting: Browser | undefined;
  if (own && !note) {
    if (sharing(env, own).length > 0 || !(await folderOf(env, own)))
      throw new RefusedError(`${o.session} is open already, and not on ${o.profile}.\n\nChrome's \`close\` closes it, or open another session.`);
    adopting = own;
  }
  const process = await holding(env, o.profile);
  // Checked after the wait, which another open of the profile may have started its browser in.
  const pending = busy(env, o.profile);
  if (pending) throw new RefusedError(`${o.profile} is ${pending.state} in ${pending.session}. Try again in a moment.`);
  if (o.until !== null) return openPersonWindow(env, ctx, o, process);
  // While a person's window holds the profile it's theirs: no agent opens it, or joins it.
  const person = process && sharing(env, process).find((n) => n.until !== null);
  if (process && person)
    throw new RefusedError(`${o.profile} is open in your person's own window on ${process.machine}; it's theirs until they save or close it.`);
  if (!process) {
    // Its last browser is gone, so its users' tabs are too. Start again under this session, whose note is written
    // before anything waits, so an open at the same time finds it starting rather than starting a second Chrome.
    const stale = notes(env).filter((n) => n.profile === o.profile);
    // A browser whose save didn't land still holds what its folder has, so it's saved or discarded before the profile
    // starts: starting again would leave that folder behind with nothing pointing at it.
    for (const old of stale.filter((n) => n.why !== null)) {
      const browser = record(env, old.browser ?? old.session);
      if (browser && (await folderOf(env, browser)))
        throw new RefusedError(
          `${o.profile} has a save that didn't land, in ${old.session}, whose browser's folder is still on ${browser.machine}.\n\n` +
            `\`save_profile\` (profile ${o.profile}, session ${old.session}) saves it, or \`discard_profile\` closes it without saving.`,
        );
    }
    for (const old of stale) env.DB.sql.exec("DELETE FROM notes WHERE session = ?", old.session);
    for (const gone of new Set(stale.flatMap((n) => [n.session, n.browser ?? n.session]))) env.DB.sql.exec("DELETE FROM browsers WHERE session = ?", gone);
    const ready = o.until === null && stale.some((n) => n.until !== null);
    const [started] = await Promise.all([
      // A browser put back on a profile starts where its folder is, not where a new one would be placed, and stays a
      // window if it was one.
      startProfile(env, ctx, adopting ? { ...o, machine: adopting.machine, headed: o.headed || adopting.headed === 1 } : o),
      ready ? vault(env, "state", { item: ITEM + o.profile, state: "ready" }) : null,
    ]);
    return started;
  }
  if (o.headed && process.headed === 0) {
    // An agent's window on a profile whose browser is hidden: it's started again as a window, and that agent joins it.
    if (note) await forget(env, ctx, o.session);
    const first = await restartHeaded(env, ctx, process, o.profile, { session: o.session, url: o.url });
    return joinRow(env, ctx, o, process, true, first);
  }
  if (note && note.state === "ready" && (note.browser ?? note.session) === process.session) {
    // Carried on: its tab is the one it acts on.
    const window = o.headed || process.headed === 1 ? process.machine : null;
    await shown(env, write(env, o.session, { save: o.save, until: o.until, state: "ready", stage: null, why: null, window }));
    if (o.headed && note.tab) await activate(env, process, note.tab).catch(() => undefined);
    const opened = o.url === undefined ? {} : await drives<{ text: string }>(env, o.session, "navigate", { url: o.url });
    return { session: o.session, device: process.device, profile: o.profile, ...opened, ...(window ? { window } : {}) };
  }
  if (note) await forget(env, ctx, o.session);
  return joinRow(env, ctx, o, process, process.headed === 1);
}

export const open = mutation({
  taskSupport: "optional",
  description:
    "Open a browser: a Google Chrome of yours, hidden on your own computer where the One App is open there, signed in to nothing, or with a `profile`, as the profile was last saved, signed in to what it is. Opening one that's open already, or that was stopped after going unused, carries on with it. A browser that's still on its computer but has no profile any more, as one whose save was cut off, goes on the `profile` named here, so `save_profile` saves what it holds. It takes a second or two. A browser on a profile is closed with `save_profile`, which saves it back to the profile, or `discard_profile`; with `save` false it's a throwaway, which `close` closes. A profile's browser is shared: opening another session on a profile joins the browser that has it, with a tab of its own, and nothing else's page is touched. While your person's own window holds a profile, the profile is theirs: opening it says so, and nothing of yours joins it. With `headed` it's a Chrome window of yours, which is driven and which sites can tell an agent controls, so it's for your person to watch or use beside you, not to sign in on their behalf: for a sign-in they do themselves, `update_profile` opens their own window. Its sign-ins are kept as the browser goes (a site renews them as it's used), so its tabs never drift; it closes when its last user is done. A browser carries on through the One App updating on its computer. Tell your person what `opened` says: which profile, on which computer, and whether it saves back.",
  args: {
    type: "object",
    required: ["session", "description"],
    properties: {
      session,
      description: { type: "string", description: "what it's for, in a few words" },
      url: { type: "string", description: "the page to open" },
      profile: profileArg,
      save: { type: "boolean", description: "with `profile`: whether it's saved back to the profile before it's closed; default true. false for a throwaway" },
      machine: {
        type: "string",
        description:
          "the computer to run it on, by its name; default the computer you're asking from, else the first of yours with the One App open. A browser stays on the machine it was started on",
      },
      headed: {
        type: "boolean",
        description:
          "Chrome's own window, with its toolbar, tabs and extensions, for your person to watch or use beside you: a window on their own computer's screen. It's driven, so sites can tell an agent controls it, and some, banks especially, refuse a sign-in in it: for a sign-in they do themselves, `update_profile` opens their own window. Default false: hidden, for agents",
      },
    },
  },
  returns: {
    type: "object",
    properties: {
      session,
      device: { type: "string", description: "The device key running this browser" },
      profile: profileArg,
      text: { type: "string", description: "What navigating to url said, if it was given" },
      window: { type: "string", description: "A headed browser on its person's own computer: the computer, by its name, where Chrome's window is" },
      opened: { type: "string", description: "What was opened, for its person, in a sentence: the profile by name or a new browser signed in to nothing, the computer, hidden or a window, and whether it saves back" },
    },
    required: ["session", "opened"],
  },
  handler: async (args, env: Env<"DB" | "DEVICES" | "APPS">, ctx) => {
    const { profile, save: keep, ...browser } = args;
    // Its person can't see a hidden browser, so the answer says what it is, for an agent to tell them.
    // What a person is shown is the browser that's open, whether it was a window already or the call asked for one.
    const where = () => {
      const mine = record(env, args.session);
      const process = mine && mine.browser && mine.browser !== mine.session ? record(env, mine.browser) : mine;
      const headed = process ? process.headed === 1 : browser.headed === true;
      return { said: `on ${process?.machine ?? "your computer"}, ${headed ? "in a Chrome window" : "hidden"}`, headed };
    };
    // A window of an agent's is driven over DevTools, which sites can tell; its person's own window is `update_profile`'s.
    const warning = (headed: boolean) =>
      headed
        ? " Sites can tell an agent controls this window, and some, banks especially, refuse a sign-in in it. For a sign-in your person does themselves, open their own window instead (update_profile)."
        : "";
    if (profile === undefined) {
      const opened = await openBrowser(env, ctx, browser);
      const { said, headed } = where();
      return { ...opened, opened: `A new Chrome ${said}, signed in to nothing: none of your profiles, and nothing of it is kept.${warning(headed)}` };
    }
    const name = await profileOf(env, profile);
    const said = (opened: object) => {
      const { said, headed } = where();
      return {
        ...opened,
        profile: name,
        opened:
          keep === false
            ? `A throwaway copy of your "${name}" profile ${said}, signed in to what it was last saved with. Nothing it does is saved back to "${name}".${warning(headed)}`
            : `Your "${name}" profile ${said}, signed in to what it was last saved with. What it does is saved back to "${name}" when it's closed with save_profile.${warning(headed)}`,
      };
    };
    return said({
      ...(await openOnProfile(env, ctx, {
        session: args.session,
        description: args.description,
        profile: name,
        save: keep === false ? 0 : 1,
        until: null,
        ...(browser.url === undefined ? {} : { url: browser.url }),
        ...(browser.machine === undefined ? {} : { machine: browser.machine }),
        headed: browser.headed === true,
      })),
    });
  },
});

/** The browsers, each in its state on the device it's on: a session that joined one is as running as the browser it's a tab in. */
async function browsers(env: Env<"DB" | "DEVICES">) {
  const records = env.DB.sql.exec("SELECT * FROM browsers ORDER BY created").toArray() as unknown as Browser[];
  // A computer that's off has no browsers running, so its browsers are exited.
  const online = new Set((await env.DEVICES.list()).filter((d) => d.online).map((d) => d.id));
  const processes = records.filter((r) => !r.browser || r.browser === r.session);
  const asked = new Map<string, Promise<readonly { session: string; running: boolean; created: number; lastUsed: number; own?: boolean }[] | undefined>>();
  for (const r of processes) {
    if (online.has(r.device) && !asked.has(r.device)) asked.set(r.device, ask<never>(env, r, "folders").catch(() => undefined));
  }
  const answers = new Map(await Promise.all([...asked].map(async ([id, p]) => [id, await p] as const)));
  return records.map((r) => {
    // A joined session has no folder: its browser's says whether it runs.
    const process = r.browser && r.browser !== r.session ? processes.find((p) => p.session === r.browser) : r;
    const state = process ? answers.get(process.device)?.find((f) => f.session === process.session) : undefined;
    return {
      session: r.session,
      description: r.description,
      state: state?.running ? "running" : "exited",
      // Whether its device answered, which a computer that's off or asleep doesn't, so a browser of its is only exited.
      reached: process ? answers.get(process.device) !== undefined : false,
      // A window of its person's own, which nothing drives, so no DevTools command can be asked of it.
      own: state?.own === true,
      machine: process?.machine ?? r.machine,
      created: state?.created ?? r.created,
      last_used: state?.lastUsed ?? r.created,
    };
  });
}

// The sessions someone sees: every user's, and a browser without users (a plain one). A shared browser's folder keeps
// the name of the session that made it after that user leaves, which is no one's.
const visible = <T extends { session: string }>(env: Env<"DB">, rows: readonly T[]): T[] => {
  const users = new Set(notes(env).map((n) => n.session));
  const used = new Set(notes(env).map((n) => n.browser ?? n.session));
  return rows.filter((r) => users.has(r.session) || !used.has(r.session));
};

export const list = query({
  description:
    "Your browsers: each one's session, what it's for, its state (running or exited), its machine, and when it was created and last used (ms since 1970).",
  args: { type: "object" },
  returns: {
    type: "object",
    properties: {
      browsers: {
        type: "array",
        items: {
          type: "object",
          properties: {
            session,
            description: { type: ["string", "null"], description: "What it's for" },
            state: { type: "string", description: "running or exited" },
            machine: { type: ["string", "null"] },
            created: { type: "integer", description: "In milliseconds since 1970" },
            last_used: { type: "integer", description: "In milliseconds since 1970" },
          },
          required: ["session", "description", "state", "machine", "created", "last_used"],
        },
      },
    },
    required: ["browsers"],
  },
  handler: async (_args, env: Env<"DB" | "DEVICES">) => ({ browsers: visible(env, await browsers(env)).map(({ reached: _, ...browser }) => browser) }),
});

export const upload = mutation({
  internal: true,
  description:
    "For an app's code, which keeps secrets: send what elements on the page hold, or what's in a file the browser downloaded, to the artifact, as one JSON blob `key`: {site, values}, `site` the page's host and `values` each field's, by its name. Never through a tool's result. The download is deleted from the browser once it's sent.",
  args: {
    type: "object",
    required: ["session", "artifact", "key", "fields"],
    properties: {
      session,
      artifact: { type: "string", description: "Where it goes: the artifact, by its name, which the caller and this app may write" },
      key: { type: "string", description: "The blob's key in it, made for this one secret" },
      download: { type: "string", description: "A file the browser downloaded, by its name, to take the fields from" },
      fields: {
        type: "object",
        description:
          'What to take, by the field\'s name: {"client_secret": {"target": "e12"}}, or with `download`, {"client_secret": {"json": "web.client_secret"}}',
        additionalProperties: {
          type: "object",
          properties: {
            target: { ...target, description: "the element that holds it: its ref from the snapshot, like e12, or a unique selector" },
            json: { type: "string", description: "with `download`, where it is in the file's JSON, like web.client_secret; the whole file if left out" },
          },
        },
      },
    },
  },
  returns: {
    type: "object",
    properties: { session, size: { type: "integer", description: "What was sent, in bytes" }, device: { type: "string", description: "The device its browser is on, which opens what was sent" } },
    required: ["session", "size", "device"],
  },
  handler: async (args, env: Env<"DB" | "DEVICES">) => {
    const names = Object.keys(args.fields);
    if (names.length === 0) throw new RefusedError("Say what to take, as `fields`.");
    if (names.some((n) => !/^[A-Za-z0-9_]+$/.test(n))) throw new RefusedError("A field's name is letters, digits and _.");
    if (args.download !== undefined && (args.download !== args.download.split(/[/\\]/).pop() || args.download === "." || args.download === ".."))
      throw new RefusedError("Name the download as Chrome saved it, like client_secret_123.json.");
    const sent = await onTab(env, args.session, (process, tab) =>
      ask<{ size: number }>(env, process, "gather", {
        session: process.session,
        ...(tab ? { tab } : {}),
        artifact: args.artifact,
        key: args.key,
        ...(args.download === undefined ? {} : { download: args.download }),
        fields: args.fields,
      }),
    );
    return { session: args.session, size: sent.size, device: processOf(env, args.session).device };
  },
});

/** Stops a browser, removes its folder, and forgets it and every user's tab: their notes go with `forget`. */
async function stopBrowser(env: Env<"DB" | "DEVICES">, name: string) {
  const browser = record(env, name);
  if (!browser) return;
  await ask(env, browser, "stop", { session: name, pack: false });
  env.DB.sql.exec("DELETE FROM browsers WHERE session = ? OR browser = ?", name, name);
}

export const close = mutation({
  description:
    "Close a browser and remove its folder and profile, for good. One that's gone already is closed. A browser on a profile that keeps what it closes with is closed by `save_profile` or `discard_profile`.",
  args: { type: "object", required: ["session"], properties: { session } },
  returns: { type: "object", properties: { session }, required: ["session"] },
  handler: async (args, env: Env<"DB" | "DEVICES" | "APPS">, ctx) => {
    if (record(env, args.session)) {
      const note = noteOf(env, args.session);
      if (note?.save === 1 && (await profileNames(env)).includes(note.profile))
        throw new RefusedError(
          `${args.session} is on the profile ${note.profile}, which keeps what it closes with.\n\n` +
            `\`save_profile\` (profile ${note.profile}, session ${args.session}) saves it and closes it, and \`discard_profile\` closes it without saving.`,
        );
      const process = processOf(env, args.session);
      const others = sharing(env, process).filter((n) => n.session !== args.session);
      if (others.length > 0) {
        // The browser is the others' still: this user's tab closes. Out of it before anything waits, so another user
        // leaving at the same time finds they're the last.
        await forget(env, ctx, args.session);
        await closeTab(env, process, note?.tab ?? null);
        return { session: args.session };
      }
      if (process.owed === 1 && note && (await profileNames(env)).includes(note.profile)) {
        // A save another user asked for before they left outlives them, where the profile is still there to save to.
        await saveProfile(env, ctx, note.profile, process, args.session);
        await stopBrowser(env, process.session);
      } else {
        await stopBrowser(env, process.session);
      }
      await forget(env, ctx, args.session);
    }
    return { session: args.session };
  },
});

export const navigate = mutation({
  description: "Navigate to a URL.",
  args: { type: "object", required: ["session", "url"], properties: { session, url: { type: "string" } } },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "navigate", args),
});

export const navigate_back = mutation({
  description: "Go back to the previous page in the history.",
  args: { type: "object", required: ["session"], properties: { session } },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "navigate_back", args),
});

export const snapshot = query({
  description:
    "The page as its accessibility tree, in YAML, each element with a ref (like e12) that the other tools take as its `target`. Far cheaper than a screenshot, and what to act from.",
  args: {
    type: "object",
    required: ["session"],
    properties: {
      session,
      target: { type: "string", description: "only this element's part of the page" },
      depth: { type: "number", description: "how deep to go" },
      boxes: { type: "boolean", description: "with each element's box as [box=x,y,width,height], in CSS pixels" },
    },
  },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "snapshot", args),
});

export const click = mutation({
  description: "Click an element.",
  args: {
    type: "object",
    required: ["session", "target"],
    properties: {
      session,
      target,
      element,
      doubleClick: { type: "boolean" },
      button: { type: "string", enum: ["left", "right", "middle"] },
      modifiers: { type: "array", items: { type: "string", enum: ["Alt", "Control", "ControlOrMeta", "Meta", "Shift"] } },
    },
  },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "click", args),
});

export const hover = mutation({
  description: "Hover over an element.",
  args: { type: "object", required: ["session", "target"], properties: { session, target, element } },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "hover", args),
});

export const type = mutation({
  description: "Type text into an editable element, replacing what's there.",
  args: {
    type: "object",
    required: ["session", "target", "text"],
    properties: {
      session,
      target,
      element,
      text: { type: "string" },
      submit: { type: "boolean", description: "press Enter after" },
      slowly: { type: "boolean", description: "one character at a time, for pages that listen to keys" },
    },
  },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "type", args),
});

export const fill_form = mutation({
  description: "Fill several fields of a form at once.",
  args: {
    type: "object",
    required: ["session", "fields"],
    properties: {
      session,
      fields: {
        type: "array",
        items: {
          type: "object",
          required: ["target", "name", "type", "value"],
          properties: {
            target,
            name: { type: "string", description: "the field's name, as a person reads it" },
            type: { type: "string", enum: ["textbox", "checkbox", "radio", "combobox", "slider"] },
            value: { type: "string", description: "its value: true or false for a checkbox, the option's text for a combobox" },
          },
        },
      },
    },
  },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "fill_form", args),
});

export const select_option = mutation({
  description: "Select options in a dropdown.",
  args: {
    type: "object",
    required: ["session", "target", "values"],
    properties: { session, target, element, values: { type: "array", items: { type: "string" } } },
  },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "select_option", args),
});

export const press_key = mutation({
  description: "Press a key, like ArrowLeft, Enter or a.",
  args: { type: "object", required: ["session", "key"], properties: { session, key: { type: "string" } } },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "press_key", args),
});

export const wait_for = mutation({
  description: "Wait for text to appear or to go, or for some seconds to pass (at most 30), whichever is given.",
  args: { type: "object", required: ["session"], properties: { session, text: { type: "string" }, textGone: { type: "string" }, time: { type: "number" } } },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "wait_for", args),
});

export const evaluate = mutation({
  description: "Run JavaScript in the page, and give what it returns.",
  args: {
    type: "object",
    required: ["session", "function"],
    properties: {
      session,
      function: { type: "string", description: "() => { ... }, or (element) => { ... } with a target" },
      target,
      element,
    },
  },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "evaluate", args),
});

export const take_screenshot = query({
  description: "A picture of the page, or of one element. Use snapshot to act from; this is for what only a picture shows.",
  args: {
    type: "object",
    required: ["session"],
    properties: {
      session,
      type: { type: "string", enum: ["png", "jpeg"] },
      fullPage: { type: "boolean", description: "the whole page, not only what's in view" },
      target,
      element,
    },
  },
  returns: {
    type: "object",
    description: "The picture, which an agent sees",
    properties: { mimeType: { type: "string" }, size: { type: "integer" } },
    required: ["mimeType"],
  },
  handler: async (args, env: Env<"DB" | "DEVICES">) => {
    const shot = await drives<{ png: string; mimeType: string }>(env, args.session, "take_screenshot", args);
    return new ToolResult({ mimeType: shot.mimeType, size: Math.floor((shot.png.length * 3) / 4) }, [{ data: shot.png, mimeType: shot.mimeType }]);
  },
});

export const tabs = mutation({
  description:
    "List, open (new), close or select a tab. close and select take its index; new takes a url. In a browser its person or another agent is using, a session has only its own tab, and `new` replaces it.",
  args: {
    type: "object",
    required: ["session", "action"],
    properties: { session, action: { type: "string", enum: ["list", "new", "close", "select"] }, index: { type: "number" }, url: { type: "string" } },
  },
  returns: said,
  handler: async (args, env: Env<"DB" | "DEVICES">) => {
    const process = processOf(env, args.session);
    // A browser shared with others has a tab per user: this session acts on its own alone.
    if (sharing(env, process).length < 2) return drives(env, args.session, "tabs", args);
    claim(env, args.session);
    const note = noteOf(env, args.session);
    const info = async (tab: string) => {
      const { targetInfo } = await devtools<{ targetInfo: { title: string; url: string } }>(env, process, "Target.getTargetInfo", { targetId: tab }, "browser");
      return targetInfo;
    };
    const line = async (tab: string) => {
      const { title, url } = await info(tab);
      return `- 0: (current) [${title}] (${url})`;
    };
    if (args.action === "new") {
      const tab = await createTab(env, process, args.url ?? "about:blank", process.headed === 1 ? "quiet" : "same");
      write(env, args.session, { tab });
      return { text: await line(tab) };
    }
    if (args.action === "close") {
      if (note?.tab) await closeTab(env, process, note.tab);
      write(env, args.session, { tab: null });
      return { text: "Closed the tab." };
    }
    if (args.action === "select" && Number(args.index ?? 0) !== 0) throw new RefusedError(`${args.session} has one tab in this browser: 0.`);
    if (!note?.tab) return { text: "There's no tab: the next tool call opens one." };
    return { text: await line(note.tab) };
  },
});

export const handle_dialog = mutation({
  description: "Accept or dismiss the alert, confirm or prompt the page opened.",
  args: { type: "object", required: ["session", "accept"], properties: { session, accept: { type: "boolean" }, promptText: { type: "string" } } },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "handle_dialog", args),
});

const did = (action: string, inputs: { x?: number; y?: number; button?: string; path?: readonly unknown[]; direction?: string; amount?: number; text?: string; keys?: string }) => {
  switch (action) {
    case "click":
      return `Clicked ${inputs.button ?? "left"} at ${inputs.x}, ${inputs.y}`;
    case "double_click":
      return `Double-clicked at ${inputs.x}, ${inputs.y}`;
    case "move":
      return `Moved to ${inputs.x}, ${inputs.y}`;
    case "drag":
      return `Dragged through ${inputs.path?.length} points`;
    case "scroll":
      return `Scrolled ${inputs.direction} ${inputs.amount ?? 5}`;
    case "type":
      return `Typed ${[...(inputs.text ?? "")].length} characters`;
    case "key":
      return `Pressed ${inputs.keys}`;
    default:
      throw new RefusedError(`${action} needs more: Computer Use's tools say what each action takes`);
  }
};

export const screen = mutation({
  description:
    "Look at or act on a browser's screen by its pixels, for an app that lets its person use it: a headed browser's whole screen, Chrome's own window with its toolbar and tabs, and any other's first page. Computer Use's tools say what each action takes. `resize` makes a headless browser's page width × height; a headed one's keeps its size. `stream` shows it as live video over WebRTC, the person's mouse and keys going back: with no `offer`, the ICE servers to connect with; with the app's whole SDP `offer`, {answer}.",
  args: {
    type: "object",
    required: ["session", "action"],
    properties: {
      session,
      action: { type: "string", enum: ["screenshot", "click", "double_click", "move", "drag", "scroll", "type", "key", "resize", "stream"] },
      offer: { type: "string", description: "for stream: the app's SDP offer, with its candidates" },
      x: { type: "integer", minimum: 0 },
      y: { type: "integer", minimum: 0 },
      button: { type: "string", enum: ["left", "right", "middle"] },
      path: { type: "array", minItems: 2, items: { type: "object", required: ["x", "y"], properties: { x: { type: "integer" }, y: { type: "integer" } } } },
      direction: { type: "string", enum: ["up", "down", "left", "right"] },
      amount: { type: "integer", minimum: 1, maximum: 50 },
      text: { type: "string" },
      keys: { type: "string", description: "as xdotool names them: ctrl+l, Return; several, space between" },
      width: { type: "integer", minimum: 320, maximum: 7680 },
      height: { type: "integer", minimum: 240, maximum: 4320 },
    },
  },
  returns: {
    type: "object",
    description: "As Computer Use says: a screenshot, what it did, or for stream, the ICE servers or the screen's answer",
    properties: {
      mimeType: { type: "string" },
      size: { type: "integer" },
      done: { type: "string", description: "What it did, in a few words" },
      iceServers: { type: "array", items: { type: "object" } },
      answer: { type: "string", description: "The screen's SDP answer" },
    },
  },
  handler: async (args, env: Env<"DB" | "DEVICES">) => {
    const { session: _, action, offer: __, ...inputs } = args;
    if (action === "stream") throw new RefusedError("A browser on your own computer is a window there to use, not a stream: open it with `headed`");
    const process = processOf(env, args.session);
    if (action === "resize" && process.headed === 1) throw new RefusedError("A headed browser's screen keeps its size");
    if (action === "screenshot") return onTab(env, args.session, (process, tab) => picture(env, process, tab));
    // What it did is said before it's done, so an action that doesn't say enough is refused first.
    const done = action === "resize" ? `Resized to ${args.width}×${args.height}` : did(action, inputs);
    await onTab(env, args.session, (process, tab) => ask(env, process, "pixels", { session: process.session, ...(tab ? { tab } : {}), action, inputs: inputs as JsonObject }));
    return { done };
  },
});

async function picture(env: Env<"DEVICES">, browser: Browser, tab: string | undefined) {
  const { png } = await ask<{ png: string }>(env, browser, "pixels", { session: browser.session, ...(tab ? { tab } : {}), action: "screenshot", inputs: {} });
  return new ToolResult({ mimeType: "image/png", size: Math.floor((png.length * 3) / 4) }, [{ data: png, mimeType: "image/png" }]);
}

/** A screenshot of the browser's screen, as `screen` takes one, for Computer Use's looks, which only read. */
export const look = query({
  internal: true,
  args: { type: "object", required: ["session"], properties: { session } },
  handler: (args, env: Env<"DB" | "DEVICES">) => picture(env, processOf(env, args.session), noteOf(env, args.session)?.tab ?? undefined),
});

// Computer Use asks for the caller's screens: each session that's running is one, called `chrome-<session>`, and acted
// on with `screen`. A joined session's screen is its own tab.
export const screens = onHook({
  hook: "computer-use.screens",
  handler: async (_about: JsonObject, env: Env<"DB" | "DEVICES">) => {
    const records = env.DB.sql.exec("SELECT * FROM browsers ORDER BY created").toArray() as unknown as Browser[];
    const online = new Set((await env.DEVICES.list()).filter((d) => d.online).map((d) => d.id));
    const failed: Record<string, string> = {};
    const listed = new Map<string, Promise<readonly { session: string; running: boolean; lastUsed: number; own?: boolean }[] | undefined>>();
    const folders = (process: Browser) => {
      if (!listed.has(process.session)) listed.set(process.session, ask<never>(env, process, "folders").catch(() => undefined));
      return listed.get(process.session)!;
    };
    const out = await Promise.all(
      visible(env, records).map(async (r) => {
        const process = r.browser && r.browser !== r.session ? records.find((p) => p.session === r.browser) : r;
        if (!process || !online.has(process.device)) return null;
        try {
          const folder = (await folders(process))?.find((f) => f.session === process.session);
          // A window of its person's own is theirs, not a screen Computer Use acts on.
          if (!folder?.running || folder.own) return null;
          const tab = noteOf(env, r.session)?.tab ?? undefined;
          const size = await ask<{ width: number; height: number }>(env, process, "pixels", { session: process.session, ...(tab ? { tab } : {}), action: "size", inputs: {} }).catch(() => ({ width: 1280, height: 800 }));
          return {
            name: `chrome-${r.session}`,
            description: `${r.description}, a Chrome on ${process.machine}`,
            width: size.width,
            height: size.height,
            used: { at: folder.lastUsed },
            tool: "screen",
            look: "look",
            inputs: { session: r.session },
          };
        } catch (why) {
          failed[process.machine] = why instanceof Error ? why.message : String(why);
          return null;
        }
      }),
    );
    return { screens: out.filter((s) => s !== null), failed };
  },
});

// ---- Profiles' tools ----

export const profiles = query({
  description:
    "Your Chrome profiles: each one's name, when it was last saved (ms since 1970), and, while your person is updating it, its browser's session and when that ends. Never what's in it: not what's signed in, nor its history.",
  args: { type: "object" },
  returns: {
    type: "object",
    properties: {
      profiles: {
        type: "array",
        items: {
          type: "object",
          properties: {
            profile: { type: "string" },
            saved: { type: ["integer", "null"], description: "When it was last saved, in milliseconds since 1970" },
            updating: {
              description: "While your person is updating it: its browser's session, when that ends, its state, and why, where it went wrong",
              anyOf: [
                { type: "null" },
                {
                  type: "object",
                  properties: {
                    session: { type: "string" },
                    until: { type: "integer" },
                    stage: { type: ["string", "null"], description: "What it's doing while it's saving or closing" },
                    state: { type: "string", enum: STATES },
                    why: { type: ["string", "null"] },
                    window: { type: ["string", "null"], description: "The computer whose screen its browser is a window on, where it's one" },
                  },
                  required: ["session", "until", "state", "why"],
                },
              ],
            },
          },
          required: ["profile", "saved", "updating"],
        },
      },
    },
    required: ["profiles"],
  },
  handler: async (_args, env: Dependencies) => {
    const updating = new Map(notes(env).filter((n) => n.until !== null).map((n) => [n.profile, { session: n.session, until: n.until, state: n.state, stage: n.stage, why: n.why, window: n.window }]));
    // When it was saved is when the Vault kept its contents, which one never saved has none of yet.
    return {
      profiles: (await items(env)).map((i) => {
        const name = i.name.slice(ITEM.length);
        return { profile: name, saved: i.contents.profile ? i.contents.profile.at * 1000 : null, updating: updating.get(name) ?? null };
      }),
    };
  },
});

export const create_profile = mutation({
  description: "Create a profile, signed in to nothing yet.",
  args: { type: "object", required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 40, description: "like Personal or Work" } } },
  returns: profileOut,
  handler: async (args, env: Dependencies) => {
    const name = args.name.trim();
    if (name === "") throw new RefusedError("A profile has a name");
    if ((await profileNames(env)).some((p) => p.toLowerCase() === name.toLowerCase())) throw new RefusedError(`You have a profile called ${name} already`);
    await vault(env, "keep", { item: ITEM + name, fields: {} });
    return { profile: name };
  },
});

export const rename_profile = mutation({
  description: "Rename a profile.",
  args: { type: "object", required: ["profile", "name"], properties: { profile: profileArg, name: { type: "string", minLength: 1, maxLength: 40 } } },
  returns: { type: "object", properties: { profile: profileArg, was: { type: "string" } }, required: ["profile", "was"] },
  handler: async (args, env: Dependencies) => {
    const from = await profileOf(env, args.profile);
    const to = args.name.trim();
    if ((await profileNames(env)).some((p) => p.toLowerCase() === to.toLowerCase() && p !== from)) throw new RefusedError(`You have a profile called ${to} already`);
    await vault(env, "rename", { item: ITEM + from, to: ITEM + to });
    env.DB.sql.exec("UPDATE notes SET profile = ? WHERE profile = ?", to, from);
    return { profile: to, was: from };
  },
});

export const remove_profile = mutation({
  description: "Delete a profile and everything signed in on it: it's in Recently Deleted for 30 days, where it can be restored, then gone.",
  args: { type: "object", required: ["profile"], properties: { profile: profileArg } },
  returns: profileOut,
  handler: async (args, env: Dependencies) => {
    const name = await profileOf(env, args.profile);
    await vault(env, "remove", { item: ITEM + name });
    return { profile: name };
  },
});

export const update_profile = mutation({
  description: `Open a profile's browser for your person, under this call and in Vault on any device of theirs, to sign in to sites themselves, or anything else they'd do in their browser. Never sign in for them. It's their own window, on the computer they're at: a plain Chrome on the profile, which nothing drives, so a site can't tell it from one they opened themselves, and no agent can use the profile while it's open. It's saved when they tap Save there, or after ${UPDATE_MINUTES} minutes.`,
  args: {
    type: "object",
    required: ["profile"],
    properties: {
      profile: profileArg,
      url: { type: "string", description: "a page to open it at, like a site's sign-in page; default a new tab" },
      take_over: { type: "boolean", description: "true to close the browsers other agents have on the profile; without it, a profile one is using is refused, saying whose" },
    },
  },
  returns: {
    type: "object",
    properties: {
      profile: profileArg,
      session: { type: "string", description: "Its browser, which you don't use while they do" },
      until: { type: "integer", description: "When it's saved by itself, in milliseconds since 1970" },
      then: { type: "string", description: "What to tell them" },
    },
    required: ["profile", "session", "until", "then"],
  },
  handler: async (args, env: Dependencies, ctx) => {
    const name = await profileOf(env, args.profile);
    // Their window closes every agent's browser on the profile, which may be another agent's work in progress.
    const using = notes(env).filter((n) => n.profile === name && n.until === null);
    if (using.length > 0 && args.take_over !== true) {
      const who = using.map((n) => {
        const description = record(env, n.session)?.description;
        return description ? `${n.session} ("${description}")` : n.session;
      });
      throw new RefusedError(
        `${name} is in use by ${who.join(", ")}. Opening your person's window closes ${using.length === 1 ? "it" : "them"}, and what wasn't saved there is lost. ` +
          "Wait until it's done, or call again with take_over: true to close it.",
      );
    }
    const session = updateSession(name);
    const until = Date.now() + UPDATE_MINUTES * 60_000;
    // Their own Chrome window: a plain Chrome on the profile, which nothing drives.
    const opened = await openOnProfile(env, ctx, {
      session,
      description: `Updating ${name}`,
      profile: name,
      save: 1,
      until,
      headed: true,
      ...(args.url === undefined ? {} : { url: args.url }),
    });
    return {
      profile: name,
      // A browser already held the profile: their window is its folder, and its session.
      session: opened.session,
      until,
      then:
        `It's open for your person in their own Chrome window${opened.window ? ` on ${opened.window}` : ""}, and in Vault on any device of theirs, where the profile says Updating under Chrome Profiles. ` +
        "Ask them to use it (notifications_send reaches their devices, if they aren't in this chat) and sign in to what they want, in its own address bar and tabs. " +
        `It's theirs alone: nothing of yours can use the profile until they save or close it. It's saved when they tap Save, or in ${UPDATE_MINUTES} minutes. Don't sign in for them.`,
    };
  },
});

export const save_profile = mutation({
  taskSupport: "optional",
  description:
    "Save a profile's browser back to it: the one your person is updating it in, or one you opened on it, by its session. Your session's tab closes; when it was the last one in the browser, the browser is saved and closed. A profile of hundreds of MB takes a minute or so. One that couldn't be saved stays open, with nothing lost, and saving it again tries again; a save cut off (the app or the computer restarting) is finished by this call again, or by itself within 10 minutes, from the folder its browser left.",
  // The session is named, never assumed: an agent finishing its own browser must not close its person's window.
  args: { type: "object", required: ["profile", "session"], properties: { profile: profileArg, session: browserArg } },
  returns: profileOut,
  handler: async (args, env: Dependencies, ctx) => {
    const name = await profileOf(env, args.profile);
    await finish(env, ctx, name, args.session, "save");
    return { profile: name };
  },
});

export const discard_profile = mutation({
  description:
    "Close your session's tab without saving it: the one your person is updating it in, or one you opened on it, by its session. When it's the last user, the browser closes too and the profile stays as it was last saved, apart from the sign-ins kept as the browser went; a save another user asked for still happens then.",
  // The session is named, never assumed: an agent finishing its own browser must not close its person's window.
  args: { type: "object", required: ["profile", "session"], properties: { profile: profileArg, session: browserArg } },
  returns: profileOut,
  handler: async (args, env: Dependencies, ctx) => {
    const name = await profileOf(env, args.profile);
    await finish(env, ctx, name, args.session, "discard");
    return { profile: name };
  },
});

// One past its end is saved, or closed if it never started or its browser was closed. A save that stopped moving is
// finished here from what its browser's folder holds. One that couldn't be saved waits for its person to try again, and
// is tried again only once it hasn't moved in LOST_MINUTES, as a close a device lost midway is.
async function saveUpdates(env: Dependencies, ctx: CallContext) {
  const now = Date.now();
  const lost = now - LOST_MINUTES * 60_000;
  // A profile deleted while its browser was open has nothing to save it to: its browser waits as it is.
  const all = notes(env);
  const kept = all.length === 0 ? [] : await profileNames(env);
  const present = all.filter((n) => kept.includes(n.profile));
  const live = present.length === 0 ? [] : await browsers(env);
  // What keeps its sign-ins as it goes: a browser, which DevTools reads them out of. A window of its person's own has
  // none, so its sign-ins are its save's.
  const reading = new Set(live.filter((b) => b.state === "running" && !b.own).map((b) => b.session));
  const process = (note: Note) => note.browser ?? note.session;
  const saved: string[] = [];
  const stopped: string[] = [];
  // A save that stopped moving was cut off with its device or with this app restarting: it's finished here from what its
  // browser's folder holds, so the change its person made lands without them doing anything.
  for (const note of present.filter((n) => n.state === "saving" && n.at < lost)) {
    try {
      await finish(env, ctx, note.profile, note.session, "save");
      saved.push(note.session);
    } catch {
      // `finish` leaves it ready with why, so its person can try again or discard it.
      stopped.push(note.session);
    }
  }
  // An update whose browser its device says is gone, or whose tab was closed, is closed: its person can open it again.
  for (const note of present.filter((n) => n.state === "ready" && n.until !== null)) {
    const held = live.find((b) => b.session === process(note));
    if (!held || (held.reached && held.state !== "running")) {
      await step(env, ctx, note.session, "closed");
      continue;
    }
    const browser = note.tab && held?.state === "running" ? record(env, process(note)) : undefined;
    if (browser && !(await tabThere(env, browser, note.tab!))) await step(env, ctx, note.session, "closed");
  }
  for (const note of notes(env).filter((n) => kept.includes(n.profile))) {
    if (note.state === "saving" || note.until === null || note.until >= now) continue;
    if (["starting", "opening", "failed", "closed"].includes(note.state) || (note.state === "ready" && note.why === null) || note.at < lost) {
      await finish(env, ctx, note.profile, note.session, "expire");
      saved.push(note.session);
    }
  }
  // What's still open keeps its sign-ins as it goes, once per browser.
  if (new Date(now).getMinutes() % CHECKPOINT_MINUTES === 0) {
    const done = new Set<string>();
    for (const note of notes(env)) {
      const session = process(note);
      if (note.state !== "ready" || note.save !== 1 || done.has(session) || !reading.has(session)) continue;
      const browser = record(env, session);
      if (!browser) continue;
      await checkpoint(env, browser, note.profile);
      done.add(session);
    }
  }
  return { saved, stopped };
}

export const save_updates = mutation({
  taskSupport: "optional",
  description: `Save and close the updates past their ${UPDATE_MINUTES} minutes, mark closed the updates whose browser or tab is gone, and end as couldn't be saved, saying why, a save whose browser is gone or that hasn't moved in ${LOST_MINUTES} minutes, so its person can try again or discard it. It's run every minute.`,
  args: { type: "object" },
  returns: {
    type: "object",
    properties: {
      saved: { type: "array", items: { type: "string" }, description: "The browsers saved and closed" },
      stopped: { type: "array", items: { type: "string" }, description: "The browsers whose save was ended as couldn't be saved" },
    },
    required: ["saved", "stopped"],
  },
  handler: (_args, env: Dependencies, ctx) => saveUpdates(env, ctx),
});

export const every_minute = schedule({
  cron: "* * * * *",
  description: "Saves and closes the updates past their time, as `save_updates` does.",
  handler: async (env: Dependencies, ctx) => {
    await saveUpdates(env, ctx);
  },
});

// A profile is an item of the Vault's, in a section of its own, drawn by `client/routes/[profile]/index.tsx`.
export const types = onHook({
  hook: "vault.types",
  handler: () => [{ name: "Chrome profile", section: "Chrome Profiles", prefix: ITEM, tier: "cloud", component: "profile", create: { tool: "create_profile", name: true } }],
});
