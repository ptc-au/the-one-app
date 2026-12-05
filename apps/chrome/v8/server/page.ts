// What each browser tool does to a page, over the Chrome DevTools Protocol, run on the device beside Chrome (a call to
// each command from a server would take a round trip each). An element is its `target`: a ref from `snapshot`, like e12,
// which `snapshot` wrote on the element as `data-one-ref`, or a CSS selector that matches one.
import type { Env, JsonObject } from "one";
import { mask } from "./secrets.ts";

/** A DevTools command to the session's page. */
export type Cdp = (method: string, params?: JsonObject) => Promise<any>;

const SETTLE_MS = 15_000;
const DIALOG_MS = 3_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// What an element holds, as `upload` takes it, marking it as taken so `snapshot` blots it out from then on.
const TAKE = `function () {
  this.setAttribute("data-one-saved", "")
  return (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement || this instanceof HTMLSelectElement ? this.value : this.innerText).trim()
}`;
// What `snapshot` blots out: what password fields and the elements taken hold, but what's too short to be a secret.
const HIDDEN = `() => [...document.querySelectorAll("input[type=password], [data-one-saved]")]
  .map((e) => (e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement ? e.value : e.innerText).trim())
  .filter((value) => value.length >= 4)`;

const KEYS: Record<string, string> = {
  return: "Enter", enter: "Enter", escape: "Escape", esc: "Escape", tab: "Tab", backspace: "Backspace", delete: "Delete",
  up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight", home: "Home", end: "End",
  page_up: "PageUp", page_down: "PageDown", pageup: "PageUp", pagedown: "PageDown", space: " ",
};
const CODES: Record<string, number> = {
  Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
  Home: 36, End: 35, PageUp: 33, PageDown: 34, " ": 32,
};
const MODIFIERS: Record<string, number> = { alt: 1, ctrl: 2, control: 2, meta: 4, super: 4, shift: 8, controlormeta: 2 };

async function evaluate(cdp: Cdp, expression: string, awaitPromise = false): Promise<any> {
  const done = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise });
  if (done.exceptionDetails) throw new Error(done.exceptionDetails.exception?.description ?? done.exceptionDetails.text);
  return done.result.value;
}

/** The page's URL and title, which an answer ends with. A dialog the page has open stops it answering. */
async function where(cdp: Cdp): Promise<string> {
  const page = await Promise.race([
    evaluate(cdp, "({ url: location.href, title: document.title })") as Promise<{ url: string; title: string }>,
    sleep(DIALOG_MS).then(() => null),
  ]);
  return page
    ? `### Page\n- Page URL: ${page.url}\n- Page Title: ${page.title}`
    : "### Page\nThe page has a dialog open: `handle_dialog` accepts or dismisses it.";
}

async function loaded(cdp: Cdp): Promise<void> {
  const until = Date.now() + SETTLE_MS;
  while (Date.now() < until) {
    const state = await Promise.race([evaluate(cdp, "document.readyState"), sleep(DIALOG_MS).then(() => "dialog")]);
    if (state === "complete" || state === "dialog") return;
    await sleep(100);
  }
}

const said = async (env: Env<"ASSETS">, cdp: Cdp, result?: string) =>
  ({ text: await mask(env, [result === undefined ? "" : `### Result\n${result}\n`, await where(cdp)].filter(Boolean).join("\n")) });

// An element by its `target`, as the remote object DevTools names it.
async function resolve(cdp: Cdp, target: string): Promise<string> {
  const selector = /^e\d+$/.test(target) ? `[data-one-ref="${target}"]` : target;
  const found = await cdp("Runtime.evaluate", {
    expression: `(() => { const all = document.querySelectorAll(${JSON.stringify(selector)}); if (all.length > 1) throw new Error(all.length + " elements match"); return all[0] })()`,
  });
  if (found.exceptionDetails) throw new Error(`${target} isn't one element on the page: ${found.exceptionDetails.exception?.description?.split("\n")[0] ?? "bad selector"}`);
  if (!found.result.objectId) throw new Error(`There's no element ${target} on the page: take a new snapshot, as refs are of the snapshot they came from.`);
  return found.result.objectId;
}

const call = async (cdp: Cdp, objectId: string, fn: string, args: unknown[] = []) => {
  const done = await cdp("Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: fn,
    arguments: args.map((value) => ({ value })) as JsonObject[],
    returnByValue: true,
    awaitPromise: true,
  });
  if (done.exceptionDetails) throw new Error(done.exceptionDetails.exception?.description ?? done.exceptionDetails.text);
  return done.result.value;
};

