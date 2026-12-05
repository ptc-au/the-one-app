// What the network's deployer runs in its Container (`deployer.ts`), with Bun, as `bun -e`: deploys the edge of the
// build `BUILD` to the network at `ADDRESS`, as `deploy.js` does, until `UNTIL` (ms since 1970). The edge is the one in
// the core's release of that build (`server-code`, whose `edge/` `tooling/release` packs), taken only as the platform
// signed it (`RELEASE_KEY`), as `one` takes a build: a server of the network has no part in it.
//
// It answers on port 8080 with how it's going, `{ended, why}`, which the deployer asks, and ends once `deploy.js` has
// and the deployer has heard it ended, and any image it pushes for the fallback server's apps is pushed (`registry.js`),
// which outlives the deploy.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";

const { BUILD, UNTIL, ADDRESS, RELEASES, RELEASE_KEY } = process.env;
/** @type {{ended: boolean, why?: string}} */
let said = { ended: false };
let heard = false;
const server = Bun.serve({
  port: 8080,
  fetch: () => {
    heard ||= said.ended;
    return Response.json(said);
  },
});

/** Runs `command` in `cwd`, in a process group of its own (as `deploy.js` stops its own group at its end of time), saying what it says, and gives its exit status and what it said. */
function run(/** @type {string[]} */ command, /** @type {string} */ cwd) {
  return new Promise((resolve) => {
    const child = spawn(command[0], command.slice(1), { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (/** @type {Buffer} */ chunk) => {
        output += chunk;
        process.stdout.write(chunk);
      });
    child.on("close", (/** @type {number | null} */ code) => resolve({ code, output }));
  });
}

/** Why it failed, from what it said: the error Bun says it threw, as its last line is only Bun's version, or else its last line. */
const why = (/** @type {string} */ output) => {
  const lines = output.trim().split("\n");
  return [...lines].reverse().find((line) => line.trimStart().startsWith("error: "))?.trimStart().slice("error: ".length) ?? lines.at(-1) ?? "it said nothing";
};

try {
  const listed = await fetch(`${RELEASES}/linux-x86_64.json?${Date.now()}`);
  if (!listed.ok) throw new Error(`The core's release didn't answer (${listed.status})`);
  const code = (await listed.json())["server-code"];
  if (code?.build !== BUILD) throw new Error(`The core's release has ${code?.build ?? "no server-code"}, not ${BUILD}: a newer build's deploy follows`);
  const fetched = await fetch(code.link.url);
  const bytes = new Uint8Array(await fetched.arrayBuffer());
  const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const key = await crypto.subtle.importKey("raw", Buffer.from(RELEASE_KEY ?? "", "hex"), "Ed25519", false, ["verify"]);
  const signed = await crypto.subtle.verify("Ed25519", key, Buffer.from(code.signature, "base64"), new TextEncoder().encode(`server-code ${BUILD} ${sha256}`));
  if (!fetched.ok || sha256 !== code.sha256 || !signed) throw new Error(`The core's release of ${BUILD} isn't as the platform signed it, so nothing was deployed`);
  mkdirSync("/deploy", { recursive: true });
  await Bun.write("/deploy/server-code.tar.gz", bytes);
  const unpacked = await run(["tar", "-xzf", "server-code.tar.gz", "./edge"], "/deploy");
  if (unpacked.code !== 0) throw new Error(`The edge of ${BUILD} didn't unpack: ${why(unpacked.output)}`);
  const installed = await run([process.execPath, "install", "--frozen-lockfile"], "/deploy/edge");
  if (installed.code !== 0) throw new Error(`Wrangler didn't install: ${why(installed.output)}`);
  const deployed = await run([process.execPath, "deploy.js", `${ADDRESS}/`, "--until", `${UNTIL}`], "/deploy/edge");
  said = deployed.code === 0 ? { ended: true } : { ended: true, why: why(deployed.output) };
} catch (error) {
  console.error(error);
  said = { ended: true, why: error instanceof Error ? error.message : String(error) };
}

// An app's image `deploy.js` pushes (`registry.js`) is pushed by a process of its own, which says its PID in a file.
const pushing = () =>
  readdirSync("/tmp")
    .filter((file) => /^one-app-image-.*\.pid$/.test(file) && existsSync(`/tmp/${file}`))
    .some((file) => {
      try {
        return process.kill(Number(readFileSync(`/tmp/${file}`, "utf8")), 0);
      } catch {
        return false;
      }
    });
while (pushing()) await Bun.sleep(5_000);
// Until the deployer has asked after it ended, so it hears how it went before the Container stops (or its time is up).
while (!heard && Date.now() < Number(UNTIL)) await Bun.sleep(500);
await server.stop();
process.exit(0);
