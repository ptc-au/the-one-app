// When the network's Cloudflare server starts and stops (`worker.ts`): a pure step, what its Durable Object saw as it
// looked and what it kept in, what to do and what to keep out, which `checks/server.ts` runs through every
// interleaving its assumptions allow.
//
// It runs only while it's used. It starts as the network's tunnel loses its last replica, as every server's does as
// its machine goes off or its network drops (4 Dec: PTC's one machine is on Wi-Fi that cuts out), unless one of the
// network's servers is ready, or is restarting onto an update, which is back within seconds and the edge holds calls
// for: so a release's restart doesn't start it. Its Durable Object asks the tunnel at each look (`Presence.probe`), and Cloudflare says there's no replica (530) once a server's cloudflared has gone, at once where it
// closed and within QUIC's idle timeout where its network dropped; it then starts, whichever server `Presence` still
// has as ready, where that would wait `KEEPALIVE` for one that went without a word. It starts too when a call finds
// no server to take it (the edge holds it meanwhile, `origin.ts`), as after it stopped with
// every server still off; and for the network's timed jobs, as nothing else runs them while every server is off: at
// the next alarm one of them saw (a person's timer, `core/runtime/src/serve/timer.rs`), and every `WAKE` for the
// jobs that are due every
// so often, which run late meanwhile. It stops once it has taken no call for `Seen.idle`, unless an alarm is due within it
// while no other server is ready to run it. Once another server is ready, the Cloudflare server steps aside
// (`core/runtime/src/serve/presence.rs`): calls and leases go to that one, so it takes none, and the same rule
// stops it.
//
// Its Durable Object looks as something that can change the answer happens, not on a timer: `Presence` tells it as a
// server comes or goes (or starts or stops, or joins or leaves) and as a call finds none (`Presence.poke`), and each
// look says when the next is due (`next`): soon while something is changing, at the next alarm or `WAKE` while it's
// stopped, and every `RUN` while it runs. Telling it may fail, as everything that crosses the network does, so a cron
// looks every `SAFETY` whatever was told, and what a look has to start for it starts at its next, however late.

/** How soon it looks again while something is changing: a server restarting onto an update, or a tunnel that hasn't said yet. */
export const LOOK = 2_000;
/** How often it looks while it runs: to stop it once it has been idle, and to keep what makes it the same server. */
export const RUN = 15_000;
/** The longest it goes between looks, which its Worker's cron makes (`server/wrangler.jsonc`), whatever it was told. */
export const SAFETY = 60_000;
/**
 * How long it runs with no call before it stops, unless the network's owner says otherwise (`Seen.idle`): long enough
 * that a person going from one thing to the next doesn't wait for it to start again, as one start takes about a minute.
 */
export const IDLE = 5 * 60_000;
/**
 * How long its own server may take to start, as it joins or moves the network's data to the runtime, which takes no
 * call and so isn't idle: PTC's took over 5 min on 6 Dec, and was stopped part-way at each wake. One that hasn't
 * started by then won't, so it's idle from then on, and stops.
 */
export const START = 30 * 60_000;
/** How often it starts, while it's stopped, for the jobs due every so often (an hour, the Backups app's). */
export const WAKE = 60 * 60_000;

/** What its Durable Object saw as it looked, times in ms since 1970. */
export type Seen = {
  now: number;
  /** Whether its container runs. */
  running: boolean;
  /** Whether its own server runs, as it said at the edge: one still starting takes no call yet. */
  up: boolean;
  /** Whether another of the network's servers is ready. */
  ready: boolean;
  /** Whether another is restarting onto an update, as the network's update has it, till it's to be back (`Presence.restarting`). */
  restarting: boolean;
  /** When a call last found no server to take it (`Presence.unserved`). */
  unserved: number | null;
  /** What the network's tunnel said as it looked (`Presence.probe`), `null` where it didn't answer in time. */
  tunnel: Tunnel | null;
  /** When it last took a call, as it said (`core/runtime/src/serve/presence.rs`). */
  called: number | null;
  /** When the next alarm each of the network's servers last saw is due, which for one gone may have passed. */
  alarms: number[];
  /**
   * How long it runs with no call before it stops: what the network's owner chose (`sign-in set_network`'s
   * `sleep_after`), as a Cloudflare Container's `sleepAfter` is its owner's, or `IDLE`.
   */
  idle: number;
};

/**
 * What a request to the network's tunnel found: a replica that answered, whatever it said, or none (Cloudflare's 530,
 * `tunnel-530`).
 */
export type Tunnel = "answered" | "empty";

/**
 * What the edge asks the network's servers (`origin.ts`, `relay/relay.ts`): a call, held until a server takes it; a
 * client listening for what they say (`GET /mcp`); the app's connection to the relay and iroh's probe of how far away
 * it is (`/relay`, `/ping`), which run on the relay's own tunnel; the edge's own notification to them, as of a
 * server that came or went; and a webhook that may wait for a server to be on (`/webhooks/…?background`).
 */
export const REQUESTS = ["call", "listen", "relay", "ping", "notification", "background"] as const;
export type Request = (typeof REQUESTS)[number];

