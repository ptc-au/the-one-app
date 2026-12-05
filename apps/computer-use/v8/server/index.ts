// Computer Use: an agent looks at a screen and acts on it, and its person watches.
//
// Its own screens are computers' own (a Mac, Linux or Windows desktop where the One App is open: Cua Driver on the
// device, `env.DESKTOP`, in `desktop.ts`) and Android phones' own (the app's accessibility service,
// `env.ACCESSIBILITY`). Other apps bring theirs: it offers the hook `computer-use.screens`, which an app with screens
// answers: the screens the caller may use, and why each of its machines that couldn't list its own couldn't, so lists from
// many apps sit side by side, and one app, or one of an app's machines, that can't answer takes away only its own. Each
// screen there says which of that app's tools acts on it and with what inputs; acting is a call of that tool, as the same
// caller, with the action's inputs added. So who may use a screen is the app's to decide, and nothing here checks it again.
//
// Each device is its person's: only they use it. What each person's screens were last used for, by whom, is kept in this
// app's database, and the phones that answered once, so one that sleeps is still listed.
import { defineApp, mutation, query, RefusedError, ToolResult, type CallContext, type Env, type JsonObject, type JsonSchema } from "one";
import * as Desktop from "./desktop.ts";

export const app = defineApp({
  name: "computer-use",
  title: "Computer Use",
  subtitle: "Your AI uses a screen",
  about: "Lets your AI see a screen and use it with clicks, typing and keys, for any app, not only web pages. You can watch what it does.",
  category: "Agent tools",
  icon: "icon.svg",
  migrations: [
    "CREATE TABLE used (screen TEXT PRIMARY KEY, by TEXT, doing TEXT, at INTEGER NOT NULL)",
    "CREATE TABLE phones (device TEXT PRIMARY KEY, name TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, on_ INTEGER NOT NULL, tv INTEGER NOT NULL)",
  ],
  requires: { webrtc: "to show a computer's screen live" },
  hooks: [
    {
      name: "screens",
      kind: "collect",
      description:
        "The screens the caller may use. It's about nothing. An app with screens answers `{ screens, failed }`: its list of them, and why each of its machines that couldn't list its own couldn't, by the machine's name (`failed` is `{}` where none). Each screen is an object of its `name`, what it is (`description`, a few words), its `width` and `height` in pixels, `used` if the app itself knows when it was used (an object of `at`, in ms since 1970, which counts where the app's own tools used it), and how it's acted on: the app's `tool` and the `inputs` that name the screen to it. That tool is then called as the caller, with those inputs and an `action`: `screenshot` (answered with a PNG as a picture), `click` (x, y, button: left, right or middle), `double_click` (x, y), `move` (x, y), `drag` (path: a list of {x, y}), `scroll` (x, y, direction: up, down, left or right, amount: steps), `type` (text) or `key` (keys, as xdotool names them: ctrl+l, Return; space between presses one after another). It answers anything but a screenshot as `{ done }`, what it did in a few words. A screen that a person's app can show as live video over WebRTC takes `stream` too: with no `offer`, it answers the ICE servers to connect with (WebRTC's `ice_servers`); with the app's whole SDP `offer`, `{ answer }`.",
    },
  ],
});

// How long, in milliseconds, listing the screens waits for all of them: a second past what each device has.
const LISTING_MS = 12_000;
// How often what a screen was last used for is written again while it's the same: the app says "2 min ago".
const WRITTEN_EVERY_MS = 60_000;
const LOOKS = ["screenshot", "windows", "elements"];

// ---- On the device ----

/** The screen of this computer: its picture's size, and what macOS doesn't allow it yet. */
export const desktopStatus = query({
  internal: true,
  args: { type: "object" },
  placement: "device",
  handler: (_args, env: Env<"DESKTOP" | "DEVICE">) => Desktop.status(env),
});

/** One of Computer Use's actions on this computer's screen. */
export const desktopAct = mutation({
  internal: true,
  placement: "device",
  args: { type: "object", required: ["action", "inputs"], properties: { action: { type: "string" }, inputs: { type: "object" } } },
  handler: (args, env: Env<"DESKTOP" | "DEVICE">) => Desktop.act(env, args.action, args.inputs as JsonObject),
});

