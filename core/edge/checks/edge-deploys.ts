// The edge's own update in every interleaving: `bun tooling/explore/states.ts core/edge/checks/edge-deploys.ts`.
//
// It runs the real decisions (`updater/rules.ts`) with the network's deployer (`deployer/deployer.ts`), which starts a
// deploy each time the update gives one (`deploy`), stopping one left running first, and each deploy as its Workflow
// does it (`deployer/deploy.ts`): it refuses a build that isn't the core's release's latest, as the platform signed it, reads what's
// live, deploys its build, and then either says it ended or rolls back to what it read, unless it's out of time
// (`--until`, which it stops a minute before). The servers' own update is checked in `update.ts`: here the servers take
// each build at once, whenever the environment says, as one move.
//
// The opponent is a hacked server, holding every token a server has, none of which can write the edge: it says
// whatever it likes of itself at any time (any build, published or not, up to date or not), as a server's reports
// reach the updater (`relay/relay.ts`). The environment also lists a published build's release (the server runtime and code its image is of) a while after it's published (20 s, 6 Dec),
// publishes newer builds as a deploy runs (PTC's every few
// minutes, 3 Dec), fails a deploy's check, fails a step after the edge is live (the Cloudflare server, the Logpush job,
// the deployer: 5 Dec), keeps an app's container image in the bucket as a server deploys it (`images`) and has the server say so
// (`{ images }`) at any time after, ends the deployer's Workflow in an error the deploy didn't say (a new version of
// the deployer, which the deploy deploys last, or Cloudflare failing a step), and lets time pass to the updater's alarm or a deploy's end of time, which stops it.
// After each step:
// - no two deploys run at once, nor does the next stop one under way, so none rolls back over another's (both
//   networks, 3 Dec);
// - the edge is only ever a build the core published, and never goes back to one older than it was;
// - a deploy takes the Cloudflare server's image of its own build's runtime, and fails, to be tried again, while that's not listed yet;
// - no time passes while the update waits on a deploy that has ended;
// - a deploy takes every image kept before it began copying them, and an image kept after is taken by another deploy, which
//   the update starts once the one under way ends;
// - a deploy that failed is started again when its time comes, though the edge is on its build already, and one whose
//   step after the edge was live failed is said to have failed (5 Dec: it showed as success);
// and once nothing more can happen, the edge is the newest build with every kept image: a deploy that failed is tried again by the update's
// own alarm, with no person, however many times the environment fails one.
import type { Machine } from "../../../tooling/explore/states.ts";
import { alarmAt, expire, initial, update, type Input, type Presence, type Reported, type State } from "../updater/rules.ts";

/** How long before its `until` a deploy stops, as `deployer/deploy.ts`'s `MARGIN`. */
const MARGIN = 60_000;
const START = 1_000_000;
/** The builds the core publishes, and one it never does, which only a hacked server says it runs. */
const BUILDS = ["0.1.0+100.a", "0.1.0+101.b", "0.1.0+102.c"];
const FORGED = "0.1.0+999.z";
const KEYS = ["a", "b"];
/** The hacked server. */
const HACKED = "b";

const count = (build: string) => Number(build.split("+")[1].split(".")[0]);

/** A deploy in the deployer's Workflow: its build, what was live as it began, how far it is, and its end of time. */
type Deploy = { build: string; before?: string; step: "begun" | "deployed"; until: number; /** The images the Worker has live as the deploy began. */ wasImaged?: number };

type World = {
  updater: State;
  reported: Record<string, Reported>;
  /** The build each server runs. */
  builds: Record<string, string>;
  deploy: Deploy | null;
  /** A deploy the next stopped under way, which `always` refuses. */
  stopped?: string;
  /** How many builds' releases are listed: the runtime a deploy copies is the listed release's of its own build. */
  listed: number;
  /** The build whose release the Cloudflare server's image was taken from, as the last deploy took it. */
  image: string;
  /** The edge's build, as Cloudflare has it live. */
  live: string;
  /** How many app images are kept in the bucket, how many of those a server has said so of, and how many the live Worker has. */
  kept: number;
  told: number;
  imaged: number;
  /** How many more times a hacked server says it kept one. */
  says: number;
  now: number;
  published: number;
  fails: number;
  /** How many more deploys that are live fail a step after it. */
  late: number;
  crashes: number;
  lies: number;
  alarms: number;
};

type Setup = { name: string; builds: number; edgeOnly?: boolean; fails: number; late?: number; images?: number; says?: number; crashes: number; lies: number; alarms: number; clearsOnNewer?: boolean; outlives?: boolean; clearsLate?: boolean; takesLatest?: boolean; ignoresImages?: boolean };

