// @pure
// The network update's decisions (`updater.ts` keeps them and does what they say): each is handed what happened, the
// time, who's here and who each server acts for, and gives the update as it is then, what every server is to do,
// and what to say. So `checks/update.ts` runs these, unchanged, through every interleaving of what servers and the environment do.
//
//     up to date ──a newer build published: the server's, or a `one` that runs servers──► preparing
//       every awake server not on its latest pair (the server build, and the `one` that runs it) downloads it and
//       checks it starts
//     preparing ──one checked──► restarting
//       one server at a time restarts on it as each has checked it, and only where everyone it acts for has another
//       server acting for them, or for the network, that's ready meanwhile (`covered`), as the edge sends their calls
//       only to those (`mcp/mcp.ts`): a server that's the last for anyone goes once none is still preparing, or with
//       Update Now, so those with cover go first, and the edge holds calls while it restarts (`origin.ts`).
//       It never waits for a quiet moment, which a busy network never has (PTC, 2 Dec: its one server waited 1.5 h).
//       One still preparing, slow or never finishing (PTC's systems server, 30 Nov), holds none that has checked it
//     restarting ──► up to date
//
//     any state ──a newer build──► preparing, for the newer one
//     preparing or restarting ──a server goes back, or doesn't finish──► it's behind (which, why), and the rest go
//       on: a machine can be off or broken, and one mustn't keep every other from a build. It tries again by itself
//       1, 5 and then every 15 min after it went back (`RETRIES`), or at once with Update Now or a newer build. Its
//       10 min to prepare count from when it first fell behind, not from each newer build, or one that can't would hold
//       the rest for as long as builds come faster than that (PTC's Mac, 25 Nov)
//     up to date ──a server that missed one is back──► preparing, for it alone
//     preparing or restarting ──a server that missed it is back──► it joins it, with its own time to prepare
//
// One restarting is one restarting whatever build it's taking (`restarting`): a newer build published while it's
// under way takes the next server only once it's back, or its time is up.
//
// The edge has an update of its own beside it (`edge_update`), which never holds the servers': once they're all up to
// date, with none under way, and the edge is older than the newest edge published (`latest.edge`, its own part of a
// release: a release of only the edge moves no server), the edge deploys that edge itself (`deploy`, which the updater hands
// the network's deployer, `core/edge/deployer/`), from the core's release, as the release key signed it, never from a
// server: no server holds a token that can change the edge. It's tried once for each edge build, and Update Now tries again.
// An app's container image a server kept in the bucket (`images`) has the edge deploy again, of the same build, once the
// servers are up to date: the Cloudflare server takes an image only as a deploy puts it in the Worker.
// One deploys at a time, whatever build each is of: a deploy rolls back to what was live as it began, so two at once
// undid each other (both networks, 3 Dec, a newer build's deploy starting while the one before still ran). So a deploy
// is under way until the deployer says it ended (`edge_deploy`), or its time is up (`until`), by which `../deployer/deploy.ts` has
// stopped, as it's given that time:
//
//     (none) ──the servers are up to date, and the edge is older than the newest edge published──► deploying
//     deploying ──the deploy ended, live──► deployed, until the edge says it runs the build, or a newer build
//     deploying ──the deployer can't, as it has no token──► needs_setup, said once
//     deploying ──the deploy went back, or its time is up, or its Container stopped──► failed, said once, and tried again
//                 after `RETRIES`, by the alarm, with no person: a deploy fails for what no new build mends (Cloudflare had
//                 no Container to start, 4 Dec)
//     failed ──the edge is on the build already: the deploy went live, and a step after it failed (the Cloudflare server,
//              the Logpush job, the deployer)──► failed still, and tried again after `RETRIES` as any deploy is
//     needs_setup, failed or deployed ──a newer build──► (none), and servers first
//
// A server that's asleep or gone as an update begins, or goes while it's under way, is skipped (but one that stopped
// on purpose, saying so, as the Cloudflare server does until it's needed), and caught up under the same rules once it's back:
// here again and ready, which the next thing the updater hears finds. One that's here but doesn't say it began within
// a minute of being told (`ANSWER`), as one that can't take a build, or whose list of builds is older than the
// network's, is behind, and tries again as any does (`RETRIES`): a server that's here says so at once, and one that
// has gone but is held by the relay never does. Each server prepares and goes as it's told
// (`clients/cli/src/serving.rs`): this decides only when.

type NetworkUpdateStatus = "up_to_date" | "preparing" | "restarting";
type ServerUpdateStatus = "up_to_date" | "downloading" | "checked" | "verifying";
/** What a server is told to do: prepare the build, or take it now. */
export type Instruction = "prepare" | "go";

/** What a server last said of itself, as it says it at the relay (`core/runtime/src/serve/presence.rs`). */
export interface Reported {
  version?: string;
  name?: string;
  /** Whether it's installed with `one serve on`, which takes builds: one a developer runs from source never does. */
  installed?: boolean;
  server_update_status?: ServerUpdateStatus;
  next_build?: string | null;
  /** The builds' name of the `one` that runs it (`one-cli/linux-x86_64`), and its build, now and being taken. */
  program_name?: string | null;
  program?: string | null;
  next_program?: string | null;
  went_back?: string | null;
}

