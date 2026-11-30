// The network update in every order: `bun tooling/explore/states.ts core/edge/checks/update.ts`.
//
// It runs the real decisions (`updater/rules.ts`) with a few servers that each do what they're told as a server does
// (`OneCore.Release` and `one serve`, `clients/cli/src/serving`), keeping their promises (`promises.ts`), while the world
// publishes newer builds before an update ends, as PTC's did every 4 to 5 minutes on 30 Nov, stops a server at any
// step, hangs any server (it answers nothing and does nothing again, as PTC's systems server did for hours on 30 Nov),
// loses a server's report, fails a server's update, and lets time pass to whenever the updater's alarm is due. A server
// that hung stays connected and ready at the relay until it hasn't answered the relay's heartbeat for `SILENT`, which
// it answers only while its liveness check passes (`OneCore.Liveness`), and then restarts itself.
// After each step:
// - one server restarts at a time;
// - none is told to go while it's the last server answering for anyone it acts for, as the edge sends calls only to
//   those (a quiet moment is the exception: nobody's calling), where one that hung counts until the relay could tell;
// - the update takes the newest build published;
// - preparing ends within 10 minutes and restarting within 5, or it waits for a quiet moment;
// - a server that hung holds none that's behind for longer than a server has to say it began (`ANSWER`);
// and once nothing more can happen, every server that's on is up to date on the newest build, a failed one too.
import type { Machine } from "../../../tooling/explore/states.ts";
import {
  alarmAt,
  covered,
  expire,
  initial,
  instructions,
  update,
  ANSWER,
  PREPARING,
  RESTARTING,
  type ActsFor,
  type Input,
  type Instruction,
  type Presence,
  type Reported,
  type State,
} from "../updater/rules.ts";

/** The times the update and the servers keep, in ms since 1970. */
const SINCE = new Set(["published", "told", "until", "retry_at", "since", "hung"]);

/**
 * How long a server that hung is still connected and ready at the relay, at most: it last answered the heartbeat as
 * it hung, the relay takes one that hasn't for `SILENT` (45 s) as gone, and looks every `SILENT / 3` (`worker.ts`).
 */
const DROPPED = 60_000;

const BUILDS = ["0.1.0+100.a", "0.1.0+101.b", "0.1.0+102.c"];

type Server = {
  build: string;
  next?: string;
  status: "up_to_date" | "downloading" | "checked" | "verifying";
  /**
   * `going` once it said it's verifying the build it was told to go on, still connected, as its program stops it
   * (`prep_stop` says it's stopping, so it's not ready): what it says reaches the relay before its connection closes,
   * as one WebSocket's messages arrive in order. `restarting` once its connection closed, until its new build is back.
   * `dropped` once it hung and the relay closed its connection, until it restarts itself.
   */
  up: "running" | "going" | "restarting" | "dropped" | "stopped";
  /** Whether its apps have started and it answers calls, which may come after it says it's running (`answersLate`). */
  answering: boolean;
  /** When it began restarting, by which `one serve` ends a restart either way within `RESTARTING` (`promises.ts`). */
  since?: number;
  /** What the updater last told every server, as this one heard it: its instruction, and the build it's to take. */
  told?: Instruction;
  target?: string;
  /** The pair it said `prepare` for, once until it says it began (`OneCore.Release`'s `asked`). */
  asked?: string;
  wentBack?: string;
  /** Whether it stopped once already, and came back. */
  stopped?: boolean;
  /** When it hung, after which it never does or says anything again, until it restarts itself. */
  hung?: number;
};

type World = {
  updater: State;
  reported: Record<string, Reported>;
  servers: Record<string, Server>;
  now: number;
  published: number;
  /** What the world may still do: stop a server, hang one, lose a report, fail an update, let the alarm go. */
  crashes: number;
  hangs: number;
  loses: number;
  fails: number;
  alarms: number;
};

type Setup = {
  name: string;
  actsFor: Record<string, string[]>;
  builds: number;
  crashes: number;
  /** Whether a server may hang, once. */
  hangs?: boolean;
  /**
   * Whether the relay keeps a server that hung connected and ready for good, as it did while a server answered its
   * heartbeat whatever else it was stuck on: the update then has it as cover, and it must break.
   */
  keepsHung?: boolean;
  loses: number;
  fails: number;
  alarms: number;
  answersLate?: boolean;
};

