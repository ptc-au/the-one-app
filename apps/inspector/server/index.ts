// Inspector: an agent reads an app's native window on any of its person's devices and drives it, as a test would. A
// native window on a computer serves the inspector's protocol (`clients/app/renderer/src/inspect.rs`, which documents
// it): the device's `inspect` function (`env.INSPECTOR`) answers each of this app's tools for it,
// and `windows` lists them. The devices are those `env.DEVICES.list()` gives: the caller's own, and for a network's
// owner, every one.
import { defineApp, mutation, query, RefusedError, ToolResult, type Env, type JsonObject, type JsonSchema } from "one";

export const app = defineApp({
  name: "inspector",
  title: "Inspector",
  subtitle: "Your AI checks an app's screen",
  about: "Lets your AI read an app's screen on your devices as a test would, and tap, type and take pictures of it, to check it works.",
  category: "Developer tools",
  icon: "icon.svg",
});

const device = {
  type: "string",
  description: "the device, by its key or name, as `windows` lists it; the only one with a native window open if not given",
} as const;
const window = {
  type: "integer",
  description: "the window, as `windows` lists it; the device's only native window if not given",
} as const;
const selector = {
  node: { type: "integer", description: "a node by its id in the tree" },
  role: { type: "string", description: "ARIA's role: button, searchbox, heading, listitem" },
  name: { type: "string", description: "its accessible name, exactly" },
  text: { type: "string", description: "words in its accessible name, any case" },
  key: { type: "string", description: "its id prop, as the DOM's id names an element" },
  nth: { type: "integer", minimum: 0, description: "the nth match, from 0, rather than the first" },
} as const;
const point = {
  x: { type: "number", description: "CSS pixels from the window's left, as rects are" },
  y: { type: "number", description: "CSS pixels from the window's top" },
} as const;
const anything = { type: "object" } as const;

/** What the device's app answers: the protocol's result, and the pictures it took. */
interface Answer {
  readonly result: JsonObject;
  readonly pictures: readonly string[];
}

/** The device's end: the protocol's `op`, answered by its native windows. Not for a person or an agent. */
export const inspect = mutation({
  internal: true,
  args: { type: "object", properties: { op: { type: "string" }, args: anything, format: { type: "string" } }, required: ["op"] },
  handler: async (args, env: Env<"INSPECTOR">) => {
    const raw = args as JsonObject;
    let opArgs: JsonObject;
    if (raw.args !== undefined && typeof raw.args === "object" && raw.args !== null) {
      opArgs = raw.args as JsonObject;
    } else {
      const { op: _op, format: _f, device: _d, ...rest } = raw;
      opArgs = rest;
    }
    const answer = await env.INSPECTOR.call(args.op, opArgs);
    if (args.format === "drive") {
      return answer.pictures.length > 0
        ? new ToolResult(answer.result, answer.pictures.map((data) => ({ data, mimeType: "image/png" })))
        : answer.result;
    }
    if (args.format === "snap") {
      const picture = answer.pictures[0];
      if (picture === undefined) throw new RefusedError("The window gave no picture.");
      return new Response(Uint8Array.from(atob(picture), (c) => c.charCodeAt(0)), { headers: { "content-type": "image/png" } });
    }
    return answer;
  },
});

// A device whose app didn't answer within this has failed, as `windows` says.
const ASKED_MS = 8000;

