// Chrome: a Google Chrome of the person's own, on their computer where the One App is open, driven over the Chrome
// DevTools Protocol (`env.CHROME`, on the device: this app's functions that use a device's bindings run beside it, so each
// tool's many DevTools commands cost no round trip). It runs hidden, nothing drawn on anyone's screen, or with `headed`
// as Chrome's own window for a person who uses it live. Its tools are Playwright MCP's, named as it names them
// without `browser_`, and each takes the browser's `session`.
//
// A browser's record, in the app's database, says which device it's on. A browser is stopped with `close`, its folder
// with it, and left alone to stop by itself once it's gone unused (the device's Chrome does that, keeping its folder).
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
// opens it. `close` refuses to close a browser on a profile until it's saved or discarded, unless the note says not to
// save it. An update's note says when it ends: `save_updates`, run every minute, saves and closes any past it, once.
//
// An update's note also holds its `state`, so every app and agent sees the same one. It changes only as `STEPS` says:
// `starting` (its browser started, which may mean fetching Chrome), `opening` (the profile going in), `ready`, then
// `saving` or `discarding`, and the note is gone once it's closed. `failed`, with `why`, is one that couldn't start, and
// `closed` is one whose browser is gone or has no window left (its person closed it; a Mac's Chrome stays running with
// none), which `save_updates` finds, and its person can Open Again (`update_profile`) or Discard. Each
// call is one step from the state it finds, so a step that isn't one (Save while it's starting, Update while it's
// saving) is refused. A save that fails leaves the browser as it was, with why, so nothing in it is lost, and it's saved
// once its person tries again. So does one `save_updates` finds with its browser gone, or that hasn't moved in
// LOST_MINUTES, as one is whose device stopped midway: it's ended as one that couldn't be saved, saying which, so its
// person can Try Again or Discard. A browser an agent `open`s is `ready` from the start and has no end.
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