/** A network as `setup` has it, every server on the first build and the update up to date. */
function machine(setup: Setup): Machine<World> {
  const keys = Object.keys(setup.actsFor);
  const actsFor: ActsFor = setup.actsFor;

  const presence = (world: World): Record<string, Presence> =>
    Object.fromEntries(
      Object.entries(world.servers).map(([key, server]) => [
        key,
        {
          connected: server.up === "running" || server.up === "going",
          server_membership: "active",
          // A server says it's running once its apps have started (`OneCore.Release.serve/0`): it's ready as it answers.
          server_ready: server.up === "running",
          version: server.build,
          said_daemon_status: server.up === "running" ? "running" : "starting",
        },
      ]),
    );

  /** Tells the updater `input`, and every server that's connected hears what it then says, if it says anything. */
  const tell = (world: World, input: Input): World => {
    const decided = update(world.updater, world.reported, input, presence(world), world.updater.network_update_status === "up_to_date" ? undefined : actsFor, undefined, world.now);
    const servers = { ...world.servers };
    if (decided.broadcast)
      for (const key of keys)
        if (servers[key].up === "running") servers[key] = { ...servers[key], told: decided.status.servers[key], target: decided.status.serving?.["server-code"] ?? undefined };
    return { ...world, updater: decided.state, reported: decided.reported, servers };
  };

  /** Server `key` becomes `server` and says it (`OneCore.Servers.say/0`), unless the world loses what it said. */
  const says = (world: World, key: string, server: Server, lost: boolean): World => {
    const next = { ...world, servers: { ...world.servers, [key]: server } };
    if (lost) return { ...next, loses: next.loses - 1 };
    const said: Reported = {
      version: server.build,
      installed: true,
      name: key,
      server_update_status: server.status,
      next_build: server.next ?? null,
      went_back: server.wentBack ?? null,
    };
    return tell(next, { reported: { key, ...said } });
  };

  const moves = (world: World): [string, World][] => {
    const out: [string, World][] = [];
    const add = (label: string, change: (lost: boolean) => World | null) => {
      const done = change(false);
      if (!done) return;
      out.push([label, done]);
      if (world.loses > 0) {
        const lost = change(true);
        if (lost) out.push([`${label}, and its report is lost`, lost]);
      }
    };
    for (const key of keys) {
      const server = world.servers[key];
      if (server.hung !== undefined) {
        if (setup.keepsHung) continue;
        // The relay closes its connection once it hasn't answered the heartbeat for `SILENT`, and it restarts itself
        // once its liveness check has failed for long enough, which may be before or after.
        const with_ = (up: Server["up"]) => ({ ...world.servers, [key]: { ...server, up } });
        if (server.up === "running") out.push([`${key} hasn't answered the relay's heartbeat, so it's dropped`, tell({ ...world, servers: with_("dropped") }, { seen: key })]);
        const restarted = { ...world, servers: { ...world.servers, [key]: { ...server, up: "stopped" as const, hung: undefined, stopped: true, told: undefined } } };
        out.push([`${key} restarts itself, as it stayed hung`, server.up === "running" ? tell(restarted, { seen: key }) : restarted]);
        continue;
      }
      if (server.up === "running" && world.hangs > 0)
        out.push([`${key} hangs`, { ...world, hangs: world.hangs - 1, servers: { ...world.servers, [key]: { ...server, hung: world.now, answering: false } } }]);
      if (server.up === "running") {
        // Told to prepare a pair it isn't on, it says prepare once, and its program downloads it (`act/1`).
        if (server.told === "prepare" && server.status === "up_to_date" && server.target && server.target !== server.build && server.asked !== server.target)
          add(`${key} begins preparing ${server.target}`, (lost) => says(world, key, { ...server, status: "downloading", asked: server.target }, lost));
        if (server.status === "downloading") {
          add(`${key} has checked ${server.asked}`, (lost) => says(world, key, { ...server, status: "checked", next: server.asked }, lost));
          if (world.fails > 0)
            add(`${key} couldn't prepare ${server.asked}`, (lost) =>
              says({ ...world, fails: world.fails - 1 }, key, { ...server, status: "up_to_date", asked: undefined, wentBack: "it couldn't check it" }, lost),
            );
        }
        // Told to go on the pair it checked, now, or by itself once it has had no calls for a while.
        const going = server.status === "checked" && server.next === server.target && (server.told === "go" || server.told === "go_when_quiet");
        if (going)
          add(`${key} goes${server.told === "go_when_quiet" ? " in a quiet moment" : ""}`, (lost) =>
            says(world, key, { ...server, status: "verifying", up: "going", answering: false, since: world.now, told: undefined }, lost),
          );
        if (!server.answering) out.push([`${key}'s apps have started`, { ...world, servers: { ...world.servers, [key]: { ...server, answering: true } } }]);
      }
      if (server.up === "going") out.push([`${key}'s connection closes as it restarts`, tell({ ...world, servers: { ...world.servers, [key]: { ...server, up: "restarting" } } }, { seen: key })]);
      if (server.up === "restarting") {
        const back = (it: Server) => ({ ...it, up: "running" as const, answering: !setup.answersLate, since: undefined, status: "up_to_date" as const, next: undefined, asked: undefined });
        add(`${key} is back on ${server.next}`, (lost) => says(world, key, back({ ...server, build: server.next!, wentBack: undefined }), lost));
        if (world.fails > 0)
          add(`${key}'s ${server.next} didn't start, so it went back to ${server.build}`, (lost) =>
            says({ ...world, fails: world.fails - 1 }, key, back({ ...server, wentBack: `${server.next} didn't start` }), lost),
          );
      }
      // The world stops a server, at any step, and it starts again later on the build it's on, going back from one it
      // was verifying, as `one serve run` does.
      if (server.up !== "stopped" && !server.stopped && world.crashes > 0) {
        const stopped = { ...world, crashes: world.crashes - 1, servers: { ...world.servers, [key]: { ...server, up: "stopped" as const, answering: false, stopped: true, told: undefined } } };
        out.push([`${key} stops`, tell(stopped, { seen: key })]);
      }
      if (server.up === "stopped") {
        const wentBack = server.status === "verifying" ? "it stopped while checking it" : server.wentBack;
        const started = { ...server, up: "running" as const, answering: !setup.answersLate, since: undefined, status: "up_to_date" as const, next: undefined, asked: undefined, wentBack };
        out.push([`${key} starts again`, says(tell({ ...world, servers: { ...world.servers, [key]: started } }, { seen: key }), key, started, false)]);
      }
    }
    if (world.published < setup.builds) {
      const build = BUILDS[world.published + 1];
      out.push([`${build} is published`, tell({ ...world, published: world.published + 1 }, { published: build, latest: { "server-code": build }, serving: { "server-code": build } })]);
    }
    // Time passes to when the alarm is due, but never past when a server restarting is back or gone back, nor while
    // one is going, as `one serve` stops it within `STOP`, 20 s (`clients/cli/src/serving.rs`), and its connection
    // closes with it.
    const alarm = alarmAt(world.updater);
    const restarting = Object.values(world.servers).flatMap((server) => (server.up === "going" || server.up === "restarting" ? [server.since! + RESTARTING] : []));
    const going = Object.values(world.servers).some((server) => server.up === "going");
    // Nor past when the relay has dropped a server that hung.
    const hung = Object.values(world.servers).flatMap((server) => (server.hung !== undefined && server.up === "running" && !setup.keepsHung ? [server.hung + DROPPED] : []));
    if (alarm !== null && world.alarms > 0 && !going && restarting.every((by) => alarm < by) && hung.every((by) => alarm < by)) {
      const now = Math.max(world.now, alarm);
      const expired = expire(world.updater, world.reported, now);
      out.push([`${(now - world.now) / 1000} s pass`, tell({ ...world, now, alarms: world.alarms - 1, updater: expired.state }, expired.due ? { now: true } : expired.changed ? { expired: true } : { status: true })]);
    }
    return out;
  };

  const ready = (world: World, key: string) => world.servers[key].up === "running" && world.servers[key].answering;
  const covers = (key: string, whom: string) => setup.actsFor[key].some((theirs) => theirs === whom || theirs === "network");

  return {
    name: setup.name,
    breaks: setup.answersLate || setup.keepsHung,
    init: [
      {
        updater: { ...initial(), build: BUILDS[0], serving: { "server-code": BUILDS[0] }, latest: { "server-code": BUILDS[0] } },
        reported: Object.fromEntries(keys.map((key) => [key, { version: BUILDS[0], installed: true, name: key, server_update_status: "up_to_date" }])),
        servers: Object.fromEntries(keys.map((key) => [key, { build: BUILDS[0], status: "up_to_date", up: "running", answering: true }])),
        now: 0,
        published: 0,
        crashes: setup.crashes,
        hangs: setup.hangs ? 1 : 0,
        loses: setup.loses,
        fails: setup.fails,
        alarms: setup.alarms,
      },
    ],
    moves,
    // The decisions read the time only against now, so two worlds a time apart are one: each time is kept as how far
    // it is from now. When each step was reached changes nothing that follows.
    key: (world) =>
      JSON.stringify({ ...world, now: undefined, updater: { ...world.updater, timings: undefined } }, function (name, value) {
        if (typeof value !== "number") return value;
        if (["prepared", "went", "started", "ready"].includes(name)) return 0;
        return SINCE.has(name) || this === world.updater.behind ? value - world.now : value;
      }),
    always: (before, label, after) => {
      const restarting = keys.filter((key) => after.servers[key].up === "going" || after.servers[key].up === "restarting");
      if (restarting.length > 1) return `${restarting.join(" and ")} restart at once`;
      // Told to go as the updater decides it (a server it then loses is the world's move), but in a quiet moment,
      // when nobody's calling, which the server finds itself.
      const told = (world: World, key: string) => instructions(world.updater, world.reported)[key] === "go";
      const went = keys.find((key) => !told(before, key) && told(after, key));
      // One that hung is cover only until the relay could tell, as one that stopped just after is.
      const telling = (key: string) => after.servers[key].hung !== undefined && after.servers[key].up === "running" && after.now < after.servers[key].hung! + DROPPED;
      if (went)
        for (const whom of setup.actsFor[went])
          if (!keys.some((other) => other !== went && covers(other, whom) && (ready(after, other) || telling(other))))
            return `${went} was told to go while it was the last server answering for ${whom}`;
      if (after.published && after.updater.build !== BUILDS[after.published]) return `the update takes ${after.updater.build}, not the newest, ${BUILDS[after.published]}`;
      const state = after.updater;
      // With no restart under way, one that's behind and could take the build waits on one that hung only for as long
      // as one that's here has to say it began: one that hasn't joined the update, or has checked it and has cover. One
      // that went back waits for its own time to try again, one preparing for itself, and one that's the last for
      // someone for a quiet moment, which it waits for once none is preparing, as one with cover goes first.
      const taking = (key: string) => state.servers.find((server) => server.key === key);
      const behind = keys.filter(
        (key) =>
          !state.restarting &&
          after.servers[key].hung === undefined &&
          after.servers[key].up === "running" &&
          after.servers[key].build !== state.serving?.["server-code"] &&
          !state.went_back?.some(({ server }) => server === key) &&
          (!taking(key) || (taking(key)!.prepared !== undefined && covered(key, presence(after), actsFor))),
      );
      const waited = state.servers.filter((server) => server.prepared === undefined && server.ready === undefined).map((server) => server.key);
      const alarm = alarmAt(state);
      if (behind.length && waited.length && waited.every((key) => after.servers[key].hung !== undefined) && (alarm === null || alarm > after.now + ANSWER))
        return `${behind.join(" and ")} wait${behind.length > 1 ? "" : "s"} for ${waited.join(" and ")}, which hung`;
      const preparing = state.servers.some((server) => server.prepared === undefined && server.ready === undefined);
      if (state.network_update_status !== "up_to_date" && preparing && (alarm === null || alarm > after.now + PREPARING)) return `preparing has no end within ${PREPARING / 60_000} min`;
      if (state.network_update_status === "restarting" && state.waiting_for !== "quiet" && (alarm === null || alarm > after.now + Math.max(PREPARING, RESTARTING)))
        return `restarting has no end within ${RESTARTING / 60_000} min`;
      return null;
    },
    end: (world) => {
      // An end the world's own limits made, with the alarm still due, isn't the update's.
      if (world.alarms === 0 && alarmAt(world.updater) !== null) return null;
      if (world.updater.network_update_status !== "up_to_date") return `it ends ${world.updater.network_update_status}`;
      const behind = keys.filter((key) => world.servers[key].up !== "stopped" && world.servers[key].build !== BUILDS[world.published]);
      return behind.length ? `it ends with ${behind.join(", ")} not on ${BUILDS[world.published]}` : null;
    },
  };
}

