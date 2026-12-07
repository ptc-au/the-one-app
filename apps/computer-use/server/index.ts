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
// The devices are those `env.DEVICES.list()` gives: the caller's own, and for a network's owner, every one. What a
// computer's or a phone's screen was last used for, by whom, is kept on that device, written by the action that used it;
// another app's, in this app's database, written by an action (a mutation), so a query only reads.
import { defineApp, mutation, query, RefusedError, ToolResult, type CallContext, type Env, type JsonObject, type JsonSchema } from "one";
import * as Desktop from "./desktop.ts";

export const app = defineApp({
  name: "computer-use",
  title: "Computer Use",
  subtitle: "Your AI uses a screen",
  about: "Lets your AI see a screen and use it with clicks, typing and keys, for any app, not only web pages. You can watch what it does.",
  category: "Agent tools",
  icon: "client/icon.svg",
  requires: { webrtc: "to show a computer's screen live" },
  // What another app's screen was last used for here, by whom, as its actions note it.
  migrations: ["create table used (app text not null, name text not null, by text, doing text, at integer not null, primary key (app, name))"],
  hooks: [
    {
      name: "screens",
      kind: "collect",
      description:
        "The screens the caller may use. It's about nothing. An app with screens answers `{ screens, failed }`: its list of them, and why each of its machines that couldn't list its own couldn't, by the machine's name (`failed` is `{}` where none). Each screen is an object of its `name`, what it is (`description`, a few words), its `width` and `height` in pixels, `used` if the app itself knows when it was used (an object of `at`, in ms since 1970, which counts where the app's own tools used it), and how it's acted on: the app's `tool` and the `inputs` that name the screen to it. That tool is then called as the caller, with those inputs and an `action`: `screenshot` (answered with a PNG as a picture), `click` (x, y, button: left, right or middle), `double_click` (x, y), `move` (x, y), `drag` (path: a list of {x, y}), `scroll` (x, y, direction: up, down, left or right, amount: steps), `type` (text) or `key` (keys, as xdotool names them: ctrl+l, Return; space between presses one after another). It answers anything but a screenshot as `{ done }`, what it did in a few words. A screen that a person's app can show as live video over WebRTC takes `stream` too: with no `offer`, it answers the ICE servers to connect with (WebRTC's `ice_servers`); with the app's whole SDP `offer`, `{ answer }`. A screen may say `look` too: a query of the app's that takes the same `inputs` and answers a screenshot, which Computer Use's looks, which only read, call instead.",
    },
  ],
});

// How long, in milliseconds, listing the screens waits for all of them: a second past what each device has.
const LISTING_MS = 12_000;
// How often what a screen was last used for is written again while it's the same: the app says "2 min ago".
const WRITTEN_EVERY_MS = 60_000;
const LOOKS = ["screenshot", "windows", "elements"];

// ---- On the device ----

interface Use {
  readonly by: string | null;
  readonly doing: string | null;
}

const usedAt = (env: Env<"FILES">) => `${env.FILES.folder}/used.json`;

// What this device's screen was last used for, by whom, and when, or null where it never was.
async function lastUse(env: Env<"FILES">): Promise<(Use & { readonly at: number }) | null> {
  try {
    return JSON.parse(await new Response((await env.FILES.read(usedAt(env))).body).text());
  } catch {
    return null;
  }
}

// Writes who uses this device's screen and for what, when that changed or was last written a while ago.
async function noteUse(env: Env<"FILES">, use: Use | undefined) {
  if (!use) return;
  const was = await lastUse(env);
  const now = Date.now();
  const next = { by: use.by, doing: use.doing ?? (was?.by === use.by ? was.doing : null), at: now };
  if (!was || was.by !== next.by || was.doing !== next.doing || now - was.at > WRITTEN_EVERY_MS)
    await env.FILES.write(usedAt(env), new Blob([JSON.stringify(next)]).stream(), { kind: "file", name: "used.json" });
}

const used = { type: "object", properties: { by: { type: ["string", "null"] }, doing: { type: ["string", "null"] } } } as const;

/** The screen of this computer: its picture's size, what macOS doesn't allow it yet, and its last use. */
export const desktopStatus = query({
  internal: true,
  args: { type: "object" },
  handler: async (_args, env: Env<"DESKTOP" | "DEVICE" | "FILES">) => ({ ...(await Desktop.status(env)), used: await lastUse(env) }),
});

