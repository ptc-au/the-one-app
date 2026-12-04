// The edge's own update in every interleaving: `bun tooling/explore/states.ts core/edge/checks/edge-deploys.ts`.
//
// It runs the real decisions (`updater/rules.ts`) with two servers that deploy the edge, each told as
// `OneCore.Release.instructed/2` tells it, once for each time it's asked, and each deploy as `deploy.js` does it: it
// reads what's live, deploys its build, and then either says it ended or rolls back to what it read, unless it's out of
// time (`--until`, which it stops a minute before). The servers' own update is checked in `update.ts`: here the
// servers take each build at once, whenever the environment says, as one move. The environment publishes newer builds
// as a deploy runs (PTC's every few minutes, 3 Dec), fails a deploy's check, restarts a server, which leaves its deploy
// running, whose end the restarted server says as it finds it beside the deploy's marker (`software_update.ex`), and
// lets time pass to the updater's alarm or a deploy's end of time, which stops it, saying so the same way.
// After each step:
// - no two deploys run at once, so none rolls back over another's (both networks, 3 Dec);
// - no time passes while the update waits on a deploy that has ended, as one a restart left unheard held the next
//   build's until its end of time (personal network, 4 Dec: up to 10 min a build in a burst of releases);
// and once nothing more can happen, the edge is the newest build, or the update says why not.
import type { Machine } from "../../../tooling/explore/states.ts";
import { alarmAt, expire, initial, instructions, update, type Input, type Presence, type Reported, type State } from "../updater/rules.ts";

/** How long before its `until` a deploy stops, as `deploy.js`'s `MARGIN`. */
const MARGIN = 60_000;
const START = 1_000_000;
const BUILDS = ["0.1.0+100.a", "0.1.0+101.b", "0.1.0+102.c"];
const KEYS = ["a", "b"];

/** A deploy, as `deploy.js` runs it: its server, its build, what was live as it began, how far it is, and its end of time. */
type Deploy = { server: string; build: string; before?: string; step: "begun" | "deployed"; until: number; orphan?: boolean };

type World = {
  updater: State;
  reported: Record<string, Reported>;
  /** The build each server runs. */
  builds: Record<string, string>;
  /** Whether each server was told to deploy the last time it heard, as `OneCore.Release.instructed/2` keeps it. */
  asked: Record<string, boolean>;
  deploys: Deploy[];
  /** The edge's build, as Cloudflare has it live. */
  live: string;
  now: number;
  published: number;
  fails: number;
  restarts: number;
  alarms: number;
};

type Setup = { name: string; builds: number; fails: number; restarts: number; alarms: number; clearsOnNewer?: boolean; unmarked?: boolean; outlives?: boolean; unheard?: boolean };

