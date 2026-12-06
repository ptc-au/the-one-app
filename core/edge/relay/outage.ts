// Whether the network has no server for its people, as the edge sees it: the alert the network can't raise itself, as
// GreptimeDB's alerts are raised by its servers (`apps/greptimedb`). A pure step, of what `Presence` saw as it looked
// and what it kept, which `checks/server.ts` runs through every interleaving with the Cloudflare server's.
//
// The network's alert, `network down`, for what its own servers can't say, as GreptimeDB's alerts are raised by them
// (`apps/greptimedb`): what people feel. A pure step, of what `Presence` saw as it looked and what it kept, which
// `checks/outage.ts` runs through every interleaving. It has two causes, each its own step here: calls finding no
// server, and the edge's own Worker failing most of its requests.
//
// No server fires once calls have found no server (530, 502, 503 or 504 from the network's tunnel, `origin.ts`) for
// `NO_SERVER`, each within `ASK` of the one before, whatever a server's ready flag says: a server can say it's ready
// and answer nobody. A network whose server sleeps and wakes for a call is not down, as the first call is answered in
// seconds; it resolves once `ASK` passes with no call finding none, once, and only if it fired.

/** How long calls find no server before it's an alert, in milliseconds. */
export const NO_SERVER = 10 * 60_000;

/**
 * How long after a call found no server another still counts as the same outage: the edge tells `Presence` of a call it
 * holds at each try (`origin.ts`), and a person's app calls again soon after its own timeout ends one.
 */
export const ASK = 60_000;

/** Since when calls have found no server, and whether it fired. */
export type Outage = { since: number; fired: boolean };

/** What `Presence` saw as it looked: when a call last found no server. */
export type Looked = { now: number; unserved: number | null };

/** What to keep, and what to send: `"no_server"`, `"no_server_resolved"`, or nothing. */
export function outage(was: Outage | null, seen: Looked): { kept: Outage | null; send: "no_server" | "no_server_resolved" | null } {
  const { now, unserved } = seen;
  if (unserved === null || now - unserved >= ASK) return { kept: null, send: was?.fired ? "no_server_resolved" : null };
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

/** How old the oldest telemetry an app's server hasn't taken may be, in milliseconds, before it counts as not taken: a server takes each minute's. */
export const UNTAKEN = 15 * 60_000;
/** How long a server has to be ready, with that much waiting, before it's an alert: one that just woke is given time to take what waited for it. */
export const CATCHING_UP = 5 * 60_000;

/** What `Presence` saw as it looked: how long the oldest telemetry not taken has waited, or `null` for none, and whether a server is ready. */
export type Taking = { now: number; waiting: number | null; served: boolean };

/**
 * What to keep, and what to send, of the network's telemetry not being taken: `"telemetry_untaken"` once it has waited
 * `UNTAKEN` or more, with a server ready for `CATCHING_UP`, and `"telemetry_untaken_resolved"` once, and only if it fired,
 * when what waits is younger. With no server ready nothing is decided: a network whose servers sleep has telemetry waiting
 * for the next one, which is not a fault.
 */
export function taken(was: Outage | null, seen: Taking): { kept: Outage | null; send: "telemetry_untaken" | "telemetry_untaken_resolved" | null } {
  const { now, waiting, served } = seen;
  if (!served) return { kept: was?.fired ? was : null, send: null };
  if (waiting === null || waiting < UNTAKEN) return { kept: null, send: was?.fired ? "telemetry_untaken_resolved" : null };
  const since = was?.since ?? now;
  if (!was?.fired && now - since >= CATCHING_UP) return { kept: { since, fired: true }, send: "telemetry_untaken" };
  return { kept: { since, fired: was?.fired ?? false }, send: null };
}

/**
 * A webhook subscribed to an alert, as the network's servers keep it (`core/runtime/src/serve/events.rs`): to the event
 * `name` (`greptimedb.alert_firing` or `greptimedb.alert_resolved`; none is both), only where each of `arguments` is what
 * the alert's data says, until `expires` (milliseconds, or `null` for no end).
 */
export type Hook = { name?: string; arguments?: Record<string, unknown>; expires?: number | null };

/** Which of `subscriptions` an alert `event` with `data` goes to at `now`: those subscribed to it, matching and not ended, as a server's own are. */
export function recipients<T extends Hook>(subscriptions: T[], event: string, data: Record<string, unknown>, now: number): T[] {
  return subscriptions.filter(
    (one) => (one.name === undefined || one.name === event) && (one.expires == null || one.expires > now) && Object.entries(one.arguments ?? {}).every(([key, value]) => data[key] === value),
  );
}
