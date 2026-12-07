// System app approvals and privilege boundaries on Workers.
//
// Normal apps (personal, group, store, and non-system network apps) only get their own Actor SQLite,
// their own blobs (`<subject>/own/<app>/`), `env.APPS.call` (enforcing caller permissions), `EVENTS`,
// `FETCH`, `ASSETS`, `WEBHOOKS`, `NOTIFY`, `TELEMETRY.record`, `IMAGES`, and `ctx.owns`.
//
// Platform-wide bindings (`ARTIFACTS`, `BLOBS.open/create`, `USERS`, `NETWORK`, `GIT`, `TELEMETRY.query`,
// `EDGE.fetch`, `PUSH`, `HOOKS`, `APPS.list/deployed/deploy`, `DEVICES`, device ops, and network
// environment secrets) require the app to be on the network-owner-approved `system` list, with only
// the exact environment keys granted to it. Worker credentials (`BUCKET`, `ACCESS_KEY_ID`,
// `SECRET_ACCESS_KEY`, etc.) are never exposed to any app.
import { bumpAccessStamp, currentAccessStamp, onAccessChange, syncAccessStamp } from "./access.ts";
import * as bucket from "./bucket.ts";
import type { Built } from "./deploy/deploy.ts";
import { readBlob } from "./network.ts";

/** Edge Worker secrets that no app — not even a system app — may ever read via `env.ENVIRONMENT`. */
export const FORBIDDEN_ENV_KEYS = new Set([
  "BUCKET",
  "ACCESS_KEY_ID",
  "SECRET_ACCESS_KEY",
  "TUNNEL_TOKEN",
  "RELAY_TOKEN",
  "EDGE_SECRET",
]);

/**
 * Core network apps that start approved as `system` apps, mapped to the exact network environment
 * keys each starts granted. Defaults apply only when `owner === "network" && trusted` and not
 * revoked by an owner in `network/system-apps`.
 */
export const DEFAULT_SYSTEM_APPS: Record<string, readonly string[]> = {
  "agent-board": [],
  "android-emulator": [],
  "app-store": [],
  "backups": ["BACKUPS_BUCKET", "BACKUPS_ACCESS_KEY_ID", "BACKUPS_SECRET_ACCESS_KEY"],
  "chrome": [],
  "computer-use": [],
  "containers": [],
  "git-repos": [],
  "google-account": ["GOOGLE_ACCOUNT_CLIENT_ID", "GOOGLE_ACCOUNT_CLIENT_SECRET"],
  "google-chat-app": ["GOOGLE_CHAT_APP_CREDENTIALS"],
  "home-screen": [],
  "inspector": [],
  "iphone-simulator": [],
  "notifications": [],
  "privacy": [],
  "remote-shell": [],
  "settings": [],
  "sign-in": [],
  "software-update": [],
  "telemetry": [],
};

/** Platform operations allowed for normal (non-system) apps. Everything else requires `system` approval. */
export const NORMAL_APP_OPS = new Set([
  "fetch",
  "blobs.get",
  "blobs.put",
  "blobs.head",
  "blobs.delete",
  "blobs.list",
  "blobs.link",
  "apps.call",
  "events.emit",
  "notify.send",
  "assets.fetch",
  "webhooks.create",
  "webhooks.delete",
  "owns",
  "telemetry.record",
  "images",
]);

/** Internal platform helpers used only by One Core's own Durable Objects; never callable by any app Worker. */
export const CORE_ONLY_OPS = new Set([
  "vault.apps",
  "vault.contents",
  "core.ownsNamespace",
  "permissions.transferHooked",
]);

export type SystemAppGrant = {
  env: string[];
};

export type SystemAppsConfig = {
  apps: Record<string, SystemAppGrant>;
  revoked: string[];
};

export type ResolvedSystemGrant = {
  system: boolean;
  env: string[];
  default: boolean;
};

const CONFIG_KEY = "network/system-apps";
const CONFIG_TTL = 5 * 60_000;
const encoder = new TextEncoder();

let cachedConfig: { value: SystemAppsConfig; until: number } | undefined;

onAccessChange(() => {
  cachedConfig = undefined;
});

function sanitizeEnvKeys(keys: unknown): string[] {
  if (!Array.isArray(keys)) return [];
  return [...new Set(keys.filter((k): k is string => typeof k === "string" && k.length > 0 && !FORBIDDEN_ENV_KEYS.has(k)))].sort();
}

function parseConfig(text: string): SystemAppsConfig {
  try {
    const parsed = JSON.parse(text) as { apps?: unknown; revoked?: unknown };
    const apps: Record<string, SystemAppGrant> = {};
    if (parsed?.apps && typeof parsed.apps === "object" && !Array.isArray(parsed.apps)) {
      for (const [name, grant] of Object.entries(parsed.apps as Record<string, unknown>)) {
        if (grant && typeof grant === "object" && !Array.isArray(grant)) {
          apps[name] = { env: sanitizeEnvKeys((grant as { env?: unknown }).env) };
        }
      }
    }
    const revoked = Array.isArray(parsed?.revoked)
      ? [...new Set(parsed.revoked.filter((r): r is string => typeof r === "string" && r.length > 0))].sort()
      : [];
    return { apps, revoked };
  } catch (error) {
    console.error(`edge: invalid ${CONFIG_KEY} JSON: ${error}`);
    return { apps: {}, revoked: [] };
  }
}

