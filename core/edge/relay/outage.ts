// Whether the network has no server for its people, as the edge sees it: the alert the network can't raise itself, as
// GreptimeDB's alerts are raised by its servers (`apps/greptimedb`). A pure step, of what `Presence` saw as it looked
// and what it kept, which `checks/fallback.ts` runs through every interleaving with the fallback server's.
//
// The network's alert, `network down`, for what its own servers can't say, as GreptimeDB's alerts are raised by them
// (`apps/greptimedb`): what people feel. A pure step, of what `Presence` saw as it looked and what it kept, which
// `checks/outage.ts` runs through every interleaving. It has two causes, each its own step here: calls finding no
// server, and the edge's own Worker failing most of its requests.
//
// No server fires once requests have found no server (530, 502, 503 or 504 from the network's tunnel, or one the edge
// gave up on, `origin.ts`) for `NO_SERVER`, each within `ASK` of the one before, whatever a server's ready flag says: a server can say it's ready
// and answer nobody. A network whose server sleeps and wakes for a call is not down, as the first call is answered in
// seconds; it resolves once `ASK` passes with no request finding none, once, and only if it fired.
import { HOLD } from "../fallback/decide.ts";

/** How long requests find no server before it's an alert, in milliseconds. */
export const NO_SERVER = 10 * 60_000;

/** How long after a request found no server another still counts as the same outage: a person's app calls again once the edge stops holding the last, every `HOLD`. */
export const ASK = 2 * HOLD;

/** Since when requests have found no server, and whether it fired. */
export type Outage = { since: number; fired: boolean };

/** What `Presence` saw as it looked: when a request last found no server. */
export type Looked = { now: number; refused: number | null };

/**
 * When a request last found no server, from `was`, as `request` finds none at `now`: every request the edge passes to a
 * server counts, a call, a page's listening, the relay and its probe, so what people feel is what's counted, but not the
 * edge's own notifications to the servers and its background webhooks, which nobody waits for. (What wakes the network's
 * fallback server is `unserved` in `fallback/decide.ts`, which only a call does.)
 */
export const refusing = (was: number | null, now: number, request: string): number | null => (request === "notification" || request === "background" ? was : now);

/** What to keep, and what to send: `"no_server"`, `"no_server_resolved"`, or nothing. */
export function outage(was: Outage | null, seen: Looked): { kept: Outage | null; send: "no_server" | "no_server_resolved" | null } {
  const { now, refused } = seen;
  if (refused === null || now - refused >= ASK) return { kept: null, send: was?.fired ? "no_server_resolved" : null };
  const since = was?.since ?? refused;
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