/**
 * When a call, the one request that wakes the Cloudflare server, last found no server, as `Presence` keeps it, from `was`, at
 * `now`: a network whose server sleeps while nobody uses it (PTC's) wakes for what someone does, not for an open
 * window listening, nor the app's own retries of the relay and its probe, which every device with the app makes, and
 * which kept it up all night. The same is what the alert where there's no server counts (`relay/outage.ts`), as a
 * network asleep with nobody calling is no outage.
 */
export function unserved(was: number | null, now: number, request: Request): number | null {
  return request === "call" ? now : was;
}

/**
 * Whether the network is asleep, as a request in the background that finds no server is told (`Presence.asleep`): no
 * server of the network is here (`here`), none is restarting onto an update, and its Cloudflare server doesn't run, which
 * a call wakes. Otherwise a server is on its way, and the request is asked again.
 */
export function asleep(seen: { here: boolean; restarting: boolean; running: boolean }): boolean {
  return !seen.here && !seen.restarting && !seen.running;
}

/**
 * Whether a server of the network is on its way, as what answers a request that found none says (`Presence.waking`): none is
 * here (`here`), and one is restarting onto an update, or its Cloudflare server is starting, which is what a call wakes.
 * Not asleep, and not an outage.
 */
export function waking(seen: { here: boolean; restarting: boolean; running: boolean }): boolean {
  return !seen.here && !asleep(seen);
}

/**
 * What it keeps between looks: when it started, when it last stopped, when the network's tunnel last answered as it
 * looked while it wasn't running, which another of the network's servers did, and when a look while it ran last found
 * its own server still starting.
 */
export type Kept = { started: number | null; slept: number | null; served: number | null; starting: number | null };

export type Do = "start" | "stop" | "nothing";

/**
 * What to do as it looks, what to keep, why, as its log says, and when it next needs to look (`null`: nothing it
 * knows of is due, so it waits to be told, or for the cron).
 */
export function decide(seen: Seen, kept: Kept): { act: Do; kept: Kept; why: string; next: number | null } {
  const done = decided(seen, kept);
  return { ...done, next: looksAt(seen, done.act, done.kept) };
}

/** When it next needs to look, once it has done `act` and kept `kept`, as it saw `seen`. */
function looksAt(seen: Seen, act: Do, kept: Kept): number | null {
  const { now } = seen;
  if (act === "start" || (seen.running && act !== "stop")) return now + RUN;
  if (seen.tunnel === null || seen.restarting) return now + LOOK;
  // The next alarm any server saw, and the next time its timed jobs are due, each of which starts it as it comes.
  const due = [(kept.slept ?? 0) + WAKE, ...seen.alarms].filter((at) => at > now);
  return due.length ? Math.min(...due) : null;
}

function decided(seen: Seen, kept: Kept): { act: Do; kept: Kept; why: string } {
  const { now, unserved, ready } = seen;
  const slept = kept.slept ?? 0;
  // While it runs, the tunnel's answer may be its own.
  const served = seen.tunnel === "answered" && !seen.running ? now : kept.served;
  if (seen.running) {
    // One that ran before its Durable Object kept when it started is taken as started now.
    const started = kept.started ?? now;
    // Its server takes no call while it starts, so it's idle only from once it runs, or `START` after it started, or
    // as another server is ready, which takes the calls.
    const starting = !seen.up && !ready && now - started < START ? now : kept.starting;
    const active = Math.max(seen.called ?? 0, started, starting ?? 0);
    // An alarm another server that's ready runs isn't the Cloudflare server's to wait for.
    const soon = !ready && seen.alarms.some((alarm) => alarm > now && alarm - now < seen.idle);
    if (now - active >= seen.idle && !soon) return { act: "stop", kept: { started: null, slept: now, served, starting: null }, why: `it has taken no call for ${seen.idle / 60_000} min` };
    return { act: "nothing", kept: { ...kept, started, served, starting }, why: "" };
  }
  const nothing = { act: "nothing" as const, kept: { ...kept, started: null, served, starting: null }, why: "" };
  // A tunnel with no replica has no server that takes a call, whichever `Presence` still has as ready: it takes a server
  // as gone only once it hasn't answered it for `KEEPALIVE`, as one taken as gone sooner may still run writes.
  if ((ready && seen.tunnel !== "empty") || seen.restarting) return nothing;
  // The tunnel had a server since it last stopped, and has none now.
  const lost = seen.tunnel === "empty" && kept.served !== null && kept.served > slept;
  // A call the edge still holds tells `Presence` at each try (`origin.ts`), so one told within the longest gap between
  // looks may still be waiting.
  const wanted = unserved !== null && unserved > slept && now - unserved < SAFETY;
  const alarmed = seen.alarms.some((alarm) => alarm > slept && alarm <= now);
  const why = lost
    ? "the network's tunnel lost its last server"
    : wanted
      ? "a request found no server to take it"
      : alarmed
        ? "an alarm is due"
        : now - slept >= WAKE
          ? "its timed jobs are due"
          : "";
  return why ? { act: "start", kept: { started: now, slept: kept.slept, served, starting: null }, why } : nothing;
}
