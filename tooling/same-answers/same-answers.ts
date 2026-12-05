// Checks that an app gives the same answers after it's rewritten as before: plays an app's corpus of calls against a
// build of it, saves the answers, and diffs two sets of them. Run with node (24 or later):
//
//     node tooling/same-answers/same-answers.ts weights
//         reads how many times each tool is called on the personal and PTC networks (`one`/`ptc greptimedb sql`) into weights.json.
//     node tooling/same-answers/same-answers.ts generate <app> --home <ONE_HOME of a network with the app>
//         makes corpus/<app>.json from the app's tool schemas, as corpus/<app>.ts says. The corpus is kept, so a build is played the same calls.
//     node tooling/same-answers/same-answers.ts run <app> <label> [--generate true]
//         starts a new local network (`tooling/network`), sets it up for the app (a fake Google, other apps it requires), plays
//         corpus/<app>.json and saves the answers in answers/<label>/<app>.json, then stops the network.
//     node tooling/same-answers/same-answers.ts seed <app> <network folder>
//         puts into a network's emulated Google the mail Gmail's corpus is played against (`run` does this itself).
//     node tooling/same-answers/same-answers.ts play <app> <label> --home <ONE_HOME>
//         plays the corpus against a network that's already running, such as one the rewritten app is deployed to.
//         With `--url <address>/mcp` instead, against a server that answers MCP over HTTP as `_meta.as` says (the V8 runtime's `serve`).
//     node tooling/same-answers/same-answers.ts diff <app> <label> <label>
//         the differences between two sets of answers, once what legitimately differs is made the same (lib/normalize.ts); exit status 1 if any.
//         `--apps a,b,...` compares only what's about those apps, for a server that runs only some of a network's apps.
//
// `run` and `play` take `--bin <path of one>` (default: target/debug/one, which `tooling/network` builds),
// `--claims <checkout of Claims's repo>` and `--one-apps <checkout of drevantonder/one-apps>` (for AI Gateway, which Claims requires).
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "./lib/mcp.ts";
import { Builder } from "./lib/generate.ts";
import { differences, normalize, only } from "./lib/normalize.ts";
import { play } from "./lib/play.ts";
import { seedGmail } from "./lib/seed-gmail.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const [command, ...rest] = process.argv.slice(2);
const flags = Object.fromEntries(rest.flatMap((word, i) => (word.startsWith("--") ? [[word.slice(2), rest[i + 1]]] : [])));
const positional = rest.filter((word, i) => !word.startsWith("--") && !rest[i - 1]?.startsWith("--"));
const bin = resolve(flags.bin ?? join(root, "target/debug/one"));
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const write = (path: string, value: unknown) => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, JSON.stringify(value, null, 1) + "\n"));
const answersAt = (label: string, app: string) => join(here, "answers", label, `${app}.json`);

// What an app's corpus needs in the network before it plays.
async function seed(app: string, folder: string) {
  if (app === "gmail") await seedGmail(read(join(folder, "outside.json")).rewrite["https://gmail.googleapis.com/"], read(join(folder, "client/network")).address);
}

async function generateCorpus(app: string, home: string) {
  const client = await new Client(bin, { ONE_HOME: home, ONE_AS: "owner" }).start();
  const tools = (await client.tools()).filter((tool) => tool.name.startsWith(`${app}_`));
  client.stop();
  const { generate } = await import(`./corpus/${app}.ts`);
  const weights = existsSync(join(here, "weights.json")) ? read(join(here, "weights.json"))[app] ?? {} : {};
  write(join(here, "corpus", `${app}.json`), generate(new Builder(app, 1), tools, weights));
}

if (command === "weights") {
  const apps = ["agent-board", "claims", "gmail"];
  const weights: Record<string, Record<string, number>> = Object.fromEntries(apps.map((app) => [app, {}]));
  for (const cli of ["one", "ptc"]) {
    const sql = `select "span_attributes.one.app" app, "span_attributes.one.tool" tool, count(*) c from opentelemetry_traces where "span_attributes.one.app" in (${apps.map((app) => `'${app}'`).join(",")}) and "span_attributes.one.tool" is not null group by 1,2`;
    const rows = JSON.parse(execFileSync(cli, ["greptimedb", "sql", "--sql", sql], { encoding: "utf8", env: { ...process.env, ONE_HOME: undefined, ONE_AS: undefined, ONE_SUBJECT: undefined } })).results[0].rows;
    for (const [app, tool, count] of rows) weights[app][`${app}_${tool}`] = (weights[app][`${app}_${tool}`] ?? 0) + count;
  }
  write(join(here, "weights.json"), weights);
} else if (command === "generate") {
  await generateCorpus(positional[0], resolve(flags.home));
} else if (command === "seed") {
  await seed(positional[0], resolve(positional[1]));
} else if (command === "play") {
  const [app, label] = positional;
  write(answersAt(label, app), await play(read(join(here, "corpus", `${app}.json`)), bin, flags.home && resolve(flags.home), flags.url));
} else if (command === "run") {
  const [app, label] = positional;
  const folder = join(homedir(), ".local/state/same-answers", app);
  const network = (...args: string[]) => {
    const done = spawnSync(join(root, "tooling/network"), args, { stdio: "inherit", cwd: root });
    if (done.status) throw new Error(`tooling/network ${args.join(" ")} failed`);
  };
  rmSync(folder, { recursive: true, force: true });
  network("start", folder);
  try {
    const home = join(folder, "client");
    const deploy = (name: string, source: string, path: string) =>
      execFileSync(bin, ["deploy", "--name", name, "--from", JSON.stringify({ source: resolve(source), path })], { env: { ...process.env, ONE_HOME: home, ONE_AS: "owner", ONE_SUBJECT: "network" }, stdio: "inherit" });
    if (app === "gmail" || app === "claims" || app === "google-account") network("google", folder);
    if (app === "claims") {
      deploy("ai-gateway", flags["one-apps"] ?? join(homedir(), "one-apps"), "apps/ai-gateway");
      deploy("claims", flags.claims, "apps/claims");
    }
    await seed(app, folder);
    if (flags.generate !== undefined) await generateCorpus(app, home);
    write(answersAt(label, app), await play(read(join(here, "corpus", `${app}.json`)), bin, home));
  } finally {
    network("stop", folder);
    rmSync(folder, { recursive: true, force: true });
  }
} else if (command === "diff") {
  const [app, a, b] = positional;
  const [was, now] = [a, b].map((label) => read(answersAt(label, app)));
  const ids = [new Map<string, number>(), new Map<string, number>()];
  const found: string[] = [];
  // `--apps a,b`: only what's about those apps, where one side runs only them.
  const apps = flags.apps && new Set<string>(flags.apps.split(","));
  const kept = (answer: unknown) => (apps ? only(answer, apps) : answer);
  for (const [index, answer] of was.answers.entries()) {
    const other = now.answers[index];
    for (const line of differences(normalize(kept(answer.answer), ids[0]), normalize(kept(other?.answer), ids[1]))) found.push(`step ${index} ${answer.tool} (as ${answer.as}) ${line}`);
  }
  if (was.answers.length !== now.answers.length) found.push(`${was.answers.length} answers against ${now.answers.length}`);
  console.log(found.slice(0, Number(flags.show ?? 40)).join("\n") || "the same");
  if (found.length) console.log(`${found.length} differences in ${was.answers.length} answers (the first is the cause: ids are numbered as they first appear, so one more or fewer shifts the rest)`);
  process.exit(found.length ? 1 : 0);
} else throw new Error("same-answers.ts weights | generate <app> | run <app> <label> | play <app> <label> | diff <app> <label> <label>");
