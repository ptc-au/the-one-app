// The network update in every interleaving: `bun tooling/explore/states.ts core/edge/checks/update.ts`.
//
// It runs the real decisions (`updater/rules.ts`) with a few servers, each its real `one serve` record and the steps
// that change it (`clients/cli/src/serving/record.rs`, built for WebAssembly by `clients/cli/checks/record-wasm`), told
// what to do as `core/runtime/src/serve/presence.rs`'s `decide` tells it, while the environment publishes newer builds before an update ends, as
// PTC's did every 4 to 5 minutes on 30 Nov, stops a server at any step, hangs any server (it answers nothing and does
// nothing again, as PTC's systems server did for hours on 30 Nov), loses a server's report, which it says again as it
// passes its liveness check every 15 s, fails a server's update, and
// lets time pass to whenever the updater's alarm is due, each bound by its assumptions (`assumptions.ts`,
// `clients/cli/checks/assumptions.rs`). A server that hung stays connected and ready at the edge until systemd restarts
// it (`core/runtime/src/serve/watchdog.rs`), which ends its WebSocket there. What a server says of itself is a request of its own (`/presence`), apart from its connection
// to the relay, so it may arrive while the relay has it as gone: as its connection closes, and as a build it started
// says it's verifying, then running, before its connection opens (on 30 Nov, at each restart).
// After each step:
// - one server restarts at a time;
// - none is told to go while it's the last server answering for anyone it acts for, as the edge sends calls only to
//   those, while another is still preparing and it isn't asked to now (Update Now), where one that hung counts until the
//   relay could tell; the edge holds calls while the last restarts;
// - the update takes the newest build published;
// - preparing ends within 10 minutes and restarting within 5, the last server's too, as it never waits for a quiet
//   moment, which a busy network never has (PTC, 2 Dec);
// - a server that hung holds none that's behind for longer than a server has to say it began (`ANSWER`);
// and once nothing more can happen, every server that's on is up to date on the newest build, a failed one too.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Machine } from "../../../tooling/explore/states.ts";
import { KEEPALIVE } from "../relay/holder.ts";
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

/** What a record keeps only to report (why a run ended, when, and the pair before), which decides nothing that follows. */
const REPORTED = new Set(["ended", "unasked", "update_began", "previous", "subject"]);

/** When a server reached each step of an update, which decides nothing that follows. */
const REACHED = new Set(["prepared", "went", "started", "ready"]);

/**
 * `value` as a world's key has it: each time in it (each of its own numbers, where they're all `times`) as how far it
 * is from `now`, as the decisions read the time only against now, and what decides nothing left out.
 */
function relative(value: unknown, now: number, times = false): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map((each) => relative(each, now));
  const record = "server_update_status" in value;
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(value)) {
    const each = (value as Record<string, unknown>)[name];
    if (each === undefined || (record && REPORTED.has(name))) continue;
    out[name] = typeof each !== "number" ? relative(each, now) : REACHED.has(name) ? 0 : times || SINCE.has(name) ? each - now : each;
  }
  return out;
}

/**
 * How long a server that hung is still connected and ready at the relay, at most: it last pinged as it hung, and the
 * relay takes one it hasn't answered for `KEEPALIVE` as gone, at its alarm then (`relay/presence.ts`).
 */
const DROPPED = KEEPALIVE;

/** When the model begins, in ms since 1970: the decisions read a time only against another, so which doesn't matter, but it's not 0. */
const START = 1_000_000;

const BUILDS = ["0.1.0+100.a", "0.1.0+101.b", "0.1.0+102.c"];

/** The `one` every server runs: a server build alone is published here. */
const PROGRAM = "0.1.0+100.a";

type Pair = { build: string; program: string };

/** A server's record (`Record` in `record.rs`), as JSON. */
type Record = {
  server_update_status: "up_to_date" | "downloading" | "checked" | "verifying";
  current: Pair | null;
  next: Pair | null;
  went_back: string | null;
  [field: string]: unknown;
};

