// Edge outage detection: fires `edge_failing` when an isolate fails most of its requests
// continuously for `FAILING`, and resolves once reports stop for `FAILING_HOLD`.

export const FAILING = 10 * 60_000;
export const FAILING_HOLD = 2 * 60_000;

export type Outage = { since: number; fired: boolean };
export type Failed = { now: number; failed: number | null };

export function failing(was: Outage | null, seen: Failed): { kept: Outage | null; send: "edge_failing" | "edge_failing_resolved" | null } {
  const { now, failed } = seen;
  if (failed === null || now - failed >= FAILING_HOLD) return { kept: null, send: was?.fired ? "edge_failing_resolved" : null };
  const since = was?.since ?? failed;
  if (!was?.fired && now - since >= FAILING) return { kept: { since, fired: true }, send: "edge_failing" };
  return { kept: { since, fired: was?.fired ?? false }, send: null };
}

export const WINDOW = 60_000;
export const REPORT = 30_000;

export type Tally = { from: number; ok: number; failed: number; reported: number };

export function tallied(was: Tally, now: number, failed: boolean): { kept: Tally; report: boolean } {
  const from = now - was.from >= WINDOW ? { from: now, ok: 0, failed: 0 } : was;
  const kept = { ...was, ...from, ok: from.ok + (failed ? 0 : 1), failed: from.failed + (failed ? 1 : 0) };
  const report = failed && kept.failed > kept.ok && now - kept.reported >= REPORT;
  return { kept: report ? { ...kept, reported: now } : kept, report };
}

export type Hook = { name?: string; arguments?: Record<string, unknown>; expires?: number | null };

export function recipients<T extends Hook>(subscriptions: T[], event: string, data: Record<string, unknown>, now: number): T[] {
  return subscriptions.filter(
    (one) => (one.name === undefined || one.name === event) && (one.expires == null || one.expires > now) && Object.entries(one.arguments ?? {}).every(([key, value]) => data[key] === value),
  );
}