/** Who's here, as the relay says of each server it knows (`relay.ts`'s `Presence`), with the build it last said. */
export interface Presence {
  connected: boolean;
  server_membership?: string;
  server_ready?: boolean;
  /** Why it isn't ready: `aside` for one running that stepped aside (`core/runtime/src/serve/presence.rs`), which
   * takes updates still. */
  server_ready_reason?: string;
  version?: string;
  /** Whether its program is starting, running or stopping, as it last said: one that's gone saying `stopping` stopped on purpose. */
  said_daemon_status?: string;
}

/** What it's told. */
export type Input =
  | { published: string; latest: Record<string, string>; serving: Record<string, string> }
  | { now: true }
  /** A server kept an app's container image in the bucket (`core/runtime/src/serve/images.rs`), which the Cloudflare server takes by a deploy of the edge. */
  | { images: true }
  | { reported: { key: string } & Reported }
  | { seen: string }
  | { status: true }
  /** What didn't finish in time was taken as behind (`expire`), which every server is told, as what changed then. */
  | { expired: true }
  /** How the deployer's deploy of the edge of `build` ended (`deployer/deployer.ts`): live, or why not, and whether as it isn't set up to (`setup`). */
  | { edge_deploy: { build: string; why?: string; setup?: boolean } };

/**
 * Whom each server acts for, by its key, as the edge sends calls by (`Changes.actsFor` in the presigner): a user's or
 * group's prefix without its slash, or `network`. Not known, as where the bucket didn't answer, no server is covered.
 */
export type ActsFor = Record<string, string[]> | undefined;

/** A server taking part in an update, and when each step of it was reached, in ms after the build was published. */
interface Taking {
  key: string;
  prepared?: number;
  went?: number;
  /** When it first said it's on the build: started, and not yet running. */
  started?: number;
  ready?: number;
  /** Whether it has begun since it was told to, so a `went_back` it says is this update's. */
  begun?: boolean;
  /** When it was told to prepare, where it joined the update under way, in ms since 1970: else the update's `told`. */
  told?: number;
}

export interface State {
  network_update_status: NetworkUpdateStatus;
  /** The build the network takes: the newest published, of a server or a `one` that runs one. */
  build?: string;
  /** The newest build of each name, `server-code` and each `one`, as `core/runtime/src/serve/builds.rs` names them. */
  latest?: Record<string, string>;
  /** What a server takes of each: the server build, and of each `one` the build that first ran a server as it runs it. */
  serving?: Record<string, string>;
  /** When it was published, in ms since 1970. */
  published?: number;
  servers: Taking[];
  /** When they were told to prepare it, in ms since 1970. */
  told?: number;
  /**
   * When each server taking part fell behind, in ms since 1970, which its time to prepare counts from: from the first
   * build it didn't prepare, not each newer one, so one that can't never holds the rest while builds are published.
   */
  behind?: Record<string, number>;
  /**
   * Asleep, gone or silent as it began, or since: each is left out of every update until it's heard from again, and
   * then caught up.
   */
  skipped: string[];
  /** Update Now was asked, so a server that's the last for someone restarts without waiting for others to prepare. */
  now?: boolean;
  /**
   * The one server that may restart: told to go, by when it's to be back, and whether it was seen to go, saying it's verifying or leaving. No other is told to go, whatever build each takes,
   * until it was seen to go and is back, or its time is up: a server may act on what it was told before a newer build
   * took its place, and what it says may be lost on the way (`relay/worker.ts`'s `updated`).
   */
  restarting?: { key: string; until: number; went?: boolean } | null;
  /** The servers that went back from this build, or didn't take it in time, why, and when each tries again. */
  went_back?: { server: string; name?: string; why: string; retry_at?: number }[];
  /** How many times each server went back from this build, which its next try waits longer for (`RETRIES`). */
  tries?: Record<string, number>;
  /** The edge's own update, while the edge is older than the servers' build: how its deploy went. */
  edge_update?: EdgeUpdate | null;
  /** An app's container image was kept since the edge's last deploy began, so the edge deploys again to take it (`updateEdge`). */
  images?: boolean;
  /** When each step of the whole was reached, in ms after the build was published. */
  timings: Record<string, number>;
  /**
   * The edge's build, which serves the app's window page (`clients/app/src/page.rs`): every server is told again
   * once it's deployed, as it first hears from the relay, and tells the apps watching it, which take a newer page.
   */
  edge?: string;
}

/** The edge's update, for one build: `deploying` it, that it was (`deployed`), or why it wasn't (`needs_setup`, `failed`). */
interface EdgeUpdate {
  build: string;
  status: "deploying" | "deployed" | "needs_setup" | "failed";
  why?: string;
  /** While it's deploying, when it's taken as failed, in ms since 1970. */
  until?: number;
  /** How many deploys of this build failed, which the next try waits longer for (`RETRIES`). */
  tries?: number;
  /** Once it failed, when it's tried again (`RETRIES`), in ms since 1970. */
  retry_at?: number;
}

