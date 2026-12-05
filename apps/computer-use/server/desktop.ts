// A computer's own screen, as Computer Use's: what each action does there, run on the device beside Cua Driver
// (`env.DESKTOP`), where each action is a few of its tools, called either with the whole display as its target
// (`scope: desktop`) and the person's own pointer and keyboard (`delivery_mode: foreground`), as a person uses them, or
// aimed at one window (`pid`, `window_id`) or one of its elements (`element_token`), which Cua Driver does in the
// background: the window stays where it is, behind whatever the person has in front, and their pointer and keyboard stay
// theirs.
//
// macOS lets a program see the screen only with Screen Recording and use the mouse and keyboard only with Accessibility,
// and asks for and keeps them in the name of the program responsible, which for Cua Driver is the One App that runs it.
import { RefusedError, type Env, type JsonObject } from "one";

type Desktop = Env<"DESKTOP" | "DEVICE">;
type Session = "display" | "window" | "shots";

// Where in System Settings → Privacy & Security each permission is turned on, the link that opens it there, and what it's for.
const PANES = { "Screen Recording": "Screen & System Audio Recording", Accessibility: "Accessibility" } as const;
const LINKS = {
  "Screen Recording": "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  Accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
} as const;
const USES = { "Screen Recording": "see this Mac's screen", Accessibility: "use this Mac's mouse and keyboard" } as const;
type Permission = keyof typeof PANES;
// What an action needs of macOS; every other needs Accessibility.
const NEEDED: Record<string, Permission> = { screenshot: "Screen Recording", windows: "Screen Recording" };
// What aims an action at one window or element of a computer's own screen, as Cua Driver names it.
const AIMED = ["pid", "window_id", "element_token"];

const text = (result: { content: readonly { type: string; text?: string }[] }) =>
  result.content.map((c) => c.text ?? "").join("\n").trim();

async function cua(env: Desktop, session: Session, tool: string, args: JsonObject, restart = false) {
  const result = await env.DESKTOP.call(tool, args, { session, restart });
  if (result.isError === true) throw new Error(text(result));
  return result;
}

// The display's whole size in pixels, as Cua Driver's desktop actions count them. It gives a Mac's in points, with their
// scale, and Windows' in pixels already, with its scale beside them: a Surface at 200% says 2736×1824 and 2.
async function frame(env: Desktop): Promise<[number, number]> {
  const size = (await cua(env, "display", "get_screen_size", {})).structuredContent as { width: number; height: number; scale_factor?: number };
  const scale = env.DEVICE.os === "macos" ? (size.scale_factor ?? 1) : 1;
  return [Math.round(size.width * scale), Math.round(size.height * scale)];
}

// The size of the picture of a display: no bigger than a model is shown a picture whole, up to 1568 pixels on its long
// side and about 1.15 megapixels (Anthropic's vision limits). A bigger one is shrunk before it's seen, and the x and y it
// answers then miss. So the display is scaled down to fit, never up.
function picture([width, height]: [number, number]): [number, number] {
  const scale = Math.min(1, 1568 / Math.max(width, height), Math.sqrt(1_150_000 / (width * height)));
  return [Math.round(width * scale), Math.round(height * scale)];
}

// A pixel of the picture, as the middle of the pixels of the display it stands for.
function at(point: { x?: number; y?: number }, [width, height]: [number, number], [across, down]: [number, number]) {
  const { x, y } = point;
  if (x === undefined || y === undefined) throw new RefusedError("give x and y");
  if (!(x >= 0 && y >= 0 && x < across && y < down)) throw new RefusedError(`${x}, ${y} is off the screen, which is ${across}×${down}`);
  return { x: ((x + 0.5) * width) / across, y: ((y + 0.5) * height) / down };
}

const NAMED: Record<string, string> = {
  return: "return", kp_enter: "enter", enter: "enter", tab: "tab", space: "space", backspace: "backspace", delete: "delete",
  escape: "escape", esc: "escape", home: "home", end: "end", prior: "pageup", page_up: "pageup", pageup: "pageup",
  next: "pagedown", page_down: "pagedown", pagedown: "pagedown", left: "left", right: "right", up: "up", down: "down",
  insert: "insert", minus: "-", equal: "=", plus: "+", bracketleft: "[", bracketright: "]", braceleft: "{", braceright: "}",
  backslash: "\\", bar: "|", semicolon: ";", colon: ":", apostrophe: "'", quotedbl: '"', comma: ",", less: "<", period: ".",
  greater: ">", slash: "/", question: "?", grave: "`", asciitilde: "~", exclam: "!", at: "@", numbersign: "#", dollar: "$",
  percent: "%", asciicircum: "^", ampersand: "&", asterisk: "*", parenleft: "(", parenright: ")", underscore: "_",
};

