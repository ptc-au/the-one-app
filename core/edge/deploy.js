// Deploys a built edge (`bun edge.js build <folder>`, which bundles this beside it) from where it's
// built, as the network's deployer's Workflow does from a release (`deployer/deploy.ts`, which both run):
//
//     bun deploy.js https://<the network's address> [--allow-downgrade] [--until <ms since 1970>]
//
// with the network's Cloudflare token in CLOUDFLARE_API_TOKEN. A network's first deploy is made so, by its owner, which
// gives each Worker the secrets in a file `secrets` beside its `wrangler.jsonc`, if it has one (`edge.js deploy`), such
// as the edge's keys to the bucket, and lets the network's address into the bucket's presigned links (CORS).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { parseEnv } from "node:util";
import { deploy } from "./deployer/deploy.ts";

const here = import.meta.dir;
const [address, ...flags] = process.argv.slice(2);
const usage = "bun deploy.js https://<address> [--allow-downgrade] [--until <ms since 1970>]";
const allowDowngrade = flags.includes("--allow-downgrade");
const untilAt = flags.indexOf("--until");
const until = untilAt < 0 ? Infinity : Number(flags[untilAt + 1]);
const unknown = flags.filter((flag, at) => flag !== "--allow-downgrade" && (untilAt < 0 || (at !== untilAt && at !== untilAt + 1)));
if (!address || unknown.length || Number.isNaN(until)) throw new Error(`${usage}: not ${process.argv.slice(2).join(" ")}`);
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) throw new Error("No Cloudflare token: CLOUDFLARE_API_TOKEN isn't set");
const at = new URL(address);
// It stops at its end of time, wherever it is: a step that started before it may not end by it.
if (until !== Infinity) setTimeout(() => process.exit(1), until - 30_000 - Date.now()).unref();

/** The build's files under `prefix`, from the folder it's built in. */
const files = async (/** @type {string} */ prefix) => {
  /** @type {Map<string, Uint8Array>} */
  const found = new Map();
  const walk = (/** @type {string} */ path) => {
    const full = `${here}/${path}`;
    if (!existsSync(full)) return;
    if (statSync(full).isDirectory()) for (const entry of readdirSync(full)) walk(`${path.replace(/\/$/, "")}/${entry}`);
    else found.set(path, readFileSync(full));
  };
  walk(prefix);
  return found;
};
const secrets = async (/** @type {string} */ name) => {
  const file = `${here}/workers/${name}/secrets`;
  return existsSync(file) ? /** @type {Record<string, string>} */ (parseEnv(readFileSync(file, "utf8"))) : {};
};

// A browser fetches the large files a tool answers with a link to, and sends one it's given, by R2's presigned links
// from the network's address (`clients/web/host.js`), which R2 allows only where the bucket says so (CORS).
/** @type {{name: string, kind: string}[]} */
const workers = JSON.parse(readFileSync(`${here}/workers.json`, "utf8")).workers;
const bucket = (await secrets(workers.find(({ kind }) => kind === "edge")?.name ?? "")).BUCKET;
if (bucket) {
  const name = new URL(bucket).pathname.slice(1);
  const zone = await (await fetch(`https://api.cloudflare.com/client/v4/zones?name=${at.hostname.split(".").slice(-2).join(".")}`, { headers: { authorization: `Bearer ${token}` } })).json();
  const cors = await fetch(`https://api.cloudflare.com/client/v4/accounts/${zone.result[0].account.id}/r2/buckets/${name}/cors`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ rules: [{ allowed: { origins: [at.origin], methods: ["GET", "PUT"], headers: ["*"] }, maxAgeSeconds: 3600 }] }),
  });
  if (!cors.ok) throw new Error(`The bucket ${name} didn't take its CORS rules (${cors.status}), so nothing was deployed`);
}

const { why } = await deploy({ address: at.origin, token, until, allowDowngrade, bucket: process.env.BUCKET, files, secrets }, async (name, run) => {
  console.log(name);
  return run();
});
if (why) {
  console.error(why);
  process.exit(1);
}
console.log(`The edge at ${at.host} is deployed`);
