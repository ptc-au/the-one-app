#!/usr/bin/env bun
// Cross-platform release helper used by `.github/workflows/release.yml` across Linux, macOS, and Windows.
// Subcommands:
//   mcp <address> <tool> [json-args] [--upload <field>=<path>]
//   publish-release --build <build> --commit <commit> --part <edge|client> [--edge-inputs <sha>] [--ios-inputs <json: {network, build, native_inputs}>] [dir...]
//   publish-feed --address <address> [--name <productName>]
//   windows-sign <file>...
//   mac-profile --identifier <bundle id> --name <app name> --host <network host> --entitlements <file> --out-dir <dir>
//   testflight --app-dir <dir> --iphone-zip <zip> --build <build> [--jsign-out] [--force]
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const REPO = "ptc-au/the-one-app";
const TARGETS = ["linux-x86_64", "linux-aarch64", "macos-aarch64", "windows-x86_64", "android-aarch64"] as const;
const ASC_KEY_ID = "R49QVKSHMK";
const ASC_ISSUER = "2dac44a7-07fb-45f2-85a8-e7f63345f838";
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

const count = (build: string | undefined) => Number(/\+(\d+)\./.exec(build ?? "")?.[1] ?? 0);

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function deviceKeys(keyB64: string) {
  const seed = Buffer.from(keyB64.trim(), "base64");
  if (seed.length !== 32) throw new Error(`ONE_DEVICE_KEY must decode to 32 bytes, got ${seed.length}`);
  const privateKey = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });
  const pubSpki = createPublicKey(privateKey).export({ format: "der", type: "spki" }) as Buffer;
  const publicHex = pubSpki.subarray(-32).toString("hex");
  return { privateKey, publicHex };
}

async function mcpCall(address: string, tool: string, toolArgs: Record<string, unknown>, keyB64: string): Promise<any> {
  const { privateKey, publicHex } = deviceKeys(keyB64);
  const url = `${address.replace(/\/$/, "")}/mcp`;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: toolArgs } });
  const at = String(Date.now());
  const sig = sign(null, Buffer.from(`one/ask/1\n/mcp\n${at}\n${body}`), privateKey).toString("hex");
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "one-key": publicHex,
      "one-at": at,
      "one-signature": sig,
    },
    body,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`MCP ${tool} at ${address} failed (${res.status}): ${text.slice(0, 400)}`);
  const parsed = JSON.parse(text) as { result?: { isError?: boolean; structuredContent?: any; content?: Array<{ text?: string }> }; error?: { message?: string } };
  if (parsed.error) throw new Error(`MCP ${tool} error: ${parsed.error.message ?? JSON.stringify(parsed.error)}`);
  if (parsed.result?.isError) {
    throw new Error(`MCP ${tool} refused: ${parsed.result.content?.[0]?.text ?? JSON.stringify(parsed.result)}`);
  }
  return parsed.result?.structuredContent ?? parsed.result;
}

async function mcpUploadAndCall(address: string, tool: string, toolArgs: Record<string, unknown>, uploads: Array<[string, string]>, keyB64: string) {
  const args = { ...toolArgs };
  const app = tool.split("_")[0];
  for (const [field, filePath] of uploads) {
    const up = (await mcpCall(address, "upload", { app }, keyB64)) as { url: string; method?: string; headers?: Record<string, string>; upload: string };
    const bytes = readFileSync(filePath);
    const put = await fetch(up.url, {
      method: up.method ?? "PUT",
      headers: up.headers ?? {},
      body: bytes,
    });
    if (!put.ok) throw new Error(`Upload ${filePath} failed (${put.status}): ${await put.text()}`);
    args[field] = up.upload;
  }
  return mcpCall(address, tool, args, keyB64);
}

// --- Subcommand: mcp ---
async function cmdMcp(args: string[]) {
  const keyB64 = process.env.ONE_DEVICE_KEY;
  if (!keyB64) throw new Error("ONE_DEVICE_KEY is not set");
  const uploads: Array<[string, string]> = [];
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--upload") {
      const spec = args[++i];
      const eq = spec.indexOf("=");
      if (eq < 0) throw new Error(`Invalid --upload ${spec}, expected field=path`);
      uploads.push([spec.slice(0, eq), spec.slice(eq + 1)]);
    } else {
      positional.push(args[i]);
    }
  }
  const [address, tool, rawJson] = positional;
  if (!address || !tool) throw new Error("Usage: release-lib.ts mcp <address> <tool> [json-args] [--upload field=path]");
  const toolArgs = rawJson ? (JSON.parse(rawJson) as Record<string, unknown>) : {};
  const result = await mcpUploadAndCall(address, tool, toolArgs, uploads, keyB64);
  console.log(JSON.stringify(result, null, 2));
}

type Ios = Record<string, { build: string; native_inputs: string }>;

