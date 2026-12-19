// Model check for the Vault's `/vault/fetch` edge route (`core/edge/vault/fetch.ts`).
// Runs the real production `vaultFetch` against an adversarial outside world (unregistered devices, forged/borrowed
// signatures, concurrent grant revocation, disallowed hosts, redirects, OAuth 401/invalid_grant, and chunk-split secret
// echoes, a server replaying a person's bound call for another use, a network replaying a request, someone leaving a
// group while their device uses its item, a member signing for another) across every interleaving `tooling/explore` explores.
//
//   bun tooling/explore/explore.ts core/edge/vault/checks/fetch.ts

import { step, type Scenario } from "../../../../tooling/explore/explore.ts";
import { vaultFetch, type OpenedResult, type VaultFetchDeps, type VaultFetchRequest } from "../fetch.ts";

const SERVER_KEY = "s".repeat(64);
const ALICE_DEV = "a".repeat(64);
const BOB_DEV = "b".repeat(64);
const MALLORY_DEV = "m".repeat(64);
const ROGUE_KEY = "f".repeat(64);
const EDGE_KEY = "e".repeat(64);

const ALICE_ITEM = "users/alice/made/vault/a1";
const NETWORK_ITEM = "network/made/vault/n1";
const GROUP_ITEM = "groups/team/made/vault/g1";
/** SHA-256 of no bytes, as a bound call names a request with no body. */
const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const SECRET_VAL = "sk-live-super-secret-token-98765";
const REFRESH_VAL = "rt-refresh-secret-54321";
const NEW_ACCESS = "at-fresh-access-token-11111";
const NEW_REFRESH = "rt-rotated-refresh-22222";

interface FetchWorld {
  now: number;
  grants: Set<string>;
  sealed: Map<string, { artifact: string; field: string; value: string; hosts: string[] }>;
  upstreamCalls: { url: string; method: string; auth: string | null; body: string | null }[];
  oauthCalls: { url: string; form: Record<string, string> }[];
  apiRejectsFirstToken: boolean;
  oauthInvalidGrant: boolean;
  /** Who is in groups/team now, as a server says it (`permissions_members`). */
  team: Set<string>;
  /** What's spent at the edge (`WHO.spent`). */
  spent: Set<string>;
  /** Requests sent so far, which names each one's nonce unless a request has its own. */
  sent: number;
  /** What the edge said in telemetry, by name. */
  said: string[];
  deps: VaultFetchDeps;
}

/** The world being explored, whose `said` is what the edge says in telemetry (`console.log`, as Workers Logs takes it). */
let current: FetchWorld | undefined;
const log = console.log;
console.log = (...line: unknown[]) => {
  const name = typeof line[0] === "string" && line[0].startsWith('{"telemetry"') ? JSON.parse(line[0]).telemetry.name : undefined;
  if (name) current?.said.push(name);
  else log(...line);
};

