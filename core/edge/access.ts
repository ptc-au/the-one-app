// Global access-control revocation stamp backed by R2's strong read-after-write consistency.
// Every access-changing mutation (device/person removal, owner change, permission change)
// writes a new value to `network/access-stamp` in R2 after committing to D1 or DO SQLite.
// Incoming requests read `HEAD network/access-stamp` at most once per request via AsyncLocalStorage;
// if the ETag changed, every isolate-local auth and permission cache is cleared before answering.
import { AsyncLocalStorage } from "node:async_hooks";
import { AwsClient } from "aws4fetch";

const STAMP_KEY = "network/access-stamp";
const encoder = new TextEncoder();

let s3: AwsClient | undefined;
function s3Client({ ACCESS_KEY_ID: accessKeyId, SECRET_ACCESS_KEY: secretAccessKey }: Env) {
  return (s3 ??= new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto" }));
}

const stampUrl = (env: Env) => `${env.BUCKET}/${STAMP_KEY}`;
const cleanTag = (etag: string | null) => (etag ?? "").replace(/^"|"$/g, "");

type Scope = { stamp?: string | null };
const scope = new AsyncLocalStorage<Scope>();

/** Current ETag this isolate's access caches are valid for (`""` when no stamp exists yet). */
let isolateStamp: string | undefined;
const clearers = new Set<() => void>();

/** Registers an isolate cache callback to run whenever the global access stamp changes. */
export function onAccessChange(clear: () => void) {
  clearers.add(clear);
}

function clearAll() {
  for (const clear of clearers) clear();
}

/** Runs `fn` in a fresh request-scoped stamp context so repeated checks share one R2 HEAD. */
export function withAccessScope<T>(fn: () => Promise<T>): Promise<T> {
  return scope.run({}, fn);
}

/** Runs `fn` inside the current stamp scope if one exists, otherwise starts a new one. */
export function ensureAccessScope<T>(fn: () => Promise<T>): Promise<T> {
  return scope.getStore() ? fn() : scope.run({}, fn);
}

/** Forces the next access check in the current request to re-read the R2 stamp. */
export function invalidateAccessScope() {
  const active = scope.getStore();
  if (active) delete active.stamp;
}

/**
 * Syncs this isolate's access caches with the globally consistent R2 stamp.
 * Returns the verified stamp string (for race-safe cache writes), or `null` if R2 cannot
 * be reached (fail closed: caches are cleared and callers must bypass isolate caches).
 */
export async function syncAccessStamp(env: Env): Promise<string | null> {
  const active = scope.getStore();
  if (active && active.stamp !== undefined) return active.stamp;

  let current: string;
  try {
    const got = await s3Client(env).fetch(stampUrl(env), { method: "HEAD" });
    if (got.status === 404) {
      current = "";
    } else if (got.ok) {
      current = cleanTag(got.headers.get("etag"));
    } else {
      throw new Error(`The bucket answered ${got.status} for ${STAMP_KEY}`);
    }
  } catch (error) {
    console.log(JSON.stringify({ access: "stamp head failed; bypassing isolate cache", error: String(error) }));
    isolateStamp = undefined;
    clearAll();
    if (active) active.stamp = null;
    return null;
  }

  if (isolateStamp !== current) {
    clearAll();
    isolateStamp = current;
  }
  if (active) active.stamp = current;
  return current;
}

/** Returns this isolate's current verified stamp so in-flight lookups never populate a newer epoch. */
export function currentAccessStamp(): string | undefined {
  return isolateStamp;
}

/**
 * Advances the global access stamp in R2 after an access-changing mutation commits.
 * Clears local isolate caches and updates any active request scope.
 */
export async function bumpAccessStamp(env: Env): Promise<string> {
  const body = encoder.encode(`${Date.now()}-${crypto.randomUUID()}`);
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const wrote = await s3Client(env).fetch(stampUrl(env), { method: "PUT", body });
      if (!wrote.ok) throw new Error(`The bucket answered ${wrote.status} for ${STAMP_KEY}`);
      const next = cleanTag(wrote.headers.get("etag"));
      clearAll();
      isolateStamp = next;
      const active = scope.getStore();
      if (active) active.stamp = next;
      return next;
    } catch (error) {
      lastError = error;
    }
  }
  clearAll();
  isolateStamp = undefined;
  const active = scope.getStore();
  if (active) active.stamp = null;
  throw lastError;
}