/** What a server says of itself, as its record has it (`Record::status`). */
type Status = Pick<Reported, "server_update_status" | "next_build" | "program_name" | "program" | "next_program" | "went_back">;

/** What a step of `record.rs` gives: the record changed, what the step returned, and what the server then says. */
type Answer = { record: Record; gave: any; status: Status };

const root = resolve(import.meta.dir, "../../..");
const built = Bun.spawnSync(["cargo", "build", "--quiet", "--release", "--target", "wasm32-unknown-unknown", "-p", "record-wasm"], {
  cwd: root,
  stdout: "inherit",
  stderr: "inherit",
});
if (!built.success) throw new Error("clients/cli/checks/record-wasm didn't build");
const wasm = new WebAssembly.Instance(
  new WebAssembly.Module(readFileSync(join(process.env.CARGO_TARGET_DIR ?? join(root, "target"), "wasm32-unknown-unknown/release/record_wasm.wasm"))),
  {},
).exports as { memory: WebAssembly.Memory; alloc: (len: number) => number; dealloc: (at: number, len: number) => void; step: (at: number, len: number) => bigint };

/** The answers given, by request: a step is a function of it, and the same few records come up over and over. */
const answers = new Map<string, Answer>();

/** Takes `step` of `record.rs` on `record` at `now`, as `one serve` does (`lib.rs` in `record-wasm` names each). */
function serve(record: Record, now: number, step: { step: string; [arg: string]: unknown }): Answer {
  const request = JSON.stringify({ record, now, ...step });
  const known = answers.get(request);
  if (known) return known;
  const bytes = new TextEncoder().encode(request);
  const at = wasm.alloc(bytes.length);
  new Uint8Array(wasm.memory.buffer, at, bytes.length).set(bytes);
  const where = wasm.step(at, bytes.length);
  const [from, length] = [Number(where >> 32n), Number(where & 0xffffffffn)];
  const answer: Answer = JSON.parse(new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, from, length)));
  wasm.dealloc(from, length);
  if (answers.size > 10_000) answers.clear();
  answers.set(request, answer);
  return answer;
}

/** A start of `one serve run`, which starts the pair its record says, and that start saying it's running (`daemon.rs`). */
function start(record: Record, now: number): Answer {
  const begun = serve(record, now, { step: "begun", subject: "network" }).record;
  return serve(begun, now, { step: "started", verifying: begun.server_update_status === "verifying" });
}

type Server = {
  /** Its record, as its `one serve` keeps it, which outlives a stop. */
  record: Record;
  /** The build it runs, which it says it's on. */
  build: string;
  /** What its `one serve` waits on as it prepares: the server to say the latest builds, or the pair taken and checked. */
  doing?: "latest" | "take";
  /**
   * `going` once it said it's verifying the build it was told to go on, still connected, as its program stops it
   * (`prep_stop` says it's stopping, so it's not ready). `restarting` once its connection closed, until its program
   * starts a build again, then `connecting` until that build's connection to the relay opens. `dropped` once it hung
   * and the relay closed its connection, until it restarts itself.
   */
  up: "running" | "going" | "restarting" | "connecting" | "dropped" | "stopped";
  /** Whether its apps have started and it answers calls, which may come after it says it's running (`answersLate`). */
  answering: boolean;
  /**
   * When it began restarting, by which `one serve` ends a restart either way, with a build connected and running,
   * within `RESTARTING` (`assumptions.ts`).
   */
  since?: number;
  /** What the updater last told every server, as this one heard it: its instruction, and the build it's to take. */
  told?: Instruction;
  target?: string;
  /** The pair it said `prepare` for, once until it says it began (`core/runtime/src/serve/presence.rs`'s `asked`). */
  asked?: string;
  /** Whether it stopped once already, and came back. */
  stopped?: boolean;
  /** When it hung, after which it never does or says anything again, until it restarts itself. */
  hung?: number;
  /** Whether it was told to go on a build whose code is its own, which it takes in place, connected and answering. */
  inPlace?: boolean;
};

