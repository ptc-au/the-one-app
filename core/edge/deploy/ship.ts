// Deploying an app, as the network's edge does it (all-Workers step 5): the repo is read and the app built in the network's
// sandbox (`build.ts`), then its source and its build are kept in the bucket
// (`<owner>/apps/<name>/commits/<commit>/<generation>/`: `source.zip` and `build.zip`, `code.ts`) and its listing is written
// over the one this read (`network/deployed/<owner>/<name>`), which makes it live for the servers that load it. A server decides
// whose app it is and whether the person may (`core/runtime/src/serve/deploy.rs`), as it does for every tool. An app that
// doesn't build, or whose code doesn't load, says why before it's listed, so the version already running stays.
import { strFromU8, unzipSync } from "fflate";
import { list, put, read } from "../bucket.ts";
import { readBlob, writeBlob } from "../network.ts";
import { asked, describe } from "../actor/actor.ts";
import { Job, Refused, alone } from "./build.ts";
import { build as readBuild, kept, listing, type Files, type Listing } from "./code.ts";

/** What a server decided of a deploy: the app `name` for `subject`, from `from` (a repo, a commit or ref, and the app's folder),
 * `trusted` or not, with the repo as a git bundle (base64) where it's one of the network's. With `newer`, only where the repo has a
 * commit newer than the one `from` names. */
export type Deploy = { name: string; subject: string; from: From; trusted: boolean; newer: boolean; bundle: string | null };

/** Where an app was deployed from, as its listing says it. */
export type From = { source?: string; ref?: string | null; commit?: string | null; path?: string | null; root?: string | null; fork?: string };

/** What the sandbox read of a repo: the app's files as a zip, and where they're from. */
type Source = { zip: Uint8Array; from: From; commit: string };

/** The apps the network lists, which an app imports code from beside its own (`../../google-account/server/google.ts`). */
type Listed = { name: string; owner: string; code: string }[];

/** The source of an app an app imports from, by its name, or none where there's no such app. */
type Resolve = (name: string) => Promise<Uint8Array | null>;

/** The source of the apps `listed` names, as the bucket keeps it. */
const kept_ = (env: Env, listed: Listed): Resolve => async (name) => {
  const app = listed.find((app) => app.name === name);
  return app ? read(env, `${kept(app.owner, app.name, app.code)}source.zip`) : null;
};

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
  const bundle = deploy.bundle === null ? null : Uint8Array.fromBase64(deploy.bundle);
  await job.write(`${job.folder}/job.json`, new TextEncoder().encode(JSON.stringify({ name: deploy.name, from: deploy.from, trusted: deploy.trusted, bundle: bundle !== null, others })));
  if (bundle) await job.write(`${job.folder}/bundle`, bundle);
  await job.step("fetch");
  const { from, commit } = JSON.parse(strFromU8((await job.read("from.json"))!)) as { from: From; commit: string };
  return { zip: (await job.read("source.zip"))!, from, commit };
}