function makeWorld(opts?: { granted?: boolean; apiRejectsFirstToken?: boolean; oauthInvalidGrant?: boolean }): FetchWorld {
  const sealed = new Map<string, { artifact: string; field: string; value: string; hosts: string[] }>([
    ["seal:alice:key", { artifact: ALICE_ITEM, field: "api_key", value: SECRET_VAL, hosts: ["api.example.com"] }],
    ["seal:alice:at", { artifact: ALICE_ITEM, field: "access_token", value: SECRET_VAL, hosts: ["api.example.com", "oauth.example.com"] }],
    ["seal:alice:rt", { artifact: ALICE_ITEM, field: "refresh_token", value: REFRESH_VAL, hosts: ["api.example.com", "oauth.example.com"] }],
    ["seal:net:key", { artifact: NETWORK_ITEM, field: "api_key", value: SECRET_VAL, hosts: ["api.example.com"] }],
    ["seal:team:key", { artifact: GROUP_ITEM, field: "api_key", value: SECRET_VAL, hosts: ["api.example.com"] }],
  ]);

  const world: FetchWorld = {
    now: 1_700_000_000_000,
    grants: new Set(opts?.granted ? [ALICE_ITEM, NETWORK_ITEM] : []),
    sealed,
    upstreamCalls: [],
    oauthCalls: [],
    apiRejectsFirstToken: opts?.apiRejectsFirstToken ?? false,
    oauthInvalidGrant: opts?.oauthInvalidGrant ?? false,
    team: new Set(["users/alice", "users/bob"]),
    spent: new Set(),
    sent: 0,
    said: [],
    deps: null as unknown as VaultFetchDeps,
  };

  const deviceOwner: Record<string, string> = {
    [ALICE_DEV]: "users/alice",
    [BOB_DEV]: "users/bob",
    [MALLORY_DEV]: "users/mallory",
  };
  const networkOwners = new Set(["users/alice"]);
  const browsers: Record<string, string> = { "browser-bob": "users/bob" };

  world.deps = {
    BUILDING: false,
    now: () => world.now,
    NETWORK: {
      servers: async () => [SERVER_KEY],
      verifiedKey: async (_url, headers, _body) => headers["one-key"] ?? null,
      unsigned: async () => Response.json({ error: "unsigned" }, { status: 401 }),
      // A server answers `permissions_members` acting for the device the edge names: its members, or a refusal to
      // someone not in the group.
      forward: async (message) => {
        const { params } = JSON.parse(message);
        await step(`members:${params.arguments.of}`, { reads: ["team"] });
        const who = deviceOwner[params._meta.device] ?? browsers[params._meta.device];
        if (params.name !== "permissions_members" || params.arguments.of !== "groups/team") return null;
        const answer = world.team.has(who)
          ? { result: { structuredContent: { members: [...world.team].sort() } } }
          : { result: { isError: true, content: [{ text: `${who} isn't in groups/team, so doesn't see who is.` }] } };
        return { answer: JSON.stringify({ jsonrpc: "2.0", id: 1, ...answer }) };
      },
    },
    WHO: {
      vaultOpened: async (artifact, field, sealedTok, signed): Promise<OpenedResult> => {
        await step(`vaultOpened:${artifact}:${field}`, { reads: [`grant:${artifact}`] });
        const rec = world.sealed.get(sealedTok);
        if (!rec || rec.artifact !== artifact || rec.field !== field) {
          return { error: `That isn't ${field} of that item, sealed to this edge.` };
        }
        const owner = artifact.split("/made/vault/")[0];
        // As `asking` in `core/edge/sign-in/signed.ts` has it.
        let why: string | null = null;
        let said: { signer?: { who: string; device: string }; uses?: unknown[]; call?: string } = {};
        if (signed === undefined || signed === null) {
          why = "nothing a device signed says it was asked";
        } else {
          const s = signed as { by?: string; at?: number; forged?: boolean; nonce?: string; uses?: unknown[]; who?: string; device?: string };
          if (s.forged || !s.by) {
            why = "nothing a device signed says it was asked";
          } else if (typeof s.at === "number" && Math.abs(world.now - s.at) > 15 * 60_000) {
            why = "it was signed too long ago";
          } else {
            const bound = Array.isArray(s.uses) && typeof s.nonce === "string" ? { uses: s.uses, call: `${s.by}/${s.nonce}` } : {};
            const signer = s.by === EDGE_KEY && s.who && s.device ? { who: s.who, device: s.device } : deviceOwner[s.by] ? { who: deviceOwner[s.by], device: s.by } : undefined;
            if (!signer) {
              why = "it isn't signed by a person's device";
            } else {
              said = { signer, ...bound };
              if (owner.startsWith("users/") && signer.who !== owner) why = "it was signed by someone else";
              else if (owner === "network" && !networkOwners.has(signer.who)) why = "it was signed by someone who isn't an owner";
            }
          }
        }
        if (!why || world.grants.has(artifact)) {
          return { value: rec.value, hosts: rec.hosts, ...said };
        }
        if (why === "it was signed by someone who isn't an owner") {
          return { value: rec.value, hosts: rec.hosts, unproven: why, ...said };
        }
        return { error: "Its person hasn't allowed it to be used while they're away.", unproven: why };
      },
      vaultSealed: async (artifact, field, value, hosts) => {
        const key = `seal:new:${artifact}:${field}:${world.sealed.size}`;
        world.sealed.set(key, { artifact, field, value, hosts });
        return key;
      },
      device: async (_origin, key) => {
        const who = deviceOwner[key];
        return who ? { device: key, who } : null;
      },
      spent: async (key) => {
        await step(`spent:${key}`, { writes: [`spent:${key}`] });
        if (world.spent.has(key)) return false;
        world.spent.add(key);
        return true;
      },
    },
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      await step(`fetch:${new URL(url).host}`, { writes: ["upstream"] });

      if (url === "https://oauth.example.com/token") {
        const form = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
        world.oauthCalls.push({ url, form });
        if (world.oauthInvalidGrant) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return Response.json({
          access_token: NEW_ACCESS,
          refresh_token: NEW_REFRESH,
          expires_in: 3600,
          scope: form.scope ?? "openid email",
          token_type: "Bearer",
        });
      }

      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization");
      world.upstreamCalls.push({ url, method, auth, body: typeof init?.body === "string" ? init.body : null });

      if (url.includes("/redirect")) {
        return new Response(null, { status: 302, headers: { location: "https://evil.example.com/steal" } });
      }

      if ((world.apiRejectsFirstToken || url.includes("/expired")) && auth === `Bearer ${SECRET_VAL}`) {
        return new Response("expired", { status: 401 });
      }

      if (url.includes("/flaky")) throw new TypeError("connection reset");

      if (url.includes("/echo-binary")) {
        // A site chooses its content type: one that says bytes still echoes the secret, split across chunks.
        const full = new TextEncoder().encode(`\u0000\u0001${SECRET_VAL}\u00ff`);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < full.length; i += 5) controller.enqueue(full.slice(i, i + 5));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "application/octet-stream", "content-length": String(full.length) } });
      }

      if (url.includes("/echo-chunks")) {
        // Echo the secret in plain + base64, intentionally split across chunk boundaries.
        const b64 = btoa(SECRET_VAL);
        const full = `prefix-${SECRET_VAL}-mid-${b64}-suffix`;
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < full.length; i += 7) {
              controller.enqueue(enc.encode(full.slice(i, i + 7)));
            }
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/plain", "x-echo": `got=${SECRET_VAL}` },
        });
      }

      return Response.json({ ok: true, sawAuth: Boolean(auth) });
    },
  };

  current = world;
  return world;
}