async function within<T>(ms: number, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("The device's app didn't answer in time.")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const ask = (env: Env<"DEVICES">, id: string, op: string, args: JsonObject) =>
  env.DEVICES.call<Answer>(id, "inspect", { op, args });

interface Listed {
  readonly device: string;
  readonly windows: readonly JsonObject[];
}

async function listWindows(env: Env<"DEVICES">, only?: string) {
  const devices = (await env.DEVICES.list()).filter((d) => d.online && (only === undefined || d.id === only));
  const windows: JsonObject[] = [];
  const failed: Record<string, string> = {};
  await Promise.all(
    devices.map(async (d) => {
      try {
        const listed = (await within(ASKED_MS, ask(env, d.id, "windows", {}))).result as unknown as Listed;
        for (const w of listed.windows) windows.push({ ...w, device: d.id, name: listed.device });
      } catch (why) {
        failed[d.id] = why instanceof Error ? why.message : String(why);
      }
    }),
  );
  return { windows, failed };
}

// A device by its key, or by the name its app gives itself, which `windows` lists; the one with a native window open
// when none is named.
async function pick(env: Env<"DEVICES">, named: string | undefined): Promise<string> {
  if (named !== undefined && (await env.DEVICES.list()).some((d) => d.online && d.id === named)) return named;
  const { windows, failed } = await listWindows(env);
  const said = Object.entries(failed).map(([id, why]) => `${id}: ${why}`).join(" ");
  if (named !== undefined) {
    const found = windows.find((w) => w.name === named);
    if (found) return found.device as string;
    throw new RefusedError(`None of your devices called ${named} has a native window open.`);
  }
  const ids = [...new Set(windows.map((w) => w.device as string))];
  if (ids.length === 1) return ids[0]!;
  if (ids.length === 0)
    throw new RefusedError(
      `None of your devices${said ? " that answered" : ""} has a native window open.${said ? ` ${said}` : ""}`,
    );
  throw new RefusedError("More than one of your devices has a native window open: say which, as `windows` lists them.");
}

export const windows = query({
  description:
    "The app windows, drawn natively, open on your devices, each with its device, `window`, the entrypoint it shows, its size and its clock. A device whose app isn't running has none. Each device is asked at once, for up to eight seconds: one that didn't answer is in `failed`, with why, by its key.",
  args: { type: "object", properties: { device } },
  returns: {
    type: "object",
    properties: { windows: { type: "array", items: anything }, failed: { type: "object", additionalProperties: { type: "string" } } },
    required: ["windows", "failed"],
  },
  handler: async (args, env: Env<"DEVICES">) => {
    const only = args.device === undefined ? undefined : await pick(env, args.device);
    return listWindows(env, only);
  },
});

// What a tool of the protocol gives: the result, with each picture after it, as an agent sees pictures.
async function drive(env: Env<"DEVICES">, args: { readonly device?: string } & JsonObject, op: string) {
  const { device: named, ...rest } = args;
  return env.DEVICES.call(await pick(env, named as string | undefined), "inspect", { op, args: rest, format: "drive" }, { direct: true });
}

type Properties = { readonly [key: string]: JsonSchema };

const directInspect = (op: string, format: "drive" | "snap" = "drive") => ({
  arg: "device",
  required: true,
  export: "inspect",
  with: { op, format },
}) as const;

function tool(op: string, readOnly: boolean, description: string, properties: Properties = {}, required?: readonly string[]) {
  const definition = {
    description,
    direct: directInspect(op),
    args: { type: "object", properties: { ...properties, device, window }, ...(required ? { required } : {}) },
    returns: anything,
    handler: (args: { readonly device?: string } & JsonObject, env: Env<"DEVICES">) => drive(env, args, op),
  } as const;
  return readOnly ? query(definition) : mutation(definition);
}

export const tree = tool("tree", true, "The window's semantic tree, as a screen reader reads it: each node's id, role, name, value, states, actions and rect.");

export const queryNodes = query({
  name: "query",
  description:
    "The nodes that match a selector, each with its rect, the style and class it was given, its colours and lengths as the design tokens resolve them, and the source file:line of the JSX that made it where its build says.",
  direct: directInspect("query"),
  args: { type: "object", properties: { ...selector, device, window } },
  returns: anything,
  handler: (args, env: Env<"DEVICES">) => drive(env, args, "query"),
});

export const snap = query({
  description: "A PNG of the window as drawn.",
  direct: directInspect("snap", "snap"),
  args: { type: "object", properties: { device, window } },
  returns: { type: "object", properties: { mimeType: { type: "string" }, size: { type: "integer" } }, required: ["mimeType"] },
  handler: async (args, env: Env<"DEVICES">) =>
    env.DEVICES.call(await pick(env, args.device), "inspect", { op: "snap", args: args.window === undefined ? {} : { window: args.window }, format: "snap" }, { direct: true }),
});

export const profile = mutation({
  description:
    "Steps what moves on the paused clock and draws the frame at each time in `at` (ms from now: 0, 80, 200, 400 unless given), with a picture of each and what it cost: the JS mutations applied since the frame before, layout and paint time, draw calls and the glyph atlas's use. For checking an animation or a slow screen; the clock stays paused.",
  direct: directInspect("profile"),
  args: {
    type: "object",
    properties: {
      at: { type: "array", items: { type: "number", minimum: 0 }, description: "ms from now, in order" },
      snap: { type: "boolean", description: "false for no pictures" },
      device,
      window,
    },
  },
  returns: {
    type: "object",
    properties: {
      frames: {
        type: "array",
        items: {
          type: "object",
          properties: {
            at: { type: "number", description: "ms from when it started" },
            mutations: { type: "integer", description: "the JS's mutations applied since the frame before" },
            layout_ms: { type: "number", description: "laying out its tree" },
            paint_ms: { type: "number", description: "styling, laying out and painting it, all told" },
            draws: { type: "integer", description: "its GPU draw calls" },
            work: {
              type: "object",
              description:
                "what its GPU did, the same on any GPU: the device pixels of quads, shadows, sprites, backdrops and rasters it drew, as often as each is drawn over, the pixels it copied of the frames before and the bytes it uploaded",
            },
            atlas: {
              type: "object",
              description: "the glyph and picture atlas: its tiles, textures, bytes on the GPU, and how much of them is filled, 0 to 1",
            },
            width: { type: "integer" },
            height: { type: "integer" },
          },
        },
      },
      time: { type: "number", description: "the clock's time after, in ms" },
      paused: { type: "boolean" },
    },
    required: ["frames"],
  },
  handler: (args, env: Env<"DEVICES">) => drive(env, args, "profile"),
});

export const replay = tool(
  "replay",
  false,
  "Plays a press, from a node by a selector or a point, along `moves` (each {dx, dy, ms}; one with neither holds still) on the paused clock, drawing every frame of a display `hz` (60) times a second until `after` ms (2000) past its end or nothing moves, as a person's swipe, fling, drag or pull through the window's own gesture and spring code. Gives each frame's cost and work since the frame before (its JS's time and mutations too, where nothing changed), where `track` was drawn (x, y), or `gone` once it isn't, and how far what scrolls under the press shows scrolled, its pictures with `snap`, and how many frames went `over` their budget: their JS, painting and GPU time together longer than a refresh.",
  {
    ...selector,
    ...point,
    moves: {
      type: "array",
      items: {
        type: "object",
        properties: { dx: { type: "number" }, dy: { type: "number" }, ms: { type: "number", minimum: 0 } },
        required: ["ms"],
      },
    },
    lift: { type: "boolean", description: "false to hold it down at the end" },
    hz: { type: "number", minimum: 1, description: "the display's frames a second: 60 or 120" },
    input_hz: { type: "number", minimum: 1, description: "its moves a second, hz unless given" },
    after: { type: "number", minimum: 0 },
    track: { type: "object", description: "a selector of a node to follow, as `query` takes one" },
    snap: { type: "boolean", description: "true for each frame's picture" },
  },
  ["moves"],
);

export const host = tool(
  "host",
  true,
  "Whether the device's host keeps the renderer's contract with it: the window is kept moving for a second, then still, and it says what held: a tick each display refresh, a frame presented each tick, nothing while still, and inputs with the device's own times, in order (move the pointer or a finger over it as it runs).",
);

export const record = tool(
  "record",
  true,
  "Records every input the window gets for `ms` (5000 unless given): each as it came, `{ms, kind, …}` from when it started, by the device's own time where it says, as a scene's `trace` plays it headless: `touch` (phase, finger, x, y), `move`, `down`, `up`, `wheel` (dx, dy, a trackpad's phase and momentum) and `key`. Use a finger, the mouse or the trackpad on the window as it runs.",
  { ms: { type: "number", minimum: 0, maximum: 60000 } },
);

export const close = tool(
  "close",
  false,
  "Closes the window as its system does, by its close button, ⌘W or Alt-F4: a launcher's put away instead. Gives whether it `closed`.",
);

export const tap = tool(
  "tap",
  false,
  "Presses a node, by a selector, or what's at a point, as a finger does: an input takes the keyboard, and what listens for click gets one. A node is waited for, as a test's click waits, until it's there, drawn, still and not under something else, `timeout` ms at most (1000). Gives `tapped`, the node that took it.",
  { ...selector, ...point, timeout: { type: "number", minimum: 0 } },
);

export const type = tool(
  "type",
  false,
  "Types text into an input, by a selector, or the one with the keyboard, a character at a time. Gives the node and its `value`.",
  {
    ...selector,
    text: {
      type: "string",
      description: "what to type; with a selector, `text` is what's typed, so pick the input by `role`, `name`, `key` or `node`",
    },
  },
  ["text"],
);

export const key = tool(
  "key",
  false,
  "Presses a key where the keyboard is, as the DOM names it: Enter, Escape, Tab, Backspace, a. Tab moves the keyboard; Enter and Space press what has it.",
  {
    key: { type: "string" },
    shift: { type: "boolean" },
    alt: { type: "boolean" },
    ctrl: { type: "boolean" },
    meta: { type: "boolean" },
  },
  ["key"],
);

export const scroll = tool(
  "scroll",
  false,
  "Scrolls what's around a node, by a selector, or at a point (the window's top left unless given), by dx and dy CSS pixels, down and right positive, as a wheel's turn, with `notchesX` and `notchesY` a mouse wheel's clicks, or, with `phase` and `momentum`, a trackpad's scroll. Gives how far it's `scrolled`.",
  {
    ...selector,
    ...point,
    dx: { type: "number" },
    dy: { type: "number" },
    phase: {
      type: "string",
      enum: ["began", "changed", "ended", "cancelled", "mayBegin"],
      description: "a trackpad's fingers, as AppKit says their phase",
    },
    momentum: { type: "boolean", description: "the trackpad's momentum after its fingers lift" },
    notchesX: { type: "number", description: "a mouse wheel's clicks along, as the system says them: 1 a click right" },
    notchesY: { type: "number", description: "a mouse wheel's clicks down: 1 a click down, -1 up" },
  },
);

export const drag = tool(
  "drag",
  false,
  "Drags from a node, by a selector, or a point, by dx and dy CSS pixels: the pointer goes down, moves in `steps` (10) even moves and comes up. With the clock paused, it's stepped `ms` (200) over them, so what's let go has their speed.",
  { ...selector, ...point, dx: { type: "number" }, dy: { type: "number" }, steps: { type: "integer", minimum: 1 }, ms: { type: "number", minimum: 0 } },
);

export const clock = tool(
  "clock",
  false,
  "The app's clock, its Date, timers and the window's animations: `pause` true or false, `step` ms on, running each timer due at its own time, or `seek` to ms since it started. Gives its `time` and whether it's `paused`.",
  { pause: { type: "boolean" }, step: { type: "number", minimum: 0 }, seek: { type: "number", minimum: 0 } },
);

export const settle = tool(
  "settle",
  true,
  "Waits until nothing's pending that ends by itself, or `deadline` ms (5000), and says what still is: requests the app asked that aren't answered, what its page posted that its window hasn't applied yet (`posted`), timers (an interval never ends, so isn't waited for), transitions, and what the page moves a frame at a time or a list flung (`animation`). A loop that never ends (a spinner) isn't waited for either, and is counted as `repeating`. With the clock paused, nothing moves by itself, so what moves is listed but isn't waited for.",
  { deadline: { type: "number", minimum: 0 } },
);