// A key by its name: as xdotool names it, or a character, whose case matters only for a letter.
function key(name: string): string {
  const lower = name.toLowerCase();
  if ([...name].length === 1) return name;
  if (NAMED[lower]) return NAMED[lower];
  if (/^f([1-9]|1[0-2])$/.test(lower)) return lower;
  throw new RefusedError(`There's no key called ${name}: name keys as xdotool does (Return, ctrl+l, BackSpace, F5)`);
}

// A press, such as `ctrl+shift+t`, as xdotool names its keys, as the keys Cua Driver names: its modifiers, then its key.
// On a Mac `ctrl` with a letter, digit or punctuation is ⌘, as a shortcut written for Linux or Windows means there (ctrl+c
// copies), and with anything else ⌃ (ctrl+Tab); `control` is always ⌃, and `super`, `cmd` and `meta` ⌘.
function keys(combo: string, mac: boolean): string[] {
  const names = combo.split("+");
  const last = key(names[names.length - 1]!);
  const character = [...last].length === 1;
  const modifiers = names.slice(0, -1).map((name) => {
    const lower = name.toLowerCase();
    if (["ctrl", "control_l", "control_r"].includes(lower)) return mac && character ? "cmd" : "ctrl";
    if (lower === "control") return "ctrl";
    if (["super", "super_l", "super_r", "meta", "meta_l", "meta_r", "cmd", "command"].includes(lower)) return mac ? "cmd" : "super";
    if (["alt", "alt_l", "alt_r", "option"].includes(lower)) return "alt";
    if (["shift", "shift_l", "shift_r"].includes(lower)) return "shift";
    throw new RefusedError(`There's no modifier called ${name}: ctrl, shift, alt, super (cmd) or control`);
  });
  return [...modifiers, last];
}

/** Which of macOS's permissions the app lacks on a Mac, asking macOS for none. */
async function missing(env: Desktop): Promise<Permission[]> {
  if (env.DEVICE.os !== "macos") return [];
  const allowed = ((await cua(env, "display", "check_permissions", {})).structuredContent ?? {}) as Record<string, boolean>;
  return ([["screen_recording", "Screen Recording"], ["accessibility", "Accessibility"]] as const).filter(([k]) => allowed[k] === false).map(([, name]) => name);
}

/** The screen's picture's size, and what macOS doesn't allow yet. */
export async function status(env: Desktop) {
  const [width, height] = picture(await frame(env));
  return { width, height, missing: await missing(env) };
}

// What a Mac's person must allow first for an action, said for them, opening System Settings where it's turned on. A
// permission turned on after Cua Driver started is read by it once it starts again, so its sessions start again.
async function allowed(env: Desktop, action: string) {
  const permission = NEEDED[action] ?? "Accessibility";
  if ((await missing(env)).includes(permission)) {
    const where = `System Settings → Privacy & Security → ${PANES[permission]} (${LINKS[permission]})`;
    const opened = await env.DESKTOP.openSettings(LINKS[permission]);
    for (const session of ["shots", "display", "window"] as const) await cua(env, session, "check_permissions", {}, true);
    throw new RefusedError(
      `macOS doesn't let Computer Use ${USES[permission]} yet, and only the Mac's person can allow it. ` +
        (opened
          ? `${where} is open on the Mac: they turn on Computer Use for the One App there, then try again.`
          : `On the Mac, they open ${where} and turn on Computer Use for the One App, then try again.`),
    );
  }
  if (action === "type" && env.DEVICE.os === "macos" && (await env.DESKTOP.secureInput()))
    throw new RefusedError("A password field has the focus on the Mac. Its person types passwords and codes themselves.");
}

// A PNG of the screen, or of one window of it (`pid` and `window_id`), in base64, scaled down to what a model sees whole.
// A window's is taken in the background, as it is behind whatever is in front of it, and its pixels are what actions
// aimed at it count.
async function screenshot(env: Desktop, inputs: JsonObject): Promise<string> {
  await allowed(env, "screenshot");
  let result;
  if (inputs.pid !== undefined || inputs.window_id !== undefined) {
    // No more than about 1.15 megapixels whatever the window's shape, as `picture` does for the display.
    result = await cua(env, "window", "get_window_state", { ...inputs, include_accessibility_tree: false, max_image_dimension: 1072 });
  } else {
    const [width, height] = picture(await frame(env));
    result = await cua(env, "shots", "get_desktop_state", { max_image_dimension: Math.max(width, height) });
  }
  // A window it can't picture (a minimized one, on Windows) it says why of.
  const shot = result.content.find((c) => c.type === "image");
  if (!shot || shot.type !== "image") throw new Error(`Cua Driver gave no picture: ${text(result)}`);
  return shot.data;
}