/** Reads `network/system-apps` from R2, cached per isolate and invalidated immediately by the access stamp. */
export async function readSystemConfig(env: Env): Promise<SystemAppsConfig> {
  const stamp = await syncAccessStamp(env);
  const now = Date.now();
  if (stamp !== null && cachedConfig && cachedConfig.until > now) return cachedConfig.value;
  const blob = await readBlob(env, CONFIG_KEY);
  const value = blob ? parseConfig(blob.text) : { apps: {}, revoked: [] };
  if (stamp !== null && currentAccessStamp() === stamp) {
    cachedConfig = { value, until: now + CONFIG_TTL };
  }
  return value;
}

/** Resolves whether `app` is an approved `system` app and which exact environment keys it may read. */
export async function systemGrantFor(
  env: Env,
  app: Pick<Built, "name" | "owner" | "trusted"> | null | undefined,
): Promise<ResolvedSystemGrant> {
  if (!app) return { system: false, env: [], default: false };
  const config = await readSystemConfig(env);
  const explicit = config.apps[app.name];
  if (explicit) {
    return { system: true, env: sanitizeEnvKeys(explicit.env), default: false };
  }
  if (
    Object.hasOwn(DEFAULT_SYSTEM_APPS, app.name) &&
    app.owner === "network" &&
    app.trusted &&
    !config.revoked.includes(app.name)
  ) {
    return { system: true, env: sanitizeEnvKeys(DEFAULT_SYSTEM_APPS[app.name]), default: true };
  }
  return { system: false, env: [], default: false };
}

/** Extracts an app's declared `defineApp({ environment })` keys, excluding forbidden Worker secrets. */
export function declaredEnvKeys(app: Built): { name: string; description: string }[] {
  const raw = app.described?.app.environment;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.entries(raw as Record<string, unknown>)
    .filter(([name]) => !FORBIDDEN_ENV_KEYS.has(name))
    .map(([name, description]) => ({ name, description: typeof description === "string" ? description : "" }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Lists every deployed app with its system approval state, granted env keys, and declared env keys. */
export async function listSystemApps(env: Env, apps: Built[]) {
  const config = await readSystemConfig(env);
  return apps
    .filter((a) => a.described)
    .map((app) => {
      const explicit = config.apps[app.name];
      const isDefault =
        !explicit &&
        Object.hasOwn(DEFAULT_SYSTEM_APPS, app.name) &&
        app.owner === "network" &&
        app.trusted &&
        !config.revoked.includes(app.name);
      const system = Boolean(explicit || isDefault);
      const granted = explicit
        ? sanitizeEnvKeys(explicit.env)
        : isDefault
          ? sanitizeEnvKeys(DEFAULT_SYSTEM_APPS[app.name])
          : [];
      return {
        name: app.name,
        app: `${app.owner}/apps/${app.name}`,
        title: typeof app.described?.app.title === "string" ? app.described.app.title : app.name,
        owner: app.owner,
        trusted: app.trusted,
        system,
        default: isDefault,
        env: granted,
        declared_env: declaredEnvKeys(app),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

const refused = (why: string) => new Error(JSON.stringify({ name: "RefusedError", message: why }));

/** Approves or revokes a system app and its exact granted environment keys in `network/system-apps`. */
export async function setSystemApp(
  env: Env,
  appName: string,
  system: boolean,
  grantedEnv?: string[],
): Promise<{ app: string; system: boolean; env: string[] }> {
  if (grantedEnv !== undefined) {
    const forbidden = grantedEnv.filter((k) => FORBIDDEN_ENV_KEYS.has(k));
    if (forbidden.length > 0) {
      throw refused(`${forbidden.join(", ")} can never be granted to any app.`);
    }
  }
  const envKeys = system ? sanitizeEnvKeys(grantedEnv ?? []) : [];
  for (;;) {
    const read = await readBlob(env, CONFIG_KEY);
    const config = read ? parseConfig(read.text) : { apps: {}, revoked: [] };
    const revoked = new Set(config.revoked);
    if (system) {
      config.apps[appName] = { env: envKeys };
      revoked.delete(appName);
    } else {
      delete config.apps[appName];
      if (Object.hasOwn(DEFAULT_SYSTEM_APPS, appName)) revoked.add(appName);
    }
    const next: SystemAppsConfig = {
      apps: Object.fromEntries(Object.entries(config.apps).sort(([a], [b]) => a.localeCompare(b))),
      revoked: [...revoked].sort(),
    };
    const body = encoder.encode(JSON.stringify(next, null, 2));
    const wrote = await bucket.putIf(env, CONFIG_KEY, body, {
      onlyIf: read ? { etagMatches: read.tag } : { etagDoesNotMatch: "*" },
    });
    if (wrote !== null) break;
  }
  cachedConfig = undefined;
  await bumpAccessStamp(env);
  return { app: appName, system, env: envKeys };
}