/** How long every server has to prepare, and a server that restarts to be back, as `serving.rs`'s `START`, and more. */
export const PREPARING = 10 * 60_000;
export const RESTARTING = 5 * 60_000;
/** How long a server told to prepare has to say it began, as one that's here does at once. */
export const ANSWER = 60_000;
/**
 * How long the deployer has to deploy the edge, as `../deployer/deploy.ts` takes a few minutes, with its check and a rollback. It's
 * given the end of it, and starts no step a minute before (`../deployer/deploy.ts`'s `MARGIN`), so the next deploy never overlaps it.
 */
export const DEPLOYING_EDGE = 10 * 60_000;
/** How long a server that went back, or an edge deploy that failed, waits before it tries again, after its first time, its second, and every time after. */
const RETRIES = [1, 5, 15].map((minutes) => minutes * 60_000);
/** Who a server of the network acts for: everyone. */
const NETWORK = "network";

const MESSAGE = "notifications/one/update";

/** A line GreptimeDB's Tail Worker keeps as a span (`apps/greptimedb/edge/worker.ts`). */
export type Said = {
  telemetry: {
    name: string;
    start: number;
    end: number;
    attributes: Record<string, unknown>;
    error?: string;
    events?: { name: string; time: number; attributes: Record<string, string> }[];
  };
};

/** Everything a decision is handed besides the state: who's here, what each said, whom each acts for, the time. */
interface Heard {
  presence: Record<string, Presence | null>;
  reported: Record<string, Reported>;
  actsFor: ActsFor;
  now: number;
  said: Said[];
}

export function initial(): State {
  return { network_update_status: "up_to_date", servers: [], skipped: [], timings: {} };
}

/**
 * What the update is once it's told `input`, with who's here (`presence`), what each server said before
 * (`reported`), whom each acts for, the edge's build and the time: the new state and reports, which reports to keep and
 * forget, what to say to Telemetry, its status, and what to broadcast to every server.
 */
export function update(
  was: State,
  wasReported: Record<string, Reported>,
  input: Input,
  presence: Record<string, Presence | null>,
  actsFor: ActsFor,
  edgeVersion: string | undefined,
  now: number,
) {
  const state: State = copy(was);
  const reported: Record<string, Reported> = copy(wasReported);
  const heard: Heard = { presence, reported, actsFor, now, said: [] };
  const keep = new Set<string>();
  // A server the relay no longer knows, which it forgot as it was gone too long, is forgotten here too.
  const forget = Object.keys(reported).filter((key) => !(key in presence));
  for (const key of forget) delete reported[key];
  state.skipped = state.skipped.filter((key) => !forget.includes(key));
  state.went_back = state.went_back?.filter((server) => !forget.includes(server.server));
  // A server the relay knows that hasn't said more of itself here, as every one hasn't when this is first deployed,
  // is on the build the relay says, with no update under way.
  for (const [key, here] of Object.entries(presence)) reported[key] ??= { version: here?.version, server_update_status: "up_to_date" };
  const before = copy([state, instructions(state, reported)]);
  let concerned = false;
  state.edge = edgeVersion || state.edge;

  if ("published" in input) {
    // Only a newer build moves it: one published again, as a release run again publishes, changes nothing. A newer
    // `one` that changed nothing a server runs (`serving`) moves `latest` alone, which every client is told.
    const newest = (kept: Record<string, string> | undefined, now: Record<string, string>) =>
      Object.entries(now).filter(([name, build]) => !kept?.[name] || newer(build, kept[name]));
    state.latest = { ...state.latest, ...Object.fromEntries(newest(state.latest, input.latest)) };
    const moved = newest(state.serving, input.serving);
    if (moved.length || !state.build) {
      state.serving = { ...state.serving, ...Object.fromEntries(moved) };
      begin(state, state.build && !newer(input.published, state.build) ? state.build : input.published, heard);
    }
  } else if ("now" in input) {
    // Update Now takes everyone not on the build to it, those behind too, and one under way on without waiting.
    if (state.network_update_status !== "preparing" && state.network_update_status !== "restarting") {
      if (state.build) begin(state, state.build, heard);
    } else state.now = true;
    // And the edge's, which tried once for this build, tries again: one that failed is due now, whether the edge is on
    // the build or not, and keeps count of its tries.
    if (state.edge_update?.status === "failed") state.edge_update.retry_at = now;
    else if (state.edge_update?.status !== "deploying") state.edge_update = null;
  } else if ("images" in input) {
    state.images = true;
  } else if ("seen" in input) {
    if (presence[input.seen]?.connected) state.skipped = state.skipped.filter((key) => key !== input.seen);
  } else if ("reported" in input) {
    const { key, ...said } = input.reported;
    state.skipped = state.skipped.filter((skipped) => skipped !== key);
    reported[key] = { ...reported[key], ...said };
    keep.add(key);
    const taking = state.servers.find((server) => server.key === key);
    if (taking && said.server_update_status && said.server_update_status !== "up_to_date") taking.begun = true;
    concerned = !!instructions(state, reported)[key];
  }
  // A server coming or going, or saying what it is, moves it on as anything does, and then the edge's.
  step(state, heard);
  // One that's gone saying it was stopping, as the Cloudflare server stops until it's needed, missed nothing to say: it takes
  // the build as it starts again, as any that's back does (`step`).
  state.skipped = state.skipped.filter((key) => presence[key]?.connected || presence[key]?.said_daemon_status !== "stopping");
  const deploy = updateEdge(state, heard, "edge_deploy" in input ? input.edge_deploy : undefined);

  const status = statusOf(state, reported);
  const changed = !same([state, instructions(state, reported)], before);
  if (changed) heard.said.push(said(state, status, now));
  // Every server is told again what to do once anything changed, and as one that has something to do says what it
  // is, so one that missed being told, as one reconnecting does, hears it.
  const broadcast = changed || concerned || "expired" in input ? JSON.stringify({ jsonrpc: "2.0", method: MESSAGE, params: status }) : undefined;
  return { state, reported, keep: [...keep], forget, said: heard.said, status, broadcast, alarm: alarmAt(state), deploy };
}

