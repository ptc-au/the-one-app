// When the network's fallback server starts and stops (`worker.ts`): a pure step, what its Durable Object saw as it
// looked and what it kept in, what to do and what to keep out, which `checks/fallback.ts` runs through every
// interleaving its assumptions allow.
//
// It runs only while it's used. It starts when any request a client makes finds no server to take it (the edge holds a call meanwhile,
// `origin.ts`), unless one of the network's servers is ready, or is restarting onto an update, which is back within
// seconds and the edge holds calls for: so a release's restart doesn't start it, and a server that crashed or lost
// its power has it started once a call finds none, within `LOOK`. One that went without a word is still ready as
// `Presence` has it, for up to 45 s, but the network's tunnel has no replica of it (`origin.ts`): once calls have found no
// server for `BLIP`, it's taken as gone, and a shorter blip of its network doesn't start the fallback. It starts for the network's timed jobs too, as nothing
// else runs them while every server is off: at the next alarm one of them saw (a person's timer, `OneCore.Jobs`), and
// every `WAKE` for the jobs that are due every so often, which run late meanwhile. It stops once it has taken no call
// for `IDLE`, unless an alarm is due within it while no other server is ready to run it. Once another server is
// ready, the fallback steps aside (`OneCore.Servers.Aside`): calls and leases go to that one, so it takes none, and
// the same rule stops it.

/** How often its Durable Object looks, in milliseconds. */
export const LOOK = 2_000;
/** How long a call is held at the edge for a server, as `origin.ts` has it: a call that found none longer ago has gone. */
export const HOLD = 28_000;
/** How long calls find no server, while one is ready as `Presence` has it, before that one is taken as gone. */
export const BLIP = 5_000;
/** How long it runs with no call before it stops. */
export const IDLE = 5 * 60_000;
/** How often it starts, while it's stopped, for the jobs due every so often (an hour, the Backups app's). */
export const WAKE = 60 * 60_000;

/** What its Durable Object saw as it looked, times in ms since 1970. */
export type Seen = {
  now: number;
  /** Whether its container runs. */
  running: boolean;
  /** Whether another of the network's servers is ready. */
  ready: boolean;
  /** Whether another stopped to restart onto an update and isn't back yet (`Presence`'s `STOPPING`, a minute at most). */
  restarting: boolean;
  /** When calls began to find no server to take them, and when one last did (`Presence.unserved`). */
  unserved: Unserved | null;
  /** When it last took a call, as it said (`OneCore.Servers.say/0`). */
  called: number | null;
  /** When the next alarm each of the network's servers last saw is due, which for one gone may have passed. */
  alarms: number[];
};

/** When calls began to find no server, one held after another, and when one last did, in ms since 1970. */
export type Unserved = { since: number; at: number };

/**
 * What the edge asks the network's servers (`origin.ts`, `relay/relay.ts`): a call, held until a server takes it; a
 * client listening for what they say (`GET /mcp`); the app's connection to the relay and iroh's probe of how far away
 * it is (`/relay`, `/ping`), which run on the relay's own tunnel; and the edge's own notification to them, as of a
 * server that came or went.
 */
export const REQUESTS = ["call", "listen", "relay", "ping", "notification"] as const;
export type Request = (typeof REQUESTS)[number];

/** How long after a call found no server another that does is still the same span of it: a held call tries every 250 ms. */
export const STILL = 1_000;

/**
 * What `Presence` keeps once `request` found no server, at `now`, from what it kept (`was`): any a client makes wakes
 * the fallback, as the app's own retries of the relay are all a person's devices may make while every server is off
 * (3 Dec). Only a held call, which tries again every 250 ms, makes a span long enough to say a server that's ready went
 * without a word (`BLIP`): the relay has a tunnel of its own, run by one server, which has none for a while as it
 * moves to another, while the network's servers are ready. The edge's own notification wakes nothing, as it tells of
 * the fallback stopping too.
 */
export function unserved(was: Unserved | null, now: number, request: Request): Unserved | null {
  if (request === "notification") return was;
  const ongoing = was !== null && now - was.at < STILL;
  if (request === "call") return { since: ongoing ? was.since : now, at: now };
  return ongoing ? was : { since: now, at: now };
}

/** What it keeps between looks: when it started, and when it last stopped. */
export type Kept = { started: number | null; slept: number | null };

export type Do = "start" | "stop" | "nothing";

/** What to do as it looks, what to keep, and why, as its log says. */
export function decide(seen: Seen, kept: Kept): { act: Do; kept: Kept; why: string } {
  const { now, unserved } = seen;
  const slept = kept.slept ?? 0;
  // Calls find no server still, as they have for `BLIP`: the one `Presence` has as ready went without a word.
  const gone = unserved !== null && now - unserved.at < LOOK && unserved.at - unserved.since >= BLIP;
  const ready = seen.ready && !gone;
  if (seen.running) {
    // One that ran before its Durable Object kept when it started is taken as started now.
    const started = kept.started ?? now;
    const active = Math.max(seen.called ?? 0, started);
    // An alarm another server that's ready runs isn't the fallback's to wait for.
    const soon = !ready && seen.alarms.some((alarm) => alarm > now && alarm - now < IDLE);
    if (now - active >= IDLE && !soon) return { act: "stop", kept: { started: null, slept: now }, why: `it has taken no call for ${IDLE / 60_000} min` };
    return { act: "nothing", kept: { ...kept, started }, why: "" };
  }
  const nothing = { act: "nothing" as const, kept: { ...kept, started: null }, why: "" };
  if (ready || seen.restarting) return nothing;
  const wanted = unserved !== null && unserved.at > slept && now - unserved.at < HOLD;
  const alarmed = seen.alarms.some((alarm) => alarm > slept && alarm <= now);
  const why = wanted ? "a request found no server to take it" : alarmed ? "an alarm is due" : now - slept >= WAKE ? "its timed jobs are due" : "";
  return why ? { act: "start", kept: { started: now, slept: kept.slept }, why } : nothing;
}