// The middle of an element, scrolled into view, in CSS pixels.
async function centre(cdp: Cdp, objectId: string): Promise<{ x: number; y: number }> {
  await call(cdp, objectId, "function () { this.scrollIntoView({ block: 'center', inline: 'center' }) }");
  const box = (await call(cdp, objectId, "function () { const r = this.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height } }")) as {
    x: number; y: number; width: number; height: number;
  };
  if (box.width === 0 && box.height === 0) throw new Error("That element has no size on the page, so nothing can click it.");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

const mouse = (cdp: Cdp, type: string, x: number, y: number, extra: JsonObject = {}) =>
  cdp("Input.dispatchMouseEvent", { type, x, y, ...extra });

function modifierBits(names: readonly string[]): number {
  return names.reduce((bits, name) => bits | (MODIFIERS[name.toLowerCase()] ?? 0), 0);
}

export async function pressKey(cdp: Cdp, name: string): Promise<void> {
  const parts = name.split("+");
  const last = parts.pop()!;
  const modifiers = modifierBits(parts);
  const key = KEYS[last.toLowerCase()] ?? last;
  const text = key.length === 1 && !(modifiers & 6) ? key : undefined;
  const base = {
    key,
    code: key.length === 1 ? (/[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key) : key,
    windowsVirtualKeyCode: CODES[key] ?? key.toUpperCase().charCodeAt(0),
    modifiers,
  };
  await cdp("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...base, ...(text ? { text } : {}) });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

async function clickAt(cdp: Cdp, x: number, y: number, button: string, count: number, modifiers: number) {
  await mouse(cdp, "mouseMoved", x, y, { modifiers });
  for (let n = 1; n <= count; n++) {
    await mouse(cdp, "mousePressed", x, y, { button, clickCount: n, modifiers });
    await mouse(cdp, "mouseReleased", x, y, { button, clickCount: n, modifiers });
  }
}

// Types into an element, replacing what's there.
async function typeInto(cdp: Cdp, target: string, text: string, slowly: boolean, submit: boolean) {
  const object = await resolve(cdp, target);
  await call(cdp, object, "function () { this.focus(); if (this.select) this.select(); else if (this.isContentEditable) document.getSelection().selectAllChildren(this) }");
  if (text === "") await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 }).then(() => cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 }));
  else if (slowly) for (const ch of text) await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch }).then(() => cdp("Input.dispatchKeyEvent", { type: "keyUp", key: ch }));
  else await cdp("Input.insertText", { text });
  if (submit) await pressKey(cdp, "Enter");
}

async function select(cdp: Cdp, target: string, values: readonly string[]) {
  const object = await resolve(cdp, target);
  const chosen = (await call(
    cdp,
    object,
    `function (values) {
      if (!(this instanceof HTMLSelectElement)) throw new Error("That isn't a dropdown.")
      for (const o of this.options) o.selected = values.includes(o.value) || values.includes(o.label) || values.includes(o.text)
      this.dispatchEvent(new Event("input", { bubbles: true }))
      this.dispatchEvent(new Event("change", { bubbles: true }))
      return [...this.selectedOptions].map((o) => o.value)
    }`,
    [values],
  )) as string[];
  if (chosen.length !== values.length) throw new Error(`The dropdown has no option ${values.join(", ")}.`);
}

// ---- The accessibility tree ----

interface AxNode {
  readonly nodeId: string;
  readonly ignored?: boolean;
  readonly role?: { readonly value: string };
  readonly name?: { readonly value: string };
  readonly value?: { readonly value: unknown };
  readonly properties?: readonly { readonly name: string; readonly value: { readonly value: unknown } }[];
  readonly childIds?: readonly string[];
  readonly backendDOMNodeId?: number;
}

const FLAGS = ["checked", "disabled", "expanded", "pressed", "selected"];
const q = (text: string) => JSON.stringify(text);