function machine(setup: Setup): Machine<World> {
  const presence = (world: World): Record<string, Presence> =>
    Object.fromEntries(KEYS.map((key) => [key, { connected: true, server_membership: "active", server_ready: true, version: world.builds[key] }]));

  /** The updater given `input`, and each server told what it's to do, as the relay tells them all. */
  function tell(world: World, input: Input): World {
    const decided = update(world.updater, world.reported, input, presence(world), undefined, world.live, world.now);
    const next = { ...world, updater: decided.state, reported: decided.reported, asked: { ...world.asked }, deploys: [...world.deploys] };
    const told = instructions(decided.state, decided.reported);
    for (const key of KEYS) {
      const asked = told[key] === "deploy_edge";
      // Once for each time it's asked, and not while a deploy it started may still run, as one a restart left does,
      // which its marker says until that deploy's end of time (`software_update.ex`).
      const marked = !setup.unmarked && next.deploys.some((deploy) => deploy.server === key && world.now < deploy.until);
      if (asked && !world.asked[key] && !marked)
        next.deploys.push({ server: key, build: world.builds[key], step: "begun", until: decided.state.edge_update!.until! });
      next.asked[key] = asked;
    }
    return next;
  }

  /** The deploy at `index` ended, saying so, as its restarted server does too, from what it left beside its marker. */
  function ended(world: World, index: number, went: string | null): World {
    const deploy = world.deploys[index];
    const next = { ...world, deploys: world.deploys.filter((_, at) => at !== index) };
    // Before 4 Dec: one a restart left said nothing.
    if (deploy.orphan && setup.unheard) return next;
    return tell(next, { reported: { key: deploy.server, edge_deployed: deploy.build, edge_went_back: went ? { build: deploy.build, why: went } : null } });
  }

  /** Whether a deploy may still act at `now`: `deploy.js` kills itself a minute before its end of time. */
  const alive = (deploy: Deploy, now: number) => setup.outlives || now < deploy.until - MARGIN;

  function moves(world: World): [string, World][] {
    const out: [string, World][] = [];
    if (world.published + 1 < setup.builds) {
      const build = BUILDS[world.published + 1];
      let updater = world.updater;
      // The rule before 4 Dec: a newer build dropped the deploy under way.
      if (setup.clearsOnNewer && updater.edge_update?.status === "deploying") updater = { ...updater, edge_update: null };
      out.push([`${build} published`, tell({ ...world, updater, published: world.published + 1 }, { published: build, latest: { "server-code": build }, serving: { "server-code": build } })]);
    }
    // The servers take the network's build, as `update.ts` checks they do.
    const build = world.updater.build;
    if (build && KEYS.some((key) => world.builds[key] !== build)) {
      const builds = Object.fromEntries(KEYS.map((key) => [key, build]));
      const updater = { ...world.updater, network_update_status: "up_to_date" as const, servers: [], restarting: null };
      const reported = Object.fromEntries(KEYS.map((key) => [key, { ...world.reported[key], version: build, server_update_status: "up_to_date" as const }]));
      out.push([`the servers take ${build}`, tell({ ...world, builds, updater, reported }, { status: true })]);
    }
    world.deploys.forEach((deploy, index) => {
      if (!alive(deploy, world.now)) return;
      const replace = (changed: Partial<Deploy>) => world.deploys.map((each, at) => (at === index ? { ...each, ...changed } : each));
      if (deploy.step === "begun") {
        // It reads what's live and refuses an older build than that (`deploy.js`), or deploys its own.
        if (Number(deploy.build.split("+")[1].split(".")[0]) < Number(world.live.split("+")[1].split(".")[0]))
          out.push([`${deploy.server}'s deploy of ${deploy.build} refuses, ${world.live} is live`, ended(world, index, "newer is live")]);
        else out.push([`${deploy.server} deploys ${deploy.build}`, { ...world, live: deploy.build, deploys: replace({ step: "deployed", before: world.live }) }]);
      } else {
        out.push([`${deploy.server}'s deploy of ${deploy.build} is live`, ended(world, index, null)]);
        if (world.fails > 0)
          out.push([
            `${deploy.server}'s deploy of ${deploy.build} fails its check and rolls back to ${deploy.before}`,
            ended({ ...world, fails: world.fails - 1, live: deploy.before! }, index, "its check failed"),
          ]);
      }
    });
    if (world.restarts > 0)
      for (const key of KEYS)
        if (world.deploys.some((deploy) => deploy.server === key && !deploy.orphan))
          out.push([
            `${key} restarts, its deploy running on unheard`,
            { ...world, restarts: world.restarts - 1, asked: { ...world.asked, [key]: false }, deploys: world.deploys.map((deploy) => (deploy.server === key ? { ...deploy, orphan: true } : deploy)) },
          ]);
    // Time passes to whatever's next: the updater's alarm, or a deploy's end of time, which kills it.
    const alarm = alarmAt(world.updater);
    const stops = world.deploys.filter((deploy) => alive(deploy, world.now) && !setup.outlives).map((deploy) => deploy.until - MARGIN);
    const next = Math.min(alarm ?? Infinity, ...stops);
    if (next !== Infinity && world.alarms > 0) {
      const now = Math.max(world.now, next);
      let after: World = { ...world, now, alarms: world.alarms - 1 };
      // Each deploy whose end of time is reached stops, which its server hears as it would any end (`ended/1`).
      for (let index = after.deploys.length - 1; index >= 0; index--)
        if (!setup.outlives && now >= after.deploys[index].until - MARGIN) after = ended(after, index, "it ran out of time");
      if (alarm !== null && alarm <= now) {
        const expired = expire(world.updater, world.reported, now);
        after = tell({ ...after, updater: expired.state }, expired.due ? { now: true } : expired.changed ? { expired: true } : { status: true });
      }
      out.push([`${(now - world.now) / 1000} s pass`, after]);
    }
    return out;
  }

  return {
    name: setup.name,
    breaks: setup.unmarked || setup.outlives || setup.unheard,
    init: [
      {
        updater: { ...initial(), build: BUILDS[0], serving: { "server-code": BUILDS[0] }, latest: { "server-code": BUILDS[0] }, edge: BUILDS[0] },
        reported: Object.fromEntries(KEYS.map((key) => [key, { version: BUILDS[0], installed: true, name: key, server_update_status: "up_to_date", deploys_edge: true }])),
        builds: Object.fromEntries(KEYS.map((key) => [key, BUILDS[0]])),
        asked: Object.fromEntries(KEYS.map((key) => [key, false])),
        deploys: [],
        live: BUILDS[0],
        now: START,
        published: 0,
        fails: setup.fails,
        restarts: setup.restarts,
        alarms: setup.alarms,
      },
    ],
    moves,
    // The decisions read the time only against now, so each time is kept as how far it is from now.
    key: ({ now, updater: { timings, ...updater }, deploys, ...rest }) => [
      rest,
      JSON.stringify(updater, (name, value) => (typeof value === "number" && ["until", "published", "told", "retry_at"].includes(name) ? value - now : value)),
      deploys.map(({ until, ...deploy }) => ({ ...deploy, left: until - now })),
    ],
    always: (before, label, after) => {
      const running = after.deploys.filter((deploy) => alive(deploy, after.now));
      if (running.length > 1) return `${running.map((deploy) => `${deploy.server}'s of ${deploy.build}`).join(" and ")} deploy at once`;
      const waiting = before.updater.edge_update;
      if (label.endsWith(" s pass") && waiting?.status === "deploying" && !before.deploys.some((deploy) => deploy.build === waiting.build))
        return `time passes while the update waits on ${waiting.build}'s deploy, which has ended`;
      return null;
    },
    end: (world) => {
      // An end the environment's own limits made, with the alarm still due, isn't the update's.
      if (world.alarms === 0 && alarmAt(world.updater) !== null) return null;
      const newest = BUILDS[world.published];
      // A deploy that failed, or ran out of time, is tried again with Update Now or the next build, and said.
      const said = world.updater.edge_update?.build === newest && world.updater.edge_update.status === "failed";
      return world.live === newest || said ? null : `it ends with the edge on ${world.live}, not ${newest}`;
    },
  };
}

export const machines: Machine<World>[] = [
  machine({ name: "newer builds as a deploy runs", builds: 3, fails: 0, restarts: 0, alarms: 4 }),
  machine({ name: "a newer build, and a deploy failing its check", builds: 2, fails: 1, restarts: 0, alarms: 4 }),
  machine({ name: "a newer build, and a server restarting as it deploys", builds: 2, fails: 0, restarts: 1, alarms: 4 }),
  // What it was before 4 Dec: a newer build dropped the deploy under way, and a server had no marker.
  machine({ name: "the rule before: a newer build drops the deploy under way", builds: 3, fails: 0, restarts: 0, alarms: 3, clearsOnNewer: true, unmarked: true }),
  machine({ name: "a server that restarts with no marker of its deploy", builds: 2, fails: 0, restarts: 1, alarms: 4, unmarked: true }),
  machine({ name: "a deploy that doesn't stop at its end of time", builds: 3, fails: 0, restarts: 1, alarms: 4, outlives: true }),
  machine({ name: "a restarted server that doesn't say how its deploy ended", builds: 3, fails: 0, restarts: 1, alarms: 4, unheard: true }),
];