function directAction(raw: JsonObject, ctx: CallContext): { action: string; inputs: JsonObject; used?: Use; waitSeconds?: number } {
  if (raw.inputs !== undefined && typeof raw.inputs === "object" && raw.inputs !== null) {
    return { action: String(raw.action), inputs: raw.inputs as JsonObject, used: raw.used as Use | undefined };
  }
  const { action, screen: _s, doing, seconds, ...rest } = raw as { action: string; screen?: string; doing?: string; seconds?: number } & JsonObject;
  const realAction = action === "wait" ? "screenshot" : action;
  const useInfo = !LOOKS.includes(realAction) || doing ? { by: ctx.caller.kind === "person" ? ctx.caller.user : null, doing: doing ?? null } : undefined;
  return { action: realAction, inputs: rest, used: useInfo, waitSeconds: action === "wait" ? (seconds ?? 1) : undefined };
}

/** One of Computer Use's actions on this computer's screen, noting its use and formatting its result directly on the device. */
export const desktopAct = mutation({
  internal: true,
  args: { type: "object", required: ["action"], properties: { action: { type: "string" }, inputs: { type: "object" }, used } },
  handler: async (args, env: Env<"DESKTOP" | "DEVICE" | "FILES">, ctx) => {
    const { action, inputs, used: useInfo, waitSeconds } = directAction(args as JsonObject, ctx);
    if (waitSeconds !== undefined) await new Promise((resolve) => setTimeout(resolve, Math.round(waitSeconds * 1000)));
    await noteUse(env, useInfo);
    const done = (await Desktop.act(env, action, inputs)) as JsonObject & { png?: string };
    if (action === "screenshot") return picture(done.png!);
    if (action === "windows" || action === "elements") return done;
    return { ...done, done: did(action, inputs as Parameters<typeof did>[1]) };
  },
});

/** This computer's screen as live video, for the viewer whose offer is in `request`. */
export const desktopStream = mutation({
  internal: true,
  args: { type: "object", required: ["request"], properties: { request: { type: "object" } } },
  handler: (args, env: Env<"DESKTOP">) => env.DESKTOP.stream(args.request as JsonObject),
});

/** This phone's screen, as its accessibility service sees it, and its last use. */
export const phoneStatus = query({
  internal: true,
  args: { type: "object" },
  handler: async (_args, env: Env<"ACCESSIBILITY" | "FILES">) => ({ ...(await env.ACCESSIBILITY.screen()), used: await lastUse(env) }),
});

/** One of Computer Use's actions on this phone's screen, noting its use and formatting its result directly on the device. */
export const phoneAct = mutation({
  internal: true,
  args: { type: "object", required: ["action"], properties: { action: { type: "string" }, inputs: { type: "object" }, used } },
  handler: async (args, env: Env<"ACCESSIBILITY" | "FILES">, ctx) => {
    const { action, inputs, used: useInfo, waitSeconds } = directAction(args as JsonObject, ctx);
    const aimed = ["pid", "window_id", "element_token"].some((name) => inputs[name] !== undefined);
    if (["windows", "elements", "set_value"].includes(action) || aimed) throw new RefusedError("Only a computer's own screen has windows and elements to aim at.");
    if (["click", "double_click", "scroll"].includes(action) && (inputs.x === undefined || inputs.y === undefined)) throw new RefusedError("Give x and y: on a phone it's at a point.");
    if (waitSeconds !== undefined) await new Promise((resolve) => setTimeout(resolve, Math.round(waitSeconds * 1000)));
    await noteUse(env, useInfo);
    const done = (await env.ACCESSIBILITY.perform(action, inputs)) as { png?: string; done?: string };
    return action === "screenshot" ? picture(done.png!) : { done: done.done ?? did(action, inputs as Parameters<typeof did>[1]) };
  },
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
  readonly look?: string;
  readonly inputs?: JsonObject;
}

type Dependencies = Env<"DEVICES" | "HOOKS" | "APPS" | "DB">;

type Used = NonNullable<Screen["used"]>;

// The later of a screen's use noted here and the use its app says (a browser is used by its own tools too).
const latest = (noted: Used | undefined, said: Screen["used"]): Screen["used"] => (!noted ? said : !said || noted.at >= said.at ? noted : said);

function notedUses(env: Dependencies): Map<string, Used> {
  const rows = env.DB.sql.exec<{ app: string; name: string; by: string | null; doing: string | null; at: number }>("select app, name, by, doing, at from used").toArray();
  return new Map(rows.map((r) => [`${r.app}/${r.name}`, { by: r.by, doing: r.doing, at: r.at }]));
}

// Writes who uses another app's screen and for what, when that changed or was last written a while ago.
function note(env: Dependencies, s: Screen, use: Use) {
  const was = notedUses(env).get(`${s.app}/${s.name}`);
  const now = Date.now();
  const doing = use.doing ?? (was?.by === use.by ? (was?.doing ?? null) : null);
  if (!was || was.by !== use.by || was.doing !== doing || now - was.at > WRITTEN_EVERY_MS)
    env.DB.sql.exec("insert or replace into used (app, name, by, doing, at) values (?, ?, ?, ?, ?)", s.app, s.name, use.by, doing, now);
}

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
        const s = await env.DEVICES.call<{ width: number; height: number; missing: string[]; used: Screen["used"] }>(d.id, "desktopStatus");
        return {
          name: d.name,
          app: "computer-use",
          description: `${d.name}'s own screen, as its person sees it${s.missing.length === 0 ? "" : `; macOS doesn't allow ${s.missing.join(" or ")} for Computer Use for the One App yet`}`,
          width: s.width,
          height: s.height,
          device: d.id,
          kind: "desktop",
          os: d.os,
          used: s.used,
        };
      } catch (why) {
        failed[d.name] = message(why);
        return null;
      }
    }),
  );
  return { screens: screens.filter((s): s is Screen => s !== null), failed };
}