/**
 * What didn't finish in time, as the alarm finds at `now`: each server late is behind, and the update goes on without
 * them, as the relay asks it again with who's here, which tells every server what's next. And once one behind is due
 * to try again, the relay asks it as Update Now does (`due`), which takes each not on the build to it.
 */
export function expire(was: State, reported: Record<string, Reported>, now: number) {
  const state: State = copy(was);
  const out: Said[] = [];
  const edge = state.edge_update;
  if (edge?.status === "deploying" && edge.until! <= now) {
    // One whose end was never said, as where the deployer restarted meanwhile, may still have deployed it.
    if (state.edge && !newer(edge.build, state.edge)) state.edge_update = null;
    else {
      failed(edge, `it wasn't deployed within ${DEPLOYING_EDGE / 60_000} min`, now);
      out.push(edgeSaid(edge, now));
    }
  }
  // One restarting that isn't back in time is no longer waited for: it's behind, and the next may go.
  const slot = state.restarting;
  const notBack = slot && slot.until <= now ? slot.key : undefined;
  if (notBack !== undefined) state.restarting = null;
  if (state.network_update_status !== "up_to_date") {
    // Each has its time to prepare from when it first fell behind (`begin`), so only those whose time is up are late.
    const late: [string, string][] = [
      ...state.servers
        .filter((server) => preparing(server) && dueAt(state, server.key) <= now)
        .map((server): [string, string] => [server.key, `didn't finish preparing within ${PREPARING / 60_000} min`]),
      ...state.servers
        .filter((server) => server.key === notBack && server.ready === undefined && server.went !== undefined)
        .map((server): [string, string] => [server.key, `didn't take it within ${RESTARTING / 60_000} min`]),
    ];
    for (const [key, why] of late) wentBack(state, key, reported[key]?.name, why, now);
    if (late.length) out.push(said(state, statusOf(state, reported), now));
  }
  // Only one behind due to try again is asked as Update Now: a deadline under way isn't, or a server that's the last
  // for someone would restart as if a person asked it to (`now`). Nor is the edge's deploy that's due to try again: the
  // step that follows starts it (`updateEdge`), keeping how many times it tried, which Update Now forgets.
  const due = state.network_update_status === "up_to_date" && (state.went_back ?? []).some(({ retry_at }) => retry_at !== undefined && retry_at <= now);
  return { state, said: out, due, changed: !same(state, was) };
}

/** Whether a server takes an update: it's ready, or aside, as one behind its network is until it's updated. */
const updating = (here: Presence | null | undefined) => !!here?.server_ready || here?.server_ready_reason === "aside";

/** Begins taking `build`: every server that's ready or aside and not on its pair prepares it, and the rest are skipped. */
function begin(state: State, build: string, { presence, reported, now, said }: Heard) {
  const published = state.build === build && state.published ? state.published : now;
  const tries = state.build === build ? (state.tries ?? {}) : {};
  state.build = build;
  const known = Object.keys(reported).filter((key) => takes(key, presence, reported));
  const behind = known.filter((key) => !on(state, reported[key]));
  const away = (key: string) => !updating(presence[key]);
  const taking = behind.filter((key) => !away(key));
  const since: Record<string, number> = Object.fromEntries(taking.map((key) => [key, state.behind?.[key] ?? now]));
  // Where every one taking part has had its time already, as one behind trying again alone, none holds another, so
  // they have it all again.
  if (taking.every((key) => since[key] + PREPARING <= now)) for (const key of taking) since[key] = now;
  Object.assign(state, {
    network_update_status: "preparing",
    build,
    published,
    servers: taking.map((key) => ({ key, ...(begun(state, reported[key]) && { begun: true }) })),
    told: now,
    behind: since,
    skipped: behind.filter(away),
    now: false,
    went_back: [],
    tries,
    timings: {},
  } satisfies State);
  if (!state.servers.length) finish(state, { presence, reported, actsFor: undefined, now, said });
}

/** Whether a server that said `said` is already preparing the update's pair: one that has, begun. */
function begun(state: State, said: Reported) {
  return said.server_update_status !== "up_to_date" && on(state, { ...said, version: said.next_build ?? undefined, program: said.next_program });
}