/** The page as its accessibility tree in YAML, each element with a ref, written on it as `data-one-ref`. */
async function tree(cdp: Cdp, options: { target?: string; depth?: number; boxes?: boolean }): Promise<string> {
  const { nodes } = (await cdp("Accessibility.getFullAXTree")) as { nodes: AxNode[] };
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  let root: AxNode | undefined = nodes[0];
  if (options.target !== undefined) {
    const { node } = await cdp("DOM.describeNode", { objectId: await resolve(cdp, options.target) });
    root = nodes.find((n) => n.backendDOMNodeId === node.backendNodeId);
    if (!root) throw new Error(`${options.target} isn't in the page's accessibility tree.`);
  }
  if (!root) return "";

  const lines: string[] = [];
  const refs: { ref: string; id: number }[] = [];
  const walk = (node: AxNode, depth: number, deep: number) => {
    const kids = (node.childIds ?? []).map((id) => byId.get(id)).filter((n): n is AxNode => n !== undefined);
    if (options.depth !== undefined && deep > options.depth) return;
    const role = node.role?.value ?? "";
    if (node.ignored || role === "none" || role === "generic" || role === "InlineTextBox" || role === "LabelText" || role === "MenuListPopup") {
      for (const kid of kids) walk(kid, depth, deep);
      return;
    }
    const name = String(node.name?.value ?? "").trim();
    const pad = "  ".repeat(depth);
    if (role === "StaticText" || role === "text") {
      if (name !== "") lines.push(`${pad}- text: ${q(name)}`);
      return;
    }
    let line = `${pad}- ${role === "RootWebArea" ? "document" : role}${name === "" ? "" : ` ${q(name)}`}`;
    for (const p of node.properties ?? []) {
      if (p.name === "level") line += ` [level=${p.value.value}]`;
      else if (FLAGS.includes(p.name) && p.value.value !== false && p.value.value !== "false" && p.value.value !== undefined) line += p.value.value === true || p.value.value === "true" ? ` [${p.name}]` : ` [${p.name}=${p.value.value}]`;
    }
    if (node.backendDOMNodeId !== undefined) {
      const ref = `e${refs.length + 1}`;
      refs.push({ ref, id: node.backendDOMNodeId });
      line += ` [ref=${ref}]`;
    }
    const value = node.value?.value;
    const inner = kids.filter((k) => !(k.role?.value === "StaticText" && String(k.name?.value ?? "").trim() === name));
    const own = typeof value === "string" && value !== "" ? `: ${q(value)}` : "";
    lines.push(`${pad}${line.slice(pad.length)}${own}${inner.length > 0 && own === "" ? ":" : ""}`);
    for (const kid of inner) walk(kid, depth + 1, deep + 1);
  };
  walk(root, 0, 0);

  await evaluate(cdp, `document.querySelectorAll("[data-one-ref]").forEach((e) => e.removeAttribute("data-one-ref"))`);
  if (refs.length > 0) {
    await cdp("DOM.getDocument", { depth: 0 });
    const { nodeIds } = (await cdp("DOM.pushNodesByBackendIdsToFrontend", { backendNodeIds: refs.map((r) => r.id) })) as { nodeIds: number[] };
    await Promise.all(nodeIds.map((nodeId, i) => (nodeId === 0 ? undefined : cdp("DOM.setAttributeValue", { nodeId, name: "data-one-ref", value: refs[i]!.ref }).catch(() => undefined))));
    if (options.boxes) {
      const boxes = await Promise.all(nodeIds.map((nodeId) => (nodeId === 0 ? undefined : cdp("DOM.getBoxModel", { nodeId }).then((b) => b.model.border as number[], () => undefined))));
      let at = 0;
      for (let i = 0; i < lines.length; i++) {
        const m = /\[ref=(e\d+)\]/.exec(lines[i]!);
        const quad = m && boxes[Number(m[1]!.slice(1)) - 1];
        if (quad) lines[i] = lines[i]!.replace(m![0], `${m![0]} [box=${Math.round(quad[0]!)},${Math.round(quad[1]!)},${Math.round(quad[2]! - quad[0]!)},${Math.round(quad[5]! - quad[1]!)}]`);
        at++;
      }
    }
  }
  return lines.join("\n");
}

// ---- The tools ----

type Args = JsonObject & { readonly session: string };

async function snapshot(env: Env<"ASSETS">, cdp: Cdp, args: Args) {
  const hidden = (await evaluate(cdp, `(${HIDDEN})()`)) as string[];
  const yaml = await tree(cdp, { target: args.target as string | undefined, depth: args.depth as number | undefined, boxes: args.boxes === true });
  const blotted = hidden.reduce((text, value) => text.replaceAll(value, "••••••"), yaml);
  return { text: await mask(env, `### Page\n${(await where(cdp)).replace("### Page\n", "")}\n### Snapshot\n\`\`\`yaml\n${blotted}\n\`\`\``) };
}

