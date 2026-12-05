// Whether the network has no server for its people, as the edge sees it: the alert the network can't raise itself, as
// GreptimeDB's alerts are raised by its servers (`apps/greptimedb`). A pure step, of what `Presence` saw as it looked
// and what it kept, which `checks/fallback.ts` runs through every interleaving with the fallback server's.
//
// The network's alert, `network down`, for what its own servers can't say: they're the ones that are down. It has two
// causes, each its own step here: no server for its people, and the edge's own Worker failing most of its requests.
//
// No server fires once calls have found no server for `NO_SERVER`, each within `HOLD` of the one before, while none is
// ready: longer than the fallback server takes to start for a call (`fallback/decide.ts`), so it fires only where
// that can't take over either (a network with no fallback, one that fails to start, or a server stuck restarting onto
// an update), and not while nobody asks, as a network whose one machine sleeps at night with its fallback stopped. It
// resolves once a server is ready, once, and only if it fired.
import { HOLD } from "../fallback/decide.ts";

/** How long requests find no server, with none ready, before it's an alert, in milliseconds. */
export const NO_SERVER = 10 * 60_000;

/** Since when requests have found no server, with none ready, and whether it fired. */
export type Outage = { since: number; fired: boolean };

/** What `Presence` saw as it looked: whether any server is ready, and when a request last found none. */
export type Looked = { now: number; ready: boolean; unserved: number | null };

/** What to keep, and what to send: `"no_server"`, `"no_server_resolved"`, or nothing. */
export function outage(was: Outage | null, seen: Looked): { kept: Outage | null; send: "no_server" | "no_server_resolved" | null } {
  const { now, ready, unserved } = seen;
  if (ready) return { kept: null, send: was?.fired ? "no_server_resolved" : null };
  const asking = unserved !== null && now - unserved < HOLD;
  // Nobody asked for a while: one that fired stays so until a server is ready, and one that didn't is forgotten.
  if (!asking) return { kept: was?.fired ? was : null, send: null };
  const since = was?.since ?? unserved;
  if (!was?.fired && now - since >= NO_SERVER) return { kept: { since, fired: true }, send: "no_server" };
  return { kept: { since, fired: was?.fired ?? false }, send: null };
}

/** How long the edge's Worker fails most of its requests before it's an alert, in milliseconds. */
export const FAILING = 10 * 60_000;
/** How long a report of failing counts as it still failing: a Worker that fails reports at least every `REPORT` (`edge.ts`). */
export const FAILING_HOLD = 2 * 60_000;

/** What `Presence` saw as it looked: when an isolate of the Worker last reported failing most of its requests. */
export type Failed = { now: number; failed: number | null };

/**
 * What to keep, and what to send, of the Worker failing: `"edge_failing"` once it has failed, each report within
 * `FAILING_HOLD` of the one before, for `FAILING`, and `"edge_failing_resolved"` once, and only if it fired, when none
 * has come for `FAILING_HOLD`.
 */
export function failing(was: Outage | null, seen: Failed): { kept: Outage | null; send: "edge_failing" | "edge_failing_resolved" | null } {
  const { now, failed } = seen;
  if (failed === null || now - failed >= FAILING_HOLD) return { kept: null, send: was?.fired ? "edge_failing_resolved" : null };
  const since = was?.since ?? failed;
  if (!was?.fired && now - since >= FAILING) return { kept: { since, fired: true }, send: "edge_failing" };
  return { kept: { since, fired: was?.fired ?? false }, send: null };
}

/** How long an isolate counts its requests before it starts again, and how seldom it reports failing, in milliseconds. */
export const WINDOW = 60_000;
export const REPORT = 30_000;

/** What an isolate of the Worker has counted: when its window began, its requests since, how many failed, and when it last reported. */
export type Tally = { from: number; ok: number; failed: number; reported: number };

/**
 * The count once a request has `failed` or not, at `now`, and whether to report failing: when its isolate has failed
 * more requests in its window than it answered, at most every `REPORT`. A Durable Object call per request would be
 * billed by each, so only failing is told (`Presence.failed`).
 */
export function tallied(was: Tally, now: number, failed: boolean): { kept: Tally; report: boolean } {
  const from = now - was.from >= WINDOW ? { from: now, ok: 0, failed: 0 } : was;
  const kept = { ...was, ...from, ok: from.ok + (failed ? 0 : 1), failed: from.failed + (failed ? 1 : 0) };
  const report = failed && kept.failed > kept.ok && now - kept.reported >= REPORT;
  return { kept: report ? { ...kept, reported: now } : kept, report };
}