/** This computer's screen as live video, for the viewer whose offer is in `request`. */
export const desktopStream = mutation({
  internal: true,
  placement: "device",
  args: { type: "object", required: ["request"], properties: { request: { type: "object" } } },
  handler: (args, env: Env<"DESKTOP">) => env.DESKTOP.stream(args.request as JsonObject),
});

/** This phone's screen, as its accessibility service sees it. */
export const phoneStatus = query({
  internal: true,
  args: { type: "object" },
  placement: "device",
  handler: (_args, env: Env<"ACCESSIBILITY">) => env.ACCESSIBILITY.screen(),
});

/** One of Computer Use's actions on this phone's screen. */
export const phoneAct = mutation({
  internal: true,
  placement: "device",
  args: { type: "object", required: ["action", "inputs"], properties: { action: { type: "string" }, inputs: { type: "object" } } },
  handler: (args, env: Env<"ACCESSIBILITY">) => env.ACCESSIBILITY.perform(args.action, args.inputs as JsonObject),
});

// ---- On the server ----

interface Screen {
  readonly name: string;
  readonly app: string;
  readonly description: string;
  readonly width: number;
  readonly height: number;
  readonly used?: { readonly at: number; readonly by?: string | null; readonly doing?: string | null } | null;
  // How it's acted on: a computer's own or a phone's by its device, another app's by its tool and inputs.
  readonly device?: string;
  readonly kind?: "desktop" | "phone";
  readonly os?: string;
  readonly tool?: string;
  readonly inputs?: JsonObject;
}

type Dependencies = Env<"DB" | "DEVICES" | "HOOKS" | "APPS">;