function machine(setup: Setup): Machine<World> {
  const presence = (world: World): Record<string, Presence> =>
    Object.fromEntries(KEYS.map((key) => [key, { connected: true, server_membership: "active", server_ready: true, version: world.builds[key] }]));

  /** The updater given `input`, and the deploy it gives started, as the deployer does: one still running is stopped first. */
  function tell(world: World, input: Input): World {
    // The rule before 6 Dec: nothing is said of a kept image, so the edge deploys again only for a newer build.
    if (setup.ignoresImages && "images" in input) input = { status: true };
    const decided = update(world.updater, world.reported, input, presence(world), undefined, world.live, world.now);
    const next: World = { ...world, updater: decided.state, reported: decided.reported };
    if (!decided.deploy) return next;
    const stopped = world.deploy && alive(world.deploy, world.now) ? world.deploy.build : world.stopped;
    return { ...next, stopped, deploy: { build: decided.deploy.build, step: "begun", until: decided.deploy.until } };
  }

  /** The deploy ended, as the deployer hears and says, `went` saying why it didn't deploy. */
  const ended = (world: World, went: string | null): World => tell({ ...world, deploy: null }, { edge_deploy: { build: world.deploy!.build, ...(went !== null && { why: went }) } });

  /** Whether a deploy may still act at `now`: `deployer/deploy.ts` starts no step a minute before its end of time. */
  const alive = (deploy: Deploy, now: number) => setup.outlives || now < deploy.until - MARGIN;

  function moves(world: World): [string, World][] {
    const out: [string, World][] = [];
    if (world.published + 1 < setup.builds) {
      const build = BUILDS[world.published + 1];
      let updater = world.updater;
      // The rule before 4 Dec: a newer build dropped the deploy under way.
      if (setup.clearsOnNewer && updater.edge_update?.status === "deploying") updater = { ...updater, edge_update: null };
      out.push([`${build} published`, tell({ ...world, updater, published: world.published + 1 }, setup.edgeOnly
        // A release of only the edge: no server's build moves, so no server updates.
        ? { published: BUILDS[0], latest: { "server-code": BUILDS[0], edge: build }, serving: { "server-code": BUILDS[0] } }
        : { published: build, latest: { "server-code": build, edge: build }, serving: { "server-code": build } })]);
    }
    // A server keeps an app's image in the bucket as it deploys the app, and then says so; the deployer lists the bucket whenever it deploys.
    if (world.kept < (setup.images ?? 0)) out.push(["an app's image is kept", { ...world, kept: world.kept + 1 }]);
    if (world.told < world.kept) out.push(["a server says it kept an image", tell({ ...world, told: world.told + 1 }, { images: true })]);
    if (world.says > 0) out.push([`${HACKED} says it kept an image`, tell({ ...world, says: world.says - 1 }, { images: true })]);
    // The release of a published build is listed, as the latest's list names its runtime.
    if (world.listed < world.published) out.push([`the release of ${BUILDS[world.listed + 1]} is listed`, { ...world, listed: world.listed + 1 }]);
    // The servers take the network's build, as `update.ts` checks they do.
    const build = world.updater.build;
    if (build && KEYS.some((key) => world.builds[key] !== build)) {
      const builds = Object.fromEntries(KEYS.map((key) => [key, build]));
      const updater = { ...world.updater, network_update_status: "up_to_date" as const, servers: [], restarting: null };
      const reported = Object.fromEntries(KEYS.map((key) => [key, { ...world.reported[key], version: build, server_update_status: "up_to_date" as const }]));
      out.push([`the servers take ${build}`, tell({ ...world, builds, updater, reported }, { status: true })]);
    }
    // The hacked server says it runs any build, up to date: one the core published, or one it never did.
    if (world.lies > 0)
      for (const version of [...BUILDS.slice(0, setup.builds), FORGED])
        out.push([
          `${HACKED} says it's up to date on ${version}`,
          tell({ ...world, lies: world.lies - 1, builds: { ...world.builds, [HACKED]: version } }, { reported: { key: HACKED, version, server_update_status: "up_to_date" } }),
        ]);
    const deploy = world.deploy;
    if (deploy && alive(deploy, world.now)) {
      if (deploy.step === "begun") {
        // It takes only the core's latest release, as the platform signed it, and refuses an older build than
        // what's live (`deployer/deploy.ts`).
        if (deploy.build !== BUILDS[world.published]) out.push([`the deploy of ${deploy.build} refuses, as the release is ${BUILDS[world.published]}`, ended(world, "not the release")]);
        else if (count(deploy.build) < count(world.live)) out.push([`the deploy of ${deploy.build} refuses, ${world.live} is live`, ended(world, "newer is live")]);
        else if (!setup.takesLatest && world.listed < BUILDS.indexOf(deploy.build)) out.push([`the deploy of ${deploy.build} fails, as its release isn't listed yet`, ended(world, "its release isn't listed")]);
        // The rule before 6 Dec: the image of the latest list's runtime, which is the earlier build's until its release is listed.
        else out.push([`the deployer deploys ${deploy.build}`, { ...world, live: deploy.build, image: setup.takesLatest ? BUILDS[world.listed] : deploy.build, imaged: world.kept, deploy: { ...deploy, step: "deployed", before: world.live, wasImaged: world.imaged } }]);
      } else {
        out.push([`the deploy of ${deploy.build} is live`, ended(world, null)]);
        // The edge is live as the build, and a step after it fails: the deploy ends saying so, without rolling back.
        if (world.late > 0) {
          const late = ended({ ...world, late: world.late - 1 }, "a step after it was live failed");
          // The rule before 5 Dec: the edge being on the build cleared it.
          out.push([`the deploy of ${deploy.build} is live, and a step after it fails`, setup.clearsLate ? { ...late, updater: { ...late.updater, edge_update: null } } : late]);
        }
        if (world.fails > 0)
          out.push([`the deploy of ${deploy.build} fails its check and rolls back to ${deploy.before}`, ended({ ...world, fails: world.fails - 1, live: deploy.before!, imaged: deploy.wasImaged! }, "its check failed")]);
      }
      // Its Workflow ends in an error it didn't say: the deployer finds it ended.
      if (world.crashes > 0) out.push([`the deployer's Workflow errs`, ended({ ...world, crashes: world.crashes - 1 }, "its Workflow erred")]);
    }
    // Time passes to whatever's next: the updater's alarm, or a deploy's end of time, which kills it, as the deployer
    // then finds it ended.
    const alarm = alarmAt(world.updater);
    const stops = deploy && alive(deploy, world.now) && !setup.outlives ? [deploy.until - MARGIN] : [];
    const next = Math.min(alarm ?? Infinity, ...stops);
    if (next !== Infinity && world.alarms > 0) {
      const now = Math.max(world.now, next);
      let after: World = { ...world, now, alarms: world.alarms - 1 };
      if (after.deploy && !setup.outlives && now >= after.deploy.until - MARGIN) after = ended(after, "it ran out of time");
      if (alarm !== null && alarm <= now) {
        const expired = expire(after.updater, after.reported, now);
        after = tell({ ...after, updater: expired.state }, expired.due ? { now: true } : expired.changed ? { expired: true } : { status: true });
      }
      out.push([`${(now - world.now) / 1000} s pass`, after]);
    }
    return out;
  }

  return {
    name: setup.name,
    breaks: setup.outlives || setup.clearsOnNewer || setup.clearsLate || setup.takesLatest || setup.ignoresImages,
    init: [
      {
        updater: { ...initial(), build: BUILDS[0], serving: { "server-code": BUILDS[0] }, latest: { "server-code": BUILDS[0], edge: BUILDS[0] }, edge: BUILDS[0] },
        reported: Object.fromEntries(KEYS.map((key) => [key, { version: BUILDS[0], installed: true, name: key, server_update_status: "up_to_date" }])),
        builds: Object.fromEntries(KEYS.map((key) => [key, BUILDS[0]])),
        deploy: null,
        live: BUILDS[0],
        kept: 0,
        told: 0,
        imaged: 0,
        says: setup.says ?? 0,
        listed: 0,
        image: BUILDS[0],
        now: START,
        published: 0,
        fails: setup.fails,
        late: setup.late ?? 0,
        crashes: setup.crashes,
        lies: setup.lies,
        alarms: setup.alarms,
      },
    ],
    moves,
    // The decisions read the time only against now, so each time is kept as how far it is from now.
    key: ({ now, updater: { timings, ...updater }, deploy, ...rest }) => [
      rest,
      JSON.stringify(updater, (name, value) => (typeof value === "number" && ["until", "published", "told", "retry_at"].includes(name) ? value - now : value)),
      deploy && { ...deploy, until: deploy.until - now },
    ],
    always: (before, label, after) => {
      if (label.startsWith("the deployer deploys") && after.image !== after.live) return `${after.live} was deployed with the image of ${after.image}'s runtime`;
      if (after.stopped) return `the deploy of ${after.stopped} was stopped under way by the next`;
      if (!BUILDS.slice(0, after.published + 1).includes(after.live)) return `the edge is ${after.live}, which the core never published`;
      if (count(after.live) < count(before.live) && !label.includes("rolls back")) return `the edge went back from ${before.live} to ${after.live}`;
      const waiting = before.updater.edge_update;
      if (label.endsWith(" s pass") && waiting?.status === "deploying" && before.deploy?.build !== waiting.build)
        return `time passes while the update waits on ${waiting.build}'s deploy, which has ended`;
      const failed = before.updater.edge_update;
      const retried = after.updater.edge_update;
      if (label.endsWith(" s pass") && failed?.status === "failed" && failed.retry_at! <= after.now && retried?.status === "failed" && retried.build === after.updater.latest?.edge && after.updater.network_update_status === "up_to_date")
        return `time passed to ${failed.build}'s retry, and no deploy started`;
      // A newer edge published meanwhile takes its place, as it does any deploy's state (`updateEdge`), after its failure was said.
      if (label.endsWith("a step after it fails") && after.updater.latest?.edge === after.live && !(after.updater.edge_update?.status === "failed" && after.updater.edge_update.build === after.live))
        return `${after.live} is live, a step after it failed, and the update says ${after.updater.edge_update?.status ?? "nothing"}`;
      return null;
    },
    end: (world) => {
      // An end the environment's own limits made, with the alarm still due, isn't the update's.
      if (world.alarms === 0 && alarmAt(world.updater) !== null) return null;
      const newest = BUILDS[world.published];
      if (world.live !== newest) return `it ends with the edge on ${world.live}, not ${newest}`;
      return world.imaged === world.kept ? null : `it ends with ${world.kept} images kept and ${world.imaged} in the live Worker`;
    },
  };
}

