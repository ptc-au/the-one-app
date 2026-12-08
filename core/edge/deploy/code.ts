// An app's deployed code, as the network's bucket keeps it (the Rust deploy writes it, `serve/deploy.rs`, and
// `serve/listed.rs` says where): the listing `network/deployed/<owner>/<name>` names the build that's live
// (`code`, `<commit>.<generation>`), and `<owner>/apps/<name>/commits/<commit>/<generation>/` keeps its `source.zip`
// and its `build.zip`: `build.json`, its server code under `server/` (esbuild's output, named for its source,
// `server/index.ts`) and its page under `client/`. A build never changes, so a Worker reads it once.
import { unzipSync } from "fflate";
import { list, read } from "../bucket.ts";

/** What a listing says, as `ship.ts` writes it. */
export type Listing = {
  generation: number;
  code: string;
  trusted: boolean;
  from: { source?: string; commit?: string; tree?: string | null; at?: number; dirty?: boolean } | null;
  /** Built on the machine of whoever deployed it, not by the edge. */
  local?: boolean;
};

/** What the network keys an app by (its tools' prefix, its Actors, its data under `own/`): its name where the network owns it, else
 * its owner's kind, name and its own name joined by `_` (`users_alice_notes`). A name has no `_`, so the network's apps keep their
 * names and two owners' apps of a name never meet; a `.` in a user's name, which an id has none of, becomes `_` too. */
export const idOf = (owner: string, name: string) => (owner === "network" ? name : `${owner.replace("/", "_").replaceAll(".", "_")}_${name}`);

/** An app's name, from its `id` and its `owner`. */
export const nameOf = (owner: string, id: string) => (owner === "network" ? id : id.slice(owner.length + 1));

/** Where everything of `owner`'s app `name` at `code` (`<commit>.<generation>`) is kept, ending in `/` (`listed::kept`). */
export function kept(owner: string, name: string, code: string): string {
  const at = code.lastIndexOf(".");
  if (at < 0) throw new Error("its code isn't <commit>.<generation>");
  return `${owner}/apps/${name}/commits/${code.slice(0, at)}/${code.slice(at + 1)}/`;
}

/** Whose app `id` is, by the listings: `network/deployed/<owner>/<name>` whose `idOf` it is, with a version. */
export async function ownerOf(env: Env, id: string): Promise<string | null> {
  for (const key of await list(env, "network/deployed/")) {
    const [owner, name] = [key.slice("network/deployed/".length, key.lastIndexOf("/")), key.slice(key.lastIndexOf("/") + 1)];
    if (idOf(owner, name) !== id) continue;
    if ((await listing(env, owner, name))?.generation !== undefined) return owner;
  }
  return null;
}

/** The listing of `owner`'s app `name`, or null where there's none. A read that fails throws. */
export async function listing(env: Env, owner: string, name: string): Promise<Listing | null> {
  const bytes = await read(env, `network/deployed/${owner}/${name}`);
  if (!bytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as Listing;
  } catch {
    // Older builds left records here that aren't listings (personal network, 8 Dec: one reading "network/plu…"),
    // and every call naming that app failed when this threw; they read as no listing.
    return null;
  }
}

/** The files of a build kept as a zip, by path. */
export type Files = Record<string, Uint8Array>;

/** Bounded isolate cache of unzipped immutable builds (settled values only, never cross-request Promises). */
const buildsCache = new Map<string, Files>();
const BUILDS_CACHE_MAX = 16;

/** Loads and unzips `<owner>/apps/<name>/commits/<commit>/<generation>/build.zip` from R2 (cached in isolate). */
export async function build(env: Env, owner: string, name: string, code: string): Promise<Files | null> {
  const key = `${kept(owner, name, code)}build.zip`;
  const cached = buildsCache.get(key);
  if (cached) {
    buildsCache.delete(key);
    buildsCache.set(key, cached);
    return cached;
  }
  const zip = await read(env, key);
  if (!zip) return null;
  const files = unzipSync(zip);
  if (buildsCache.size >= BUILDS_CACHE_MAX) {
    const oldest = buildsCache.keys().next().value;
    if (oldest !== undefined) buildsCache.delete(oldest);
  }
  buildsCache.set(key, files);
  return files;
}

/** The app's server code as a Dynamic Worker takes it: `server/index.ts` (esbuild's output) as its main module
 * `index.js`, and its `.wasm` files as modules by name. A `.worker.ts` entry isn't one here. */
export function modules(files: Files): Record<string, string | { wasm: ArrayBuffer }> {
  const modules: Record<string, string | { wasm: ArrayBuffer }> = {};
  for (const [path, bytes] of Object.entries(files)) {
    if (path.endsWith(".wasm")) modules[path.replace(/^server\//, "")] = { wasm: bytes.slice().buffer as ArrayBuffer };
    else if (path === "server/index.ts") modules["index.js"] = new TextDecoder().decode(bytes);
  }
  return modules;
}
