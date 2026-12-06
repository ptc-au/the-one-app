// Alert rules over the network's telemetry, as Prometheus's alerting rules have them: a rule is a query (`sql`), whose
// rows are what's wrong now, each row an alert by its columns other than `value` and `detail` (its labels; `detail` is
// what it says of itself, as a Prometheus alert's annotations do), which is pending until it has been there `for`
// seconds, and then a candidate. Where Prometheus would fire it, a model is asked first whether it's worth waking
// someone for (`judge.ts`): one that is fires (`greptimedb.alert_firing`), and one that isn't is kept quiet, so it's
// asked once per incident, not each minute. Either is over once its row has been gone `keep_firing_for` seconds, and
// one that fired resolves then (`greptimedb.alert_resolved`), once.
//
// Plain functions of the alerts a rule has (by key), what its query gave and the time, so they're checked alone. Each
// is applied in one transaction of the app's database, so a server that stops, or two that evaluate at once as the
// lease moves, neither fire twice nor lose one that fired. A candidate being judged is claimed (`claim`), and a verdict
// is taken only for the claim it was asked under, so one that comes back after another server asked again is dropped;
// one claimed longer than `JUDGING` ago, whose server stopped while it asked, is asked again.
//
// A release (a server, the edge or a device taking a build) cuts calls and bursts errors for a few minutes, and what it
// cut stops by itself. So a candidate that began just after one waits until the release has settled and its value has
// stopped rising (`rose` is when it last did), or it has been there `PATIENCE` seconds, and is judged only if its row
// still shows then: a burst that's gone by then was never an alert, and one that's there is judged knowing it stopped
// rising (`releaseOf`) or didn't.

export interface Alert {
  state: "pending" | "judging" | "firing" | "quiet";
  labels: Record<string, string>;
  since: number;
  seen: number;
  rose?: number;
  value?: number | null;
  detail?: string | null;
  claim?: string;
  asked?: number;
  reason?: string | null;
  kind?: string | null;
  judged?: number;
  resolved?: number;
}

export interface Row {
  labels: Record<string, string>;
  value: number | null;
  detail: string | null;
}

export interface Rule {
  for?: number;
  keep_firing_for?: number;
}

export interface Verdict {
  send: boolean;
  kind: string | null;
  reason: string | null;
}

export type Action =
  | { do: "judge"; key: string; alert: Alert }
  | { do: "resolve"; key: string; alert: Alert };

/** How long after a release its burst is over, in seconds. */
const SETTLE = 300;
/** How long before a candidate began a release can be, and how long after, for it to have begun just after one, in seconds. */
const LEAD = 600;
const LAG = 120;
/** How long a candidate's value has gone without rising, in seconds, for it to have stopped. */
const QUIET = 120;
/** The longest a candidate waits for releases to settle since it began, in seconds. */
const PATIENCE = 900;
/** How long a candidate stays claimed by whoever asked the model about it, in seconds: longer than the model is given. */
export const JUDGING = 120;
/** Short-lived noise kinds (a build restart, release burst, or build note) are re-judged if the condition still holds past their normal length. */
export const SHORT_LIVED_NOISE = new Set(["a release's burst", "servers restarting for builds", "a build or release"]);
/** How long after a short-lived noise verdict a still-active candidate is judged again, in seconds. */
export const REJUDGE_AFTER = 600;

