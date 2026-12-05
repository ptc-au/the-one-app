// Chrome Profiles: browser profiles, like Personal and Work, that a Chrome browser starts from, signed in to what its
// person signed in to.
//
// A profile is an item in its person's own Vault, `Chrome profile: <name>`, which this app keeps. Its contents are
// Chrome's whole user data dir as Chrome hands it over, a gzipped tar without caches, which the Vault keeps as 1Password
// keeps a file (`contents_write`, `contents_keep`, `contents_read`): a blob in an artifact the Vault gives for that save.
// The tar goes from the browser's device into it by Chrome's `send`, and back to another by the `userData` that
// `chrome.starting` hands Chrome, a stream each way, so a profile of any size is saved and never passes through a tool's
// result. A browser starts from a profile's last save, and is saved by `save`, which quits the browser's Chrome (Chrome's
// `quit`), sends what it packed, then closes it, saying each step as it goes. The Vault says when it was kept, which is
// when it was last saved: nothing of what's in the profile is read out of it.
//
// Which browser is on which profile is a note in its person's database, `notes`, written as `open` or `update` opens it:
// Chrome hands a browser that's starting the note's profile, and refuses to close it (`chrome.closing`) until it's saved
// or discarded, unless the note says not to save it. An update's note says when it ends: `save_updates`, run every
// minute, saves and closes any past it, once.
//
// An update's note also holds its `state`, so every app and agent sees the same one. It changes only as `STEPS` says:
// `starting` (its browser started, which may mean fetching Chrome), `opening` (the profile going in), `ready`, then
// `saving` or `discarding`, and the note is gone once it's closed. `failed`, with `why`, is one that couldn't start. Each
// call is one step from the state it finds, so a step that isn't one (Save while it's starting, Update while it's
// saving) is refused. A save that fails leaves the browser as it was, with why, so nothing in it is lost, and it's saved
// once its person tries again. So does one `save_updates` finds with its browser gone, or that hasn't moved in
// LOST_MINUTES, as one is whose device stopped midway: it's ended as one that couldn't be saved, saying which, so its
// person can Try Again or Discard. A browser an agent `open`s is `ready` from the start and has no end.
import { defineApp, mutation, onHook, query, RefusedError, schedule, type CallContext, type Env, type JsonObject } from "one";

export const app = defineApp({
  name: "chrome-profiles",
  title: "Chrome Profiles",
  subtitle: "Websites, signed in as you",
  about: "Lets your AI use websites as you, in Chrome profiles of yours such as Personal and Work. Sign in once, and it stays signed in.",
  category: "Agent tools",
  icon: "client/icon.svg",
  migrations: [
    "CREATE TABLE notes (session TEXT PRIMARY KEY, profile TEXT NOT NULL, save INTEGER NOT NULL, until INTEGER, state TEXT NOT NULL, stage TEXT, why TEXT, window TEXT, at INTEGER NOT NULL)",
  ],
  requires: {
    vault: "to keep your profiles",
    chrome: "to open a browser with a profile",
  },
});

const ITEM = "Chrome profile: ";
const UPDATE_MINUTES = 15;
// A save or a close says each stage it reaches, and a profile of hundreds of MB saves in a minute or so, so one at a stage
// longer than this was lost with the device running it, which says nothing as it goes: `save_updates` ends a save like
// that as one that couldn't be, and tries again one that couldn't be saved.
const LOST_MINUTES = 10;