/** One of Computer Use's actions on this computer's screen: a picture as `{ png }`, `windows` and `elements` as Cua Driver answers them, anything else as its `effect` and `escalation`. */
export async function act(env: Desktop, action: string, inputs: JsonObject): Promise<JsonObject> {
  if (action === "screenshot") return { png: await screenshot(env, inputs) };
  await allowed(env, action);
  if (action === "windows") return (await cua(env, "window", "list_windows", inputs)).structuredContent ?? {};
  if (action === "elements") return (await cua(env, "window", "get_window_state", { ...inputs, include_screenshot: false })).structuredContent ?? {};

  const desktop = !AIMED.some((name) => inputs[name] !== undefined);
  let send: (tool: string, args: JsonObject) => ReturnType<typeof cua>;
  let target: JsonObject;
  let point: (p: { x?: number; y?: number }) => JsonObject;
  if (desktop) {
    // As a person does it: anywhere on the display, with their own pointer and keyboard.
    const whole = await frame(env);
    const shown = picture(whole);
    send = (tool, args) => cua(env, "display", tool, args);
    target = { scope: "desktop", delivery_mode: "foreground" };
    point = (p) => at(p, whole, shown);
  } else {
    // Aimed at a window or an element, in the background: x and y are pixels of that window's own screenshot, which Cua Driver counts itself.
    send = (tool, args) => cua(env, "window", tool, args);
    target = Object.fromEntries(AIMED.filter((name) => inputs[name] !== undefined).map((name) => [name, inputs[name]!]));
    point = (p) => ({ ...(p.x === undefined ? {} : { x: p.x }), ...(p.y === undefined ? {} : { y: p.y }) });
  }
  const xy = inputs as { x?: number; y?: number };
  let result: Awaited<ReturnType<typeof cua>> | undefined;
  switch (action) {
    case "click":
      result = await send("click", { ...target, button: (inputs.button as string | undefined) ?? "left", ...point(xy) });
      break;
    // Cua Driver's own double-click is aimed at a window or an element; on the display it's a click of two.
    case "double_click":
      result = desktop ? await send("click", { ...target, count: 2, ...point(xy) }) : await send("double_click", { ...target, ...point(xy) });
      break;
    case "move":
      if (!desktop) throw new RefusedError("`move` moves the person's own pointer, which actions aimed at a window leave alone: it takes no window");
      result = await send("move_cursor", { ...target, ...point(xy) });
      break;
    case "drag": {
      // Cua Driver drags in a straight line, from a point to a point.
      const path = ((inputs.path as { x: number; y: number }[] | undefined) ?? []).map(point);
      if (path.length !== 2) throw new RefusedError("On a computer's own screen a drag is a straight line: give its path as two points, where it starts and where it ends");
      result = await send("drag", { ...target, from_x: path[0]!.x!, from_y: path[0]!.y!, to_x: path[1]!.x!, to_y: path[1]!.y! });
      break;
    }
    case "scroll":
      result = await send("scroll", { ...target, direction: inputs.direction as string, amount: (inputs.amount as number | undefined) ?? 5, ...point(xy) });
      break;
    case "type":
      result = await send("type_text", { ...target, text: (inputs.text as string | undefined) ?? "" });
      break;
    case "key":
      for (const combo of ((inputs.keys as string | undefined) ?? "").split(" ").filter(Boolean)) {
        const pressed = keys(combo, env.DEVICE.os === "macos");
        result = pressed.length === 1 ? await send("press_key", { ...target, key: pressed[0]! }) : await send("hotkey", { ...target, keys: pressed });
      }
      break;
    case "set_value":
      if (target.element_token === undefined) throw new RefusedError("set_value sets an element's value: give its element_token, from `elements`");
      result = await send("set_value", { ...target, value: (inputs.value as string | undefined) ?? "" });
      break;
    default:
      throw new RefusedError(`There's no action ${action}`);
  }
  const seen = (result?.structuredContent ?? {}) as JsonObject;
  return { ...(seen.effect === undefined ? {} : { effect: seen.effect }), ...(seen.escalation === undefined ? {} : { escalation: seen.escalation }) };
}