// Starts a browser here, from `userData`'s blob if it's new.
export const launch = fn({
  internal: true,
  placement: "device",
  args: {
    type: "object",
    required: ["session", "headed"],
    properties: {
      session: sessionArg,
      headed: { type: "boolean" },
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
    await env.CHROME.launch(args.session, { headed: args.headed, ...(userData ? { userData } : {}) });
    if (args.cookies) {
      const stored = await (await env.BLOBS.open(args.cookies.artifact, "viewer")).get(args.cookies.key);
      if (!stored) throw new RefusedError("The sign-ins to start from aren't where they were kept.");
      const cookies = (JSON.parse(await stored.text()) as JsonObject[]).map(cookieIn);
      await env.CHROME.send(args.session, "Storage.setCookies", { cookies }, { target: "browser" });
    }
    return {};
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

const cdpOf = (env: Env<"CHROME">, session: string): Cdp => (method, params) => env.CHROME.send(session, method, params);

/** One tool, `tool`, done to the page, as `page.ts` says. */
export const drive = mutation({
  internal: true,
  args: { type: "object", required: ["session", "tool"], properties: { session: sessionArg, tool: { type: "string" }, args: { type: "object" }, format: { type: "string" } } },
  handler: async (args, env: Env<"CHROME">) => {
    const raw = args as JsonObject;
    let toolArgs: JsonObject;
    if (raw.args !== undefined && typeof raw.args === "object" && raw.args !== null) {
      toolArgs = raw.args as JsonObject;
    } else {
      const { session: _s, tool: _t, format: _f, ...rest } = raw;
      toolArgs = rest;
    }
    const result = await act(cdpOf(env, args.session), args.tool, { ...toolArgs, session: args.session });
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
  args: { type: "object", required: ["session", "action", "inputs"], properties: { session: sessionArg, action: { type: "string" }, inputs: { type: "object" } } },
  handler: (args, env: Env<"CHROME">) => screenAction(cdpOf(env, args.session), args.action, args.inputs as JsonObject),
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
    const cdp = cdpOf(env, args.session);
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

const running = (env: Env<"DB">, name: string): Browser => {
  const found = record(env, name);
  if (!found) throw new RefusedError(`You have no browser called ${name}. \`open\` starts one.`);
  return found;
};

const ask = <T>(env: Env<"DEVICES">, browser: Pick<Browser, "device" | "machine">, tool: string, args: JsonObject = {}): Promise<T> =>
  askMachine<T>(env, { id: browser.device, name: browser.machine }, tool, args);

// Where a new browser starts: the computer named, else the one the caller is asking from where it has Chrome, else
// (unless it's headed, which opens only on the screen its person is looking at) the first of theirs that does.
async function place(env: Env<"DEVICES">, ctx: CallContext, name: string | undefined, headed: boolean) {
  const all = (await machines<About>(env, ["macos", "linux", "windows"])).ready;
  const asking = ctx.caller.kind === "person" ? ctx.caller.device : undefined;
  const found =
    name !== undefined
      ? all.find((d) => d.name.toLowerCase() === name.toLowerCase())
      : (all.find((d) => d.id === asking) ?? (headed ? undefined : all[0]));
  if (found) return found;
  throw new RefusedError(
    name !== undefined
      ? `None of your computers with the One App open and Google Chrome is called ${name}${all.length > 0 ? `: they're ${all.map((d) => d.name).join(", ")}` : ""}.`
      : headed
        ? "A window opens only on the screen its person is looking at: ask from the computer they're at, or name it as `machine`."
        : "None of your computers with the One App open has Google Chrome.",
  );
}

/** Calls a tool of Chrome's on the device the browser is on. */
async function drives<T = JsonObject>(env: Env<"DB" | "DEVICES">, name: string, tool: string, args: JsonObject): Promise<T> {
  const browser = running(env, name);
  const { session: _, ...rest } = args;
  return ask<T>(env, browser, "drive", { session: name, tool, args: rest });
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
const browserArg = { type: "string", description: "a browser you opened on it, by its session; default the one your person is updating it in" } as const;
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
  const next = { ...(was ?? { profile: "", save: 1, until: null, stage: null, why: null, window: null }), ...changes, session, at: Date.now() } as Note;
  env.DB.sql.exec(
    "INSERT OR REPLACE INTO notes (session, profile, save, until, state, stage, why, window, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    next.session, next.profile, next.save, next.until, next.state, next.stage, next.why, next.window, next.at,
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

// A browser's note goes as it closes, and its profile is ready again.
async function forget(env: Dependencies, ctx: CallContext, session: string) {
  const note = noteOf(env, session);
  if (!note) return;
  env.DB.sql.exec("DELETE FROM notes WHERE session = ?", session);
  if (note.until !== null && (await profileNames(env)).includes(note.profile)) await vault(env, "state", { item: ITEM + note.profile, state: "ready" });
  ctx.changed();
}

// A browser that's open already is only carried on with on the same profile: Chrome hands a browser a profile as it
// starts. Whether it's running.
async function openAlready(env: Dependencies, session: string, name: string): Promise<boolean> {
  const running = (await browsers(env)).find((b) => b.session === session && b.state === "running");
  if (!running) return false;
  if (noteOf(env, session)?.profile === name) return true;
  throw new RefusedError(`${session} is open already, not on ${name}.\n\nChrome's \`close\` closes it, or open another session.`);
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
async function checkpoint(env: Dependencies, note: Note) {
  const browser = running(env, note.session);
  const item = ITEM + note.profile;
  const to = await vault<{ artifact: string; key: string }>(env, "contents_write", { item, name: "cookies" });
  const sent = await ask<{ size: number }>(env, browser, "sendCookies", { session: note.session, artifact: to.artifact, key: to.key });
  await vault(env, "contents_keep", { item, name: "cookies", artifact: to.artifact, key: to.key, size: sent.size });
}

// A profile is in one browser at a time: with two, each one's renewed sign-ins would replace the other's. One whose
// browser is gone has said all it could (`checkpoint`), so it's let go; one that's running is for its person to save or discard.
async function release(env: Dependencies, ctx: CallContext, name: string, session: string) {
  const others = notes(env).filter((n) => n.profile === name && n.session !== session);
  if (others.length === 0) return;
  const live = await browsers(env);
  for (const other of others) {
    const holding = live.some((b) => b.session === other.session && b.state === "running");
    if (holding || !["ready", "closed", "failed"].includes(other.state))
      throw new RefusedError(
        `${name} is in the browser ${other.session} already (${other.state}), and a profile is in one browser at a time.\n\n` +
          `\`save_profile\` (profile ${name}, session ${other.session}) saves it and closes it, and \`discard_profile\` closes it without saving.`,
      );
    await forget(env, ctx, other.session);
  }
}

// Saves a profile from its browser, saying each stage as it goes: Chrome quit and the user data dir packed, then sent
// as its contents in the Vault, which keeps the last save until this one is whole.
async function saveProfile(env: Dependencies, ctx: CallContext, name: string, session: string) {
  ctx.progress("Quitting Chrome");
  const browser = running(env, session);
  const { size } = await ask<{ size: number }>(env, browser, "stop", { session, pack: true });
  await stage(env, ctx, session, `Saving ${(size / 1_000_000).toFixed(1)} MB to your Vault`);
  const to = await vault<{ artifact: string; key: string }>(env, "contents_write", { item: ITEM + name, name: "profile" });
  const sent = await ask<{ size: number }>(env, browser, "sendPacked", { session, artifact: to.artifact, key: to.key });
  await vault(env, "contents_keep", { item: ITEM + name, name: "profile", artifact: to.artifact, key: to.key, size: sent.size });
}

// Saves or discards a browser on a profile (`event`), as a step to `saving` or `discarding`, then closes it. One that
// couldn't be saved or closed is ready again, saying why, and kept as it is.
async function finish(env: Dependencies, ctx: CallContext, name: string, session: string, event: string) {
  if (noteOf(env, session)?.profile !== name)
    throw new RefusedError(`${name} has no browser ${session === updateSession(name) ? "your person is updating it in" : `called ${session}`}`);
  // A save's first word to its note is its first stage.
  const { state } = await step(env, ctx, session, event, event === "save" ? { stage: "Quitting Chrome" } : {});
  try {
    if (state === "saving") await saveProfile(env, ctx, name, session);
    await stage(env, ctx, session, "Closing its browser");
    await stopBrowser(env, session);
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
  const fresh = browser === undefined;
  const headed = browser?.headed === 1 || args.headed === true;
  if (!browser) {
    const where = await place(env, ctx, args.machine, headed);
    browser = { session: args.session, device: where.id, machine: where.name, description: args.description, headed: headed ? 1 : 0, created: Date.now() };
    env.DB.sql.exec("INSERT INTO browsers VALUES (?, ?, ?, ?, ?, ?)", browser.session, browser.device, browser.machine, browser.description, browser.headed, browser.created);
  }
  const there = browser;
  try {
    const known = (await ask<readonly { session: string; running: boolean }[]>(env, there, "folders")).find((f) => f.session === args.session);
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

export const open = mutation({
  taskSupport: "optional",
  description:
    "Open a browser: a Google Chrome of yours, hidden on your own computer where the One App is open there, signed in to nothing, or with a `profile`, as the profile was last saved, signed in to what it is. Opening one that's open already, or that was stopped after going unused, carries on with it. It takes a second or two. A browser on a profile is closed with `save_profile`, which saves it back to the profile, or `discard_profile`; with `save` false it's a throwaway, which `close` closes. A profile is in one browser at a time, and its sign-ins are kept as the browser goes (a site renews them as it's used), so the next browser on it starts from them even if this one is never saved.",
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
          "Chrome's own window, with its toolbar, tabs and extensions, for a person who uses it live: a window on their own computer's screen. Default false: hidden, for agents",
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
    },
    required: ["session"],
  },
  handler: async (args, env: Env<"DB" | "DEVICES" | "APPS">, ctx) => {
    const { profile, save: keep, ...browser } = args;
    if (profile === undefined) return openBrowser(env, ctx, browser);
    const name = await profileOf(env, profile);
    const running = await openAlready(env, args.session, name);
    await release(env, ctx, name, args.session);
    write(env, args.session, { profile: name, save: keep === false ? 0 : 1, until: null, state: "ready", stage: null, why: null, window: null });
    try {
      return { ...(await openBrowser(env, ctx, browser)), profile: name };
    } catch (why) {
      if (!running) env.DB.sql.exec("DELETE FROM notes WHERE session = ?", args.session);
      throw why;
    }
  },
});

/** The browsers, each in its state on the device it's on. */
async function browsers(env: Env<"DB" | "DEVICES">) {
  const records = env.DB.sql.exec("SELECT * FROM browsers ORDER BY created").toArray() as unknown as Browser[];
  // A computer that's off has no browsers running, so its browsers are exited.
  const online = new Set((await env.DEVICES.list()).filter((d) => d.online).map((d) => d.id));
  const asked = new Map<string, Promise<readonly { session: string; running: boolean; created: number; lastUsed: number }[] | undefined>>();
  for (const r of records) {
    if (online.has(r.device) && !asked.has(r.device)) asked.set(r.device, ask<never>(env, r, "folders").catch(() => undefined));
  }
  const answers = new Map(await Promise.all([...asked].map(async ([id, p]) => [id, await p] as const)));
  return records.map((r) => {
    const state = answers.get(r.device)?.find((f) => f.session === r.session);
    return {
      session: r.session,
      description: r.description,
      state: state?.running ? "running" : "exited",
      // Whether its device answered, which a computer that's off or asleep doesn't, so a browser of its is only exited.
      reached: answers.get(r.device) !== undefined,
      machine: r.machine,
      created: state?.created ?? r.created,
      last_used: state?.lastUsed ?? r.created,
    };
  });
}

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
  handler: async (_args, env: Env<"DB" | "DEVICES">) => ({ browsers: (await browsers(env)).map(({ reached: _, ...browser }) => browser) }),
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
    const browser = running(env, args.session);
    const sent = await ask<{ size: number }>(env, browser, "gather", {
      session: args.session,
      artifact: args.artifact,
      key: args.key,
      ...(args.download === undefined ? {} : { download: args.download }),
      fields: args.fields,
    });
    return { session: args.session, size: sent.size, device: browser.device };
  },
});

/** Stops a browser and removes its folder and its record. */
async function stopBrowser(env: Env<"DB" | "DEVICES">, name: string) {
  const browser = record(env, name);
  if (!browser) return;
  await ask(env, browser, "stop", { session: name, pack: false });
  env.DB.sql.exec("DELETE FROM browsers WHERE session = ?", name);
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
      await stopBrowser(env, args.session);
      await forget(env, ctx, args.session);
    }
    return { session: args.session };
  },
});

const directDrive = (tool: string, extra: Record<string, string> = {}) => ({
  arg: "session",
  from: "chrome_open",
  key: "session",
  deviceField: "device",
  required: true,
  export: "drive",
  with: { tool, ...extra },
}) as const;

export const navigate = mutation({
  description: "Navigate to a URL.",
  direct: directDrive("navigate"),
  args: { type: "object", required: ["session", "url"], properties: { session, url: { type: "string" } } },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "navigate", args),
});

export const navigate_back = mutation({
  description: "Go back to the previous page in the history.",
  direct: directDrive("navigate_back"),
  args: { type: "object", required: ["session"], properties: { session } },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "navigate_back", args),
});

export const snapshot = query({
  description:
    "The page as its accessibility tree, in YAML, each element with a ref (like e12) that the other tools take as its `target`. Far cheaper than a screenshot, and what to act from.",
  direct: directDrive("snapshot"),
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
  direct: directDrive("click"),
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
  direct: directDrive("hover"),
  args: { type: "object", required: ["session", "target"], properties: { session, target, element } },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "hover", args),
});

export const type = mutation({
  description: "Type text into an editable element, replacing what's there.",
  direct: directDrive("type"),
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
  direct: directDrive("fill_form"),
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
  direct: directDrive("select_option"),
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
  direct: directDrive("press_key"),
  args: { type: "object", required: ["session", "key"], properties: { session, key: { type: "string" } } },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "press_key", args),
});

export const wait_for = mutation({
  description: "Wait for text to appear or to go, or for some seconds to pass (at most 30), whichever is given.",
  direct: directDrive("wait_for"),
  args: { type: "object", required: ["session"], properties: { session, text: { type: "string" }, textGone: { type: "string" }, time: { type: "number" } } },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "wait_for", args),
});

