// Global access-control revocation stamp, kept by the network's Permissions Durable Object, whose storage is strongly
// consistent. Every access-changing mutation (device/person removal, owner change, permission change, a deploy)
// bumps it after committing to D1 or DO SQLite. Incoming requests read it at most once per request via
// AsyncLocalStorage; if it changed, every isolate-local auth and permission cache is cleared before answering.
// What a request calls for it (an app's Actor, the bindings that app calls) is handed the request's stamp, so the
// whole request is checked against the one stamp it read, wherever it runs.
import { AsyncLocalStorage } from "node:async_hooks";
import { durable } from "./durable.ts";

/** Where edges on the build before this one read the stamp, which a bump writes too until they're gone. */
const STAMP_KEY = "network/access-stamp";

type Scope = { stamp?: string | null; head?: Promise<string | null> };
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

/**
 * Runs `fn` in a fresh request-scoped stamp context so repeated checks share one R2 HEAD, or, given the `stamp` the
 * request it's part of read, checks against that one.
 */
export function withAccessScope<T>(fn: () => Promise<T>, stamp?: string): Promise<T> {
  if (stamp === undefined) return scope.run({}, fn);
  if (isolateStamp !== stamp) {
    clearAll();
    isolateStamp = stamp;
  }
  return scope.run({ stamp }, fn);
}

/** The stamp the current request read, to hand to what it calls (`withAccessScope`), if it read one. */
export async function requestStamp(env: Env): Promise<string | undefined> {
  return (await syncAccessStamp(env)) ?? undefined;
}

/** Runs `fn` inside the current stamp scope if one exists, otherwise starts a new one. */
export function ensureAccessScope<T>(fn: () => Promise<T>): Promise<T> {
  return scope.getStore() ? fn() : scope.run({}, fn);
}

/** Forces the next access check in the current request to re-read the R2 stamp. */
export function invalidateAccessScope() {
  const active = scope.getStore();
  if (active) {
    delete active.stamp;
    delete active.head;
  }
}

/**
 * Syncs this isolate's access caches with the globally consistent R2 stamp.
 * Returns the verified stamp string (for race-safe cache writes), or `null` if R2 cannot
 * be reached or the isolate's caches are now for another stamp than this request's (fail closed: callers bypass
 * isolate caches).
 */
export async function syncAccessStamp(env: Env): Promise<string | null> {
  const active = scope.getStore();
  // Another request in this isolate may have moved its caches to another stamp, older or newer, since this one read.
  if (active && active.stamp !== undefined) return active.stamp === isolateStamp ? active.stamp : null;
  // Callers that start together in one request wait for one HEAD, not one each.
  if (!active) return headStamp(env, active);
  return (active.head ??= headStamp(env, active));
}

async function headStamp(env: Env, active: Scope | undefined): Promise<string | null> {
  let current: string;
  try {
    current = await durable(env.PERMISSIONS, "network", (permissions) => permissions.stamp());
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
 * Advances the global access stamp after an access-changing mutation commits.
 * Clears local isolate caches and updates any active request scope.
 */
export async function bumpAccessStamp(env: Env): Promise<string> {
  const active = scope.getStore();
  try {
    const next = await durable(env.PERMISSIONS, "network", (permissions) => permissions.bump());
    await env.R2.put(STAMP_KEY, next);
    clearAll();
    isolateStamp = next;
    if (active) active.stamp = next;
    return next;
  } catch (error) {
    clearAll();
    isolateStamp = undefined;
    if (active) active.stamp = null;
    throw error;
  }
}