// An update's states, by the state it's in and what happens, as the header says. `update` is `update` on a browser that's
// ready, `start` on any other, and `expire` is `save_updates`.
const STEPS: Readonly<Record<string, string>> = {
  "-/start": "starting",
  "failed/start": "starting",
  "ready/start": "starting",
  "ready/update": "ready",
  "starting/opening": "opening",
  "starting/opened": "ready",
  "opening/opened": "ready",
  "ready/opened": "ready",
  "starting/fail": "failed",
  "opening/fail": "failed",
  "ready/save": "saving",
  "ready/discard": "discarding",
  "failed/discard": "discarding",
  "saving/fail": "ready",
  "discarding/fail": "ready",
  "ready/expire": "saving",
  "starting/expire": "discarding",
  "opening/expire": "discarding",
  "failed/expire": "discarding",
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

type Dependencies = Env<"DB" | "APPS">;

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
  if (!found) throw new RefusedError(`You have no profile called ${name}.\n\n\`list\` shows yours, and \`create\` makes one.`);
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
// start or couldn't save; ready with no update. Its person isn't notified: they're in the update, which shows what went wrong.
async function shown(env: Dependencies, note: Note) {
  if (note.until === null) return;
  const item = ITEM + note.profile;
  if (note.state === "failed") await vault(env, "state", { item, state: "needs_action", message: "Couldn't start its browser", action: { label: "Try Again", tool: "update", inputs: { profile: note.profile } } });
  else if (note.state === "ready" && note.why !== null) await vault(env, "state", { item, state: "needs_action", message: "Couldn't save", action: { label: "Try Again", tool: "save", inputs: { profile: note.profile } } });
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
  const { browsers } = await env.APPS.call<{ browsers: { session: string; state: string }[] }>("chrome", "list");
  const running = browsers.find((b) => b.session === session && b.state === "running");
  if (!running) return false;
  if (noteOf(env, session)?.profile === name) return true;
  throw new RefusedError(`${session} is open already, not on ${name}.\n\nChrome's \`close\` closes it, or open another session.`);
}

// Saves a profile from its browser, saying each stage as it goes: Chrome quit and the user data dir packed, then sent
// as its contents in the Vault, which keeps the last save until this one is whole.
async function saveProfile(env: Dependencies, ctx: CallContext, name: string, session: string) {
  ctx.progress("Quitting Chrome");
  const { size } = await env.APPS.call<{ size: number }>("chrome", "quit", { session });
  await stage(env, ctx, session, `Saving ${(size / 1_000_000).toFixed(1)} MB to your Vault`);
  const to = await vault<{ artifact: string; key: string }>(env, "contents_write", { item: ITEM + name, name: "profile", with: ["chrome"] });
  const sent = await env.APPS.call<{ size: number }>("chrome", "send", { session, artifact: to.artifact, key: to.key });
  await vault(env, "contents_keep", { item: ITEM + name, name: "profile", artifact: to.artifact, key: to.key, size: sent.size });
}

// Saves or discards a browser on a profile (`event`), as a step to `saving` or `discarding`, then closes it. One that
// couldn't be saved or closed is ready again, saying why, and kept as it is.
async function close(env: Dependencies, ctx: CallContext, name: string, session: string, event: string) {
  if (noteOf(env, session)?.profile !== name)
    throw new RefusedError(`${name} has no browser ${session === updateSession(name) ? "your person is updating it in" : `called ${session}`}`);
  // A save's first word to its note is its first stage.
  const { state } = await step(env, ctx, session, event, event === "save" ? { stage: "Quitting Chrome" } : {});
  try {
    if (state === "saving") await saveProfile(env, ctx, name, session);
    await stage(env, ctx, session, "Closing its browser", { save: 0 });
    await env.APPS.call("chrome", "close", { session });
  } catch (why) {
    if (noteOf(env, session)) await step(env, ctx, session, "fail", { why: why instanceof Error ? why.message : String(why) });
    throw why;
  }
  // A browser that was gone already closes without `chrome.closing`, so its note goes here.
  await forget(env, ctx, session);
}

export const list = query({
  description:
    "Your profiles: each one's name, when it was last saved (ms since 1970), and, while your person is updating it, its browser's session and when that ends. Never what's in it: not what's signed in, nor its history.",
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

export const create = mutation({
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

export const rename = mutation({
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

export const remove = mutation({
  description: "Delete a profile and everything signed in on it: it's in Recently Deleted for 30 days, where it can be restored, then gone.",
  args: { type: "object", required: ["profile"], properties: { profile: profileArg } },
  returns: profileOut,
  handler: async (args, env: Dependencies) => {
    const name = await profileOf(env, args.profile);
    await vault(env, "remove", { item: ITEM + name });
    return { profile: name };
  },
});

export const open = mutation({
  description:
    "Open a Chrome browser on a profile: it starts as the profile was last saved, signed in to what it is. Then use Chrome's tools with its session. `save` with its session saves it back to the profile and closes it, and `discard` closes it without saving; with `save` false, Chrome's `close` does too. Two browsers on one profile each start from its last save, and the last saved is what's kept.",
  args: {
    type: "object",
    required: ["profile", "session", "description"],
    properties: {
      profile: profileArg,
      session: { type: "string", pattern: "^[a-z0-9][a-z0-9_.-]*$", description: "the browser's name, which Chrome's tools take" },
      description: { type: "string", description: "what it's for, in a few words" },
      url: { type: "string", description: "the page to open" },
      machine: { type: "string", description: "the machine to run it on, by its name, as Chrome's `open` takes it; default this one, or the first that's on" },
      save: { type: "boolean", description: "whether it's saved back to the profile before it's closed; default true. false for a throwaway" },
    },
  },
  returns: {
    type: "object",
    properties: {
      profile: profileArg,
      session: { type: "string", description: "What Chrome's tools take" },
      text: { type: "string", description: "What navigating to url said, if it was given" },
    },
    required: ["profile", "session"],
  },
  handler: async (args, env: Dependencies) => {
    const name = await profileOf(env, args.profile);
    const running = await openAlready(env, args.session, name);
    write(env, args.session, { profile: name, save: args.save === false ? 0 : 1, until: null, state: "ready", stage: null, why: null, window: null });
    const { profile: _, save: __, ...inputs } = args;
    try {
      return { ...(await env.APPS.call<JsonObject>("chrome", "open", inputs)), profile: name };
    } catch (why) {
      if (!running) env.DB.sql.exec("DELETE FROM notes WHERE session = ?", args.session);
      throw why;
    }
  },
});

export const update = mutation({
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
    const until = Date.now() + UPDATE_MINUTES * 60_000;
    // Only a browser that's ready is carried on with as it is: any other (one a carry left half done) starts.
    const event = running && noteOf(env, session)?.state === "ready" ? "update" : "start";
    const { state } = await step(env, ctx, session, event, { profile: name, save: 1, until, why: null });
    try {
      // Chrome's own window, toolbar, tabs and extensions, which its person uses live, as they would their own Chrome.
      const opened = await env.APPS.call<{ window?: string }>("chrome", "open", { session, description: `Updating ${name}`, headed: true, ...(args.url === undefined ? {} : { url: args.url }) });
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

export const save = mutation({
  taskSupport: "optional",
  description:
    "Save a profile's browser back to it, and close the browser: the one your person is updating it in, or one you opened on it, by its session. A profile of hundreds of MB takes a minute or so. One that couldn't be saved stays open, with nothing lost, and saving it again tries again.",
  args: { type: "object", required: ["profile"], properties: { profile: profileArg, session: browserArg } },
  returns: profileOut,
  handler: async (args, env: Dependencies, ctx) => {
    const name = await profileOf(env, args.profile);
    await close(env, ctx, name, args.session ?? updateSession(name), "save");
    return { profile: name };
  },
});

export const discard = mutation({
  description:
    "Close a profile's browser without saving it: the one your person is updating it in, or one you opened on it, by its session. The profile stays as it was last saved.",
  args: { type: "object", required: ["profile"], properties: { profile: profileArg, session: browserArg } },
  returns: profileOut,
  handler: async (args, env: Dependencies, ctx) => {
    const name = await profileOf(env, args.profile);
    await close(env, ctx, name, args.session ?? updateSession(name), "discard");
    return { profile: name };
  },
});

// One past its end is saved, or closed if it never started. One that couldn't be saved waits for its person to try again,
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
  const open = saving.length === 0 ? [] : (await env.APPS.call<{ browsers: { session: string }[] }>("chrome", "list")).browsers.map((b) => b.session);
  const stopped: string[] = [];
  for (const note of saving) {
    if (note.at >= lost && open.includes(note.session)) continue;
    const why = open.includes(note.session)
      ? `Its save stopped at ${note.stage ?? "its start"} and said nothing for ${LOST_MINUTES} minutes, as one does when the device saving it stops.`
      : "Its browser closed before it was saved.";
    await step(env, ctx, note.session, "fail", { why });
    stopped.push(note.session);
  }
  const saved: string[] = [];
  for (const note of present) {
    if (note.state === "saving" || note.until === null || note.until >= now) continue;
    if (["starting", "opening", "failed"].includes(note.state) || (note.state === "ready" && note.why === null) || note.at < lost) {
      await close(env, ctx, note.profile, note.session, "expire");
      saved.push(note.session);
    }
  }
  return { saved, stopped };
}

export const save_updates = mutation({
  taskSupport: "optional",
  description: `Save and close the updates past their ${UPDATE_MINUTES} minutes, and end as couldn't be saved, saying why, a save whose browser is gone or that hasn't moved in ${LOST_MINUTES} minutes, so its person can try again or discard it. It's run every minute.`,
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
  handler: () => [{ name: "Chrome profile", section: "Chrome Profiles", prefix: ITEM, component: "profile", create: { tool: "create", name: true } }],
});

// A browser on a profile is starting: it starts from the profile's last save, if it has one, which Chrome fetches from
// the artifact and key handed it.
export const starting = onHook({
  hook: "chrome.starting",
  handler: async (about: JsonObject, env: Dependencies, ctx) => {
    const session = about.session as string;
    const note = noteOf(env, session);
    if (!note || !(await profileNames(env)).includes(note.profile)) return about;
    if (note.state === "starting") await step(env, ctx, session, "opening");
    const contents = await vault<{ artifact: string; key: string } | null>(env, "contents_read", { item: ITEM + note.profile, name: "profile", with: ["chrome"] });
    return contents ? { ...about, userData: { artifact: contents.artifact, key: contents.key } } : about;
  },
});

// A browser on a profile is closing: one whose note says it's saved closes only by `save` or `discard`, so what's in it
// isn't lost, and its note goes as it does.
export const closing = onHook({
  hook: "chrome.closing",
  handler: async (about: JsonObject, env: Dependencies, ctx) => {
    const session = about.session as string;
    const note = noteOf(env, session);
    if (note?.save === 1 && (await profileNames(env)).includes(note.profile))
      return {
        ok: false,
        reason:
          `${session} is on the profile ${note.profile}, which keeps what it closes with.\n\n` +
          `Chrome Profiles' \`save\` (profile ${note.profile}, session ${session}) saves it and closes it, and \`discard\` closes it without saving.`,
      };
    await forget(env, ctx, session);
    return { ok: true };
  },
});
