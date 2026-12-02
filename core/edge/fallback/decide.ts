// When the network's fallback server starts and stops (`worker.ts`): a pure step, what its Durable Object saw as it
// looked and what it kept in, what to do and what to keep out, which `checks/fallback.ts` runs through every
// interleaving its assumptions allow.
//
// It runs only while it's used. It starts when a call finds no server to take it (the edge holds the call meanwhile,
// `origin.ts`), unless one of the network's servers is ready, or is restarting onto an update, which is back within
// seconds and the edge holds calls for: so a release's restart doesn't start it, and a server that crashed or lost
// its power has it started at the next look, within `LOOK`. It starts for the network's timed jobs too, as nothing
// else runs them while every server is off: at the next alarm one of them saw (a person's timer, `OneCore.Jobs`), and
// every `WAKE` for the jobs that are due every so often, which run late meanwhile. It stops once it has taken no call
// for `IDLE`, unless an alarm is due within it, or once another server has been ready for `COVERED`.

/** How often its Durable Object looks, in milliseconds. */
export const LOOK = 2_000;
/** How long a call is held at the edge for a server, as `origin.ts` has it: a call that found none longer ago has gone. */
export const HOLD = 28_000;
/** How long it runs with no call before it stops. */
export const IDLE = 5 * 60_000;
/** How often it starts, while it's stopped, for the jobs due every so often (an hour, the Backups app's). */
export const WAKE = 60 * 60_000;
/** How long another server has been ready before it stops. */
export const COVERED = 10 * 60_000;

/** What its Durable Object saw as it looked, times in ms since 1970. */
export type Seen = {
  now: number;
  /** Whether its container runs. */
  running: boolean;
  /** Whether another of the network's servers is ready. */
  ready: boolean;
  /** Whether another stopped to restart onto an update and isn't back yet (`Presence`'s `STOPPING`, a minute at most). */
  restarting: boolean;
  /** When a call last found no server to take it (`Presence.unserved`). */
  unserved: number | null;
  /** When it last took a call, as it said (`OneCore.Servers.say/0`). */
  called: number | null;
  /** When the next alarm each of the network's servers last saw is due, which for one gone may have passed. */
  alarms: number[];
};

/** What it keeps between looks: when it started, when another has been ready since, and when it last stopped. */
export type Kept = { started: number | null; covered: number | null; slept: number | null };

export type Do = "start" | "stop" | "nothing";

/** What to do as it looks, what to keep, and why, as its log says. */
export function decide(seen: Seen, kept: Kept): { act: Do; kept: Kept; why: string } {
  const { now } = seen;
  const slept = kept.slept ?? 0;
  if (seen.running) {
    const covered = seen.ready ? (kept.covered ?? now) : null;
    if (covered !== null && now - covered >= COVERED) return { act: "stop", kept: { started: null, covered: null, slept: now }, why: `another server has been ready for ${COVERED / 60_000} min` };
    // One that ran before its Durable Object kept when it started is taken as started now.
    const started = kept.started ?? now;
    const active = Math.max(seen.called ?? 0, started);
    const soon = seen.alarms.some((alarm) => alarm > now && alarm - now < IDLE);
    if (now - active >= IDLE && !soon) return { act: "stop", kept: { started: null, covered: null, slept: now }, why: `it has taken no call for ${IDLE / 60_000} min` };
    return { act: "nothing", kept: { ...kept, started, covered }, why: "" };
  }
  const nothing = { act: "nothing" as const, kept: { ...kept, started: null, covered: null }, why: "" };
  if (seen.ready || seen.restarting) return nothing;
  const wanted = seen.unserved !== null && seen.unserved > slept && now - seen.unserved < HOLD;
  const alarmed = seen.alarms.some((alarm) => alarm > slept && alarm <= now);
  const why = wanted ? "a call found no server to take it" : alarmed ? "an alarm is due" : now - slept >= WAKE ? "its timed jobs are due" : "";
  return why ? { act: "start", kept: { started: now, covered: null, slept: kept.slept }, why } : nothing;
}