/** Whether a server taking part is still preparing: it hasn't checked the build, or come back on it. */
const preparing = (server: Taking) => server.prepared === undefined && server.ready === undefined;

/** When a server's time to prepare is up: from when it first fell behind (`begin`), or was told. */
const dueAt = (state: State, key: string) => (state.behind?.[key] ?? state.told!) + PREPARING;

/**
 * Whether the server whose key is `key` takes builds: one installed with `one serve on` (one a developer runs from
 * source never does) that's one of the network's servers, or was when it was last seen, not one that left, on Linux.
 * Servers run only on Linux, and no server build for a Mac or Windows is published any more, so one there from before
 * can't take one (PTC, 2 Dec: James-X16, on Windows, was told to take each build and went back every 15 min).
 */
function takes(key: string, presence: Record<string, Presence | null>, reported: Record<string, Reported>) {
  return (
    reported[key].installed !== false &&
    !["leaving", "inactive"].includes(presence[key]?.server_membership ?? "") &&
    !/\/(windows|macos)-/.test(reported[key].program_name ?? "")
  );
}

/**
 * Whether everyone the server whose key is `key` acts for has another server that's ready and acts for them, or for
 * the network, as the edge sends their calls only to those (`mcp/mcp.ts`'s `forward`): so it may restart without
 * leaving anyone with none. A server of the network acts for everyone, so its cover is another of the network's.
 */
export function covered(key: string, presence: Record<string, Presence | null>, actsFor: ActsFor) {
  if (!actsFor) return false;
  return (actsFor[key] ?? []).every((whom) =>
    Object.keys(presence).some(
      (other) => other !== key && presence[other]?.server_ready && (actsFor[other] ?? []).some((theirs) => theirs === whom || theirs === NETWORK),
    ),
  );
}

/** Moves the update on as far as what's known of every server lets it. */
function step(state: State, heard: Heard) {
  const { presence, reported, actsFor, now } = heard;
  // The server that may restart was seen to go, as it says it's verifying, or leaves: its time to be back runs. Once
  // it's back, on any build, another may go.
  let slot = state.restarting;
  // One told to go that hasn't gone, saying it's preparing a build, as a newer one took its place, never goes on what it
  // was told: its program takes only a pair it has checked (`go` in `record.rs`), and once it's checked the newer one
  // it goes only as it's told again. So another may go, rather than wait out its time.
  if (slot && !slot.went && reported[slot.key]?.server_update_status === "downloading") slot = state.restarting = null;
  if (slot) {
    const here = presence[slot.key];
    if (reported[slot.key]?.server_update_status === "verifying" || !here?.connected || !updating(here)) {
      // Its time runs from when it was seen to go, not from when it was told: one that's slow to begin takes no less
      // time to be back.
      if (!slot.went && (reported[slot.key]?.server_update_status === "verifying" || !here?.connected)) Object.assign(slot, { went: true, until: now + RESTARTING });
    } else if (slot.went) {
      state.restarting = null;
      // Back, but not on the build it was told to go on, saying nothing of why, as one stopped by its machine as it
      // went: it's behind, and the next may go.
      const told = state.servers.find((server) => server.key === slot.key && server.went !== undefined && server.ready === undefined);
      if (told && !on(state, reported[slot.key] ?? {})) wentBack(state, slot.key, reported[slot.key]?.name, "it came back without it", now);
    }
  }
  if (state.network_update_status === "up_to_date") return catchUp(state, heard);
  catchUp(state, heard);
  const at = now - state.published!;
  for (const server of state.servers) {
    const said = reported[server.key] ?? {};
    const next = { ...said, version: said.next_build ?? undefined, program: said.next_program };
    if (server.prepared === undefined && said.server_update_status === "checked" && on(state, next)) {
      server.prepared = at;
      // It kept up, so its time to prepare a newer build counts from that one.
      delete state.behind?.[server.key];
    }
    if (server.started === undefined && on(state, said)) server.started = at;
    if (server.ready === undefined && on(state, said) && said.server_update_status === "up_to_date" && updating(presence[server.key])) server.ready = at;
    // Back on the pair it was on, saying why: it went back, or couldn't prepare. It's behind, and the rest go on.
    if (server.begun && server.ready === undefined && said.server_update_status === "up_to_date" && !on(state, said) && said.went_back)
      wentBack(state, server.key, said.name, said.went_back, now);
    // Checked, then started again before it was told to go, as a machine restarted: what it checked is gone, so it
    // prepares again, in what's left of its time.
    else if (server.prepared !== undefined && server.went === undefined && said.server_update_status === "up_to_date" && !on(state, said)) delete server.prepared;
  }
  // One that's gone, but for one restarting to take it, is caught up once it's back. One that's here and hasn't said
  // it began is behind, and tries again, not left out until it says something, which it never does.
  const silent = (server: Taking) => !server.begun && server.prepared === undefined && now >= (server.told ?? state.told!) + ANSWER;
  const waiting = state.servers.filter((server) => server.ready === undefined && server.went === undefined);
  const gone = waiting.filter((server) => !presence[server.key]?.connected);
  state.skipped.push(...gone.map((server) => server.key));
  state.servers = state.servers.filter((server) => !gone.includes(server));
  for (const server of waiting.filter((server) => !gone.includes(server) && silent(server)))
    wentBack(state, server.key, reported[server.key]?.name, `didn't say it began within ${ANSWER / 60_000} min of being told`, now);

  // Restarting begins once one has checked it: one still preparing holds none that's ready to go. It goes in its turn
  // once it has checked it too, or is behind once its time is up (`expire`).
  if (state.network_update_status === "preparing") {
    if (state.servers.length && state.servers.every(preparing)) return;
    state.network_update_status = "restarting";
  }
  if (state.network_update_status === "restarting") {
    if (state.timings.prepared === undefined && !state.servers.some(preparing)) state.timings.prepared = at;
    const restarting = state.servers.filter((server) => server.ready === undefined);
    // Done, and one that came back meanwhile is caught up at once: nothing else may be heard for a long while.
    if (!restarting.length) return finish(state, heard), catchUp(state, heard);
    const go = (server: Taking) => {
      server.went = at;
      state.timings.go ??= at;
      state.restarting = { key: server.key, until: now + RESTARTING };
    };
    // One at a time: the one that may restart is waited for.
    if (state.restarting || restarting.some((server) => server.went !== undefined)) return;
    // The first that checked it and has cover goes; the last for anyone only once none is still preparing, so that one
    // with cover goes first, or when it's asked to now.
    const checked = restarting.filter((server) => server.prepared !== undefined);
    const next = checked.find((server) => covered(server.key, presence, actsFor)) ?? (state.now || !state.servers.some(preparing) ? checked[0] : undefined);
    if (next) go(next);
  }
}

