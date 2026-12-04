// When the network's fallback server starts and stops (`worker.ts`): a pure step, what its Durable Object saw as it
// looked and what it kept in, what to do and what to keep out, which `checks/fallback.ts` runs through every
// interleaving its assumptions allow.
//
// It runs only while it's used. It starts as the network's tunnel loses its last replica, as every server's does as
// its machine goes off or its network drops (4 Dec: PTC's one machine is on Wi-Fi that cuts out), unless one of the
// network's servers is ready, or is restarting onto an update, which is back within seconds and the edge holds calls
// for: so a release's restart doesn't start it. Its Durable Object asks the tunnel at each look (`Presence.probe`), and Cloudflare says there's no replica (530) once a server's cloudflared has gone, at once where it
// closed and within QUIC's idle timeout where its network dropped; `Presence` then takes every server it hadn't heard
// from since as gone, where it would have waited 45 s for one that went without a word. It starts too when a call finds
// no server to take it (the edge holds it meanwhile, `origin.ts`), as after it stopped with
// every server still off; and for the network's timed jobs, as nothing else runs them while every server is off: at
// the next alarm one of them saw (a person's timer, `OneCore.Jobs`), and every `WAKE` for the jobs that are due every
// so often, which run late meanwhile. It stops once it has taken no call for `IDLE`, unless an alarm is due within it
// while no other server is ready to run it. Once another server is ready, the fallback steps aside
// (`OneCore.Servers.Aside`): calls and leases go to that one, so it takes none, and the same rule stops it.

/** How often its Durable Object looks, in milliseconds. */
export const LOOK = 2_000;
/** How long a call is held at the edge for a server, as `origin.ts` has it: a call that found none longer ago has gone. */
export const HOLD = 28_000;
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
  /** When a call last found no server to take it (`Presence.unserved`). */
  unserved: number | null;
  /** What the network's tunnel said as it looked (`Presence.probe`), `null` where it didn't answer in time. */
  tunnel: Tunnel | null;
  /** When it last took a call, as it said (`OneCore.Servers.say/0`). */
  called: number | null;
  /** When the next alarm each of the network's servers last saw is due, which for one gone may have passed. */
  alarms: number[];
};

/**
 * What a request to the network's tunnel found: a replica that answered, whatever it said, or none (Cloudflare's 530,
 * `tunnel-530`).
 */
export type Tunnel = "answered" | "empty";

/**
 * What the edge asks the network's servers (`origin.ts`, `relay/relay.ts`): a call, held until a server takes it; a
 * client listening for what they say (`GET /mcp`); the app's connection to the relay and iroh's probe of how far away
 * it is (`/relay`, `/ping`), which run on the relay's own tunnel; and the edge's own notification to them, as of a
 * server that came or went.
 */
export const REQUESTS = ["call", "listen", "relay", "ping", "notification"] as const;
export type Request = (typeof REQUESTS)[number];

/**
 * When a call, the one request that wakes the fallback, last found no server, as `Presence` keeps it, from `was`, at
 * `now`: a network whose server sleeps while nobody uses it (PTC's) wakes for what someone does, not for an open
 * window listening, nor the app's own retries of the relay and its probe, which every device with the app makes, and
 * which kept it up all night. The same is what the alert where there's no server counts (`relay/outage.ts`), as a
 * network asleep with nobody calling is no outage.
 */
export function unserved(was: number | null, now: number, request: Request): number | null {
  return request === "call" ? now : was;
}

/**
 * What it keeps between looks: when it started, when it last stopped, and when the network's tunnel last answered as it
 * looked while it wasn't running, which another of the network's servers did.
 */
export type Kept = { started: number | null; slept: number | null; served: number | null };

export type Do = "start" | "stop" | "nothing";

/** What to do as it looks, what to keep, and why, as its log says. */
export function decide(seen: Seen, kept: Kept): { act: Do; kept: Kept; why: string } {
  const { now, unserved, ready } = seen;
  const slept = kept.slept ?? 0;
  // While it runs, the tunnel's answer may be its own.
  const served = seen.tunnel === "answered" && !seen.running ? now : kept.served;
  if (seen.running) {
    // One that ran before its Durable Object kept when it started is taken as started now.
    const started = kept.started ?? now;
    const active = Math.max(seen.called ?? 0, started);
    // An alarm another server that's ready runs isn't the fallback's to wait for.
    const soon = !ready && seen.alarms.some((alarm) => alarm > now && alarm - now < IDLE);
    if (now - active >= IDLE && !soon) return { act: "stop", kept: { started: null, slept: now, served }, why: `it has taken no call for ${IDLE / 60_000} min` };
    return { act: "nothing", kept: { ...kept, started, served }, why: "" };
  }
  const nothing = { act: "nothing" as const, kept: { ...kept, started: null, served }, why: "" };
  if (ready || seen.restarting) return nothing;
  // The tunnel had a server since it last stopped, and has none now.
  const lost = seen.tunnel === "empty" && kept.served !== null && kept.served > slept;
  const wanted = unserved !== null && unserved > slept && now - unserved < HOLD;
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
  return why ? { act: "start", kept: { started: now, slept: kept.slept, served }, why } : nothing;
}
