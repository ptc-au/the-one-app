// An app's deployed code, as the network's bucket keeps it (the Rust deploy writes it, `serve/deploy.rs`, and
// `serve/listed.rs` says where): the listing `network/deployed/<owner>/<name>` names the build that's live
// (`code`, `<commit>.<generation>`), and `<owner>/apps/<name>/commits/<commit>/<generation>/` keeps its `source.zip`
// and its `build.zip`: `build.json`, its server code under `server/` (esbuild's output, named for its source,
// `server/index.ts`) and its page under `client/`. A build never changes, so a Worker reads it once.
import { unzipSync } from "fflate";
import { blobAt, keysAt } from "../network.ts";

/** What a listing says, as `go_live` writes it. */
export type Listing = { generation: number; code: string; trusted: boolean; from: { source?: string; commit?: string } | null };

/** Where everything of `owner`'s app `name` at `code` (`<commit>.<generation>`) is kept, ending in `/` (`listed::kept`). */
export function kept(owner: string, name: string, code: string): string {
  const at = code.lastIndexOf(".");
  if (at < 0) throw new Error("its code isn't <commit>.<generation>");
  return `${owner}/apps/${name}/commits/${code.slice(0, at)}/${code.slice(at + 1)}/`;
}

/** Whose app `name` is, by the listings: `network/deployed/<owner>/<name>`, the owner of the first with a version
 * (`Server::found`'s own order is the caller's, here there's one owner per name). */
export async function ownerOf(env: Env, name: string): Promise<string | null> {
  for (const key of await keysAt(env, "network/deployed/")) {
    const [owner, other] = [key.slice("network/deployed/".length, key.lastIndexOf("/")), key.slice(key.lastIndexOf("/") + 1)];
    if (other !== name) continue;
    if ((await listing(env, owner, name))?.generation !== undefined) return owner;
  }
  return null;
}

/** The listing of `owner`'s app `name`, or null where there's none. */
export async function listing(env: Env, owner: string, name: string): Promise<Listing | null> {
  const bytes = await blobAt(env, `network/deployed/${owner}/${name}`);
  if (!bytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as Listing;
  } catch {
    return null;
  }
}

/** The files of a build kept as a zip, by path. */
export type Files = Record<string, Uint8Array>;

/** The files of `owner`'s app `name` at `code`, from its `build.zip`: null where it isn't kept (an app deployed
 * before builds were kept is built by the first server that loads it). */
export async function build(env: Env, owner: string, name: string, code: string): Promise<Files | null> {
  const zip = await blobAt(env, `${kept(owner, name, code)}build.zip`);
  return zip ? unzipSync(zip) : null;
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