/** What a tool does to the session's page, and what it says. A picture is `{ png }`, base64. */
export async function act(env: Env<"ASSETS">, cdp: Cdp, tool: string, args: Args): Promise<JsonObject> {
  const target = (args.target as string | undefined) ?? "";
  switch (tool) {
    case "navigate": {
      const done = await cdp("Page.navigate", { url: args.url as string });
      if (done.errorText) throw new Error(`Couldn't open ${args.url}: ${done.errorText}`);
      await loaded(cdp);
      return said(env, cdp);
    }
    case "navigate_back": {
      const history = await cdp("Page.getNavigationHistory");
      const before = history.entries[history.currentIndex - 1];
      if (!before) throw new Error("There's no page before this one in the history.");
      await cdp("Page.navigateToHistoryEntry", { entryId: before.id });
      await loaded(cdp);
      return said(env, cdp);
    }
    case "snapshot":
      return snapshot(env, cdp, args);
    case "click":
    case "hover": {
      const point = await centre(cdp, await resolve(cdp, target));
      const bits = modifierBits((args.modifiers as string[] | undefined) ?? []);
      if (tool === "hover") await mouse(cdp, "mouseMoved", point.x, point.y);
      else await clickAt(cdp, point.x, point.y, (args.button as string | undefined) ?? "left", args.doubleClick === true ? 2 : 1, bits);
      await sleep(150);
      return said(env, cdp);
    }
    case "type":
      await typeInto(cdp, target, args.text as string, args.slowly === true, args.submit === true);
      return said(env, cdp);
    case "fill_form":
      for (const field of args.fields as { target: string; name: string; type: string; value: string }[]) {
        if (field.type === "textbox") await typeInto(cdp, field.target, field.value, false, false);
        else if (field.type === "combobox") await select(cdp, field.target, [field.value]);
        else if (field.type === "slider")
          await call(cdp, await resolve(cdp, field.target), `function (v) { this.value = v; this.dispatchEvent(new Event("input", { bubbles: true })); this.dispatchEvent(new Event("change", { bubbles: true })) }`, [field.value]);
        else {
          const object = await resolve(cdp, field.target);
          if ((await call(cdp, object, "function () { return this.checked }")) !== (field.value === "true")) {
            const point = await centre(cdp, object);
            await clickAt(cdp, point.x, point.y, "left", 1, 0);
          }
        }
      }
      return said(env, cdp);
    case "select_option":
      await select(cdp, target, args.values as string[]);
      return said(env, cdp);
    case "press_key":
      await pressKey(cdp, args.key as string);
      await sleep(100);
      return said(env, cdp);
    case "wait_for": {
      const text = args.text as string | undefined;
      const gone = args.textGone as string | undefined;
      if (text === undefined && gone === undefined) await sleep(Math.min(Number(args.time ?? 1), 30) * 1000);
      else {
        const until = Date.now() + Math.min(Number(args.time ?? 30), 30) * 1000;
        const has = (needle: string) => evaluate(cdp, `document.body.innerText.includes(${q(needle)})`) as Promise<boolean>;
        while ((text !== undefined && !(await has(text))) || (gone !== undefined && (await has(gone)))) {
          if (Date.now() > until) throw new Error(text !== undefined ? `"${text}" didn't appear.` : `"${gone}" didn't go.`);
          await sleep(200);
        }
      }
      return said(env, cdp);
    }
    case "evaluate": {
      const fn = args.function as string;
      const done = await (target === ""
        ? cdp("Runtime.evaluate", { expression: `(${fn})()`, returnByValue: true, awaitPromise: true })
        : resolve(cdp, target).then((objectId) => cdp("Runtime.callFunctionOn", { objectId, functionDeclaration: `function () { return (${fn})(this) }`, returnByValue: true, awaitPromise: true })));
      if (done.exceptionDetails) throw new Error(done.exceptionDetails.exception?.description ?? done.exceptionDetails.text);
      return said(env, cdp, JSON.stringify(done.result.value ?? null));
    }
    case "take_screenshot": {
      const format = (args.type as string | undefined) ?? "png";
      let clip: JsonObject | undefined;
      if (target !== "") {
        const object = await resolve(cdp, target);
        await centre(cdp, object);
        const r = (await call(cdp, object, "function () { const r = this.getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height, scale: 1 } }")) as JsonObject;
        clip = r;
      }
      const shot = await cdp("Page.captureScreenshot", { format, ...(args.fullPage === true ? { captureBeyondViewport: true } : {}), ...(clip ? { clip, captureBeyondViewport: true } : {}) });
      return { png: shot.data as string, mimeType: `image/${format}` };
    }
    case "tabs": {
      const targets = async () => ((await cdp("Target.getTargets")) as { targetInfos: { targetId: string; type: string; title: string; url: string }[] }).targetInfos.filter((t) => t.type === "page");
      const action = args.action as string;
      if (action === "new") await cdp("Target.createTarget", { url: (args.url as string | undefined) ?? "about:blank" });
      else if (action === "close" || action === "select") {
        const tab = (await targets())[Number(args.index ?? 0)];
        if (!tab) throw new Error(`There's no tab ${args.index}.`);
        await cdp(action === "close" ? "Target.closeTarget" : "Target.activateTarget", { targetId: tab.targetId });
      }
      await sleep(100);
      const tabs = await targets();
      return { text: await mask(env, tabs.map((t, i) => `- ${i}:${i === 0 ? " (current)" : ""} [${t.title}] (${t.url})`).join("\n")) };
    }
    case "handle_dialog":
      await cdp("Page.handleJavaScriptDialog", { accept: args.accept === true, ...(args.promptText === undefined ? {} : { promptText: args.promptText as string }) });
      return said(env, cdp);
    default:
      throw new Error(`There's no browser tool ${tool}.`);
  }
}