// --- Subcommand: publish-release ---
async function cmdPublishRelease(args: string[]) {
  const build = flag(args, "--build");
  const commit = flag(args, "--commit");
  const part = flag(args, "--part");
  const edgeInputs = flag(args, "--edge-inputs");
  const iosInputsRaw = flag(args, "--ios-inputs");
  const keyB64 = process.env.BUILD_SIGNING_KEY;
  if (!build || !commit || !part) throw new Error("Usage: release-lib.ts publish-release --build <build> --commit <commit> --part <edge|client> [--edge-inputs <sha>] [--ios-inputs <json>] [dir...]");
  if (!keyB64) throw new Error("BUILD_SIGNING_KEY is not set");

  const skip = new Set(["--build", "--commit", "--part", "--edge-inputs", "--ios-inputs"]);
  const dirs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (skip.has(args[i])) {
      i++;
      continue;
    }
    dirs.push(args[i]);
  }

  const gh = (ghArgs: string[]) => {
    const ran = Bun.spawnSync(["gh", ...ghArgs], { stderr: "inherit" });
    if (ran.exitCode !== 0) throw new Error(`gh ${ghArgs.slice(0, 4).join(" ")} failed`);
    return ran.stdout.toString();
  };
  const api = (...apiArgs: string[]) => gh(["api", ...apiArgs]);
  const ghRest = async (method: string, path: string, body?: unknown) => {
    const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    if (!token) throw new Error("GH_TOKEN is not set");
    const res = await fetch(`https://api.github.com/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) {
      const reqId = res.headers.get("x-github-request-id") ?? "-";
      const perms = res.headers.get("x-accepted-github-permissions") ?? "-";
      const rem = res.headers.get("x-ratelimit-remaining") ?? "-";
      throw new Error(`GitHub ${method} ${path} failed (${res.status}, req=${reqId}, perms=${perms}, rem=${rem}): ${text}`);
    }
    return text ? JSON.parse(text) : null;
  };
  const maybeApi = (...apiArgs: string[]) => {
    const ran = Bun.spawnSync(["gh", "api", ...apiArgs]);
    if (ran.exitCode === 0) return JSON.parse(ran.stdout.toString());
    const err = ran.stderr.toString();
    if (/HTTP 404\b|Not Found/.test(err)) return null;
    process.stderr.write(err);
    throw new Error(`gh api ${apiArgs[0]} failed`);
  };

  const signingKey = createPrivateKey({ key: Buffer.from(keyB64.trim(), "base64"), format: "der", type: "pkcs8" });
  const files = dirs.flatMap((dir) =>
    existsSync(dir)
      ? readdirSync(dir)
          .filter((f) => /\.(gz|exe)$/.test(f))
          .map((f) => join(dir, f))
      : [],
  );

  // Pick an unused release tag so follow-up releases on the same commit never edit an existing release.
  let tag = `${part}-v${build}`;
  for (let n = 2; ; n++) {
    const existing = maybeApi(`repos/${REPO}/releases/tags/${encodeURIComponent(tag)}`);
    if (!existing || existing.draft) break;
    tag = `${part}-v${build}-${n}`;
  }

  const at = `https://github.com/${REPO}/releases/download/${encodeURIComponent(tag)}`;
  const builds = await Promise.all(
    files.map(async (filePath) => {
      const bytes = await Bun.file(filePath).bytes();
      const file = basename(filePath);
      const match = file.match(/^(edge|one-setup|one-cli|one)-?(.*?)(\.tar\.gz|\.gz|\.exe)$/);
      if (!match) throw new Error(`Unexpected release file name: ${file}`);
      const [, what, kind] = match;
      const side = async (ext: string) => {
        const f = Bun.file(filePath.replace(/(\.tar\.gz|\.gz|\.exe)$/, ext));
        return (await f.exists()) ? (await f.text()).trim() : undefined;
      };
      const bundle = JSON.parse((await side(".bundle")) ?? "null") ?? undefined;
      const name = kind ? `${what}/${kind}` : what;
      const sha256 = sha256Hex(bytes);
      const signature = sign(null, Buffer.from(`${name} ${build} ${sha256}`), signingKey).toString("base64");
      return { path: filePath, file, what, kind, build, inputs: await side(".inputs"), bundle, sha256, signature, size: bytes.length };
    }),
  );

  const [owner, repoName] = REPO.split("/");
  const byId = (id: number) => JSON.parse(api(`repos/${REPO}/releases/${id}`));
  const readAsset = (one: { id: number }) => JSON.parse(api("-H", "Accept: application/octet-stream", `repos/${REPO}/releases/assets/${one.id}`));
  const recent = () => {
    const query =
      "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){releases(first:20,orderBy:{field:CREATED_AT,direction:DESC}){nodes{databaseId tagName isDraft publishedAt}}}}";
    const res = JSON.parse(api("graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${repoName}`));
    return res.data.repository.releases.nodes.map((r: any) => ({ id: r.databaseId, tag_name: r.tagName, draft: r.isDraft, published_at: r.publishedAt }));
  };
  const sources = (all: any[]) => {
    const current = maybeApi(`repos/${REPO}/releases/latest`);
    const out = current ? [current] : [];
    const seen = new Set(out.map(({ id }) => id));
    const add = (one: any) => {
      if (!one || seen.has(one.id)) return;
      seen.add(one.id);
      out.push(byId(one.id));
    };
    const published = all.filter((one) => !one.draft && /^(client|edge)-v/.test(one.tag_name));
    for (const prefix of ["client-v", "edge-v"]) {
      add(published.filter((one) => one.tag_name.startsWith(prefix)).sort((a, b) => count(b.tag_name) - count(a.tag_name))[0]);
    }
    if (current?.published_at) {
      const cutoff = Date.parse(current.published_at) - 60_000;
      for (const one of published) if (Date.parse(one.published_at) >= cutoff) add(one);
    }
    return out;
  };
  const readLists = (from: any[]) => {
    const lists: Record<string, Record<string, any> | null> = Object.fromEntries(TARGETS.map((t) => [t, null]));
    // What TestFlight has of each network, by its name.
    const ios: Ios = {};
    for (const source of from) {
      for (const target of TARGETS) {
        const listed = source.assets.find(({ name }: any) => name === `${target}.json`);
        if (!listed) continue;
        const list = (lists[target] ??= {});
        for (const [what, entry] of Object.entries<any>(readAsset(listed))) {
          if (what === "server-runtime" || what === "server-code") continue;
          if (!list[what] || count(entry.build) > count(list[what].build)) list[what] = entry;
        }
      }
      const iosAsset = source.assets.find(({ name }: any) => name === "ios.json");
      if (iosAsset) {
        for (const [network, entry] of Object.entries<any>(readAsset(iosAsset))) {
          if (typeof entry === "object" && entry && (!ios[network] || count(entry.build) > count(ios[network].build))) ios[network] = entry;
        }
      }
    }
    return { lists, ios };
  };

  const mergeInto = (lists: Record<string, Record<string, any> | null>, ios: Ios) => {
    const mine = new Set<string>();
    for (const { file, what, kind, build: b, inputs, bundle, sha256, signature, size } of builds) {
      const targets = kind ? [kind] : TARGETS.filter((t) => lists[t] || builds.some((other) => other.kind === t));
      for (const target of targets) {
        const list = (lists[target] ??= {});
        const was = list[what];
        if (was && count(was.build) >= count(b)) continue;
        mine.add(file);
        list[what] = { build: b, sha256, size, signature, ...(inputs && { inputs }), ...(bundle && { bundle }), link: { method: "GET", url: `${at}/${file}`, headers: {} } };
      }
    }
    let changed = mine.size > 0;
    if (edgeInputs) {
      for (const target of TARGETS) {
        if (!lists[target]) continue;
        const was = lists[target]!.edge;
        if (was && count(was.build) >= count(build)) continue;
        lists[target]!.edge = { build, inputs: edgeInputs };
        changed = true;
      }
    }
    if (iosInputsRaw) {
      const { network, build: b, native_inputs } = JSON.parse(iosInputsRaw) as { network: string; build: string; native_inputs: string };
      if (!ios[network] || count(b) >= count(ios[network].build)) {
        ios[network] = { build: b, native_inputs };
        changed = true;
      }
    }
    return { mine, changed };
  };

  let all = recent();
  let from = sources(all);
  let { lists, ios } = readLists(from);
  const { mine, changed } = mergeInto(lists, ios);

  if (!changed) {
    console.log(`${tag}: every build is published already, or a newer one is`);
    return;
  }

  // Delete any stale drafts with the same tag.
  for (const one of all) if (one.draft && one.tag_name === tag) await ghRest("DELETE", `repos/${REPO}/releases/${one.id}`);

  // Target `main` rather than an older commit SHA: GitHub requires `workflows: write` (unavailable to GITHUB_TOKEN)
  // when `target_commitish` differs from `main` under `.github/workflows/`. The tag name and manifests carry the commit.
  const draft = await ghRest("POST", `repos/${REPO}/releases`, {
    tag_name: tag,
    target_commitish: "main",
    name: tag,
    draft: true,
    body: "Edge and client builds for One App networks. Each list, `<target>.json`, names the newest build of each part.",
  });

  const out = mkdtempSync(join(tmpdir(), "release-"));
  try {
    const uploads = builds.filter(({ file }) => mine.has(file)).map(({ path }) => path);
    if (uploads.length) gh(["release", "upload", tag, ...uploads, "-R", REPO]);

    for (;;) {
      const written = TARGETS.filter((t) => lists[t]).map((t) => {
        const p = join(out, `${t}.json`);
        writeFileSync(p, JSON.stringify(lists[t], null, 2));
        return p;
      });
      if (Object.keys(ios).length) {
        const p = join(out, "ios.json");
        writeFileSync(p, JSON.stringify(ios, null, 2));
        written.push(p);
      }
      if (written.length) gh(["release", "upload", tag, ...written, "--clobber", "-R", REPO]);
      all = recent();
      const now = sources(all);
      if (now.map(({ id }) => id).join() === from.map(({ id }) => id).join()) break;
      console.log("Another release published concurrently; re-merging manifests");
      from = now;
      ({ lists, ios } = readLists(from));
      mergeInto(lists, ios);
    }

    await ghRest("PATCH", `repos/${REPO}/releases/${draft.id}`, { draft: false, make_latest: "true" });
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
  console.log(`Published ${tag}: ${[...mine, ...(edgeInputs ? ["edge"] : []), ...(iosInputsRaw ? ["ios"] : [])].join(", ")}`);
}

// --- Subcommand: publish-feed ---
async function cmdPublishFeed(args: string[]) {
  const address = flag(args, "--address");
  // The network's `productName`, which each entry carries so an app that updates in place takes a name its network changed.
  const productName = flag(args, "--name");
  // An installer's platform (`mac`, `windows-program`): publishes only its entry, which its job does as soon as its file is
  // up, as the file is served by its name and the entry before it says the file before's SHA-256.
  const only = flag(args, "--only");
  const deviceKey = process.env.ONE_DEVICE_KEY;
  const buildKey = process.env.BUILD_SIGNING_KEY;
  if (!address) throw new Error("Usage: release-lib.ts publish-feed --address <https://...> [--name <productName>]");
  if (!deviceKey) throw new Error("ONE_DEVICE_KEY is not set");
  if (!buildKey) throw new Error("BUILD_SIGNING_KEY is not set");

  const signingKey = createPrivateKey({ key: Buffer.from(buildKey.trim(), "base64"), format: "der", type: "pkcs8" });
  const signEntry = (name: string, build: string, sha256: string) => sign(null, Buffer.from(`${name} ${build} ${sha256}`), signingKey).toString("base64");

  const published = (await mcpCall(address, "software-update_installers", {}, deviceKey)) as {
    installers: Array<{ platform: string; name: string; build: string; size: number; sha256?: string }>;
  };
  const currentFeed = await fetch(`${address.replace(/\/$/, "")}/download/latest.json?${Date.now()}`)
    .then((r) => (r.ok ? (r.json() as Promise<{ platforms?: Record<string, { version?: string }> }>) : {}))
    .catch(() => ({} as { platforms?: Record<string, { version?: string }> }));

  const newerInFeed = (target: string, build: string) => {
    const existing = currentFeed.platforms?.[target]?.version;
    return existing && count(existing) > count(build) ? existing : null;
  };

  const latestTarget = async (target: string) => {
    const res = await fetch(`https://github.com/${REPO}/releases/latest/download/${target}.json?${Date.now()}`);
    if (!res.ok) throw new Error(`Failed to fetch ${target}.json from latest release (${res.status})`);
    return ((await res.json()) as Record<string, any>).one;
  };

  const publishInstalled = async (platform: string, target: string, signName: string) => {
    const row = published.installers.find((r) => r.platform === platform && r.sha256);
    if (!row || !row.sha256) {
      console.log(`update: no ${platform} with sha256 yet, skipping ${target}`);
      return;
    }
    const kept = newerInFeed(target, row.build);
    if (kept) {
      console.log(`update: keeping ${target} at ${kept} (newer than ${row.build})`);
      return;
    }
    await mcpCall(
      address,
      "software-update_publish_update",
      {
        target,
        version: row.build,
        url: `update/${row.name}`,
        sha256: row.sha256,
        signature: signEntry(signName, row.build, row.sha256),
        size: row.size,
        ...(productName ? { productName } : {}),
      },
      deviceKey,
    );
    console.log(`update: ${target} is ${row.build}`);
  };

  const publishReleased = async (ghTarget: string, feedTarget: string) => {
    const one = await latestTarget(ghTarget);
    if (!one) {
      console.log(`update: no release entry for ${ghTarget}, skipping ${feedTarget}`);
      return;
    }
    const kept = newerInFeed(feedTarget, one.build);
    if (kept) {
      console.log(`update: keeping ${feedTarget} at ${kept} (newer than ${one.build})`);
      return;
    }
    await mcpCall(
      address,
      "software-update_publish_update",
      {
        target: feedTarget,
        version: one.build,
        url: one.link.url,
        sha256: one.sha256,
        signature: one.signature,
        size: one.size,
        ...(one.bundle ? { bundle: one.bundle } : {}),
        ...(productName ? { productName } : {}),
      },
      deviceKey,
    );
    console.log(`update: ${feedTarget} is ${one.build}`);
  };

  if (!only || only === "mac") await publishInstalled("mac", "darwin-aarch64", "one/macos-aarch64");
  if (!only || only === "windows-program") await publishInstalled("windows-program", "windows-x86_64", "one/windows-x86_64");
  if (only) return;
  await publishReleased("macos-aarch64", "darwin-aarch64-program");
  await publishReleased("windows-x86_64", "windows-x86_64-program");
  await publishReleased("linux-x86_64", "linux-x86_64-program");
  await publishReleased("linux-x86_64", "linux-x86_64");
}

// --- Subcommand: windows-sign ---
async function cmdWindowsSign(files: string[]) {
  if (!files.length) throw new Error("Usage: release-lib.ts windows-sign <file.exe>...");
  const clientSecret = process.env.ARTIFACT_SIGNING_CLIENT_SECRET;
  const clientId = process.env.ARTIFACT_SIGNING_CLIENT_ID;
  const tenantId = process.env.ARTIFACT_SIGNING_TENANT_ID;
  const endpoint = process.env.ARTIFACT_SIGNING_ENDPOINT;
  const account = process.env.ARTIFACT_SIGNING_ACCOUNT;
  const profile = process.env.ARTIFACT_SIGNING_PROFILE;
  if (!clientSecret || !clientId || !tenantId || !endpoint || !account || !profile) {
    throw new Error("ARTIFACT_SIGNING_* environment variables are required");
  }
  const jsignJar = process.env.JSIGN_JAR;
  if (!jsignJar || !existsSync(jsignJar)) throw new Error("JSIGN_JAR must point to jsign.jar");

  const tokenRes = await fetch(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
      scope: "https://codesigning.azure.net/.default",
    }),
  });
  const tokenJson = (await tokenRes.json()) as { access_token?: string };
  if (!tokenRes.ok || !tokenJson.access_token) throw new Error(`Azure token request failed (${tokenRes.status})`);

  const host = endpoint.replace(/^https:\/\//, "").replace(/\/$/, "");
  const proc = Bun.spawn(
    [
      "java",
      "-jar",
      jsignJar,
      "--storetype",
      "TRUSTEDSIGNING",
      "--storepass",
      "env:WINDOWS_SIGNING_TOKEN",
      "--keystore",
      host,
      "--alias",
      `${account}/${profile}`,
      "--tsaurl",
      "http://timestamp.acs.microsoft.com",
      "--tsmode",
      "RFC3161",
      "--quiet",
      ...files,
    ],
    {
      env: { ...process.env, WINDOWS_SIGNING_TOKEN: tokenJson.access_token },
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  const code = await proc.exited;
  if (code !== 0) throw new Error(`jsign failed with exit code ${code}`);
}

/** App Store Connect's API, as the key `key` (a .p8) calls it: a path, a method and a body in, its JSON out. */
function appStoreConnect(key: string) {
  return async (path: string, method = "GET", body?: unknown) => {
    const part = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${part({ alg: "ES256", kid: ASC_KEY_ID, typ: "JWT" })}.${part({ iss: ASC_ISSUER, iat: now, exp: now + 1200, aud: "appstoreconnect-v1" })}`;
    const sig = sign("sha256", Buffer.from(unsigned), { key: createPrivateKey(key), dsaEncoding: "ieee-p1363" }).toString("base64url");
    const res = await fetch(`https://api.appstoreconnect.apple.com${path}`, {
      method,
      headers: { authorization: `Bearer ${unsigned}.${sig}`, "content-type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(`App Store Connect ${method} ${path} failed (${res.status}): ${text}`), { status: res.status, body: text });
    return text ? JSON.parse(text) : {};
  };
}

// --- Subcommand: mac-profile ---
// What a Mac app's passkeys need of its signature: Associated Domains, which a Developer ID app holds only through a
// provisioning profile (`embedded.provisionprofile`) of its bundle identifier, made here as the App Store Connect API
// allows (`MAC_APP_DIRECT`), with the bundle identifier and its capability made where there's none yet.
async function cmdMacProfile(args: string[]) {
  const [identifier, name, host, base, out] = ["--identifier", "--name", "--host", "--entitlements", "--out-dir"].map((it) => flag(args, it));
  const ascKey = process.env.ASC_API_KEY_P8;
  if (!identifier || !name || !host || !base || !out) throw new Error("Usage: release-lib.ts mac-profile --identifier <bundle id> --name <app name> --host <network host> --entitlements <file> --out-dir <dir>");
  if (!ascKey) throw new Error("ASC_API_KEY_P8 is required");
  const asc = appStoreConnect(ascKey);

  const found = await asc(`/v1/bundleIds?filter%5Bidentifier%5D=${encodeURIComponent(identifier)}&limit=200`);
  let bundle = found.data?.find((d: any) => d.attributes.identifier === identifier);
  if (!bundle) {
    bundle = (await asc("/v1/bundleIds", "POST", { data: { type: "bundleIds", attributes: { identifier, name, platform: "UNIVERSAL" } } })).data;
  }
  const capabilities = await asc(`/v1/bundleIds/${bundle.id}/bundleIdCapabilities`);
  if (!capabilities.data?.some((d: any) => d.attributes.capabilityType === "ASSOCIATED_DOMAINS")) {
    await asc("/v1/bundleIdCapabilities", "POST", {
      data: { type: "bundleIdCapabilities", attributes: { capabilityType: "ASSOCIATED_DOMAINS" }, relationships: { bundleId: { data: { type: "bundleIds", id: bundle.id } } } },
    });
  }

  const profiles = await asc(`/v1/bundleIds/${bundle.id}/profiles?limit=200`);
  // One made after the capability has Associated Domains in it.
  const active = (profiles.data ?? [])
    .map((d: any) => d.attributes)
    .filter((a: any) => a.profileType === "MAC_APP_DIRECT" && a.profileState === "ACTIVE" && Buffer.from(a.profileContent, "base64").includes("com.apple.developer.associated-domains"))
    .sort((a: any, b: any) => String(a.expirationDate).localeCompare(String(b.expirationDate)));
  let content: string | undefined = active.at(-1)?.profileContent;
  if (!content) {
    const certificates = await asc("/v1/certificates?filter%5BcertificateType%5D=DEVELOPER_ID_APPLICATION");
    const certificate = certificates.data?.[0]?.id;
    if (!certificate) throw new Error("App Store Connect has no Developer ID Application certificate");
    const made = await asc("/v1/profiles", "POST", {
      data: {
        type: "profiles",
        attributes: { name: `${identifier} Developer ID ${Date.now()}`, profileType: "MAC_APP_DIRECT" },
        relationships: { bundleId: { data: { type: "bundleIds", id: bundle.id } }, certificates: { data: [{ type: "certificates", id: certificate }] } },
      },
    });
    content = made.data.attributes.profileContent;
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "embedded.provisionprofile"), Buffer.from(content!, "base64"));

  // The entitlements it's signed with: what every Mac build has, and the app's ID and team, which the profile holds, and
  // the network's passkeys (`webcredentials:`).
  const team: string = bundle.attributes.seedId;
  const own: Record<string, string> = {
    "com.apple.application-identifier": `<string>${team}.${identifier}</string>`,
    "com.apple.developer.team-identifier": `<string>${team}</string>`,
    "com.apple.developer.associated-domains": `<array><string>webcredentials:${host}</string></array>`,
  };
  const added = Object.entries(own).map(([key, value]) => `\t<key>${key}</key>\n\t${value}\n`).join("");
  writeFileSync(join(out, "app.entitlements"), readFileSync(base, "utf8").replace("</dict>", `${added}</dict>`));
  console.log(`${team}.${identifier}`);
}

// --- Subcommand: testflight ---
async function cmdTestflight(args: string[]) {
  const appDir = flag(args, "--app-dir");
  const iphoneZip = flag(args, "--iphone-zip");
  const build = flag(args, "--build");
  const nativeHash = flag(args, "--native-hash") ?? "";
  const force = args.includes("--force");
  const ascKey = process.env.ASC_API_KEY_P8;
  const distP12 = process.env.APPLE_DISTRIBUTION_P12_B64;
  const distPw = process.env.APPLE_DISTRIBUTION_PASSWORD;
  const rcodesign = process.env.RCODESIGN || "rcodesign";
  if (!appDir || !iphoneZip || !build) throw new Error("Usage: release-lib.ts testflight --app-dir <dir> --iphone-zip <zip> --build <build> [--native-hash <sha>] [--force]");
  if (!ascKey || !distP12 || !distPw) throw new Error("ASC_API_KEY_P8, APPLE_DISTRIBUTION_P12_B64, and APPLE_DISTRIBUTION_PASSWORD are required");

  const root = resolve(import.meta.dir, "..");
  const number = Number(build.split("+")[1]?.split(".")[0] ?? 0);
  if (!number) throw new Error(`Could not extract build number from ${build}`);

  const asc = appStoreConnect(ascKey);

  const configPath = join(appDir, "tauri.conf.json");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, any>;
  const defaultId = (JSON.parse(readFileSync(join(root, "clients/app/app.json"), "utf8")) as { identifier: string }).identifier;
  const identifier: string = config.identifier || defaultId;
  const address = readFileSync(join(appDir, "address"), "utf8").trim();

  const apps = await asc(`/v1/apps?filter%5BbundleId%5D=${encodeURIComponent(identifier)}`);
  const appId: string | undefined = apps.data?.[0]?.id;
  if (!appId) throw new Error(`App Store Connect has no app for ${identifier}`);

  const latestBuilds = await asc(`/v1/builds?filter%5Bapp%5D=${appId}&sort=-version&limit=1&fields%5Bbuilds%5D=version`);
  const latestRaw: string | undefined = latestBuilds.data?.[0]?.attributes?.version;
  const latestNum = latestRaw ? Number(latestRaw.split(".")[0]) : 0;
  if (!force && latestNum >= number) {
    console.log(`TestFlight for ${identifier} already has ${latestRaw} (>= ${number})`);
    return;
  }

  const getProfile = async (bundleIdentifier: string) => {
    const bids = await asc(`/v1/bundleIds?filter%5Bidentifier%5D=${encodeURIComponent(bundleIdentifier)}`);
    const bid = bids.data?.find((d: any) => d.attributes.identifier === bundleIdentifier)?.id;
    if (!bid) throw new Error(`App Store Connect has no bundle ID ${bundleIdentifier}`);
    const profs = await asc(`/v1/bundleIds/${bid}/profiles?limit=200`);
    const active = (profs.data ?? [])
      .map((d: any) => d.attributes)
      .filter((a: any) => a.profileType === "IOS_APP_STORE" && a.profileState === "ACTIVE")
      .sort((a: any, b: any) => String(a.expirationDate).localeCompare(String(b.expirationDate)));
    let content: string | undefined = active.at(-1)?.profileContent;
    if (!content) {
      const certs = await asc("/v1/certificates?filter%5BcertificateType%5D=DISTRIBUTION");
      const certId = certs.data?.[0]?.id;
      const made = await asc("/v1/profiles", "POST", {
        data: {
          type: "profiles",
          attributes: { name: `${bundleIdentifier} App Store ${Date.now()}`, profileType: "IOS_APP_STORE" },
          relationships: {
            bundleId: { data: { type: "bundleIds", id: bid } },
            certificates: { data: [{ type: "certificates", id: certId }] },
          },
        },
      });
      content = made.data.attributes.profileContent;
    }
    if (!Buffer.from(content!, "base64").includes(`group.${identifier}`)) {
      throw new Error(`${bundleIdentifier}'s App Store profile is missing App Group group.${identifier}`);
    }
    return content!;
  };

  const appProfile = await getProfile(identifier);
  const notificationsProfile = await getProfile(`${identifier}.notifications`);
  const widgetsProfile = await getProfile(`${identifier}.widgets`);

  const work = mkdtempSync(join(tmpdir(), "testflight-"));
  try {
    const unzip = Bun.spawnSync(["unzip", "-q", resolve(iphoneZip), "-d", work], { stderr: "inherit" });
    if (unzip.exitCode !== 0) throw new Error("Failed to unzip iphone.zip");
    const appName = readdirSync(join(work, "Payload")).find((f) => f.endsWith(".app"));
    if (!appName) throw new Error("No .app found inside Payload/");
    const bundle = join(work, "Payload", appName);

    // Compile custom Assets.xcassets natively with xcrun actool on macOS if the network supplies icons.
    const iconPng = join(appDir, "icons/icon.png");
    if (existsSync(iconPng)) {
      const catalog = join(work, "catalog/Assets.xcassets");
      mkdirSync(join(work, "catalog"), { recursive: true });
      cpSync(join(root, "clients/app/gen/apple/Assets.xcassets"), catalog, { recursive: true });
      const pyIcons = `
import json, subprocess, sys
from pathlib import Path
catalog, icons = Path(sys.argv[1]), Path(sys.argv[2])
appicon = catalog / "AppIcon.appiconset"
for image in json.loads((appicon / "Contents.json").read_text())["images"]:
    if "filename" in image:
        side = round(float(image["size"].split("x")[0]) * int(image.get("scale", "1x").rstrip("x")))
        subprocess.run(["magick", str(icons / "icon.png"), "-resize", f"{side}x{side}!", "-background", "black", "-alpha", "remove", "-alpha", "off", str(appicon / image["filename"])], check=True)
mark = catalog / "Mark.imageset"
if (icons / "logo.png").exists():
    images = [{"filename": "Mark.png", "idiom": "universal"}]
    subprocess.run(["magick", str(icons / "logo.png"), "-resize", "336x336", str(mark / "Mark.png")], check=True)
    if (icons / "logo-dark.png").exists():
        images.append({"filename": "Mark-dark.png", "idiom": "universal", "appearances": [{"appearance": "luminosity", "value": "dark"}]})
        subprocess.run(["magick", str(icons / "logo-dark.png"), "-resize", "336x336", str(mark / "Mark-dark.png")], check=True)
    (mark / "Contents.json").write_text(json.dumps({"images": images, "info": {"author": "xcode", "version": 1}}, indent=2))
`;
      const iconProc = Bun.spawnSync(["python3", "-I", "-c", pyIcons, catalog, join(appDir, "icons")], { stderr: "inherit" });
      if (iconProc.exitCode !== 0) throw new Error("Failed to resize iOS icons");
      const minOs = Bun.spawnSync(["python3", "-I", "-c", 'import plistlib, sys; print(plistlib.load(open(sys.argv[1], "rb"))["MinimumOSVersion"])', join(bundle, "Info.plist")]).stdout.toString().trim();
      const actoolOut = join(work, "actool-out");
      mkdirSync(actoolOut, { recursive: true });
      const actool = Bun.spawnSync(
        [
          "xcrun",
          "actool",
          catalog,
          "--compile",
          actoolOut,
          "--platform",
          "iphoneos",
          "--minimum-deployment-target",
          minOs,
          "--app-icon",
          "AppIcon",
          "--target-device",
          "iphone",
          "--target-device",
          "ipad",
          "--output-partial-info-plist",
          join(work, "partial.plist"),
        ],
        { stderr: "inherit" },
      );
      if (actool.exitCode !== 0) throw new Error("xcrun actool failed");
      cpSync(actoolOut, bundle, { recursive: true });
      console.log(`Compiled custom asset catalog for ${identifier}`);
    }

    writeFileSync(join(bundle, "embedded.mobileprovision"), Buffer.from(appProfile, "base64"));
    writeFileSync(join(bundle, "PlugIns/Notifications.appex/embedded.mobileprovision"), Buffer.from(notificationsProfile, "base64"));
    writeFileSync(join(bundle, "PlugIns/Widgets.appex/embedded.mobileprovision"), Buffer.from(widgetsProfile, "base64"));
    writeFileSync(join(bundle, "network"), JSON.stringify({ address }));

    const pyPatch = `
import json, plistlib, sys
from pathlib import Path
bundle, identifier, config, work = Path(sys.argv[1]), sys.argv[2], json.loads(Path(sys.argv[3]).read_text()), Path(sys.argv[4])
links = config.get("plugins", {}).get("deep-link", {}).get("mobile", [])
schemes = [s for l in links for s in ([l["scheme"]] if isinstance(l["scheme"], str) else l["scheme"])]
domains = [f"{kind}:{l['host']}" for l in links if "host" in l for kind in ["webcredentials"] + ["applinks"] * bool(l.get("appLink"))]

def edit(p, fn):
    info = plistlib.loads(p.read_bytes())
    fn(info)
    p.write_bytes(plistlib.dumps(info, fmt=plistlib.FMT_BINARY))

def app(info):
    info["CFBundleIdentifier"] = identifier
    info["AppGroup"] = f"group.{identifier}"
    if "productName" in config:
        info["CFBundleDisplayName"] = config["productName"]
    own = [s for k in info.get("CFBundleURLTypes", []) for s in k.get("CFBundleURLSchemes", [])]
    wanted = list(dict.fromkeys(own + [s for s in schemes if s not in ("http", "https")]))
    info["CFBundleURLTypes"] = [{"CFBundleURLName": f"{identifier}.one", "CFBundleURLSchemes": wanted}]

def ext(name):
    def fn(info):
        info["CFBundleIdentifier"] = f"{identifier}.{name}"
        info["AppGroup"] = f"group.{identifier}"
        if "productName" in config:
            info["AppName"] = config["productName"]
    return fn

def entitlements(target, out_name, doms):
    prof = (target / "embedded.mobileprovision").read_bytes()
    granted = plistlib.loads(prof[prof.index(b"<?xml"):prof.index(b"</plist>") + 8])["Entitlements"]
    # The app and its extensions share one keychain group for the device key (core/client/src/key.rs).
    # The profile's own is a wildcard, which a signature cannot hold, and the first group listed is where new items go.
    granted["keychain-access-groups"] = [f"{granted['com.apple.developer.team-identifier']}.{identifier}"]
    granted.pop("com.apple.developer.associated-domains", None)
    if doms:
        granted["com.apple.developer.associated-domains"] = doms
    (work / out_name).write_bytes(plistlib.dumps(granted))

edit(bundle / "Info.plist", app)
entitlements(bundle, "app.entitlements", domains)
for eb in (bundle / "PlugIns").glob("*.appex"):
    n = eb.stem.lower()
    edit(eb / "Info.plist", ext(n))
    entitlements(eb, f"{n}.entitlements", [])
`;
    const patch = Bun.spawnSync(["python3", "-I", "-c", pyPatch, bundle, identifier, configPath, work], { stderr: "inherit" });
    if (patch.exitCode !== 0) throw new Error("Failed to patch iOS Info.plist / entitlements");

    const p12Path = join(work, "distribution.p12");
    const pwPath = join(work, "distribution.password");
    writeFileSync(p12Path, Buffer.from(distP12.trim(), "base64"), { mode: 0o600 });
    writeFileSync(pwPath, distPw, { mode: 0o600 });

    const rcodeSign = (extra: string[]) => {
      const p = Bun.spawnSync([rcodesign, "-C", "/dev/null", "sign", "--p12-file", p12Path, "--p12-password-file", pwPath, ...extra], { stderr: "pipe", stdout: "pipe" });
      if (p.exitCode !== 0) {
        process.stderr.write(p.stderr.toString());
        throw new Error(`rcodesign failed for ${extra.at(-1)}`);
      }
    };
    for (const ext of readdirSync(join(bundle, "PlugIns")).filter((f) => f.endsWith(".appex"))) {
      const lower = ext.replace(/\.appex$/, "").toLowerCase();
      rcodeSign(["--entitlements-xml-file", join(work, `${lower}.entitlements`), join(bundle, "PlugIns", ext)]);
    }
    rcodeSign(["--entitlements-xml-file", join(work, "app.entitlements"), "--exclude", "PlugIns/**", bundle]);
    rmSync(p12Path, { force: true });
    rmSync(pwPath, { force: true });

    const ipa = join(work, "app.ipa");
    const zipIpa = Bun.spawnSync(["python3", "-I", "-m", "zipfile", "-c", ipa, "Payload"], { cwd: work, stderr: "inherit" });
    if (zipIpa.exitCode !== 0) throw new Error("Failed to create app.ipa");

    // Check existing non-failed uploads for this build number to avoid ITMS-90189 duplicate rejections.
    const existingUploads = await asc(`/v1/apps/${appId}/buildUploads?filter%5BcfBundleVersion%5D=${number}&limit=50`);
    const activeUploads = (existingUploads.data ?? []).filter((u: any) => u.attributes?.state?.state !== "FAILED");
    if (activeUploads.length > 0) {
      console.log(`Apple already has an active upload of ${number} for ${identifier}`);
      return;
    }

    console.log(`Uploading ${number} (${build}) as ${identifier} (${Math.round(statSync(ipa).size / 1_000_000)} MB)`);
    let uploadId: string;
    try {
      const created = await asc("/v1/buildUploads", "POST", {
        data: {
          type: "buildUploads",
          attributes: { cfBundleShortVersionString: String(number), cfBundleVersion: String(number), platform: "IOS" },
          relationships: { app: { data: { type: "apps", id: appId } } },
        },
      });
      uploadId = created.data.id;
    } catch (error: any) {
      if (error?.status === 409) {
        console.log(`TestFlight already accepted build ${number} for ${identifier} (409)`);
        return;
      }
      throw error;
    }

    const ipaBytes = readFileSync(ipa);
    const fileRes = await asc("/v1/buildUploadFiles", "POST", {
      data: {
        type: "buildUploadFiles",
        attributes: { fileName: "app.ipa", fileSize: ipaBytes.length, uti: "com.apple.ipa", assetType: "ASSET" },
        relationships: { buildUpload: { data: { type: "buildUploads", id: uploadId } } },
      },
    });
    const fileId: string = fileRes.data.id;
    const ops: Array<{ method: string; url: string; offset: number; length: number; requestHeaders: Array<{ name: string; value: string }> }> =
      fileRes.data.attributes.uploadOperations;

    await Promise.all(
      ops.map(async (op) => {
        const headers: Record<string, string> = {};
        for (const h of op.requestHeaders) headers[h.name] = h.value;
        const slice = ipaBytes.subarray(op.offset, op.offset + op.length);
        const put = await fetch(op.url, { method: op.method, headers, body: slice });
        if (!put.ok) throw new Error(`ASC part upload failed (${put.status})`);
      }),
    );

    const md5 = createHash("md5").update(ipaBytes).digest("hex");
    await asc(`/v1/buildUploadFiles/${fileId}`, "PATCH", {
      data: {
        type: "buildUploadFiles",
        id: fileId,
        attributes: { uploaded: true, sourceFileChecksums: { file: { hash: md5, algorithm: "MD5" } } },
      },
    });

    for (;;) {
      const check = await asc(`/v1/buildUploads/${uploadId}`);
      const state = check.data.attributes.state as { state: string; errors?: unknown[]; warnings?: Array<{ code: string; description: string }> };
      if (state.state === "COMPLETE") {
        for (const w of state.warnings ?? []) console.log(`Apple warning ITMS-${w.code}: ${w.description}`);
        console.log(`Uploaded ${number} (${build}) for ${identifier} to TestFlight`);
        break;
      }
      if (state.state === "FAILED") {
        throw new Error(`Apple rejected ${identifier} build ${number}: ${JSON.stringify(state.errors)}`);
      }
      await Bun.sleep(15_000);
    }

    if (nativeHash) {
      const hash = createHash("sha256").update(nativeHash).update(appProfile).update(notificationsProfile).update(widgetsProfile).digest("hex");
      console.log(`IOS_INPUTS=${hash}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// --- Subcommand: testflight-milestone ---
async function cmdTestflightMilestone(args: string[]) {
  const appDir = flag(args, "--app-dir");
  const ascKey = process.env.ASC_API_KEY_P8;
  if (!appDir) throw new Error("Usage: release-lib.ts testflight-milestone --app-dir <dir>");
  if (!ascKey) throw new Error("ASC_API_KEY_P8 is required");

  const root = resolve(import.meta.dir, "..");
  const asc = appStoreConnect(ascKey);

  const config = JSON.parse(readFileSync(join(appDir, "tauri.conf.json"), "utf8")) as Record<string, any>;
  const defaultId = (JSON.parse(readFileSync(join(root, "clients/app/app.json"), "utf8")) as { identifier: string }).identifier;
  const identifier: string = config.identifier || defaultId;
  const address = readFileSync(join(appDir, "address"), "utf8").trim();

  const apps = await asc(`/v1/apps?filter%5BbundleId%5D=${encodeURIComponent(identifier)}`);
  const appId: string | undefined = apps.data?.[0]?.id;
  if (!appId) throw new Error(`App Store Connect has no app for ${identifier}`);

  let latest: any;
  for (;;) {
    const builds = await asc(`/v1/builds?filter%5Bapp%5D=${appId}&sort=-uploadedDate&limit=1&fields%5Bbuilds%5D=version,processingState`);
    latest = builds.data?.[0];
    if (latest && latest.attributes?.processingState !== "PROCESSING") break;
    await Bun.sleep(15_000);
  }
  if (latest.attributes?.processingState !== "VALID") {
    throw new Error(`Apple did not accept build ${latest.attributes?.version} (${latest.attributes?.processingState})`);
  }

  const groupsRes = await asc(`/v1/apps/${appId}/betaGroups?limit=200`);
  const external = (groupsRes.data ?? []).filter((g: any) => !g.attributes?.isInternalGroup);
  if (external.length !== 1) {
    throw new Error(`Expected 1 external beta group for ${identifier}, found ${external.length}`);
  }
  const group = external[0];
  await asc(`/v1/betaGroups/${group.id}/relationships/builds`, "POST", { data: [{ type: "builds", id: latest.id }] });

  const existingReview = await asc(`/v1/builds/${latest.id}/betaAppReviewSubmission`);
  if (existingReview.data) {
    console.log(`${latest.attributes.version} is already in ${group.attributes.name}'s beta review`);
  } else {
    await asc("/v1/betaAppReviewSubmissions", "POST", {
      data: { type: "betaAppReviewSubmissions", attributes: {}, relationships: { build: { data: { type: "builds", id: latest.id } } } },
    });
    console.log(`Submitted ${latest.attributes.version} to beta review for ${group.attributes.name}`);
  }

  const updated = await asc(`/v1/betaGroups/${group.id}`, "PATCH", {
    data: { type: "betaGroups", id: group.id, attributes: { publicLinkEnabled: true } },
  });
  const link: string = updated.data.attributes.publicLink;
  if (process.env.ONE_DEVICE_KEY) {
    const current = (await callMcp(address, "software-update_installers", {})) as { testflight?: string };
    if (current.testflight !== link) {
      await callMcp(address, "software-update_set_testflight_link", { link });
    }
  }
  console.log(`TestFlight public link: ${link}`);
}

const [cmd, ...rest] = process.argv.slice(2);
switch (cmd) {
  case "mcp":
    await cmdMcp(rest);
    break;
  case "publish-release":
    await cmdPublishRelease(rest);
    break;
  case "publish-feed":
    await cmdPublishFeed(rest);
    break;
  case "windows-sign":
    await cmdWindowsSign(rest);
    break;
  case "mac-profile":
    await cmdMacProfile(rest);
    break;
  case "testflight":
    await cmdTestflight(rest);
    break;
  case "testflight-milestone":
    await cmdTestflightMilestone(rest);
    break;
  default:
    throw new Error(`Unknown subcommand ${cmd ?? "(none)"}. Expected: mcp | publish-release | publish-feed | windows-sign | mac-profile | testflight | testflight-milestone`);
}