export const evaluate = mutation({
  description: "Run JavaScript in the page, and give what it returns.",
  direct: directDrive("evaluate"),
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
  direct: directDrive("take_screenshot", { format: "screenshot" }),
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
  description: "List, open (new), close or select a tab. close and select take its index; new takes a url.",
  direct: directDrive("tabs"),
  args: {
    type: "object",
    required: ["session", "action"],
    properties: { session, action: { type: "string", enum: ["list", "new", "close", "select"] }, index: { type: "number" }, url: { type: "string" } },
  },
  returns: said,
  handler: (args, env: Env<"DB" | "DEVICES">) => drives(env, args.session, "tabs", args),
});

export const handle_dialog = mutation({
  description: "Accept or dismiss the alert, confirm or prompt the page opened.",
  direct: directDrive("handle_dialog"),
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
    const browser = running(env, args.session);
    const { session: _, action, offer: __, ...inputs } = args;
    if (action === "stream") throw new RefusedError("A browser on your own computer is a window there to use, not a stream: open it with `headed`");
    if (action === "resize" && browser.headed === 1) throw new RefusedError("A headed browser's screen keeps its size");
    if (action === "screenshot") return picture(env, browser, args.session);
    // What it did is said before it's done, so an action that doesn't say enough is refused first.
    const done = action === "resize" ? `Resized to ${args.width}×${args.height}` : did(action, inputs);
    await ask(env, browser, "pixels", { session: args.session, action, inputs: inputs as JsonObject });
    return { done };
  },
});

