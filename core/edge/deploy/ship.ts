// Deploying an app, as the network's edge does it: the app is built where it's deployed from (`clients/cli/src/local.rs`), in
// the release's run for the core's apps (`edge.js`), or in the network's sandbox (`build.ts`) where that has no machine,
// then its source and its build are kept in the bucket
// (`<owner>/apps/<name>/commits/<commit>/<generation>/`: `source.zip` and `build.zip`, `code.ts`) and its listing is written
// over the one this read (`network/deployed/<owner>/<name>`), which makes it live for the servers that load it. A server decides
// whose app it is and whether the person may (`core/runtime/src/serve/deploy.rs`), as it does for every tool. An app that
// doesn't build, or whose code doesn't load, says why before it's listed, so the version already running stays.
import { strFromU8, unzipSync } from "fflate";
import { list, put, remove } from "../bucket.ts";
import { readBlob, writeBlob } from "../network.ts";
import { describe } from "../actor/actor.ts";
import { moveApp } from "../actor/move-app.ts";
import { Job, Refused } from "./build.ts";
import { idOf, kept, listing, type Files, type Listing } from "./code.ts";

/** What a server decided of a deploy: the app `name` for `subject`, from `from` (a repo, a commit or ref, and the app's folder),
 * `trusted` or not, with the repo's remote URL and read token where it's one of the network's. With `newer`, only where the repo has a
 * commit newer than the one `from` names. */
export type Deploy = { name: string; subject: string; from: From; trusted: boolean; newer: boolean; remote?: string | null; token?: string | null };

/** Where an app was deployed from, as its listing says it. */
export type From = { source?: string; ref?: string | null; commit?: string | null; path?: string | null; root?: string | null; fork?: string; dirty?: boolean; tree?: string | null; at?: number };

/** What the sandbox read of a repo: the app's files as a zip, and where they're from. */
export type Source = { zip: Uint8Array; from: From; commit: string };

const refuse = (message: string) => new Refused(message);

/** The git repo a deploy's `from` names, written one way however it was given: `owner/repo` for GitHub's, as `one deploy` takes it. */
export function repoOf(from: { source?: string } | null | undefined): string | null {
  const source = from?.source?.toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "");
  return source === undefined ? null : source.replace(/^(https?:\/\/|ssh:\/\/git@|git@)github\.com[/:]/, "");
}

/** Reads the repo `deploy.from` names, in the sandbox. */
async function clone(env: Env, job: Job, deploy: Deploy): Promise<Source> {
  const keys = await list(env, "network/deployed/");
  const read = await Promise.all(
    keys.map(async (key) => {
      const [owner, name] = [key.slice("network/deployed/".length, key.lastIndexOf("/")), key.slice(key.lastIndexOf("/") + 1)];
      return { artifact: `${owner}/apps/${name}`, from: (await listing(env, owner, name))?.from };
    }),
  );
  const others = read.flatMap(({ artifact, from }) => (from ? [{ artifact, from }] : []));
  await job.write(
    `${job.folder}/job.json`,
    new TextEncoder().encode(JSON.stringify({ name: deploy.name, from: deploy.from, trusted: deploy.trusted, remote: deploy.remote ?? null, token: deploy.token ?? null, others })),
  );
  await job.step("fetch");
  const { from, commit } = JSON.parse(strFromU8((await job.read("from.json"))!)) as { from: From; commit: string };
  return { zip: (await job.read("source.zip"))!, from, commit };
}

/** The listing of the same app under an owner other than `subject`, where the app moved to `subject`: the same app deployed from the same source. More than one is refused. */
async function listedElsewhere(env: Env, name: string, subject: string, source: string | undefined): Promise<{ owner: string; key: string } | null> {
  const owners: string[] = [];
  for (const key of await list(env, "network/deployed/")) {
    const at = key.lastIndexOf("/");
    if (at <= 0 || key.slice(at + 1) !== name) continue;
    const owner = key.slice("network/deployed/".length, at);
    if (owner === subject) continue;
    const read = await listing(env, owner, name);
    if (typeof read?.generation !== "number" || read.from?.source !== source) continue;
    owners.push(owner);
  }
  if (owners.length > 1) throw refuse(`${name} is listed under ${owners.join(" and ")} from the same source, so its data can't be told which is its own; move it with apps_move`);
  return owners.length === 0 ? null : { owner: owners[0]!, key: `network/deployed/${owners[0]}/${name}` };
}