// Andre's own server, the network's, and a group's that doesn't take Andre's calls (PTC's systems server).
const PTC = { a: ["users/andre"], n: ["network"], y: ["groups/systems"] };

export const machines: Machine<World>[] = [
  machine({ name: "two newer builds before an update ends", actsFor: PTC, builds: 2, crashes: 0, loses: 0, fails: 0, alarms: 4 }),
  machine({ name: "a newer build, and a server stopping at any step", actsFor: PTC, builds: 2, crashes: 1, loses: 0, fails: 0, alarms: 3 }),
  machine({ name: "a newer build, and a report lost", actsFor: PTC, builds: 2, crashes: 0, loses: 1, fails: 0, alarms: 3 }),
  machine({ name: "a newer build, and an update failing", actsFor: PTC, builds: 2, crashes: 0, loses: 0, fails: 1, alarms: 3 }),
  machine({ name: "a newer build, and a server hanging at any step", actsFor: PTC, builds: 2, crashes: 0, hangs: true, loses: 0, fails: 0, alarms: 3 }),
  machine({ name: "a server hanging, which the relay keeps as ready", actsFor: PTC, builds: 1, crashes: 0, hangs: true, keepsHung: true, loses: 0, fails: 0, alarms: 4 }),
  machine({ name: "Andre's two servers and a group's, one stopping", actsFor: { a: ["users/andre"], b: ["users/andre"], y: ["groups/systems"] }, builds: 1, crashes: 1, loses: 0, fails: 0, alarms: 4 }),
  machine({
    name: "servers that say they're running before their apps have started",
    actsFor: { a: ["users/andre"], b: ["users/andre"] },
    builds: 1,
    crashes: 0,
    loses: 0,
    fails: 0,
    alarms: 2,
    answersLate: true,
  }),
];