/**
 * One that missed an update and is back takes it: up to date, as an update of its own, and under way, as one more in
 * it, with its own time to prepare, so it waits for no other to end. One behind tries again once its wait is over
 * (`expire`), not each time it says what it is, which would fail as it did.
 */
function catchUp(state: State, heard: Heard) {
  const { presence, reported, now } = heard;
  // One that went back waits for its time to try again, then joins as one that missed it does.
  const wentBack = new Set((state.went_back ?? []).filter(({ retry_at }) => !retry_at || retry_at > now).map(({ server }) => server));
  const missed = Object.keys(reported).filter(
    (key) =>
      takes(key, presence, reported) &&
      !wentBack.has(key) &&
      !on(state, reported[key]) &&
      updating(presence[key]) &&
      // One that took it and is back on another, as the Cloudflare server is on its image's build each time it starts
      // (`server-image/entrypoint.sh`), missed it too.
      !state.servers.some((server) => server.key === key && server.ready === undefined),
  );
  if (!state.build || !missed.length) return;
  if (state.network_update_status === "up_to_date") return begin(state, state.build, heard);
  for (const key of missed) {
    state.went_back = state.went_back?.filter(({ server }) => server !== key);
    state.servers = state.servers.filter((server) => server.key !== key);
    state.servers.push({ key, told: now, ...(begun(state, reported[key]) && { begun: true }) });
    state.behind = { ...state.behind, [key]: state.behind?.[key] ?? now };
    state.skipped = state.skipped.filter((skipped) => skipped !== key);
  }
}

function finish(state: State, { now }: Heard) {
  state.network_update_status = "up_to_date";
  if (state.published) state.timings.ready = now - state.published;
}

/**
 * Moves the edge's own update on (`edge_update`), which never holds the servers': only once they're all up to date,
 * and the edge is older than the newest edge published, and no deploy is under way, the edge deploys it, once for that build: gives the
 * deploy to start (`deploy`), where it starts one. How the deployer says it ended (`ended`) is kept, and said once.
 */
function updateEdge(state: State, { now, said }: Heard, ended: { build: string; why?: string; setup?: boolean } | undefined): { build: string; until: number } | undefined {
  const edge = state.edge_update;
  // One that's ended is said by the deployer once; one it never says is failed by the deadline (`expire`).
  if (edge?.status === "deploying" && ended?.build === edge.build) {
    if (ended.why === undefined) Object.assign(edge, { status: "deployed", until: undefined });
    else {
      if (ended.setup) Object.assign(edge, { status: "needs_setup", why: ended.why, until: undefined });
      else failed(edge, ended.why, now);
      said.push(edgeSaid(edge, now));
    }
  }
  // One under way is waited for, whatever's newer, until it ends or its time is up (`expire`): two at once undo each
  // other, and the edge says it's on the build as soon as its code is, while its deploy still checks it.
  if (state.edge_update?.status === "deploying") return undefined;
  const build = state.latest?.edge;
  // A deploy of this build that failed stays failed though the edge is already on it: the edge goes live part way
  // through a deploy, and a step after that (the Cloudflare server, the Logpush job, the deployer) may fail, which a
  // retry of the whole makes whole. Cleared as the edge is on the build, it showed as success (personal and PTC, 5 Dec:
  // the Logpush job's step, for a token that couldn't make it).
  const unfinished = state.edge_update?.status === "failed" && state.edge_update.build === build;
  // An image kept since a deploy began is one that deploy may not have copied: the edge deploys again, of the same build, for the Cloudflare server to take it.
  const imaged = !!state.images;
  if (!build || !state.edge || (!newer(build, state.edge) && !unfinished && !imaged)) {
    if (state.edge_update?.status === "deployed") state.timings.edge = now - (state.published ?? now);
    state.edge_update = null;
    return undefined;
  }
  // A newer build starts it afresh, once the servers are on it, and so does a deploy that failed once it's due to try again,
  // and an image once the deploy before it ended (one that failed is tried again as it is, which takes the image too).
  if (state.edge_update && (state.edge_update.build !== build || (imaged && state.edge_update.status !== "failed"))) state.edge_update = null;
  const retry = state.edge_update?.status === "failed" && (state.edge_update.retry_at ?? Infinity) <= now;
  if ((state.edge_update && !retry) || state.network_update_status !== "up_to_date") return undefined;
  state.edge_update = { build, status: "deploying", until: now + DEPLOYING_EDGE, ...(state.edge_update?.tries && { tries: state.edge_update.tries }) };
  delete state.images;
  return { build, until: state.edge_update.until! };
}