export const machines: Machine<World>[] = [
  machine({ name: "newer edges, with no server build moving", builds: 3, edgeOnly: true, fails: 1, crashes: 0, lies: 0, alarms: 4 }),
  machine({ name: "newer builds as a deploy runs", builds: 3, fails: 0, crashes: 0, lies: 0, alarms: 4 }),
  machine({ name: "a newer build, and a deploy failing its check", builds: 2, fails: 1, crashes: 0, lies: 0, alarms: 4 }),
  machine({ name: "a newer build, and the deployer's Workflow erring", builds: 2, fails: 0, crashes: 1, lies: 0, alarms: 4 }),
  machine({ name: "the deployer's Workflow erring again and again", builds: 2, fails: 1, crashes: 3, lies: 0, alarms: 8 }),
  machine({ name: "a hacked server saying any build, as newer builds come", builds: 3, fails: 0, crashes: 0, lies: 2, alarms: 4 }),
  machine({ name: "a hacked server, a failed check and an erring Workflow", builds: 2, fails: 1, crashes: 1, lies: 2, alarms: 4 }),
  machine({ name: "a deploy that's live, and a step after it failing", builds: 2, fails: 0, late: 2, crashes: 0, lies: 0, alarms: 6 }),
  machine({ name: "a failed step after it's live, a failed check and an erring Workflow", builds: 2, fails: 1, late: 1, crashes: 1, lies: 1, alarms: 6 }),
  // What it was before 5 Dec: the edge being on the build cleared a deploy that failed after it was live.
  machine({ name: "the rule before: the edge on the build clears a deploy that failed", builds: 2, fails: 0, late: 1, crashes: 0, lies: 0, alarms: 4, clearsLate: true }),
  // What it was before 6 Dec: a deploy took the latest list's runtime, which is the earlier build's until its release is listed.
  machine({ name: "the rule before: a deploy takes the latest's runtime", builds: 2, fails: 0, crashes: 0, lies: 0, alarms: 4, takesLatest: true }),
  // An app's image kept, as the edge deploys and builds come.
  machine({ name: "an app's image kept, with no newer build", builds: 1, fails: 0, images: 2, crashes: 0, lies: 0, alarms: 4 }),
  machine({ name: "an app's image kept as a newer build deploys", builds: 2, fails: 0, images: 2, crashes: 0, lies: 0, alarms: 4 }),
  machine({ name: "an app's image kept, a failed check, a failed step after it's live and an erring Workflow", builds: 2, fails: 1, late: 1, images: 2, crashes: 1, lies: 0, alarms: 6 }),
  machine({ name: "an app's image kept, and a hacked server saying so again and again", builds: 2, fails: 0, images: 1, says: 3, crashes: 0, lies: 1, alarms: 6 }),
  // What it was before: nothing said of a kept image, so only a newer build deployed the edge again.
  machine({ name: "the rule before: nothing is said of a kept image", builds: 1, fails: 0, images: 1, crashes: 0, lies: 0, alarms: 4, ignoresImages: true }),
  // What it was before 4 Dec: a newer build dropped the deploy under way.
  machine({ name: "the rule before: a newer build drops the deploy under way", builds: 3, fails: 0, crashes: 0, lies: 0, alarms: 3, clearsOnNewer: true }),
  machine({ name: "a deploy that doesn't stop at its end of time", builds: 3, fails: 0, crashes: 0, lies: 0, alarms: 4, outlives: true }),
];
