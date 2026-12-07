// Chrome: a Google Chrome of the person's own, on their computer where the One App is open, driven over the Chrome
// DevTools Protocol (`env.CHROME`, on the device: this app's functions that use a device's bindings run beside it, so each
// tool's many DevTools commands cost no round trip). It runs hidden, nothing drawn on anyone's screen, or with `headed`
// as Chrome's own window for an app whose person uses it live. Its tools are Playwright MCP's, named as it names them
// without `browser_`, and each takes the browser's `session`.
//
// A browser's record, in the app's database, says which device it's on. A browser is stopped with `close`, its folder
// with it, and left alone to stop by itself once it's gone unused (the device's Chrome does that, keeping its folder).
//
// As a browser is created it offers `chrome.starting`, for an app to hand it a user data dir to start from (an artifact
// and the blob's key); an app that keeps one takes it with `quit`, which leaves a gzipped tar of it on the browser's
// device, and `send`, which puts it in an artifact. As a browser closes it offers `chrome.closing`, for that app to
// refuse while it hasn't. What goes into an artifact from the device that runs `send` or `upload`, and what `launch` is handed,
// is encrypted or opened on that device (`env.BLOBS` there), with the key its person's devices hold: no server has it. A secret on a page, or in a file the browser downloaded, goes to whoever keeps it by `upload`:
// only the gathered file leaves the device, into an artifact, never in a tool's result. `snapshot` blots out what password
// fields and the elements taken hold, and every tool that answers with the page's text what's shaped like a secret
// (`secrets.ts`).
import {
  defineApp,
  fn,
  mutation,
  onHook,
  query,
  RefusedError,
  ToolResult,
  type CallContext,
  type Env,
  type JsonObject,
} from "one";
import { act, host, screen as screenAction, taken, type Cdp } from "./page.ts";

export const app = defineApp({
  name: "chrome",
  title: "Chrome",
  subtitle: "A browser for your AI",
  about: "Gives your AI a Chrome of its own on your machine, signed in to nothing, to open pages, click and fill in forms. You can watch it as it goes.",
  category: "Agent tools",
  icon: "icon.png",
  migrations: [
    "CREATE TABLE browsers (session TEXT PRIMARY KEY, device TEXT NOT NULL, machine TEXT NOT NULL, description TEXT, headed INTEGER NOT NULL, created INTEGER NOT NULL)",
  ],
  hooks: [
    {
      name: "starting",
      kind: "mutate",
      description:
        "A browser is about to start for the first time, for whoever the call is for: its `session`, `description`, the `url` it opens and `userData`, null. An app that has a user data dir for it answers with `userData` set to `{ artifact, key }`: the artifact, and the key of a blob in it that is a gzipped tar of the folder's contents, as `send` sent it. Chrome fetches it and the browser starts from it.",
    },
    {
      name: "closing",
      kind: "validate",
      description:
        "A browser is about to be closed with `close`, its folder removed with its user data dir: its `session` and `description`. An app that keeps the user data dir and hasn't yet (`quit`, then `send`) refuses, saying how it's kept: the browser then stays as it was, and `close` says why.",
    },
  ],
});

// ---- On the device ----

/** What a device is, which the server picks it by: its name, its system, and whether it has Google Chrome. */
export const about = query({
  internal: true,
  args: { type: "object" },
  handler: async (_args, env: Env<"DEVICE" | "CHROME">) => ({ name: env.DEVICE.name, os: env.DEVICE.os, chrome: (await env.CHROME.version()) !== null }),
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
    return {};
  },
});

const cdpOf = (env: Env<"CHROME">, session: string): Cdp => (method, params) => env.CHROME.send(session, method, params);

/** One tool, `tool`, done to the page, as `page.ts` says. */
export const drive = mutation({
  internal: true,
  args: { type: "object", required: ["session", "tool", "args"], properties: { session: sessionArg, tool: { type: "string" }, args: { type: "object" } } },
  handler: (args, env: Env<"CHROME">) => act(cdpOf(env, args.session), args.tool, { ...(args.args as JsonObject), session: args.session }),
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

async function ask<T>(
  env: Env<"DEVICES">,
  browser: Pick<Browser, "device" | "machine">,
  tool: string,
  args: JsonObject = {},
  options?: { readonly direct?: boolean },
): Promise<T> {
  try {
    return await env.DEVICES.call<T>(browser.device, tool, args, options);
  } catch (why) {
    if (why instanceof RefusedError) throw why;
    throw new RefusedError(`${browser.machine}: ${why instanceof Error ? why.message : String(why)}`);
  }
}

// Which of the caller's computers have Chrome and answer, each asked together: one that doesn't answer in time has none.
async function computers(env: Env<"DEVICES">) {
  const asked = (await env.DEVICES.list()).filter((d) => d.online && (d.os === "macos" || d.os === "linux" || d.os === "windows"));
  const answers = await Promise.all(
    asked.map(async (d) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const answer = await Promise.race([
          env.DEVICES.call<{ name: string; chrome: boolean }>(d.id, "about"),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("its app didn't answer")), 5000);
          }),
        ]);
        return answer.chrome ? { id: d.id, name: answer.name } : null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return answers.filter((d): d is { id: string; name: string } => d !== null);
}

// Where a new browser starts: the computer named, else the one the caller is asking from where it has Chrome, else
// (unless it's headed, which opens only on the screen its person is looking at) the first of theirs that does.
async function place(env: Env<"DEVICES">, ctx: CallContext, name: string | undefined, headed: boolean) {
  const all = await computers(env);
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
  return ask<T>(env, browser, "drive", { session: name, tool, args: rest }, { direct: true });
}