/** The deploy of `edge` failed, as `why` says: it's tried again after `RETRIES`, longer each time. */
function failed(edge: EdgeUpdate, why: string | undefined, now: number) {
  const tries = (edge.tries ?? 0) + 1;
  Object.assign(edge, { status: "failed", why, until: undefined, tries, retry_at: now + RETRIES[Math.min(tries, RETRIES.length) - 1] });
}

/** Takes `server` out of the update, saying why, as behind: the rest go on without it, and it tries again (`RETRIES`). */
function wentBack(state: State, server: string, name: string | undefined, why: string, now: number) {
  const tries = (state.tries?.[server] ?? 0) + 1;
  state.tries = { ...state.tries, [server]: tries };
  const retry_at = now + RETRIES[Math.min(tries, RETRIES.length) - 1];
  state.servers = state.servers.filter((taking) => taking.key !== server);
  state.went_back = [...(state.went_back ?? []).filter((back) => back.server !== server), { server, ...(name && { name }), why, retry_at }];
}

/** What every server taking part is to do now, by its key. */
export function instructions(state: State, reported: Record<string, Reported>): Record<string, Instruction> {
  const told: Record<string, Instruction> = {};
  if (state.network_update_status === "up_to_date") return told;
  for (const server of state.servers) {
    if (server.ready !== undefined) continue;
    if (server.prepared === undefined) told[server.key] = "prepare";
    else if (server.went !== undefined && reported[server.key]?.server_update_status === "checked") told[server.key] = "go";
    else if (server.went !== undefined && reported[server.key]?.server_update_status !== "checked") continue;
    // A server that went back to the build before, or never prepared it, as one whose prepare was missed, prepares it.
    if (reported[server.key]?.server_update_status === "up_to_date" && !on(state, reported[server.key])) told[server.key] ??= "prepare";
  }
  return told;
}

/** What it is, as servers and people are told: `network_update_status`, the build, how far it is and what it's waiting on. */
export function statusOf(state: State, reported: Record<string, Reported>) {
  // A machine's name, and its key's start where two are called the same.
  const names = Object.values(reported).map((one) => one.name);
  const name = (key: string) => {
    const called = reported[key]?.name;
    return called && names.indexOf(called) === names.lastIndexOf(called) ? called : `${called ?? "server"} ${key.slice(0, 8)}`;
  };
  return {
    network_update_status: state.network_update_status,
    build: state.build ?? null,
    latest: state.latest ?? null,
    serving: state.serving ? serving(state) : null,
    done: state.servers.filter((server) => server.ready !== undefined).length,
    of: state.servers.length,
    went_back: (state.went_back ?? []).map(({ server, why, retry_at }) => ({ server, name: name(server), why, retry_at: retry_at ?? null })),
    skipped: state.skipped.map(name),
    edge: state.edge ?? null,
    // The one server that may restart, and by when it's to be back, which the edge takes as restarting till then (`relay/presence.ts`).
    restarting: state.restarting ? { key: state.restarting.key, until: state.restarting.until } : null,
    edge_update: state.edge_update ? { status: state.edge_update.status, build: state.edge_update.build, why: state.edge_update.why ?? null, until: state.edge_update.until ?? null, retry_at: state.edge_update.retry_at ?? null } : null,
    servers: instructions(state, reported),
    timings: {
      ...state.timings,
      ...Object.fromEntries(state.servers.map(({ key, prepared, went, started, ready }) => [name(key), { prepared, went, started, ready }])),
    },
  };
}

/**
 * When the alarm is due: a server taken as not finishing preparing, or not saying it began, the server restarting
 * taken as not back, or, once nothing is under way, the first server behind trying again.
 */
export function alarmAt(state: State): number | null {
  const under = state.network_update_status !== "up_to_date";
  const retries = (state.went_back ?? []).flatMap(({ retry_at }) => (retry_at ? [retry_at] : []));
  const unprepared = under ? state.servers.filter(preparing) : [];
  const at = Math.min(
    ...unprepared.map((server) => dueAt(state, server.key)),
    ...unprepared.filter((server) => !server.begun).map((server) => (server.told ?? state.told!) + ANSWER),
    state.restarting?.until ?? Infinity,
    state.edge_update?.until ?? Infinity,
    state.edge_update?.retry_at ?? Infinity,
    ...retries,
  );
  return at === Infinity ? null : at;
}