// ---- A browser's screen, by pixels ----

const SCREEN_KEYS = KEYS;

/** One of `screen`'s actions on the page, by pixels; a screenshot is `{ png }`. */
export async function screen(cdp: Cdp, action: string, inputs: JsonObject): Promise<JsonObject> {
  const x = inputs.x as number;
  const y = inputs.y as number;
  switch (action) {
    case "screenshot":
      return { png: (await cdp("Page.captureScreenshot", { format: "png" })).data as string };
    case "size":
      return (await evaluate(cdp, "({ width: innerWidth, height: innerHeight })")) as JsonObject;
    case "move":
      await mouse(cdp, "mouseMoved", x, y);
      return {};
    case "click":
    case "double_click":
      await clickAt(cdp, x, y, (inputs.button as string | undefined) ?? "left", action === "click" ? 1 : 2, 0);
      return {};
    case "drag": {
      const [first, ...rest] = inputs.path as { x: number; y: number }[];
      await mouse(cdp, "mouseMoved", first!.x, first!.y);
      await mouse(cdp, "mousePressed", first!.x, first!.y, { button: "left", clickCount: 1 });
      for (const p of rest) await mouse(cdp, "mouseMoved", p.x, p.y, { button: "left", buttons: 1 });
      const end = rest[rest.length - 1]!;
      await mouse(cdp, "mouseReleased", end.x, end.y, { button: "left", clickCount: 1 });
      return {};
    }
    case "scroll": {
      const notch = 100 * Number(inputs.amount ?? 5);
      const delta = ({ up: [0, -notch], down: [0, notch], left: [-notch, 0], right: [notch, 0] } as Record<string, number[]>)[inputs.direction as string]!;
      await mouse(cdp, "mouseWheel", x, y, { deltaX: delta[0]!, deltaY: delta[1]! });
      return {};
    }
    case "type":
      await cdp("Input.insertText", { text: inputs.text as string });
      return {};
    case "key":
      for (const name of (inputs.keys as string).split(/\s+/).filter(Boolean)) await pressKey(cdp, name.replace(/^(\w+)$/, (k) => SCREEN_KEYS[k.toLowerCase()] ?? k));
      return {};
    case "resize":
      await cdp("Emulation.setDeviceMetricsOverride", { width: inputs.width as number, height: inputs.height as number, deviceScaleFactor: 1, mobile: false });
      return {};
    default:
      throw new Error(`${action} isn't an action of a browser's screen`);
  }
}

/** What an element holds, marked as taken so `snapshot` blots it out from then on. */
export async function taken(cdp: Cdp, target: string): Promise<string> {
  return String(await call(cdp, await resolve(cdp, target), TAKE));
}

/** The page's host. */
export const host = (cdp: Cdp): Promise<string> => evaluate(cdp, "location.host");
