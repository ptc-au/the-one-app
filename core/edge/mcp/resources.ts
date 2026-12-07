// MCP's `resources/list` and the UI library's files, as the edge lists them (all-Workers step 5): each app's built page and what it loads
// (`ui://<app>/<ui>/client/<path>`), its first screen an MCP App's page with its name, icon, category and whether it's trusted, and the UI library every page
// imports by name (`ui://ui/<code>/client/solid.js`, at `/ui/client/` of the network's address). A client finds a page's version, and the edge an app's files, only by
// what's listed here. An app's files are its build's (`build.zip`'s `client/`), and what's beside them, its source's (`source.zip`).
import { unzipSync } from "fflate";
import { read as stored } from "../bucket.ts";
import { build, kept, type Files } from "../deploy/code.ts";
import type { Built } from "../deploy/deploy.ts";

type Json = any;

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer | Uint8Array) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (data: Uint8Array) => hex(await crypto.subtle.digest("SHA-256", data));

const EXTENSIONS: Record<string, string> = {
  html: "text/html;profile=mcp-app", map: "application/json", js: "text/javascript", css: "text/css", json: "application/json", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", ico: "image/x-icon", wasm: "application/wasm", woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf", mp3: "audio/mpeg", wav: "audio/wav",
  ogg: "audio/ogg", mp4: "video/mp4", webm: "video/webm", txt: "text/plain", ts: "video/mp2t", md: "text/markdown",
};

/** What a client is told a file is: a page is an MCP App's. */
export const kind = (path: string) => EXTENSIONS[path.split(".").pop() ?? ""] ?? "application/octet-stream";

/** Whether a page loads `path`: pages, scripts, stylesheets, the style tables, pictures, sounds, videos and fonts; never TypeScript source or a source map. */
const loaded = (path: string) => !path.endsWith(".ts") && (["html", "js", "css", "json"].includes(path.split(".").pop() ?? "") || ["image/", "audio/", "video/", "font/"].some((k) => kind(path).startsWith(k)));