/** The apps `files`, an app's source, imports code from beside its own: those `resolve` finds that a relative import that leaves its folder names, and what each of them imports. */
async function siblings(resolve: Resolve, files: Record<string, Uint8Array>, own: string): Promise<Map<string, Uint8Array>> {
  const found = new Map<string, Uint8Array>();
  const todo = [files];
  while (todo.length) {
    for (const bytes of Object.values(todo.pop()!)) {
      for (const [, name] of new TextDecoder().decode(bytes).matchAll(/\.\.\/\.\.\/([a-z][a-z0-9-]*)\//g)) {
        if (name === own || found.has(name)) continue;
        const zip = await resolve(name!);
        if (!zip) continue;
        found.set(name!, zip);
        todo.push(unzipSync(zip, { filter: (f) => /\.(ts|tsx|js|jsx|mjs)$/.test(f.name) }));
      }
    }
  }
  return found;
}

/** Builds `source` as the app `name`, checks its code loads, keeps it in the bucket and lists it for `subject` over the listing read as `was`. */
async function finish(env: Env, job: Job, resolve: Resolve, deploy: Deploy, source: Source): Promise<{ code: string; commit: string }> {
  const { name, subject, trusted } = deploy;
  const key = `network/deployed/${subject}/${name}`;
  const was = await readBlob(env, key);
  const before = was ? (JSON.parse(was.text) as Listing) : null;
  const generation = (before?.generation ?? 0) + 1;
  const code = `${source.commit}.${generation}`;
  const files = unzipSync(source.zip, { filter: (f) => /\.(ts|tsx|js|jsx|mjs)$/.test(f.name) });
  const others = await siblings(resolve, files, name);
  await job.write(`${job.folder}/source.zip`, source.zip);
  await job.write(`${job.folder}/job.json`, new TextEncoder().encode(JSON.stringify({ name, code, siblings: [...others.keys()] })));
  if (others.size) await job.must("the job's folder", `mkdir -p ${job.folder}/siblings`);
  for (const [other, zip] of others) await job.write(`${job.folder}/siblings/${other}.zip`, zip);
  try {
    await job.step("build");
  } catch (error) {
    if (error instanceof Refused) throw refuse(`${name} wasn't deployed: ${error.message}`);
    throw new Error(`${name} wasn't deployed: ${(error as Error).message}`);
  }
  const archive = (await job.read("build.zip"))!;
  const built: Files = unzipSync(archive);
  try {
    await describe(env, name, code, built);
  } catch (error) {
    throw refuse(`${name} wasn't deployed: ${(error as Error).message}`);
  }
  const at = kept(subject, name, code);
  await put(env, `${at}source.zip`, source.zip);
  await put(env, `${at}build.zip`, archive);
  const body = JSON.stringify({ generation, code, trusted, from: source.from, before: before?.code ?? null });
  if (!(await writeBlob(env, key, body, was?.tag ?? null))) throw refuse(`${name} was deployed by someone else while this was building. Deploy it again.`);
  return { code, commit: source.commit };
}

/** Tells the network's active server what's listed now, which loads it; one that can't be reached is told nothing, and reads it as it starts. */
async function told(env: Env): Promise<void> {
  await asked(env, "one/listings", {}, { app: "deploy", subject: null, actor: null }).catch((error) => console.log(`the servers weren't told of a deploy: ${error}`));
}

/** `deploy` and `apps_update`: builds the app a server decided and lists it, then has the servers load it. */
export function deploy(env: Env, listed: Listed, tools: Uint8Array, call: Deploy): Promise<{ code: string; commit: string }> {
  return alone(async () => {
    const job = new Job(env, crypto.randomUUID());
    await job.start();
    await job.tools(tools);
    await job.make();
    try {
      const source = await clone(env, job, call);
      if (call.newer) {
        const was = await listing(env, call.subject, call.name);
        if (was?.from?.commit === source.commit) throw refuse(`${call.name} is up to date: ${call.from.source} has nothing newer.`);
      }
      const done = await finish(env, job, kept_(env, listed), call, source);
      await told(env);
      return done;
    } finally {
      await job.clear();
    }
  });
}

/** What a listing says of where an app is from, as the core's decision reads it. */
export type CoreListed = { kind: "absent" | "nocommit" | "other" } | { kind: "core"; commit: string };

/** Deploys for the network each app of the core's repo at `short` that's behind it, as a release of the core is a release of its apps. */
export function core(env: Env, listed: Listed, tools: Uint8Array, short: string, known: Record<string, CoreListed>): Promise<{ deployed: string[]; failed: Record<string, string> }> {
  return alone(async () => {
    const job = new Job(env, crypto.randomUUID());
    await job.start();
    await job.tools(tools);
    await job.make();
    try {
      await job.write(`${job.folder}/job.json`, new TextEncoder().encode(JSON.stringify({ short, listed: known })));
      try {
        await job.step("core");
      } catch (error) {
        throw error instanceof Refused ? error : new Error(`The core's apps weren't taken to ${short}: ${(error as Error).message}`);
      }
      const { behind } = JSON.parse(strFromU8((await job.read("behind.json"))!)) as { commit: string; behind: Record<string, From> };
      const deployed: string[] = [];
      const failed: Record<string, string> = {};
      for (const [name, from] of Object.entries(behind)) {
        // Each built in a folder of its own, so one that fails leaves nothing in the next's.
        const app = new Job(env, crypto.randomUUID());
        try {
          await app.make();
          const zip = await job.read(`apps/${name}.zip`);
          if (!zip) throw new Error("its source wasn't read");
          // An app of the core imports from another of it, whether that one is listed yet or is behind with it.
          const resolve: Resolve = async (other) => (await job.read(`apps/${other}.zip`)) ?? (await kept_(env, listed)(other));
          await finish(env, app, resolve, { name, subject: "network", from, trusted: true, newer: false, bundle: null }, { zip, from, commit: from.commit! });
          deployed.push(name);
        } catch (error) {
          failed[name] = (error as Error).message;
        } finally {
          await app.clear();
        }
      }
      if (deployed.length) await told(env);
      return { deployed, failed };
    } finally {
      await job.clear();
    }
  });
}