// Each Android device listed: one that answers as it says, and one that sleeps or is off still listed, saying so.
async function phones(env: Env<"DEVICES">, status: boolean) {
  const found = (await env.DEVICES.list()).filter((d) => d.os === "android");
  const failed: Record<string, string> = {};
  const screens: Screen[] = [];
  await Promise.all(
    found.map(async (d) => {
      let phone: { width: number; height: number; on: boolean; tv: boolean; used: Screen["used"] } | null = null;
      if (d.online && status) {
        try {
          phone = await env.DEVICES.call(d.id, "phoneStatus");
        } catch (why) {
          failed[d.name] = message(why);
        }
      }
      screens.push({
        name: d.name,
        app: "computer-use",
        description:
          `${d.name}'s own screen, ` +
          (phone?.tv ? "an Android TV, which its remote's D-pad drives: `key` Up, Down, Left and Right move the focus, and Return presses what has it" : "an Android phone") +
          ", as its person sees it" +
          (!status || phone ? (phone?.on === false ? "; its person hasn't turned on the One App in Settings → Accessibility yet" : "") : "; its app isn't running, and it's woken as it's used"),
        width: phone?.width ?? 0,
        height: phone?.height ?? 0,
        device: d.id,
        kind: "phone",
        used: phone?.used ?? null,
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
  const used = !LOOKS.includes(action) || doing ? { by: ctx.caller.kind === "person" ? ctx.caller.user : null, doing: doing ?? null } : undefined;
  const aimed = ["pid", "window_id", "element_token"].some((name) => inputs[name] !== undefined);
  if (s.kind === "desktop") {
    return env.DEVICES.call(s.device!, "desktopAct", { action, inputs, ...(used && { used }) }, { direct: true });
  }
  if (["windows", "elements", "set_value"].includes(action) || aimed) throw new RefusedError(`Only a computer's own screen has windows and elements to aim at: ${s.name} is used whole`);
  if (["click", "double_click", "scroll"].includes(action) && (inputs.x === undefined || inputs.y === undefined)) throw new RefusedError(`Give x and y: on ${s.name} it's at a point`);
  if (s.kind === "phone") {
    return env.DEVICES.call(s.device!, "phoneAct", { action, inputs, ...(used && { used }) }, { direct: true });
  }
  // Another app's screen, acted on by its own tool, as the same caller. Its use is noted by an action, which is a
  // mutation; a look (a query) only reads.
  if (used && !LOOKS.includes(action)) note(env, s, used);
  if (action === "screenshot") {
    const answer = await env.APPS.call<unknown>(s.app, s.look ?? s.tool!, s.look ? { ...s.inputs } : { ...inputs, ...s.inputs, action });
    if (answer instanceof ToolResult && answer.images[0]) return picture(answer.images[0].data);
    if (answer instanceof Response) return picture(base64(new Uint8Array(await answer.arrayBuffer())));
    throw new Error(`${s.app} gave no picture for ${s.name}`);
  }
  const answer = await env.APPS.call<JsonObject>(s.app, s.tool!, { ...inputs, ...s.inputs, action });
  return answer instanceof ToolResult ? answer.structuredContent : answer;
}

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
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
  const noted = notedUses(env);
  return {
    screens: screens.map((s) => ({
      name: s.name,
      description: s.description,
      width: s.width,
      height: s.height,
      app: s.app,
      used: (s.kind ? s.used : latest(noted.get(`${s.app}/${s.name}`), s.used)) ?? null,
    })),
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

const directDesktop = (action: string) => ({
  arg: "screen",
  prefix: "computer-use/",
  required: true,
  export: { macos: "desktopAct", linux: "desktopAct", windows: "desktopAct" },
  with: { action },
}) as const;

const directScreen = (action: string) => ({
  arg: "screen",
  prefix: "computer-use/",
  required: true,
  export: { macos: "desktopAct", linux: "desktopAct", windows: "desktopAct", android: "phoneAct" },
  with: { action },
}) as const;

export const screenshot = query({
  description:
    "A picture of the screen as it is now, or with `pid` and `window_id` of one window of a computer's own screen, taken in the background as it is, behind whatever is in front. Its pixels are what the other tools' x and y count.",
  direct: directScreen("screenshot"),
  args: act(window),
  returns: screenshotOut,
  handler: drive("screenshot"),
});

export const windows = query({
  description:
    "A computer's own screen's windows, as Cua Driver's `list_windows` gives them: each one's `window_id`, `pid`, `app_name`, `title`, `bounds` and `z_index` (the highest is in front). Give `app` or `pid`: without either it lists every window on the computer.",
  direct: directDesktop("windows"),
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
  direct: directDesktop("elements"),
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
  direct: directScreen("click"),
  args: act({ ...at, ...window, ...element, button: { type: "string", enum: ["left", "right", "middle"], description: "default left" } }),
  returns: doneOut,
  handler: drive("click"),
});

export const double_click = mutation({
  description: "Double-click at a point, or on an element of a window (`element_token`) in the background.",
  direct: directScreen("double_click"),
  args: act({ ...at, ...window, ...element }),
  returns: doneOut,
  handler: drive("double_click"),
});

export const move = mutation({
  description: "Move the pointer to a point, as hovering does.",
  direct: directScreen("move"),
  args: act(at, ["x", "y"]),
  returns: doneOut,
  handler: drive("move"),
});

export const drag = mutation({
  description: "Press at the first point, move through the rest and let go at the last.",
  direct: directScreen("drag"),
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
  direct: directScreen("scroll"),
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
  direct: directScreen("type"),
  args: act({ text: { type: "string" }, ...window, ...element }, ["text"]),
  returns: doneOut,
  handler: drive("type"),
});

export const key = mutation({
  description:
    "Press keys: ctrl+l, Return, ctrl+shift+t, BackSpace; several, space between, one after another. Where the focus is, or to a window or an element of it (`element_token`) in the background.",
  direct: directScreen("key"),
  args: act({ keys: { type: "string", description: "the keys, as xdotool names them" }, ...window, ...element }, ["keys"]),
  returns: doneOut,
  handler: drive("key"),
});

export const set_value = mutation({
  description:
    "Set an element's value in the background, as Cua Driver's `set_value` does: a text field's text, a slider's or a date's value, or the option of a pop-up menu whose title is `value`.",
  direct: directDesktop("set_value"),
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
    return env.DEVICES.call<JsonObject>(s.device!, "desktopStream", { request: { ...ice, offer: args.offer, sender } }, { direct: true });
  },
});

export const wait = query({
  description: "Wait for the screen to settle, then give a screenshot.",
  direct: directScreen("wait"),
  args: act({ seconds: { type: "number", minimum: 0.1, maximum: 10, description: "default 1" } }),
  returns: screenshotOut,
  handler: async (args, env: Dependencies, ctx) => {
    await new Promise((resolve) => setTimeout(resolve, Math.round(((args.seconds as number | undefined) ?? 1) * 1000)));
    const { screen: name, doing, seconds: _, ...inputs } = args as { screen: string; doing?: string; seconds?: number } & JsonObject;
    return use(env, ctx, name, "screenshot", inputs, doing);
  },
});