/**
 * What the update is now, as it changes, in the line GreptimeDB's edge function keeps as a span: `network update`, from
 * when its build was published to now, with its status, build and how far it is, and as an error, which servers are
 * behind and why. Telemetry's `update` alert reads the status itself.
 */
export function said(state: State, status: ReturnType<typeof statusOf>, now: number): Said {
  const wentBack = status.went_back.length ? status.went_back.map(({ name, why }) => `${name}: ${why}`).join("; ") : null;
  const attributes = {
    "one.update.status": status.network_update_status,
    ...(status.build && { "one.update.build": status.build }),
    "one.update.done": status.done,
    "one.update.of": status.of,
    "one.update.skipped": status.skipped.length,
    ...(status.went_back.length && { "one.update.went_back": status.went_back.map(({ name }) => name).join(", ") }),
  };
  return { telemetry: { name: "network update", start: state.published ?? now, end: now, attributes, ...(wentBack && { error: wentBack }) } };
}

/**
 * `value` with every machine's name left out, as a step's event says what it was given (`updater.ts`), so
 * `checks/trace-validation.ts` runs it again through these same functions: nothing decides by a name.
 */
export function hidden<T>(value: T): T {
  return JSON.parse(JSON.stringify(value), (key, inner) => (key === "name" ? undefined : inner));
}

/** Whom each server acts for, each but the network as its kind and a hash of it (`groups/1f2e3d4c`), as a step's event says it. */
export function pseudonymous(actsFor: Record<string, string[]>): Record<string, string[]> {
  return Object.fromEntries(Object.entries(actsFor).map(([key, whom]) => [key, whom.map((one) => (one === NETWORK ? one : `${one.split("/")[0]}/${fnv(one)}`))]));
}

/**
 * What a step decided, as a hash of the state it left, without names (`hidden`), and what it told each server: the
 * same steps given the same give the same.
 */
export function digest(state: State, reported: Record<string, Reported>) {
  return fnv(JSON.stringify([hidden(state), instructions(state, reported)]));
}

/** FNV-1a's 32-bit hash of `text`, in hexadecimal. */
function fnv(text: string) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Whether a server that says `said` is on the pair the network takes it to (`core/runtime/src/serve/presence.rs`):
 * the latest server build and the `one` that runs it, any `one` where it, or what's published, doesn't say.
 * That `one` is the build that first ran a server as it's run now (`core/runtime/src/serve/builds.rs`), so one as
 * new or newer is on it: a `one` that
 * changed only the app around `one serve run` restarts no server.
 */
export function on(state: State, said: Reported) {
  const program = said.program_name ? serving(state)[said.program_name] : undefined;
  return said.version === (state.serving?.["server-code"] ?? state.build) && (!program || !said.program || !newer(program, said.program));
}

/**
 * What a server takes of each name: the platform's (`state.serving`), but of a `one` the network's own app is, never
 * newer than that app (`latest`, its installer's build, `core.ts`), as a server run by a network's own app takes only
 * its network's build of it (`networks_own` in clients/cli). Where its installer is behind the platform's, its servers
 * take the server build with the app they have, rather than wait for one that isn't published (PTC's Mac, 25 Nov).
 */
function serving(state: State): Record<string, string> {
  const latest = state.latest ?? {};
  return Object.fromEntries(Object.entries(state.serving ?? {}).map(([name, build]) => [name, latest[name] && newer(build, latest[name]) ? latest[name] : build]));
}

/** Whether the build `a` is newer than `b`: `<version>+<count>.<commit>`, by its commit's count. */
export function newer(a: string, b: string) {
  const count = (build: string) => Number(/\+(\d+)\./.exec(build)?.[1] ?? 0);
  return count(a) > count(b);
}

/**
 * Says once, as Telemetry keeps it, that the edge didn't take its servers' build and why: `needs_setup` where the
 * deployer can't (no token), and `failed` where the deploy went back.
 */
function edgeSaid(edge: EdgeUpdate, now: number): Said {
  const error = edge.status === "needs_setup" ? `The edge needs setting up to update itself: ${edge.why}` : `The edge didn't update to ${edge.build}: ${edge.why}`;
  return { telemetry: { name: "edge update", start: now, end: now, attributes: { "one.update.status": edge.status, "one.update.build": edge.build }, error } };
}

/** A copy of `value`, as JSON would give it, without writing it out: a field that's `undefined` is left out. `structuredClone` is slower. */
function copy<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map(copy) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const name in value) if (value[name] !== undefined) out[name] = copy(value[name]);
  return out as unknown as T;
}

/** Whether `a` and `b` are the same as JSON has them: a field that's `undefined` is no field. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((each, at) => same(each, right[at]));
  return Object.keys(left).every((name) => same(left[name], right[name])) && Object.keys(right).every((name) => right[name] === undefined || name in left);
}