/** The UI library's build, as the edge's assets hold it: each file by its path and SHA-256, its id (a hash of them, as an app's code names its version) and the runtime version a page needs. */
async function library(env: Env): Promise<{ code: string; files: [string, string][]; runtime: number | null }> {
  const got = await env.ASSETS.fetch("https://assets.invalid/page/update.signed.json");
  const update = got.ok ? (JSON.parse((await got.json<{ update: string }>()).update) as { ui?: Record<string, string>; runtime?: number }) : {};
  const files = Object.entries(update.ui ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
  const all = await sha256(encoder.encode(files.map(([path, hash]) => `${path}\0${hash}\n`).join("")));
  return { code: all, files, runtime: update.runtime ?? null };
}

/** Cached `resources/list` entries per immutable app build (settled arrays only, never cross-request Promises). */
const listings = new Map<string, Json[]>();
const LISTINGS_MAX = 200;

/** The files of the source an app was deployed from. */
async function sourceOf(env: Env, app: Built, only?: string): Promise<Files | null> {
  const zip = await stored(env, `${kept(app.owner, app.name, app.code)}source.zip`);
  return zip ? (only ? unzipSync(zip, { filter: (f) => f.name === only }) : unzipSync(zip)) : null;
}

async function listed(env: Env, app: Built, runtime: number | null): Promise<Json[]> {
  const files = await build(env, app.owner, app.name, app.code);
  if (!files) return [];
  const out: Json[] = [];
  const first = app.routes.find((r) => r.file.replace(/\.[^./]*$/, "").split("/").filter((part) => part !== "index").join("/") === "");
  for (const path of Object.keys(files).filter((p) => p.startsWith("client/") && loaded(p)).sort()) {
    const uri = `ui://${app.id}/${app.ui}/${path}`;
    if (path === "client/index.html") {
      const meta: Json = { trusted: app.trusted, runtimeVersion: runtime };
      if (typeof first?.category === "string") meta.category = first.category;
      // Its menu bar extra (`menuBarExtra`): a computer's client puts its one-colour icon in the menu bar, the
      // notification area or a panel, and opens this page under it.
      const extra = app.described?.app.menuBarExtra;
      if (typeof extra?.icon === "string" && !extra.icon.includes("..")) {
        const data = (await sourceOf(env, app, extra.icon))?.[extra.icon];
        if (data) meta.menuBarExtra = { icon: `data:${kind(extra.icon)};base64,${data.toBase64()}` };
      }
      const src = app.icon ?? null;
      out.push({ uri, name: app.described?.app.title, mimeType: kind(path), icons: src ? [{ src }] : [], _meta: meta });
    } else {
      out.push({ uri, name: path, mimeType: kind(path).replace(";profile=mcp-app", "") });
    }
  }
  return out;
}

/** `resources/list`: the UI library's files, then the built page and what it loads of each app that runs for whoever asks (`apps`). */
export async function list(env: Env, apps: Built[]): Promise<Json[]> {
  const lib = await library(env);
  const out: Json[] = lib.files.filter(([path]) => path.startsWith("client/") && loaded(path)).map(([path]) => ({ uri: `ui://ui/${lib.code}/${path}`, name: path, mimeType: kind(path) }));
  const each = await Promise.all(
    apps.filter((app) => app.ui !== "").map(async (app) => {
      const id = `${app.id}@${app.code}@${env.VERSION}`;
      const known = listings.get(id);
      if (known) return known;
      const value = await listed(env, app, lib.runtime);
      if (listings.size >= LISTINGS_MAX) listings.clear();
      listings.set(id, value);
      return value;
    }),
  );
  return [...out, ...each.flat()];
}

/** What a file is as `resources/read` gives it: its text, or its bytes as base64. */
function contents(uri: string, data: Uint8Array, path: string): Json {
  const out: Json = { uri, mimeType: kind(path) };
  try {
    out.text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    out.blob = base64(data);
  }
  return out;
}

const base64 = (data: Uint8Array) => {
  let out = "";
  for (let at = 0; at < data.length; at += 0x8000) out += String.fromCharCode(...data.subarray(at, at + 0x8000));
  return btoa(out);
};

/** Bounded isolate cache of immutable icon contents keyed by `ui://icons/<sha256>/...` (settled values only). */
const iconsCache = new Map<string, Json>();
const ICONS_CACHE_MAX = 100;

/** What's at `uri`, of the UI library or of an app that runs for whoever asks (`apps`), or `null` where there's nothing. */
export async function read(env: Env, uri: string, apps: Built[]): Promise<Json | null> {
  if (uri.startsWith("ui://icons/")) {
    const cached = iconsCache.get(uri);
    if (cached) return cached;
    const app = apps.find((a) => a.icon === uri);
    const path = app?.described?.app.icon;
    if (!app || typeof path !== "string" || path.includes("..")) return null;
    const data = (await sourceOf(env, app, path))?.[path];
    if (!data) return null;
    const matched = contents(uri, data, path);
    if (iconsCache.size >= ICONS_CACHE_MAX) iconsCache.clear();
    iconsCache.set(uri, matched);
    return matched;
  }
  const rest = uri.startsWith("ui://") ? uri.slice("ui://".length) : null;
  if (rest === null) return null;
  const [app, ui, ...parts] = rest.split("/");
  const path = parts.join("/");
  if (!app || !ui || !path || path.includes("..")) return null;
  if (app === "ui") {
    const lib = await library(env);
    if (ui !== lib.code || !lib.files.some(([p]) => p === path)) return null;
    const got = await env.ASSETS.fetch(`https://assets.invalid/ui/${path}`);
    return got.ok ? contents(uri, new Uint8Array(await got.arrayBuffer()), path) : null;
  }
  // An App Store app's pages aren't served until it's trusted (`Server::entrypoints`), and only its pages: their build, or the files beside them (a section's icon).
  const served = apps.find((a) => a.id === app && a.ui === ui && a.trusted);
  if (!served || !path.startsWith("client/")) return null;
  const files = await build(env, served.owner, served.name, served.code);
  const data = files?.[path] ?? (await sourceOf(env, served, path))?.[path];
  return data ? contents(uri, data, path) : null;
}