/** Checks the built `archive` of `source`, the app `name`, loads, keeps both in the bucket and lists it for `subject` over the listing read as `was`. `built` makes the archive, given the build's `code`. */
async function finish(env: Env, deploy: Deploy, source: Source, built: (code: string) => Promise<Uint8Array>, local: boolean): Promise<{ code: string; commit: string }> {
  const { name, subject, trusted } = deploy;
  const key = `network/deployed/${subject}/${name}`;
  const was = await readBlob(env, key);
  const before = was ? (JSON.parse(was.text) as Listing) : null;
  const generation = (before?.generation ?? 0) + 1;
  const code = `${source.commit}.${generation}`;
  const archive = await built(code);
  const files: Files = unzipSync(archive);
  try {
    await describe(env, idOf(subject, name), code, files);
  } catch (error) {
    throw refuse(`${name} wasn't deployed: ${(error as Error).message}`);
  }
  const at = kept(subject, name, code);
  await put(env, `${at}source.zip`, source.zip);
  await put(env, `${at}build.zip`, archive);
  const body = JSON.stringify({ generation, code, trusted, from: source.from, before: before?.code ?? null, local });
  if (!(await writeBlob(env, key, body, was?.tag ?? null))) throw refuse(`${name} was deployed by someone else while this was building. Deploy it again.`);
  // An app deployed again for another owner is the same app: its Actors go with it, so no data stays under the old id.
  // Only where this owner had no listing at all: a second deploy of its own app is an update, not a move.
  const elsewhere = was === null ? await listedElsewhere(env, name, subject, source.from.source) : null;
  if (elsewhere) {
    try {
      await moveApp(env, { owner: elsewhere.owner, name }, { owner: subject, name, code });
      await remove(env, elsewhere.key);
    } catch (error) {
      throw refuse(`${name} is live, but its data stayed under ${elsewhere.owner}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { code, commit: source.commit };
}

/** Builds `source`, the app `deploy.name`, in the job's sandbox. */
const sandboxed = (job: Job, name: string, source: Source) => async (code: string) => {
  await job.write(`${job.folder}/source.zip`, source.zip);
  await job.write(`${job.folder}/job.json`, new TextEncoder().encode(JSON.stringify({ name, code })));
  try {
    await job.step("build");
  } catch (error) {
    if (error instanceof Refused) throw refuse(`${name} wasn't deployed: ${error.message}`);
    throw new Error(`${name} wasn't deployed: ${(error as Error).message}`);
  }
  return (await job.read("build.zip"))!;
};

/** `deploy` and `apps_update`: builds the app and lists it in the bucket. */
export async function deploy(env: Env, tools: Uint8Array, call: Deploy): Promise<{ code: string; commit: string }> {
  // An untrusted app is built in a sandbox of its own, taken away after.
  const job = new Job(env, crypto.randomUUID(), !call.trusted);
  try {
    await job.start();
    await job.tools(tools);
    await job.make();
    const source = await clone(env, job, call);
    if (call.newer) {
      const was = await listing(env, call.subject, call.name);
      if (was?.from?.commit === source.commit) throw refuse(`${call.name} is up to date: ${call.from.source} has nothing newer.`);
    }
    return await finish(env, call, source, sandboxed(job, call.name, source), false);
  } finally {
    if (call.trusted) await job.clear();
    else await job.remove().catch((error) => console.error(`${call.name}'s build sandbox wasn't removed: ${(error as Error).message}`));
  }
}

/** An app built on the machine of whoever deploys it, `build` of the source `zip` read at `commit`, for `call` to list. */
export async function deployBuilt(env: Env, call: Deploy, source: Source, build: Uint8Array): Promise<{ code: string; commit: string }> {
  return finish(env, call, source, async () => build, true);
}

/** What a listing says of where an app is from, as the core's decision reads it. */
export type CoreListed = { kind: "absent" | "nocommit" | "other" } | { kind: "core"; commit: string; tree?: string | null; at?: number };

/** What `edge.js` built of the core's apps for this edge: the commit, and each app's `from`, beside its `source.zip` and `build.zip` at `core-apps/<name>/`. */
export type CoreApps = { commit: string; apps: Record<string, From> };

/** The core's apps in `index` that the network's listings are behind, by name: not another repo's, not the same commit, the same files, or a newer commit. */
export function behind(index: CoreApps, known: Record<string, CoreListed>): string[] {
  return Object.keys(index.apps).filter((name) => {
    const listed = known[name] ?? { kind: "absent" };
    if (listed.kind === "other") return false;
    if (listed.kind !== "core") return true;
    const from = index.apps[name]!;
    return !(listed.commit === from.commit || (listed.tree && listed.tree === from.tree) || (listed.at !== undefined && from.at !== undefined && listed.at > from.at));
  });
}

/** Lists for the network each app of the core that `behind` says is, as a release of the core is a release of its apps. */
export async function core(env: Env, index: CoreApps, known: Record<string, CoreListed>): Promise<{ deployed: string[]; failed: Record<string, string> }> {
  const deployed: string[] = [];
  const failed: Record<string, string> = {};
  for (const name of behind(index, known)) {
    try {
      const get = async (file: string) => {
        const got = await env.ASSETS.fetch(`https://assets.invalid/core-apps/${name}/${file}`);
        if (!got.ok) throw new Error(`its ${file} isn't in this edge`);
        return new Uint8Array(await got.arrayBuffer());
      };
      const from = index.apps[name]!;
      await finish(env, { name, subject: "network", from, trusted: true, newer: false }, { zip: await get("source.zip"), from, commit: from.commit! }, () => get("build.zip"), false);
      deployed.push(name);
    } catch (error) {
      failed[name] = (error as Error).message;
    }
  }
  return { deployed, failed };
}