export const open = mutation({
  taskSupport: "optional",
  description:
    "Open a browser: a Google Chrome of yours, signed in to nothing, hidden on your own computer where the One App is open there. Opening one that's open already, or that was stopped after going unused, carries on with it. It takes a second or two.",
  args: {
    type: "object",
    required: ["session", "description"],
    properties: {
      session,
      description: { type: "string", description: "what it's for, in a few words" },
      url: { type: "string", description: "the page to open" },
      machine: {
        type: "string",
        description:
          "the computer to run it on, by its name; default the computer you're asking from, else the first of yours with the One App open. A browser stays on the machine it was started on",
      },
      headed: {
        type: "boolean",
        description:
          "Chrome's own window, with its toolbar, tabs and extensions, for an app whose person uses it live: a window on their own computer's screen. Default false: hidden, for agents",
      },
    },
  },
  returns: {
    type: "object",
    properties: {
      session,
      text: { type: "string", description: "What navigating to url said, if it was given" },
      window: { type: "string", description: "A headed browser on its person's own computer: the computer, by its name, where Chrome's window is" },
    },
    required: ["session"],
  },
  handler: async (args, env: Env<"DB" | "DEVICES" | "HOOKS">, ctx) => {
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
        let userData: JsonObject | undefined;
        if (!known) {
          const hooked = await env.HOOKS.mutate("starting", { session: args.session, description: args.description, url: args.url ?? null, userData: null });
          userData = (hooked.userData as JsonObject | null) ?? undefined;
        }
        ctx.progress(`Starting Chrome on ${there.machine}`);
        await ask(env, there, "launch", { session: args.session, headed, ...(userData ? { userData } : {}) });
      }
      const opened = args.url === undefined ? {} : await drives<{ text: string }>(env, args.session, "navigate", { url: args.url });
      return { session: args.session, ...opened, ...(headed ? { window: there.machine } : {}) };
    } catch (why) {
      // A browser that couldn't start has nothing in it to carry on, so none is left, and `open` with the same session starts again.
      if (fresh) {
        await ask(env, there, "stop", { session: args.session, pack: false }).catch(() => undefined);
        env.DB.sql.exec("DELETE FROM browsers WHERE session = ?", args.session);
      }
      throw why;
    }
  },
});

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
  handler: async (_args, env: Env<"DB" | "DEVICES">) => {
    const records = env.DB.sql.exec("SELECT * FROM browsers ORDER BY created").toArray() as unknown as Browser[];
    // A computer that's off has no browsers running, so its browsers are exited.
    const online = new Set((await env.DEVICES.list()).filter((d) => d.online).map((d) => d.id));
    const asked = new Map<string, Promise<readonly { session: string; running: boolean; created: number; lastUsed: number }[]>>();
    for (const r of records) {
      if (online.has(r.device) && !asked.has(r.device)) asked.set(r.device, ask<never>(env, r, "folders").catch(() => []));
    }
    const answers = new Map(await Promise.all([...asked].map(async ([id, p]) => [id, await p] as const)));
    return {
      browsers: records.map((r) => {
        const state = answers.get(r.device)?.find((f) => f.session === r.session);
        return {
          session: r.session,
          description: r.description,
          state: state?.running ? "running" : "exited",
          machine: r.machine,
          created: state?.created ?? r.created,
          last_used: state?.lastUsed ?? r.created,
        };
      }),
    };
  },
});

export const quit = mutation({
  internal: true,
  description:
    "For an app that keeps a browser's user data dir: quit its Chrome as a person would, so it writes everything down, and pack its user data dir without caches, its cookies as DevTools gives them (session cookies too), which open on any OS, into a gzipped tarball on its machine, for `send`. Its folder stays, with Chrome stopped, until `close`.",
  args: { type: "object", required: ["session"], properties: { session } },
  returns: {
    type: "object",
    properties: { session, size: { type: "integer", description: "The tarball's size in bytes" } },
    required: ["session", "size"],
  },
  handler: async (args, env: Env<"DB" | "DEVICES">) => {
    const packed = await ask<{ size: number }>(env, running(env, args.session), "stop", { session: args.session, pack: true });
    return { session: args.session, size: packed.size };
  },
});

export const send = mutation({
  internal: true,
  description: "For an app that keeps a browser's user data dir: send the tarball `quit` packed to the artifact, as the blob `key`.",
  args: {
    type: "object",
    required: ["session", "artifact", "key"],
    properties: {
      session,
      artifact: { type: "string", description: "Where it goes: the artifact, by its name, which the caller and this app may write" },
      key: { type: "string", description: "The blob's key in it" },
    },
  },
  returns: { type: "object", properties: { session, size: { type: "integer", description: "What was sent, in bytes" } }, required: ["session", "size"] },
  handler: async (args, env: Env<"DB" | "DEVICES">) => {
    const sent = await ask<{ size: number }>(env, running(env, args.session), "sendPacked", { session: args.session, artifact: args.artifact, key: args.key });
    return { session: args.session, size: sent.size };
  },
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

export const close = mutation({
  description: "Close a browser and remove its folder and profile, for good. One that's gone already is closed.",
  args: { type: "object", required: ["session"], properties: { session } },
  returns: { type: "object", properties: { session }, required: ["session"] },
  handler: async (args, env: Env<"DB" | "DEVICES" | "HOOKS">) => {
    const browser = record(env, args.session);
    if (browser) {
      const allowed = await env.HOOKS.validate("closing", { session: args.session, description: browser.description });
      if (!allowed.ok) throw new RefusedError(allowed.reason);
      await ask(env, browser, "stop", { session: args.session, pack: false });
      env.DB.sql.exec("DELETE FROM browsers WHERE session = ?", args.session);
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
  description: "List, open (new), close or select a tab. close and select take its index; new takes a url.",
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