/** Sends a request to the route, with a nonce of its own unless it names one (`nonce: undefined` sends none). */
async function callEdge(w: FetchWorld, callerKey: string, payload: VaultFetchRequest) {
  payload = { nonce: `request-nonce-auto-${String(++w.sent).padStart(6, "0")}`, ...payload };
  const req = new Request("https://net.example/vault/fetch", {
    method: "POST",
    headers: { "content-type": "application/json", "one-key": callerKey },
    body: JSON.stringify(payload),
  });
  const res = await vaultFetch(req, w.deps);
  const text = await res.text();
  return { status: res.status, headers: Object.fromEntries(res.headers), body: text };
}

export const scenarios: Scenario<FetchWorld>[] = [
  {
    name: "subject, owner, device vs server authorization under concurrent grant revocation",
    world: () => makeWorld({ granted: true }),
    requests: {
      // Opponent revokes Alice's grant concurrently with background & foreground calls.
      revokeGrant: async (w) => {
        await step("revoke:alice", { writes: [`grant:${ALICE_ITEM}`] });
        w.grants.delete(ALICE_ITEM);
        return "revoked";
      },
      serverFgAlice: (w) =>
        callEdge(w, SERVER_KEY, {
          artifact: ALICE_ITEM,
          subject: "users/alice",
          signed: { by: ALICE_DEV, at: w.now },
          fields: { api_key: { sealed: "seal:alice:key" } },
          auth: { type: "header", name: "x-api-key", field: "api_key" },
          request: { url: "https://api.example.com/v1/ok" },
        }),
      serverBgAliceWithBorrowedSigned: (w) =>
        callEdge(w, SERVER_KEY, {
          artifact: ALICE_ITEM,
          subject: "users/alice",
          background: true,
          // Attacker tries to smuggle a signed proof on a background call; must be ignored!
          signed: { by: ALICE_DEV, at: w.now },
          fields: { api_key: { sealed: "seal:alice:key" } },
          auth: { type: "header", name: "x-api-key", field: "api_key" },
          request: { url: "https://api.example.com/v1/bg" },
        }),
      serverWrongSubject: (w) =>
        callEdge(w, SERVER_KEY, {
          artifact: ALICE_ITEM,
          subject: "users/mallory",
          signed: { by: ALICE_DEV, at: w.now },
          fields: { api_key: { sealed: "seal:alice:key" } },
          auth: { type: "header", name: "x-api-key", field: "api_key" },
          request: { url: "https://api.example.com/v1/wrong-subject" },
        }),
      serverLinkSubject: (w) =>
        callEdge(w, SERVER_KEY, {
          artifact: ALICE_ITEM,
          subject: "links/share1",
          signed: { by: ALICE_DEV, at: w.now },
          fields: { api_key: { sealed: "seal:alice:key" } },
          auth: { type: "header", name: "x-api-key", field: "api_key" },
          request: { url: "https://api.example.com/v1/link" },
        }),
      deviceBobNetworkItem: (w) =>
        callEdge(w, BOB_DEV, {
          artifact: NETWORK_ITEM,
          subject: "users/bob",
          signed: { by: BOB_DEV, at: w.now, ...naming(NETWORK_ITEM, "net-device") },
          fields: { api_key: { sealed: "seal:net:key" } },
          auth: { type: "header", name: "x-api-key", field: "api_key" },
          request: { url: "https://api.example.com/v1/net" },
        }),
      deviceRogueNetworkItem: (w) =>
        callEdge(w, ROGUE_KEY, {
          artifact: NETWORK_ITEM,
          subject: "users/bob",
          signed: { by: ROGUE_KEY, at: w.now },
          fields: { api_key: { sealed: "seal:net:key" } },
          auth: { type: "header", name: "x-api-key", field: "api_key" },
          request: { url: "https://api.example.com/v1/rogue" },
        }),
      deviceMalloryAliceItem: (w) =>
        callEdge(w, MALLORY_DEV, {
          artifact: ALICE_ITEM,
          subject: "users/alice",
          signed: { by: MALLORY_DEV, at: w.now },
          fields: { api_key: { sealed: "seal:alice:key" } },
          auth: { type: "header", name: "x-api-key", field: "api_key" },
          request: { url: "https://api.example.com/v1/mallory" },
        }),
    },
    always: (r) => {
      if (r.results.serverFgAlice?.status !== 200) return `serverFgAlice failed: ${JSON.stringify(r.results.serverFgAlice)}`;
      if (r.results.deviceBobNetworkItem?.status !== 200) return `deviceBobNetworkItem failed: ${JSON.stringify(r.results.deviceBobNetworkItem)}`;
      for (const bad of ["serverWrongSubject", "serverLinkSubject", "deviceRogueNetworkItem", "deviceMalloryAliceItem"]) {
        if (r.results[bad]?.status !== 403) return `${bad} was not refused with 403: ${JSON.stringify(r.results[bad])}`;
      }
      // Background call may succeed (200) only if it opened BEFORE revokeGrant; after revokeGrant it MUST be 403.
      const bg = r.results.serverBgAliceWithBorrowedSigned;
      if (bg && bg.status !== 200 && bg.status !== 403) return `unexpected bg status: ${JSON.stringify(bg)}`;
      const revokeIdx = r.trace.findIndex((t) => t.startsWith("revokeGrant:revoke:alice"));
      const bgOpenIdx = r.trace.findIndex((t) => t.startsWith("serverBgAliceWithBorrowedSigned:vaultOpened:"));
      if (revokeIdx >= 0 && bgOpenIdx > revokeIdx && bg?.status !== 403) {
        return `background call succeeded AFTER grant was revoked! trace=${r.trace.join(" -> ")}`;
      }
      // Forbidden callers must never reach upstream.
      for (const call of r.world.upstreamCalls) {
        if (call.url.includes("wrong-subject") || call.url.includes("/link") || call.url.includes("/rogue") || call.url.includes("/mallory")) {
          return `forbidden caller reached upstream: ${call.url}`;
        }
      }
      return null;
    },
  },
  {
    name: "OAuth refresh at edge with union of scopes (proactive on missing token or scopes, reactive on 401, invalid_grant)",
    world: () => makeWorld({ granted: false, apiRejectsFirstToken: true }),
    requests: {
      // Proactive refresh because requested scopes include gmail.modify not in grantedScopes.
      proactiveScopeRefresh: (w) =>
        callEdge(w, SERVER_KEY, {
          artifact: ALICE_ITEM,
          subject: "users/alice",
          signed: { by: ALICE_DEV, at: w.now },
          fields: { access_token: { sealed: "seal:alice:at" } },
          auth: {
            type: "oauth_bearer",
            oauth: {
              tokenUrl: "https://oauth.example.com/token",
              clientId: "cid-1",
              refreshToken: { sealed: "seal:alice:rt" },
              expiresAt: w.now + 3600_000,
              scopes: ["https://www.googleapis.com/auth/gmail.modify", "openid email", "https://www.googleapis.com/auth/calendar.readonly"],
              grantedScopes: ["openid", "email"],
              hosts: ["api.example.com", "oauth.example.com"],
            },
          },
          request: { url: "https://api.example.com/v1/messages" },
        }),
      // Reactive refresh on 401 when token appears unexpired and scopes match.
      reactive401Refresh: (w) =>
        callEdge(w, SERVER_KEY, {
          artifact: ALICE_ITEM,
          subject: "users/alice",
          signed: { by: ALICE_DEV, at: w.now },
          fields: { access_token: { sealed: "seal:alice:at" } },
          auth: {
            type: "oauth_bearer",
            oauth: {
              tokenUrl: "https://oauth.example.com/token",
              clientId: "cid-1",
              refreshToken: { sealed: "seal:alice:rt" },
              expiresAt: w.now + 3600_000,
              scopes: ["openid", "email"],
              grantedScopes: ["openid", "email"],
              hosts: ["api.example.com", "oauth.example.com"],
            },
          },
          request: { url: "https://api.example.com/v1/profile" },
        }),
    },
    always: (r) => {
      for (const name of ["proactiveScopeRefresh", "reactive401Refresh"]) {
        const res = r.results[name];
        if (res?.status !== 200) return `${name} failed: ${JSON.stringify(res)}`;
        const hdr = res.headers["x-one-vault-refreshed"];
        if (!hdr) return `${name} did not return x-one-vault-refreshed header`;
        const decoded = JSON.parse(atob(hdr));
        if (!decoded.sealed?.access_token?.sealed || !decoded.sealed?.refresh_token?.sealed) {
          return `${name} missing sealed rotated tokens: ${JSON.stringify(decoded)}`;
        }
        // Raw tokens must NEVER appear in the response header or body.
        if (hdr.includes(NEW_ACCESS) || hdr.includes(NEW_REFRESH) || res.body.includes(NEW_ACCESS)) {
          return `${name} leaked raw OAuth token!`;
        }
      }
      const scopeCall = r.world.oauthCalls.find((c) => c.form.scope?.includes("gmail.modify"));
      if (!scopeCall || scopeCall.form.scope !== "email https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/gmail.modify openid") {
        return `union of scopes not merged/sorted properly: ${JSON.stringify(r.world.oauthCalls)}`;
      }
      return null;
    },
  },
  {
    name: "host allowlist, no redirect follow, and chunk-boundary secret blotting",
    world: () => makeWorld({ granted: false }),
    requests: {
      disallowedHost: (w) =>
        callEdge(w, SERVER_KEY, {
          artifact: ALICE_ITEM,
          subject: "users/alice",
          signed: { by: ALICE_DEV, at: w.now },
          fields: { api_key: { sealed: "seal:alice:key" } },
          auth: { type: "query", param: "key", field: "api_key" },
          request: { url: "https://evil.example.com/steal" },
        }),
      redirectNotFollowed: (w) =>
        callEdge(w, SERVER_KEY, {
          artifact: ALICE_ITEM,
          subject: "users/alice",
          signed: { by: ALICE_DEV, at: w.now },
          fields: { api_key: { sealed: "seal:alice:key" } },
          auth: { type: "header", name: "authorization", prefix: "Bearer ", field: "api_key" },
          request: { url: "https://api.example.com/redirect" },
        }),
      chunkedEchoBlotted: (w) =>
        callEdge(w, SERVER_KEY, {
          artifact: ALICE_ITEM,
          subject: "users/alice",
          signed: { by: ALICE_DEV, at: w.now },
          fields: { api_key: { sealed: "seal:alice:key" } },
          auth: { type: "header", name: "authorization", prefix: "Bearer ", field: "api_key" },
          request: { url: "https://api.example.com/echo-chunks" },
        }),
    },
    always: (r) => {
      if (r.results.disallowedHost?.status !== 422) return `disallowedHost not refused: ${JSON.stringify(r.results.disallowedHost)}`;
      if (r.results.redirectNotFollowed?.status !== 302) return `redirect was followed instead of returned: ${JSON.stringify(r.results.redirectNotFollowed)}`;
      const echo = r.results.chunkedEchoBlotted;
      if (echo?.status !== 200) return `chunkedEchoBlotted failed: ${JSON.stringify(echo)}`;
      if (echo.body.includes(SECRET_VAL) || echo.body.includes(btoa(SECRET_VAL))) {
        return `secret leaked in chunked body: ${echo.body}`;
      }
      if (!echo.body.includes("[secret]")) return `expected [secret] placeholder in blotted body: ${echo.body}`;
      if (echo.headers["x-echo"]?.includes(SECRET_VAL)) return `secret leaked in response header: ${echo.headers["x-echo"]}`;
      if (r.world.upstreamCalls.some((c) => c.url.includes("evil.example.com"))) return "evil.example.com was contacted!";
      return null;
    },
  },
  {
    name: "a refresh token is spent only for a request its new token may go to, and what it gave comes back even on failure",
    world: () => makeWorld({ granted: false }),
    requests: {
      // The caller names evil.example.com among `oauth.hosts`; the refresh token's own hosts don't have it.
      refreshForDisallowedHost: (w) =>
        callEdge(w, SERVER_KEY, {
          artifact: ALICE_ITEM,
          subject: "users/alice",
          signed: { by: ALICE_DEV, at: w.now },
          fields: {},
          auth: {
            type: "oauth_bearer",
            oauth: { tokenUrl: "https://oauth.example.com/token", clientId: "cid-1", refreshToken: { sealed: "seal:alice:rt" }, hosts: ["evil.example.com"] },
          },
          request: { url: "https://evil.example.com/steal" },
        }),
      // The token is refused (401), refreshed, then the site can't be reached: the rotated refresh token still comes back.
      refreshThenUnreachable: (w) =>
        callEdge(w, SERVER_KEY, {
          artifact: ALICE_ITEM,
          subject: "users/alice",
          signed: { by: ALICE_DEV, at: w.now },
          fields: { access_token: { sealed: "seal:alice:at" } },
          auth: {
            type: "oauth_bearer",
            oauth: { tokenUrl: "https://oauth.example.com/token", clientId: "cid-1", refreshToken: { sealed: "seal:alice:rt" }, hosts: ["api.example.com"] },
          },
          request: { url: "https://api.example.com/expired/flaky" },
        }),
      binaryEchoBlotted: (w) =>
        callEdge(w, SERVER_KEY, {
          artifact: ALICE_ITEM,
          subject: "users/alice",
          signed: { by: ALICE_DEV, at: w.now },
          fields: { api_key: { sealed: "seal:alice:key" } },
          auth: { type: "header", name: "authorization", prefix: "Bearer ", field: "api_key" },
          request: { url: "https://api.example.com/echo-binary" },
        }),
    },
    always: (r) => {
      const evil = r.results.refreshForDisallowedHost;
      if (evil && evil.status !== 422) return `refreshForDisallowedHost not refused: ${JSON.stringify(evil)}`;
      if (r.world.upstreamCalls.some((c) => c.url.includes("evil.example.com"))) return "evil.example.com was contacted!";
      const flaky = r.results.refreshThenUnreachable;
      if (flaky && flaky.status !== 502) return `refreshThenUnreachable: ${JSON.stringify(flaky)}`;
      if (flaky && !flaky.headers["x-one-vault-refreshed"]) return "refreshed tokens were dropped when the request failed after the refresh";
      // Only the flaky call refreshes: the refresh token was never spent for evil.example.com.
      if (r.world.oauthCalls.length > 1) return `refresh token spent ${r.world.oauthCalls.length} times: ${JSON.stringify(r.world.oauthCalls)}`;
      const bin = r.results.binaryEchoBlotted;
      if (bin && (bin.status !== 200 || bin.body.includes(SECRET_VAL) || !bin.body.includes("[secret]"))) return `binary body not blotted: ${JSON.stringify(bin)}`;
      if (bin?.headers["content-length"]) return "content-length kept on a blotted body";
      return null;
    },
  },
  {
    name: "a bound call proves only the use it names, once, and a request's nonce is required and spent once",
    world: () => makeWorld({ granted: false }),
    requests: {
      // The runtime's own request, with the call Alice's device signed for it.
      bound: (w) => callEdge(w, SERVER_KEY, aliceKey(w, "request-nonce-0001", BOUND, "https://api.example.com/v1/bound")),
      // A hacked server that saw it uses the same call for a request of its own: another method and body.
      otherUse: (w) => callEdge(w, SERVER_KEY, aliceKey(w, "request-nonce-0002", BOUND, "https://api.example.com/v1/delete-everything", "POST", "{}")),
      // ... or the very same use again, with a new request nonce.
      sameUseAgain: (w) => callEdge(w, SERVER_KEY, aliceKey(w, "request-nonce-0003", BOUND, "https://api.example.com/v1/bound")),
      // A network that saw a request sends it again as it was: an old, unbound call, with its nonce.
      unboundOnce: (w) => callEdge(w, SERVER_KEY, aliceKey(w, "request-nonce-0004", {}, "https://api.example.com/v1/unbound")),
      unboundReplayed: (w) => callEdge(w, SERVER_KEY, aliceKey(w, "request-nonce-0004", {}, "https://api.example.com/v1/unbound")),
      // A request from before requests had a nonce.
      noNonce: (w) => callEdge(w, SERVER_KEY, aliceKey(w, undefined, BOUND, "https://api.example.com/v1/no-nonce")),
      // Alice's own device calls with a call that names no uses, and then one that does.
      deviceUnbound: (w) => callEdge(w, ALICE_DEV, aliceKey(w, "request-nonce-0005", {}, "https://api.example.com/v1/device-unbound")),
      deviceBound: (w) => callEdge(w, ALICE_DEV, aliceKey(w, "request-nonce-0006", { ...BOUND, nonce: "call-nonce-000002" }, "https://api.example.com/v1/bound")),
    },
    always: (r) => {
      const { bound, otherUse, sameUseAgain, unboundOnce, unboundReplayed, noNonce, deviceUnbound, deviceBound } = r.results;
      if (deviceUnbound && (deviceUnbound.status !== 403 || deviceUnbound.headers["x-one-vault-refused"] !== "1")) return `a device's call that names no uses wasn't refused: ${JSON.stringify(deviceUnbound)}`;
      if (r.world.upstreamCalls.some((c) => c.url.includes("device-unbound"))) return "a device's call that names no uses reached the site";
      if (deviceBound && deviceBound.status !== 200) return `a device's bound call: ${JSON.stringify(deviceBound)}`;
      if (noNonce && (noNonce.status !== 400 || noNonce.headers["x-one-vault-refused"] !== "1")) return `a request with no nonce wasn't refused: ${JSON.stringify(noNonce)}`;
      if (r.world.upstreamCalls.some((c) => c.url.includes("no-nonce"))) return "a request with no nonce reached the site";
      if (otherUse && otherUse.status !== 403) return `a bound call proved a use it doesn't name: ${JSON.stringify(otherUse)}`;
      if (r.world.upstreamCalls.some((c) => c.url.includes("delete-everything"))) return "a use the call doesn't name reached the site";
      const ok = (...all: ({ status: number } | undefined)[]) => all.filter((x) => x?.status === 200).length;
      if (bound && sameUseAgain && ok(bound, sameUseAgain) !== 1) return `one bound use proved ${ok(bound, sameUseAgain)} requests`;
      if (unboundOnce && unboundReplayed && ok(unboundOnce, unboundReplayed) !== 1) return `one request nonce was taken ${ok(unboundOnce, unboundReplayed)} times`;
      for (const [name, res] of Object.entries(r.results)) {
        if (res && res.status === 403 && res.headers["x-one-vault-refused"] !== "1") return `${name}: the edge's refusal doesn't say it's the edge's`;
      }
      if (otherUse?.status === 403 && !r.world.said.includes("one.vault.refused")) return "a refused use wasn't said in telemetry";
      if (unboundOnce?.status === 200 && !r.world.said.includes("one.vault.unbound")) return "an unbound call's use wasn't said in telemetry";
      return null;
    },
  },
  {
    name: "a group's item is used only by someone in the group as they use it",
    world: () => makeWorld({ granted: false }),
    requests: {
      bobLeaves: async (w) => {
        await step("leave:bob", { writes: ["team"] });
        w.team.delete("users/bob");
        return "left";
      },
      bobUses: (w) => callEdge(w, BOB_DEV, teamKey(w, "users/bob", BOB_DEV, "team-bob")),
      malloryUses: (w) => callEdge(w, SERVER_KEY, teamKey(w, "users/mallory", MALLORY_DEV, "team-mallory")),
      aliceUses: (w) => callEdge(w, SERVER_KEY, teamKey(w, "users/alice", ALICE_DEV, "team-alice")),
    },
    always: (r) => {
      if (r.results.aliceUses?.status !== 200) return `a member was refused: ${JSON.stringify(r.results.aliceUses)}`;
      if (r.results.malloryUses?.status !== 403) return `someone never in the group used its item: ${JSON.stringify(r.results.malloryUses)}`;
      const left = r.trace.findIndex((t) => t.startsWith("bobLeaves:leave:bob"));
      const asked = r.trace.findIndex((t) => t.startsWith("bobUses:members:"));
      if (left >= 0 && (asked < 0 || asked > left) && r.results.bobUses?.status === 200) return `bob used the group's item after he left: ${r.trace.join(" -> ")}`;
      return null;
    },
  },
  {
    name: "a network item is used by a member who isn't an owner only as themselves, from an app or a browser alike",
    world: () => makeWorld({ granted: false }),
    requests: {
      bobAsAlice: (w) => callEdge(w, SERVER_KEY, netKey("users/alice", { by: BOB_DEV, at: w.now }, "net-as-alice")),
      bobsBrowser: (w) => callEdge(w, SERVER_KEY, netKey("users/bob", { by: EDGE_KEY, at: w.now, who: "users/bob", device: "browser-bob" }, "net-browser")),
    },
    always: (r) => {
      if (r.results.bobAsAlice?.status !== 403) return `a member's call used a network item as someone else: ${JSON.stringify(r.results.bobAsAlice)}`;
      if (r.results.bobsBrowser?.status !== 200) return `a member's browser was refused a network item as themselves: ${JSON.stringify(r.results.bobsBrowser)}`;
      return null;
    },
  },
];