/** An alert's key: its labels as canonical JSON, keys sorted, so the same row of a query is the same alert each time. */
export const key = (labels: Record<string, string>) =>
  `{${Object.entries(labels)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`)
    .join(",")}}`;

/**
 * What an evaluation of `rule` at `now` (seconds) makes of what its query gave, `rows`, given its `alerts` as they
 * were: the alerts as they are now and what to do, each `judge` (ask the model, under the alert's new `claim`) or
 * `resolve` (it fired, and is over). `releases` is when the network took a build lately (seconds).
 */
export function evaluate(
  alerts: Record<string, Alert>,
  rows: readonly Row[],
  rule: Rule,
  now: number,
  claim: () => string,
  releases: readonly number[],
): { alerts: Record<string, Alert>; actions: Action[] } {
  const present = new Map(rows.map((row) => [key(row.labels), row]));
  const kept: Record<string, Alert> = {};
  const actions: Action[] = [];
  for (const k of new Set([...Object.keys(alerts), ...present.keys()])) {
    const [alert, action] = step(alerts[k], present.get(k), rule, now, claim, releases);
    if (alert) kept[k] = alert;
    if (action) actions.push({ ...action, key: k });
  }
  return { alerts: kept, actions };
}

type Stepped = [Alert | null, { do: "judge" | "resolve"; alert: Alert } | null];

// One alert: what it was, its row now (none where its query gave none): as it is now and what to do.
function step(was: Alert | undefined, row: Row | undefined, rule: Rule, now: number, claim: () => string, releases: readonly number[]): Stepped {
  if (!was && !row) return [null, null];
  if (!was && row) {
    return step({ state: "pending", labels: row.labels, since: now, seen: now }, row, rule, now, claim, releases);
  }
  const alert = was!;
  if (!row) {
    const over = now - alert.seen >= (rule.keep_firing_for ?? 0);
    if (alert.state === "pending" || alert.state === "judging") return [null, null];
    if (!over) return [alert, null];
    if (alert.state === "firing") return [null, { do: "resolve", alert: { ...alert, resolved: now } }];
    return [null, null];
  }
  const rose = rises(alert.value, row.value) ? now : (alert.rose ?? alert.since);
  const next: Alert = { ...alert, seen: now, value: row.value, detail: row.detail, rose };
  if (next.state === "pending" && now - next.since >= (rule.for ?? 0) && !holding(next, releases, now)) return judge(next, now, claim);
  if (next.state === "judging" && now - next.asked! >= JUDGING) return judge(next, now, claim);
  if (next.state === "quiet" && next.kind && SHORT_LIVED_NOISE.has(next.kind) && now - (next.judged ?? next.since) >= REJUDGE_AFTER) {
    return judge(next, now, claim);
  }
  return [next, null];
}

const rises = (was: number | null | undefined, now: number | null | undefined) =>
  typeof was === "number" && typeof now === "number" && now > was;

const holding = (alert: Alert, releases: readonly number[], now: number) => {
  const release = around(alert, releases);
  return release !== null && now - alert.since < PATIENCE && !settled(alert, release, now);
};

/**
 * The release (one of `releases`, seconds) that `alert` began just after, where as of `now` it has settled and the
 * alert's value has stopped rising: what a release cuts and then stops, which `evaluate` holds a candidate for.
 * `null` where it began after none, or goes on.
 */
export function releaseOf(alert: Pick<Alert, "since" | "rose">, releases: readonly number[], now: number): number | null {
  const release = around(alert, releases);
  return release !== null && settled(alert, release, now) ? release : null;
}

const settled = (alert: Pick<Alert, "since" | "rose">, release: number, now: number) =>
  now >= release + SETTLE && now - (alert.rose ?? alert.since) >= QUIET;

// When the last release was that `alert` began just after, or in the middle of, or null where it began after none.
function around(alert: Pick<Alert, "since">, releases: readonly number[]): number | null {
  const near = releases.filter((r) => r >= alert.since - LEAD && r <= alert.since + LAG);
  return near.length ? Math.max(...near) : null;
}

function judge(alert: Alert, now: number, claim: () => string): Stepped {
  const judging: Alert = { ...alert, state: "judging", claim: claim(), asked: now };
  return [judging, { do: "judge", alert: judging }];
}

/**
 * What a verdict on the alert `key`, asked under `claim`, makes of `alerts` at `now`: the alerts and the action, `fire`
 * for one worth waking someone for, `quiet` for one that isn't, or `null` where the alert is no longer that claim's
 * (it's over, or another asked since), and the verdict is dropped.
 */
export function judged(
  alerts: Record<string, Alert>,
  k: string,
  claim: string | undefined,
  verdict: Verdict,
  now: number,
): { alerts: Record<string, Alert>; action: { do: "fire" | "quiet"; alert: Alert } | null } {
  const was = alerts[k];
  if (!was || was.state !== "judging" || was.claim !== claim) return { alerts, action: null };
  const { claim: _c, asked: _a, ...rest } = was;
  const alert: Alert = { ...rest, state: verdict.send ? "firing" : "quiet", reason: verdict.reason, kind: verdict.kind, judged: now };
  return { alerts: { ...alerts, [k]: alert }, action: { do: verdict.send ? "fire" : "quiet", alert } };
}