type World = {
  updater: State;
  reported: Record<string, Reported>;
  servers: Record<string, Server>;
  now: number;
  published: number;
  /** What the environment may still do: stop a server, hang one, lose a report, fail an update, let the alarm go. */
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
   * heartbeat whatever else it was stuck on: the update then has it as cover, and it must violate an invariant.
   */
  keepsHung?: boolean;
  loses: number;
  fails: number;
  alarms: number;
  answersLate?: boolean;
  /** Whether each build a server's told to go on has the code of the one it runs, which it may then take in place. */
  inPlace?: boolean;
  /**
   * Whether a server's disk is its image's again at each start, as the Cloudflare server's container is
   * (`server-image/entrypoint.sh`): it starts again on the image's build, the first, whatever it took since.
   */
  image?: boolean;
  /** The most states to look at, where it's more than the model checker's own. */
  most?: number;
};

/** A network as `setup` has it, every server on the first build and the update up to date. */
function machine(setup: Setup): Machine<World> {
  const keys = Object.keys(setup.actsFor);
  const actsFor: ActsFor = setup.actsFor;

  /** Whether the build it runs said it's running at the network's edge: one being verified hasn't yet. */
  const running = (server: Server) => server.record.server_update_status !== "verifying";

  const presence = (world: World): Record<string, Presence> =>
    Object.fromEntries(
      Object.entries(world.servers).map(([key, server]) => [
        key,
        {
          connected: server.up === "running" || server.up === "going",
          server_membership: "active",
          // A server says it's running once its apps have started (`core/runtime/src/bin/serve.rs`): it's ready as it answers.
          server_ready: server.up === "running" && running(server),
          version: server.build,
          said_daemon_status: running(server) && server.up !== "going" ? "running" : "starting",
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

  /**
   * Server `key` becomes `server` and says what its record says (`core/runtime/src/serve/presence.rs`'s `report`), unless the environment
   * loses it.
   */
  const says = (world: World, key: string, server: Server, status: Status, lost: boolean): World => {
    const next = { ...world, servers: { ...world.servers, [key]: server } };
    if (lost) return { ...next, loses: next.loses - 1 };
    return tell(next, { reported: { key, version: server.build, installed: true, name: key, ...status } });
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
        // The relay closes its connection once it hasn't answered a ping for `KEEPALIVE`, and it restarts itself
        // once its liveness check has failed for long enough, which may be before or after.
        const with_ = (up: Server["up"]) => ({ ...world.servers, [key]: { ...server, up } });
        if (server.up === "running") out.push([`${key} hasn't answered the relay's heartbeat, so it's dropped`, tell({ ...world, servers: with_("dropped") }, { seen: key })]);
        // What its `one serve` was waiting on as the server hung ends first, within `START` (180 s): the latest builds
        // it never says, or the pair it takes and checks itself. Then the server stops, unasked.
        let record = server.record;
        if (server.doing === "latest") record = serve(record, world.now, { step: "stayed", why: "it didn't say the latest builds within 180 s" }).record;
        if (server.doing === "take") record = serve(record, world.now, { step: "checked" }).record;
        record = serve(record, world.now, { step: "ended_unasked", why: "The server stopped: exit status: 1" }).record;
        const stopped = { ...server, record, doing: undefined, up: "stopped" as const, hung: undefined, stopped: true, told: undefined, inPlace: undefined };
        const restarted = { ...world, servers: { ...world.servers, [key]: stopped } };
        out.push([`${key} restarts itself, as it stayed hung`, server.up === "running" ? tell(restarted, { seen: key }) : restarted]);
        continue;
      }
      if (server.up === "running" && world.hangs > 0)
        out.push([`${key} hangs`, { ...world, hangs: world.hangs - 1, servers: { ...world.servers, [key]: { ...server, hung: world.now, answering: false } } }]);
      const status = server.record.server_update_status;
      if (server.up === "running") {
        // Told to prepare a pair it isn't on, or hasn't checked, as a newer build took the place of one it checked, it
        // says prepare once (`decide/5`), and its program begins.
        const checkedOlder = status === "checked" && server.record.next?.build !== server.target;
        if (server.told === "prepare" && (status === "up_to_date" || checkedOlder) && server.target && server.target !== server.build && server.asked !== server.target)
          add(`${key} begins preparing ${server.target}`, (lost) => {
            const { record, status } = serve(server.record, world.now, { step: "prepare" });
            return says(world, key, { ...server, record, asked: server.target, doing: "latest" }, status, lost);
          });
        // It says the latest builds, which are the newest published, and its program takes the pair they make.
        if (server.doing === "latest") {
          const newest = BUILDS[world.published];
          const builds = { "server-code": { build: newest }, "server-runtime": { build: newest }, "one-cli": { build: PROGRAM } };
          add(`${key} reads the latest builds, ${newest}`, (lost) => {
            const { record, gave, status } = serve(server.record, world.now, { step: "latest", builds });
            return says(world, key, { ...server, record, doing: gave ? "take" : undefined }, status, lost);
          });
        }
        if (server.doing === "take") {
          const next = server.record.next!.build;
          add(`${key} has checked ${next}`, (lost) => {
            const { record, status } = serve(server.record, world.now, { step: "checked" });
            return says(world, key, { ...server, record, doing: undefined }, status, lost);
          });
          if (world.fails > 0)
            add(`${key} couldn't prepare ${next}`, (lost) => {
              const { record, status } = serve(server.record, world.now, { step: "stayed", why: "it couldn't check it" });
              return says({ ...world, fails: world.fails - 1 }, key, { ...server, record, doing: undefined }, status, lost);
            });
        }
        // Told to go on the pair it checked (`decide/5`).
        if (status === "checked" && server.record.next?.build === server.target && server.told === "go")
          add(`${key} goes`, (lost) => {
            const { record, status } = serve(server.record, world.now, { step: "go" });
            return says(world, key, { ...server, record, up: "going", answering: false, since: world.now, told: undefined }, status, lost);
          });
        // Or, where the build it's told to go on has the code of the one it runs (`Here::same_code`), it takes it in
        // place, connected and answering all the while (`switch` in `update.rs`): it says it's verifying, then that
        // it's on the build, and then that it's running, as a build started on it says.
        if (setup.inPlace && status === "checked" && server.record.next?.build === server.target && server.told === "go" && !server.inPlace)
          add(`${key} goes, to take it in place`, (lost) => {
            const { record, status } = serve(server.record, world.now, { step: "go" });
            // Its `one serve` ends it within `START` either way, as it does a restart (`RESTARTING`).
            return says(world, key, { ...server, record, inPlace: true, told: undefined, since: world.now }, status, lost);
          });
        if (server.inPlace) {
          const { status } = serve(server.record, world.now, { step: "status" });
          add(`${key} takes ${server.record.next!.build} in place`, (lost) => says(world, key, { ...server, build: server.record.next!.build, inPlace: undefined }, status, lost));
          // One that doesn't say so within `START` is started again on it, as its `one serve` stops it: its restart
          // ends within `RESTARTING` of its going all the same.
          if (world.fails > 0)
            out.push([
              `${key} didn't take ${server.record.next!.build} in place, so it restarts on it`,
              tell({ ...world, fails: world.fails - 1, servers: { ...world.servers, [key]: { ...server, inPlace: undefined, up: "restarting", answering: false } } }, { seen: key }),
            ]);
        }
        // Or what it says of it arrives after its connection closed.
        if (status === "checked" && server.record.next?.build === server.target && server.told === "go") {
          const { record, status } = serve(server.record, world.now, { step: "go" });
          const gone = { ...server, record, up: "restarting" as const, answering: false, since: world.now, told: undefined };
          out.push([`${key} goes, and its connection closes before what it says arrives`, says(tell({ ...world, servers: { ...world.servers, [key]: gone } }, { seen: key }), key, gone, status, false)]);
        }
        // It says what it is again each time it passes its liveness check, every 15 s once its apps have started
        // (`core/runtime/src/serve/presence.rs`), so a report that was lost is said again. Where the edge has what it'd say, that changes
        // nothing, so it's a move only where it hasn't.
        if (server.answering) {
          const { status } = serve(server.record, world.now, { step: "status" });
          const was = world.reported[key] as Record<string, unknown> | undefined;
          const now = { version: server.build, ...status } as Record<string, unknown>;
          if (!was || Object.keys(now).some((field) => JSON.stringify(now[field]) !== JSON.stringify(was[field])))
            add(`${key} says what it is again, as it passes its liveness check`, (lost) => says(world, key, server, status, lost));
        }
        if (!server.answering) out.push([`${key}'s apps have started`, { ...world, servers: { ...world.servers, [key]: { ...server, answering: true } } }]);
      }
      if (server.up === "going") out.push([`${key}'s connection closes as it restarts`, tell({ ...world, servers: { ...world.servers, [key]: { ...server, up: "restarting" } } }, { seen: key })]);
      // Its program starts the pair its record says, a new build that says what it is before its connection opens.
      const started = (record: Record): Server => ({ ...server, record, build: (record.server_update_status === "verifying" ? record.next : record.current)!.build, up: "connecting", answering: false, asked: undefined, doing: undefined, inPlace: undefined });
      if (server.up === "restarting") {
        // On the pair it's verifying.
        const { record, status } = serve(server.record, world.now, { step: "begun", subject: "network" });
        add(`${key} starts ${record.next!.build}`, (lost) => says(world, key, started(record), status, lost));
        if (world.fails > 0)
          add(`${key}'s ${server.record.next!.build} didn't start, so it went back to ${server.record.current!.build}`, (lost) => {
            const gone = serve(record, world.now, { step: "didnt_start", why: "it didn't start", verifying: true }).record;
            const { record: back, status } = start(gone, world.now);
            return says({ ...world, fails: world.fails - 1 }, key, started(back), status, lost);
          });
      }
      // The build it's verifying says it's running at the network's edge, which keeps it, before its connection opens
      // or after.
      if ((server.up === "connecting" || server.up === "running") && !running(server) && !server.inPlace) {
        const { record, status } = serve(server.record, world.now, { step: "started", verifying: true });
        add(`${key} says it's running on ${server.build}`, (lost) => says(world, key, { ...server, record, since: server.up === "running" ? undefined : server.since }, status, lost));
      }
      if (server.up === "connecting")
        out.push([`${key}'s connection opens`, tell({ ...world, servers: { ...world.servers, [key]: { ...server, up: "running", answering: !setup.answersLate, since: running(server) ? undefined : server.since } } }, { seen: key })]);
      // The environment stops a server, at any step, its machine with it, and it starts again later on the pair its record
      // says, as `one serve run` does.
      if (server.up !== "stopped" && !server.stopped && world.crashes > 0) {
        const stopped = { ...world, crashes: world.crashes - 1, servers: { ...world.servers, [key]: { ...server, up: "stopped" as const, answering: false, stopped: true, told: undefined, doing: undefined, since: undefined, inPlace: undefined } } };
        out.push([`${key} stops`, tell(stopped, { seen: key })]);
      }
      if (server.up === "stopped") {
        const kept: Record = setup.image ? { ...server.record, server_update_status: "up_to_date", current: { build: BUILDS[0], program: PROGRAM }, next: null, went_back: null } : server.record;
        const { record, status } = kept.server_update_status === "verifying" ? serve(kept, world.now, { step: "begun", subject: "network" }) : start(kept, world.now);
        out.push([`${key} starts again`, says(world, key, started(record), status, false)]);
      }
    }
    if (world.published < setup.builds) {
      const build = BUILDS[world.published + 1];
      out.push([`${build} is published`, tell({ ...world, published: world.published + 1 }, { published: build, latest: { "server-code": build, edge: build }, serving: { "server-code": build } })]);
    }
    // Time passes to when the alarm is due, but never past when a server restarting is back or gone back, nor while
    // one is going, as `one serve` stops it within `STOP`, 20 s (`clients/cli/src/serving.rs`), and its connection
    // closes with it.
    const alarm = alarmAt(world.updater);
    const restarting = Object.values(world.servers).flatMap((server) => (server.since !== undefined ? [server.since + RESTARTING] : []));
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

  const ready = (world: World, key: string) => world.servers[key].up === "running" && world.servers[key].answering && running(world.servers[key]);
  const covers = (key: string, whom: string) => setup.actsFor[key].some((theirs) => theirs === whom || theirs === "network");

  return {
    name: setup.name,
    breaks: setup.answersLate || setup.keepsHung,
    most: setup.most,
    init: [
      {
        updater: { ...initial(), build: BUILDS[0], serving: { "server-code": BUILDS[0] }, latest: { "server-code": BUILDS[0] } },
        reported: Object.fromEntries(keys.map((key) => [key, { version: BUILDS[0], installed: true, name: key, server_update_status: "up_to_date" }])),
        servers: Object.fromEntries(
          keys.map((key) => [
            key,
            { record: { server_membership: "active", server_update_status: "up_to_date", current: { build: BUILDS[0], program: PROGRAM }, next: null, went_back: null }, build: BUILDS[0], up: "running", answering: true },
          ]),
        ),
        // Never 0: a time of 0 is falsy, where `published` is read as unset (`begin`, `finish`), as no real time is.
        now: START,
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
    key: ({ now, updater: { timings, behind, ...updater }, reported, servers, ...counts }) =>
      [counts, relative(updater, now), relative(behind, now, true), relative(reported, now), relative(servers, now)],
    always: (before, label, after) => {
      const restarting = keys.filter((key) => after.servers[key].since !== undefined);
      if (restarting.length > 1) return `${restarting.join(" and ")} restart at once`;
      // Told to go as the updater decides it (a server it then loses is the environment's move).
      const told = (world: World, key: string) => instructions(world.updater, world.reported)[key] === "go";
      const went = keys.find((key) => !told(before, key) && told(after, key));
      // One that hung is cover only until the relay could tell, as one that stopped just after is.
      const telling = (key: string) => after.servers[key].hung !== undefined && after.servers[key].up === "running" && after.now < after.servers[key].hung! + DROPPED;
      // The last for someone goes once none is still preparing, or as it's asked to now.
      const waits = after.updater.servers.some((server) => server.prepared === undefined && server.ready === undefined) && !after.updater.now;
      if (went && waits)
        for (const whom of setup.actsFor[went])
          if (!keys.some((other) => other !== went && covers(other, whom) && (ready(after, other) || telling(other))))
            return `${went} was told to go while it was the last server answering for ${whom}`;
      if (after.published && after.updater.build !== BUILDS[after.published]) return `the update takes ${after.updater.build}, not the newest, ${BUILDS[after.published]}`;
      const state = after.updater;
      // With no restart under way, one that's behind and could take the build waits on one that hung only for as long
      // as one that's here has to say it began: one that hasn't joined the update, or has checked it and has cover. One
      // that went back waits for its own time to try again, one preparing for itself, and one that's the last for
      // someone until none is preparing, as one with cover goes first. What ends
      // the wait is the updater's alarm, or the relay dropping the one that hung, which the updater hears (`seen`).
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
      const drops = waited.flatMap((key) => (after.servers[key].up === "running" && !setup.keepsHung ? [after.servers[key].hung! + DROPPED] : []));
      const wake = Math.min(alarm ?? Infinity, ...drops);
      if (behind.length && waited.length && waited.every((key) => after.servers[key].hung !== undefined) && wake > after.now + ANSWER)
        return `${behind.join(" and ")} wait${behind.length > 1 ? "" : "s"} for ${waited.join(" and ")}, which hung`;
      const preparing = state.servers.some((server) => server.prepared === undefined && server.ready === undefined);
      if (state.network_update_status !== "up_to_date" && preparing && (alarm === null || alarm > after.now + PREPARING)) return `preparing has no end within ${PREPARING / 60_000} min`;
      if (state.network_update_status === "restarting" && (alarm === null || alarm > after.now + Math.max(PREPARING, RESTARTING)))
        return `restarting has no end within ${RESTARTING / 60_000} min`;
      return null;
    },
    end: (world) => {
      // An end the environment's own limits made, with the alarm still due, isn't the update's.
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
  // The network's one server, as PTC's is while its Cloudflare server is stopped: it's the last for everyone.
  machine({ name: "the network's one server", actsFor: { n: ["network"] }, builds: 2, crashes: 1, loses: 1, fails: 1, alarms: 3 }),
  // PTC's one server, its Cloudflare server, which starts again on its image's build each time it wakes.
  machine({ name: "a server that starts again on its image's build", actsFor: { n: ["network"] }, builds: 2, crashes: 2, loses: 0, fails: 0, alarms: 3, image: true }),
  machine({ name: "two newer builds before an update ends", actsFor: PTC, builds: 2, crashes: 0, loses: 0, fails: 0, alarms: 4 }),
  machine({ name: "a newer build, and a server stopping at any step", actsFor: PTC, builds: 2, crashes: 1, loses: 0, fails: 0, alarms: 3, most: 30_000_000 }),
  machine({ name: "a newer build, and a report lost", actsFor: PTC, builds: 2, crashes: 0, loses: 1, fails: 0, alarms: 3 }),
  machine({ name: "a newer build, and an update failing", actsFor: PTC, builds: 2, crashes: 0, loses: 0, fails: 1, alarms: 3 }),
  machine({ name: "a newer build, and a server hanging at any step", actsFor: PTC, builds: 2, crashes: 0, hangs: true, loses: 0, fails: 0, alarms: 3, most: 50_000_000 }),
  // Releases of the UI library, the edge or the core's apps alone, which a server may take in place or start on.
  machine({ name: "a server taking builds in place, stopping", actsFor: { n: ["network"] }, builds: 2, crashes: 1, loses: 0, fails: 0, alarms: 3, inPlace: true }),
  machine({ name: "servers taking builds in place, one failing to", actsFor: PTC, builds: 2, crashes: 0, loses: 0, fails: 1, alarms: 3, inPlace: true }),
  machine({ name: "a server taking builds in place, a report lost", actsFor: { n: ["network"] }, builds: 2, crashes: 0, loses: 1, fails: 0, alarms: 3, inPlace: true }),
  machine({ name: "a server hanging, which the relay keeps as ready", actsFor: PTC, builds: 1, crashes: 0, hangs: true, keepsHung: true, loses: 0, fails: 0, alarms: 4 }),
  machine({ name: "Andre's two servers and a group's, one stopping", actsFor: { a: ["users/andre"], b: ["users/andre"], y: ["groups/systems"] }, builds: 1, crashes: 1, loses: 0, fails: 0, alarms: 4 }),
  machine({
    name: "servers that say they're running before their apps have started",
    // A group's server too, which may still be preparing: only then is a server that's the last for someone held back.
    actsFor: { a: ["users/andre"], b: ["users/andre"], y: ["groups/systems"] },
    builds: 1,
    crashes: 0,
    loses: 0,
    fails: 0,
    alarms: 2,
    answersLate: true,
  }),
];