const within = <T>(ms: number, why: string, promise: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(why)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

const message = (why: unknown) => (why instanceof Error ? why.message : String(why));

// A computer's own screen, with its size and what macOS doesn't allow yet.
async function desktops(env: Env<"DEVICES">, status: boolean) {
  const found = (await env.DEVICES.list()).filter((d) => d.online && ["macos", "linux", "windows"].includes(d.os));
  const failed: Record<string, string> = {};
  const screens = await Promise.all(
    found.map(async (d): Promise<Screen | null> => {
      if (!status) return { name: d.name, app: "computer-use", description: "", width: 0, height: 0, device: d.id, kind: "desktop", os: d.os };
      try {
        const s = await env.DEVICES.call<{ width: number; height: number; missing: string[] }>(d.id, "desktopStatus");
        return {
          name: d.name,
          app: "computer-use",
          description: `${d.name}'s own screen, as its person sees it${s.missing.length === 0 ? "" : `; macOS doesn't allow ${s.missing.join(" or ")} for Computer Use for the One App yet`}`,
          width: s.width,
          height: s.height,
          device: d.id,
          kind: "desktop",
          os: d.os,
        };
      } catch (why) {
        failed[d.name] = message(why);
        return null;
      }
    }),
  );
  return { screens: screens.filter((s): s is Screen => s !== null), failed };
}

interface Phone {
  readonly device: string;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly on_: number;
  readonly tv: number;
}

// Each phone that's the caller's: one that answers is kept as it said, so one that sleeps or is off is still listed, saying so.
async function phones(env: Env<"DB" | "DEVICES">, status: boolean) {
  const found = (await env.DEVICES.list()).filter((d) => d.os === "android");
  const kept = new Map((env.DB.sql.exec("SELECT * FROM phones").toArray() as unknown as Phone[]).map((p) => [p.device, p]));
  const failed: Record<string, string> = {};
  const screens: Screen[] = [];
  await Promise.all(
    found.map(async (d) => {
      let phone = kept.get(d.id);
      let awake = false;
      if (d.online && status) {
        try {
          const s = await env.DEVICES.call<{ width: number; height: number; on: boolean; tv: boolean }>(d.id, "phoneStatus");
          phone = { device: d.id, name: d.name, width: s.width, height: s.height, on_: s.on ? 1 : 0, tv: s.tv ? 1 : 0 };
          env.DB.sql.exec("INSERT OR REPLACE INTO phones VALUES (?, ?, ?, ?, ?, ?)", d.id, d.name, phone.width, phone.height, phone.on_, phone.tv);
          awake = true;
        } catch (why) {
          failed[d.name] = message(why);
        }
      }
      if (!status && !phone) phone = { device: d.id, name: d.name, width: 0, height: 0, on_: 1, tv: 0 };
      if (!phone) return;
      screens.push({
        name: d.name,
        app: "computer-use",
        description:
          `${d.name}'s own screen, ` +
          (phone.tv === 1 ? "an Android TV, which its remote's D-pad drives: `key` Up, Down, Left and Right move the focus, and Return presses what has it" : "an Android phone") +
          ", as its person sees it" +
          (!status || awake ? (phone.on_ === 0 ? "; its person hasn't turned on the One App in Settings → Accessibility yet" : "") : "; its app isn't running, and it's woken as it's used"),
        width: phone.width,
        height: phone.height,
        device: d.id,
        kind: "phone",
      });
    }),
  );
  return { screens, failed };
}

// Every screen the caller may use, each with the app it's from, its own computers' and phones' first, and why each app, or
// each of its own computers or another app's machines (`<app>/<name>`), that couldn't say its own couldn't. The apps, the
// computers and the phones are asked at once, and all of them under LISTING_MS, so none waits for another's slowest.
// For an action, which needs only their names, the computers and phones aren't asked for their sizes.
async function everyScreen(env: Dependencies, status: boolean) {
  const stages: Record<string, () => Promise<unknown>> = {
    apps: () => env.HOOKS.collect("computer-use.screens", {}),
    computers: () => desktops(env, status),
    phones: () => phones(env, status),
  };
  const answers = await Promise.all(
    Object.entries(stages).map(async ([stage, ask]) => {
      try {
        return [stage, await within(LISTING_MS, "didn't answer in time", ask())] as const;
      } catch (why) {
        return [stage, why instanceof Error ? why : new Error(String(why))] as const;
      }
    }),
  );
  const answered = Object.fromEntries(answers) as Record<string, unknown>;
  const failed: Record<string, string> = {};
  const theirs: Screen[] = [];
  const apps = answered.apps;
  if (apps instanceof Error) failed["computer-use/apps"] = apps.message;
  else
    for (const [name, part] of Object.entries((apps ?? {}) as Record<string, { screens?: Screen[]; failed?: Record<string, string> }>)) {
      // An app's part is `{ screens, failed }`, and one in any other shape is that app failing, not every app's list.
      if (Array.isArray(part?.screens) && typeof part.failed === "object" && part.failed !== null) {
        for (const s of part.screens) theirs.push({ ...s, app: name });
        for (const [machine, why] of Object.entries(part.failed)) failed[`${name}/${machine}`] = why;
      } else failed[name] = "its answer isn't `screens` and `failed`, as `computer-use.screens` is answered";
    }
  const own: Screen[] = [];
  for (const stage of ["computers", "phones"] as const) {
    const part = answered[stage];
    if (part instanceof Error) failed[`computer-use/${stage}`] = part.message;
    else {
      const listed = part as { screens: Screen[]; failed: Record<string, string> };
      own.push(...listed.screens);
      for (const [name, why] of Object.entries(listed.failed)) failed[`computer-use/${name}`] = why;
    }
  }
  return { screens: [...own, ...theirs], failed };
}

// A screen by its name, or by its app's name and its own (`containers/proof`) where two are called the same.
async function find(env: Dependencies, name: string): Promise<Screen> {
  const { screens, failed } = await everyScreen(env, false);
  const found = screens.filter((s) => s.name === name || `${s.app}/${s.name}` === name);
  if (found.length === 1) return found[0]!;
  if (found.length > 1) throw new RefusedError(`${found.map((s) => `${s.app}/${name}`).join(" and ")} are both called ${name}: name one so`);
  const why = Object.entries(failed).map(([app, because]) => `${app} couldn't list its screens: ${because}`).join(", ");
  throw new RefusedError(`You have no screen called ${name}${why ? `, and ${why}` : ".\n\n`screens` lists yours."}`);
}

const keyOf = (s: Pick<Screen, "app" | "name">) => `${s.app}/${s.name}`;

// The later of a screen's use noted here and the use its app says (a browser is used by its own tools too).
const latest = (noted: Screen["used"], said: Screen["used"]) => (!noted ? (said ?? null) : !said ? noted : noted.at >= said.at ? noted : said);

// Writes who uses a screen and for what, when that changed or was last written a while ago.
function note(env: Env<"DB">, ctx: CallContext, s: Screen, doing: string | undefined) {
  const by = ctx.caller.kind === "person" ? ctx.caller.user : null;
  const now = Date.now();
  const was = env.DB.sql.exec<{ by: string | null; doing: string | null; at: number }>("SELECT by, doing, at FROM used WHERE screen = ?", keyOf(s)).toArray()[0];
  const next = { by, doing: doing ?? (was?.by === by ? was.doing : null), at: now };
  if (!was || was.by !== next.by || was.doing !== next.doing || now - was.at > WRITTEN_EVERY_MS)
    env.DB.sql.exec("INSERT OR REPLACE INTO used VALUES (?, ?, ?, ?)", keyOf(s), next.by, next.doing, next.at);
}

const picture = (png: string) => new ToolResult({ mimeType: "image/png", size: Math.floor((png.length * 3) / 4) }, [{ data: png, mimeType: "image/png" }]);

function did(action: string, inputs: { x?: number; y?: number; button?: string; path?: readonly unknown[]; direction?: string; amount?: number; text?: string; keys?: string; element_token?: string; window_id?: number; pid?: number; value?: string }): string {
  const where = inputs.element_token ? ` into ${inputs.element_token}` : inputs.window_id !== undefined ? ` in window ${inputs.window_id}` : inputs.pid !== undefined ? ` in ${inputs.pid}'s window` : "";
  const on = inputs.element_token ? ` on ${inputs.element_token}` : ` at ${inputs.x}, ${inputs.y}${where}`;
  switch (action) {
    case "click":
      return `Clicked ${inputs.button ?? "left"}${on}`;
    case "double_click":
      return `Double-clicked${on}`;
    case "move":
      return `Moved to ${inputs.x}, ${inputs.y}`;
    case "drag":
      return `Dragged through ${inputs.path?.length} points${where}`;
    case "scroll":
      return `Scrolled ${inputs.direction} ${inputs.amount ?? 5}${where}`;
    case "type":
      return `Typed ${[...(inputs.text ?? "")].length} characters${where}`;
    case "key":
      return `Pressed ${inputs.keys}${where}`;
    case "set_value":
      return `Set the value of ${inputs.element_token}`;
    default:
      throw new RefusedError(`${action} needs more: Computer Use's tools say what each action takes`);
  }
}

// Does an action on a screen, as the screen's own kind does it.
async function use(env: Dependencies, ctx: CallContext, screenName: string, action: string, inputs: JsonObject, doing: string | undefined) {
  const s = await find(env, screenName);
  if (!LOOKS.includes(action) || doing) note(env, ctx, s, doing);
  const aimed = ["pid", "window_id", "element_token"].some((name) => inputs[name] !== undefined);
  if (s.kind === "desktop") {
    const done = await env.DEVICES.call<JsonObject & { png?: string }>(s.device!, "desktopAct", { action, inputs });
    if (action === "screenshot") return picture(done.png!);
    if (action === "windows" || action === "elements") return done;
    return { ...done, done: did(action, inputs) };
  }
  if (["windows", "elements", "set_value"].includes(action) || aimed) throw new RefusedError(`Only a computer's own screen has windows and elements to aim at: ${s.name} is used whole`);
  if (["click", "double_click", "scroll"].includes(action) && (inputs.x === undefined || inputs.y === undefined)) throw new RefusedError(`Give x and y: on ${s.name} it's at a point`);
  if (s.kind === "phone") {
    const done = await env.DEVICES.call<{ png?: string; done?: string }>(s.device!, "phoneAct", { action, inputs });
    return action === "screenshot" ? picture(done.png!) : { done: done.done ?? did(action, inputs) };
  }
  // Another app's screen, acted on by its own tool, as the same caller.
  const answer = await env.APPS.call<JsonObject & { structuredContent?: JsonObject; images?: { data: string }[] }>(s.app, s.tool!, { ...inputs, ...s.inputs, action });
  if (action === "screenshot") {
    const png = answer.images?.[0]?.data;
    if (!png) throw new Error(`${s.app} gave no picture for ${s.name}`);
    return picture(png);
  }
  return answer.structuredContent ?? answer;
}

const screenArg = { type: "string", description: "the screen, as `screens` names it" } as const;
const doingArg = { type: "string", description: "what you're doing on it, in a few words, for whoever watches" } as const;
const common = { screen: screenArg, doing: doingArg } as const;

// What a screen's tool takes: its own inputs, with `screen` and `doing`.
function act<const P extends { readonly [key: string]: JsonSchema }, const R extends readonly string[] = []>(properties: P, required?: R) {
  return {
    type: "object",
    required: ["screen", ...(required ?? [])] as unknown as readonly ["screen", ...R],
    properties: { ...properties, ...common },
  } as const;
}

const screenshotOut = {
  type: "object",
  description: "The screenshot, a PNG: an agent sees it",
  properties: { mimeType: { type: "string" }, size: { type: "integer" } },
  required: ["mimeType"],
} as const;
const doneOut = {
  type: "object",
  properties: {
    done: { type: "string", description: "What it did, in a few words" },
    effect: { type: "string", description: "On a computer's own screen, what Cua Driver saw of it: confirmed, unverifiable or suspected_noop" },
    escalation: { type: "object", description: "On a computer's own screen, what Cua Driver recommends when it didn't land" },
  },
  required: ["done"],
} as const;
const at = {
  x: { type: "integer", minimum: 0, description: "pixels from the left of the screenshot" },
  y: { type: "integer", minimum: 0, description: "pixels from the top of the screenshot" },
} as const;
// A window of a computer's own screen, from `windows`, or an element of one, from `elements`, which an action aimed at it
// reaches in the background; x and y are then pixels of that window's own screenshot.
const window = {
  pid: { type: "integer", description: "a computer's own screen: the process whose window it is, from `windows`" },
  window_id: { type: "integer", description: "a computer's own screen: the window, from `windows`, acted on in the background" },
} as const;
const element = {
  element_token: { type: "string", description: "a computer's own screen: an element of a window, `<snapshot_id>:N` from `elements`, acted on in the background" },
} as const;

const listed = {
  type: "object",
  properties: {
    name: { type: "string" },
    description: { type: "string", description: "What it is, in a few words" },
    width: { type: "integer" },
    height: { type: "integer" },
    app: { type: "string", description: "The app it's from" },
    used: {
      description: "What it was last used for",
      anyOf: [
        { type: "null" },
        {
          type: "object",
          properties: {
            by: { type: ["string", "null"] },
            doing: { type: ["string", "null"] },
            at: { type: "integer", description: "When, in milliseconds since 1970" },
          },
        },
      ],
    },
  },
  required: ["name", "description", "width", "height", "app", "used"],
} as const;

async function listScreens(env: Dependencies) {
  const { screens, failed } = await everyScreen(env, true);
  const noted = new Map(
    (env.DB.sql.exec<{ screen: string; by: string | null; doing: string | null; at: number }>("SELECT * FROM used").toArray()).map((u) => [u.screen, { by: u.by, doing: u.doing, at: u.at }]),
  );
  return {
    screens: screens.map((s) => ({ name: s.name, description: s.description, width: s.width, height: s.height, app: s.app, used: latest(noted.get(keyOf(s)), s.used) })),
    failed,
  };
}

export const screens = query({
  description:
    "The screens you can use, as `screens`: each one's name, what it is, its width and height in pixels, the app it's from, and what it was last used for, by whom, when (ms since 1970). An app that couldn't list its screens is in `failed`, with why, as is a computer whose own screen didn't answer.",
  args: { type: "object" },
  returns: {
    type: "object",
    properties: {
      screens: { type: "array", items: listed },
      failed: {
        type: "object",
        additionalProperties: { type: "string" },
        description: "Why each app that couldn't list its screens couldn't, by its name, and each computer or machine whose own screens couldn't be listed, as `<app>/<its name>`",
      },
    },
    required: ["screens", "failed"],
  },
  handler: (_args, env: Dependencies) => listScreens(env),
});

export const screen = query({
  description:
    "One screen you can use, as `screens` lists it, by the app it's from and its name: what it is, its size and its last use. It's Computer Use's screen of it, live, at /computer-use/containers/desktop.",
  args: {
    type: "object",
    required: ["app", "name"],
    properties: { app: { type: "string", description: "The app it's from, as `screens` says it" }, name: { type: "string", description: "Its name" } },
  },
  returns: { type: "object", properties: { screen: { ...listed, description: "As `screens` lists it" } }, required: ["screen"] },
  handler: async (args, env: Dependencies) => {
    const found = (await listScreens(env)).screens.find((s) => s.app === args.app && s.name === args.name);
    if (!found) throw new RefusedError(`There's no screen ${args.name} of ${args.app} you can use.`);
    return { screen: found };
  },
});

const drive = (action: string) => (args: { screen: string; doing?: string } & JsonObject, env: Dependencies, ctx: CallContext) => {
  const { screen: name, doing, ...inputs } = args;
  return use(env, ctx, name, action, inputs, doing);
};

export const screenshot = query({
  description:
    "A picture of the screen as it is now, or with `pid` and `window_id` of one window of a computer's own screen, taken in the background as it is behind whatever is in front. Its pixels are what the other tools' x and y count.",
  args: act(window),
  returns: screenshotOut,
  handler: drive("screenshot"),
});

export const windows = query({
  description:
    "A computer's own screen's windows, as Cua Driver's `list_windows` gives them: each one's `window_id`, `pid`, `app_name`, `title`, `bounds` and `z_index` (the highest is in front). Give `app` or `pid`: without either it lists every window on the computer.",
  args: act({
    app: { type: "string", description: "only the windows of apps whose name has this in it" },
    pid: { type: "integer", description: "only this process's windows" },
    on_screen_only: { type: "boolean", description: "only windows on the screen now" },
  }),
  returns: { type: "object", properties: { windows: { type: "array", items: { type: "object" } } }, required: ["windows"] },
  handler: drive("windows"),
});

export const elements = query({
  description:
    "One window's elements, read through accessibility in the background, as Cua Driver's `get_window_state` gives them: `tree_markdown`, a row `[N]` for each element you can act on, whose `element_token` is `<snapshot_id>:N`. A new read of the window replaces the last, and its tokens. Narrow a large window with `query`.",
  args: act(
    {
      ...window,
      query: { type: "string", description: "only rows with this in them, and what they're in; `a|b` for either" },
      max_elements: { type: "integer", minimum: 1, description: "how many elements to read at most; default 250" },
    },
    ["pid", "window_id"],
  ),
  returns: {
    type: "object",
    properties: { snapshot_id: { type: "string" }, tree_markdown: { type: "string" }, truncated: { type: "boolean" } },
    required: ["snapshot_id"],
  },
  handler: drive("elements"),
});

export const click = mutation({
  description: "Click at a point, or on an element of a window (`element_token`) in the background.",
  args: act({ ...at, ...window, ...element, button: { type: "string", enum: ["left", "right", "middle"], description: "default left" } }),
  returns: doneOut,
  handler: drive("click"),
});

export const double_click = mutation({
  description: "Double-click at a point, or on an element of a window (`element_token`) in the background.",
  args: act({ ...at, ...window, ...element }),
  returns: doneOut,
  handler: drive("double_click"),
});

export const move = mutation({
  description: "Move the pointer to a point, as hovering does.",
  args: act(at, ["x", "y"]),
  returns: doneOut,
  handler: drive("move"),
});

export const drag = mutation({
  description: "Press at the first point, move through the rest and let go at the last.",
  args: act(
    {
      path: { type: "array", minItems: 2, items: { type: "object", required: ["x", "y"], properties: at }, description: "the points, at least two" },
      ...window,
    },
    ["path"],
  ),
  returns: doneOut,
  handler: drive("drag"),
});

export const scroll = mutation({
  description: "Scroll at a point.",
  args: act(
    {
      ...at,
      ...window,
      ...element,
      direction: { type: "string", enum: ["up", "down", "left", "right"] },
      amount: { type: "integer", minimum: 1, maximum: 50, description: "steps of the wheel; default 5" },
    },
    ["direction"],
  ),
  returns: doneOut,
  handler: drive("scroll"),
});

export const type = mutation({
  description: "Type text where the focus is, or into a window or an element of it (`element_token`) in the background.",
  args: act({ text: { type: "string" }, ...window, ...element }, ["text"]),
  returns: doneOut,
  handler: drive("type"),
});

export const key = mutation({
  description:
    "Press keys: ctrl+l, Return, ctrl+shift+t, BackSpace; several, space between, one after another. Where the focus is, or to a window or an element of it (`element_token`) in the background.",
  args: act({ keys: { type: "string", description: "the keys, as xdotool names them" }, ...window, ...element }, ["keys"]),
  returns: doneOut,
  handler: drive("key"),
});

export const set_value = mutation({
  description:
    "Set an element's value in the background, as Cua Driver's `set_value` does: a text field's text, a slider's or a date's value, or the option of a pop-up menu whose title is `value`.",
  args: act({ ...element, value: { type: "string" } }, ["element_token", "value"]),
  returns: doneOut,
  handler: drive("set_value"),
});

// Watching a screen is no use of it, so it isn't noted.
export const stream = mutation({
  description:
    "For a person's app that shows a screen as live video over WebRTC, not for agents: with no offer, the ICE servers to connect with; with the app's whole SDP offer, the screen's answer.",
  args: {
    type: "object",
    required: ["screen"],
    properties: { screen: screenArg, offer: { type: "string", description: "the app's SDP offer, with its candidates" } },
  },
  returns: {
    type: "object",
    properties: {
      iceServers: { type: "array", items: { type: "object" }, description: "With no offer: as RTCPeerConnection takes them" },
      answer: { type: "string", description: "With an offer: the screen's SDP answer" },
    },
  },
  handler: async (args, env: Dependencies) => {
    const s = await find(env, args.screen);
    if (s.kind === "phone") throw new RefusedError("A phone's screen has no live video yet.");
    if (s.kind !== "desktop") return env.APPS.call<JsonObject>(s.app, s.tool!, { ...s.inputs, action: "stream", ...(args.offer === undefined ? {} : { offer: args.offer }) });
    const ice = await env.APPS.call<JsonObject>("webrtc", "ice_servers");
    if (args.offer === undefined) return ice;
    const sender = await env.APPS.call<JsonObject>("webrtc", "sender");
    return env.DEVICES.call<JsonObject>(s.device!, "desktopStream", { request: { ...ice, offer: args.offer, sender } });
  },
});

export const wait = query({
  description: "Wait for the screen to settle, then give a screenshot.",
  args: act({ seconds: { type: "number", minimum: 0.1, maximum: 10, description: "default 1" } }),
  returns: screenshotOut,
  handler: async (args, env: Dependencies, ctx) => {
    await new Promise((resolve) => setTimeout(resolve, Math.round(((args.seconds as number | undefined) ?? 1) * 1000)));
    const { screen: name, doing, seconds: _, ...inputs } = args as { screen: string; doing?: string; seconds?: number } & JsonObject;
    return use(env, ctx, name, "screenshot", inputs, doing);
  },
});