async function picture(env: Env<"DEVICES">, browser: Browser, session: string) {
  const { png } = await ask<{ png: string }>(env, browser, "pixels", { session, action: "screenshot", inputs: {} });
  return new ToolResult({ mimeType: "image/png", size: Math.floor((png.length * 3) / 4) }, [{ data: png, mimeType: "image/png" }]);
}

/** A screenshot of the browser's screen, as `screen` takes one, for Computer Use's looks, which only read. */
export const look = query({
  internal: true,
  args: { type: "object", required: ["session"], properties: { session } },
  handler: (args, env: Env<"DB" | "DEVICES">) => picture(env, running(env, args.session), args.session),
});

// Computer Use asks for the caller's screens: each browser of theirs that's running is one, called `chrome-<session>`,
// and acted on with `screen`.
export const screens = onHook({
  hook: "computer-use.screens",
  handler: async (_about: JsonObject, env: Env<"DB" | "DEVICES">) => {
    const records = env.DB.sql.exec("SELECT * FROM browsers ORDER BY created").toArray() as unknown as Browser[];
    const online = new Set((await env.DEVICES.list()).filter((d) => d.online).map((d) => d.id));
    const failed: Record<string, string> = {};
    const out = await Promise.all(
      records
        .filter((r) => online.has(r.device))
        .map(async (r) => {
          try {
            const folder = (await ask<readonly { session: string; running: boolean; lastUsed: number }[]>(env, r, "folders")).find((f) => f.session === r.session);
            if (!folder?.running) return null;
            const size = await ask<{ width: number; height: number }>(env, r, "pixels", { session: r.session, action: "size", inputs: {} }).catch(() => ({ width: 1280, height: 800 }));
            return {
              name: `chrome-${r.session}`,
              description: `${r.description}, a Chrome on ${r.machine}`,
              width: size.width,
              height: size.height,
              used: { at: folder.lastUsed },
              tool: "screen",
              look: "look",
              inputs: { session: r.session },
            };
          } catch (why) {
            failed[r.machine] = why instanceof Error ? why.message : String(why);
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
  description: `Open a profile's browser for your person, under this call and in Vault on any device of theirs, to sign in to sites themselves, or anything else they'd do in their browser. Never sign in for them. It's saved when they tap Save there, or after ${UPDATE_MINUTES} minutes.`,
  args: { type: "object", required: ["profile"], properties: { profile: profileArg, url: { type: "string", description: "a page to open it at, like a site's sign-in page; default a new tab" } } },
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
    const session = updateSession(name);
    const running = await openAlready(env, session, name);
    await release(env, ctx, name, session);
    const until = Date.now() + UPDATE_MINUTES * 60_000;
    // Only a browser that's ready is carried on with as it is: any other (one a carry left half done) starts.
    const event = running && noteOf(env, session)?.state === "ready" ? "update" : "start";
    const { state } = await step(env, ctx, session, event, { profile: name, save: 1, until, why: null });
    try {
      // Chrome's own window, toolbar, tabs and extensions, which its person uses live, as they would their own Chrome.
      const opened = await openBrowser(env, ctx, { session, description: `Updating ${name}`, headed: true, ...(args.url === undefined ? {} : { url: args.url }) });
      await step(env, ctx, session, "opened", { window: opened.window ?? null });
    } catch (why) {
      // One that was running already is as it was: the caller hears why.
      if (state !== "ready") await step(env, ctx, session, "fail", { why: why instanceof Error ? why.message : String(why) });
      throw why;
    }
    return {
      profile: name,
      session,
      until,
      then:
        "It's open for your person under this call, where your chat shows apps' pages, and in Vault on any device of theirs, where the profile says Updating under Chrome Profiles. " +
        "Ask them to use it (notifications_send reaches their devices, if they aren't in this chat) and sign in to what they want, in its own address bar and tabs. " +
        `It's saved when they tap Save, or in ${UPDATE_MINUTES} minutes. Don't sign in for them, and don't use its browser while they do.`,
    };
  },
});

export const save_profile = mutation({
  taskSupport: "optional",
  description:
    "Save a profile's browser back to it, and close the browser: the one your person is updating it in, or one you opened on it, by its session. A profile of hundreds of MB takes a minute or so. One that couldn't be saved stays open, with nothing lost, and saving it again tries again.",
  args: { type: "object", required: ["profile"], properties: { profile: profileArg, session: browserArg } },
  returns: profileOut,
  handler: async (args, env: Dependencies, ctx) => {
    const name = await profileOf(env, args.profile);
    await finish(env, ctx, name, args.session ?? updateSession(name), "save");
    return { profile: name };
  },
});

export const discard_profile = mutation({
  description:
    "Close a profile's browser without saving it: the one your person is updating it in, or one you opened on it, by its session. The profile stays as it was last saved, apart from the sign-ins kept as the browser went.",
  args: { type: "object", required: ["profile"], properties: { profile: profileArg, session: browserArg } },
  returns: profileOut,
  handler: async (args, env: Dependencies, ctx) => {
    const name = await profileOf(env, args.profile);
    await finish(env, ctx, name, args.session ?? updateSession(name), "discard");
    return { profile: name };
  },
});

// One past its end is saved, or closed if it never started or its browser was closed. One that couldn't be saved waits for its person to try again,
// and is tried again only once it hasn't moved in LOST_MINUTES, as a close a device lost midway is. A save whose browser is
// gone, or that hasn't moved in LOST_MINUTES, is ended as one that couldn't be, saying why.
async function saveUpdates(env: Dependencies, ctx: CallContext) {
  const now = Date.now();
  const lost = now - LOST_MINUTES * 60_000;
  // A profile deleted while its browser was open has nothing to save it to: its browser waits as it is.
  const all = notes(env);
  const kept = all.length === 0 ? [] : await profileNames(env);
  const present = all.filter((n) => kept.includes(n.profile));
  const saving = present.filter((n) => n.state === "saving");
  const alive = saving.length === 0 ? [] : (await browsers(env)).map((b) => b.session);
  const stopped: string[] = [];
  for (const note of saving) {
    if (note.at >= lost && alive.includes(note.session)) continue;
    const why = alive.includes(note.session)
      ? `Its save stopped at ${note.stage ?? "its start"} and said nothing for ${LOST_MINUTES} minutes, as one does when the device saving it stops.`
      : "Its browser closed before it was saved.";
    await step(env, ctx, note.session, "fail", { why });
    stopped.push(note.session);
  }
  // An update whose browser its device says is gone, or has no window left, is closed: its person can open it again.
  const ready = present.filter((n) => n.state === "ready");
  const found = ready.length === 0 ? [] : await browsers(env);
  for (const note of ready.filter((n) => n.until !== null)) {
    const browser = found.find((b) => b.session === note.session);
    if (browser?.reached && browser.state !== "running") await step(env, ctx, note.session, "closed");
  }
  const saved: string[] = [];
  for (const note of notes(env).filter((n) => kept.includes(n.profile))) {
    if (note.state === "saving" || note.until === null || note.until >= now) continue;
    if (["starting", "opening", "failed", "closed"].includes(note.state) || (note.state === "ready" && note.why === null) || note.at < lost) {
      await finish(env, ctx, note.profile, note.session, "expire");
      saved.push(note.session);
    }
  }
  // What's still open keeps its sign-ins as it goes.
  if (new Date(now).getMinutes() % CHECKPOINT_MINUTES === 0) {
    for (const note of notes(env)) {
      if (note.state === "ready" && note.save === 1 && found.some((b) => b.session === note.session && b.state === "running")) await checkpoint(env, note);
    }
  }
  return { saved, stopped };
}

export const save_updates = mutation({
  taskSupport: "optional",
  description: `Save and close the updates past their ${UPDATE_MINUTES} minutes, mark closed the updates whose browser is gone or has no window left, and end as couldn't be saved, saying why, a save whose browser is gone or that hasn't moved in ${LOST_MINUTES} minutes, so its person can try again or discard it. It's run every minute.`,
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