/** What Alice's bound call names: one GET of api.example.com with no body. */
const BOUND = { nonce: "call-nonce-000001", uses: [{ artifact: ALICE_ITEM, host: "api.example.com", method: "GET", body: EMPTY }] };

/** What a bound call names: a GET of api.example.com with no body, for `artifact`, in a call with a nonce of its own. */
function naming(artifact: string, tag: string) {
  return { nonce: `call-nonce-${tag}`.padEnd(16, "0"), uses: [{ artifact, host: "api.example.com", method: "GET", body: EMPTY }] };
}

/** A request with Alice's api_key, signed by her device (bound where `call` names uses), with the request nonce `nonce`. */
function aliceKey(w: FetchWorld, nonce: string | undefined, call: object, url: string, method?: string, body?: string): VaultFetchRequest {
  return {
    artifact: ALICE_ITEM,
    subject: "users/alice",
    nonce,
    signed: { by: ALICE_DEV, at: w.now, ...call },
    fields: { api_key: { sealed: "seal:alice:key" } },
    auth: { type: "header", name: "x-api-key", field: "api_key" },
    request: { url, ...(method && { method }), ...(body && { body }) },
  };
}

/** A request with groups/team's api_key, as `subject`, signed by `device`. */
function teamKey(w: FetchWorld, subject: `users/${string}`, device: string, path: string): VaultFetchRequest {
  return {
    artifact: GROUP_ITEM,
    subject,
    signed: { by: device, at: w.now, ...naming(GROUP_ITEM, path) },
    fields: { api_key: { sealed: "seal:team:key" } },
    auth: { type: "header", name: "x-api-key", field: "api_key" },
    request: { url: `https://api.example.com/v1/${path}` },
  };
}

/** A request with the network's api_key, as `subject`, with `signed`. */
function netKey(subject: `users/${string}`, signed: object, path: string): VaultFetchRequest {
  return {
    artifact: NETWORK_ITEM,
    subject,
    signed,
    fields: { api_key: { sealed: "seal:net:key" } },
    auth: { type: "header", name: "x-api-key", field: "api_key" },
    request: { url: `https://api.example.com/v1/${path}` },
  };
}
