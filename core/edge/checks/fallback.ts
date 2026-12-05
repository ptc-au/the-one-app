// When the network's fallback server runs, in every interleaving: `bun tooling/explore/states.ts core/edge/checks/fallback.ts`.
//
// It runs the real step (`fallback/decide.ts`) as its Durable Object does (`fallback/worker.ts`), each time it looks,
// against the network's one other server, which may crash, restart onto an update and be back, or come back, or go
// without a word (its power or its network), whose tunnel replica Cloudflare drops only later, if at all before
// `Presence` notices it said nothing (`NOTICED`), answering 502 or nothing meanwhile, or whose network comes back; clients making any request the edge
// passes to the servers (`REQUESTS`), each telling `Presence` as it finds none (`origin.ts`), and the edge's own
// notifications; the relay's tunnel, run by one server, having none while the relay moves to another; a person's
// alarm set for later; and time, which passes by a look at a time, or the longer spans the fallback waits for at once
// (`IDLE`, `WAKE`), but never beyond when the fallback is next to look: when its last look said (`next`), or `SAFETY` after
// it, as its Worker's cron makes it.
//
// It looks as it's told something changed (`Presence.tell`: a server coming, going, starting or stopping, or a call that
// found none), and by its alarm, as its last look said. What's told may be lost: each such step is also the one where it
// isn't, so every invariant holds for a network whose telling never arrives, as the cron's looks are all it has then. The fallback's own program may restart onto an update as it runs,
// and then says it has taken no call, as what it took is in the program that ended; `Presence` keeps the last it
// was told, which that program's last word said (`Presence.report`). Each look asks the tunnel first (`Presence.probe`): a server that's
// ready answers, one restarting has no replica for a moment, and one gone answers 502 or nothing, which `Presence`
// takes as none once it has lasted `DEAD`, or none once Cloudflare drops its replica, and then takes it as gone. The fallback steps aside while the server is
// ready as `Presence` has it, and back once it isn't (`OneCore.Servers.Aside`), as it looks, by `ASIDE`; aside, it takes
// no call and is no replica, so the tunnel is the server's alone.
//
// Invariants: it starts only while no other server is ready or restarting onto an update, as `Presence` has it once
// the tunnel was asked, so a release doesn't start it, nor the relay moving; and only for the tunnel losing the server
// it had since it last stopped, a client's request, an alarm or its timed jobs; the tunnel losing a server a look saw
// on has it running by the next look, as a call that found no server does while none is restarting, and nothing
// else a client asks (listening, the relay and its probe) starts it; an alarm that's due while every server is off has it running by the next look; it stops only once it
// has taken no call for `IDLE`, with no alarm due within it that no other server is ready for, and not while its own
// server is still starting (moving the network's data) with no other ready, for `START`, after which it stops all the same; and once it has stepped
// aside for a server that's ready, it has stopped by the first look `IDLE` after its last call.
//
// And the alert the edge raises where there's no server (`relay/outage.ts`), as `Presence` looks each time a request
// finds no server, a server reports while it keeps an outage, and every so often (here, as time passes), with a
// person's app that reconnects to the relay every 250 ms until the person closes it, and calls again every `HOLD`
// until a server answers or they stop trying, and a fallback that may be unable to start (a network with none, or one
// that fails): it fires only while no server is ready, once, and resolves once after it fired, by the look that finds
// one ready; it fires once calls have found no server, each within `HOLD` of the last, with none ready, for
// `NO_SERVER`; and while the fallback can start, only for a server stuck restarting onto an update.
import type { Machine } from "../../../tooling/explore/states.ts";
import { decide, HOLD, IDLE, LOOK, REQUESTS, SAFETY, START, unserved as missed, WAKE, type Kept, type Tunnel } from "../fallback/decide.ts";
import { NO_SERVER, outage as alerted, type Outage } from "../relay/outage.ts";

/** `gone`: it went without a word, so it takes no call, but `Presence` has it as ready still. */
type Server = "ready" | "restarting" | "gone" | "off";
type State = {
  now: number;
  server: Server;
  /** Whether Cloudflare still has the replica of a server that's gone. */
  replica: boolean;
  running: boolean;
  /** Whether the fallback has stepped aside. */
  aside: boolean;
  /** Whether the fallback's own server is still starting, as it joins or moves the network's data, so takes no call; and when the fallback last started: the invariants' own. */
  booting: boolean;
  began: number | null;
  kept: Kept;
  /** When a call last found no server, as `Presence` keeps it. */
  unserved: number | null;
  /** When a call last found no server: the invariants' own. */
  asked: number | null;
  /** When a look last found the tunnel answered by the server, and when the tunnel last lost it after that. */
  answered: number | null;
  lost: number | null;
  /** Whether the relay's tunnel has a server: none while it moves to another. */
  relay: boolean;
  /** When the fallback last took a call. */
  called: number | null;
  /** Whether the fallback's program restarted onto an update since, so it says it has taken no call yet. */
  forgot: boolean;
  alarm: number | null;
  /** When the server went without a word. */
  went: number | null;
  /** The edge's alert where there's no server, as `Presence` keeps it; whether it's firing as its subscribers heard; and what the last move sent. */
  outage: Outage | null;
  firing: boolean;
  sent: "no_server" | "no_server_resolved" | null;
  /** Whether the fallback can't start, as on a network with none. */
  broken: boolean;
  /** Whether a person's app reconnects to the relay every `AGAIN`, as it does while it finds no server. */
  reconnecting: boolean;
  /** Whether a person's app calls again every `RETRY` while its call finds no server, as one does who keeps trying. */
  calling: boolean;
  /** Since which look requests have found no server, each within `HOLD` of the last, with none ready: the invariants' own count. */
  spell: number | null;
  /** When its alarm is, from what its last look said (`next`), and when it last looked; and whether it looked in this step. */
  wake: number | null;
  looked: number;
  did: boolean;
  /** When its last look owed itself another, as the design has it: the alarm or timed jobs it saw due, soon while something is changing, `RUN` while it runs. */
  owed: number | null;
  /** How many more things the environment does, and how many more times time passes, which bound the search. */
  left: number;
  ticks: number;
};

const AFTER = [LOOK * 3, IDLE * 2];
/** How long `Presence` takes to notice a server that went without a word: it says nothing for 45 s, and it looks every 15 s. */
const NOTICED = 60_000;
/** How often the fallback looks whether to step aside (`OneCore.Servers.Aside`'s `@every`). */
const ASIDE = 15_000;

/** Whether `Presence` has the server as ready. */
const said = (state: State) => state.server === "ready" || state.server === "gone";
/** Whether a call is taken: by the server, or the fallback. */
const serving = (state: State) => state.server === "ready" || (state.running && !state.aside);
/** Whether the tunnel has a replica of the server's: Cloudflare keeps one that went without a word for a while. */
const replica = (state: State) => state.server === "ready" || (state.server === "gone" && state.replica);
/** How long the tunnel answers 502 or nothing before `Presence` takes it as having no replica (`DEAD` in `presence.ts`). */
const DEAD = 5_000;
/**
 * What asking the tunnel finds: the fallback's own replica where it takes calls; 502 or nothing from a replica whose
 * server is gone, which is none once that's lasted `DEAD`; none where there's no replica.
 */
const probed = (state: State): Tunnel | null =>
  state.server === "ready" || (state.running && !state.aside) ? "answered" : replica(state) && state.now - state.went! < DEAD ? null : "empty";
/** Whether the tunnel takes no call for the server: it's off, or gone and its replica dropped or silent for `DEAD`. */
const unserving = (state: State) => state.server === "off" || (state.server === "gone" && (!state.replica || state.now - state.went! >= DEAD));
/** Whether `request` finds no server: the relay's have none while it moves, too. */
const none = (state: State, request: (typeof REQUESTS)[number]) => !serving(state) || ((request === "relay" || request === "ping") && !state.relay);
/** Whether `Presence` has a server as ready: the other one, or the fallback, which says so once it runs. */
const ready = (state: State) => said(state) || state.running;
/** How often the app reconnects to the relay. */
const AGAIN = 250;
/** How often a person's app calls again while its call finds no server: once the edge stops holding the last. */
const RETRY = HOLD;

function machine(name: string, step: typeof decide, probe: typeof probed = probed, unserved: typeof missed = missed, breaks = false, learns = true, outage: typeof alerted = alerted, forgets = false): Machine<State> {
  /** `Presence` looks whether there's a server, and sends what that says. */
  const alert = (state: State): State => {
    const { kept, send } = outage(state.outage, { now: state.now, ready: ready(state), unserved: state.unserved });
    const firing = send === "no_server" ? true : send === "no_server_resolved" ? false : state.firing;
    const asking = state.unserved !== null && state.now - state.unserved < HOLD;
    return { ...state, outage: kept, sent: send, firing, spell: ready(state) || !asking ? null : (state.spell ?? state.now) };
  };
  /** Its Durable Object looks, as it does every `LOOK`, and `Presence` with it. */
  const look = (state: State): State => alert(decides(state));
  /** The fallback's Durable Object asks the tunnel, then `Presence`, then decides. */
  const decides = (state: State): State => {
    const tunnel = probe(state);
    // With no replica, `Presence` takes a server it hadn't heard from since as gone.
    const server = learns && tunnel === "empty" && state.server === "gone" ? "off" : state.server;
    const answered = state.server === "ready" ? state.now : state.answered;
    const { act, kept, next } = step(
      {
        now: state.now,
        running: state.running,
        up: !state.booting,
        ready: server === "ready" || server === "gone",
        restarting: server === "restarting",
        unserved: state.unserved,
        tunnel,
        called: forgets && state.forgot ? null : state.called,
        alarms: state.alarm === null ? [] : [state.alarm],
      },
      state.kept,
    );
    const running = act === "start" ? !state.broken : act === "stop" ? false : state.running;
    // What the design owes the next look (while it runs, every `RUN`, as `passes` takes it): where something is changing, within `LOOK`; and where
    // it's stopped, at the next alarm or its timed jobs (a start that fails stays stopped, so isn't running either).
    const changing = tunnel === null || server === "restarting";
    const future = [(kept.slept ?? 0) + WAKE, ...(state.alarm === null ? [] : [state.alarm])].filter((at) => at > state.now);
    const owed = running || act === "start" ? null : changing ? state.now + LOOK : future.length ? Math.min(...future) : null;
    return { ...state, server, went: server === "off" ? null : state.went, answered, kept, running, aside: running && state.aside, booting: act === "start" ? running : running && state.booting, began: act === "start" ? state.now : state.began, forgot: running && state.forgot, wake: next, looked: state.now, did: true, owed };
  };
  const passes = (state: State, wanted: number, told = false): State => {
    // Never past when it next looks: what its last look said, or `SAFETY` after it. One that can't start has no look to
    // wait for, as what it does changes nothing, and one that runs looks every `RUN`, which all but stops it once it has
    // been idle, as the longer passes do: for both, time passes as it's asked and it looks at the end.
    const due = state.broken || state.running ? state.now + wanted : Math.min(state.wake ?? Infinity, state.looked + SAFETY);
    const by = Math.min(wanted, due - state.now);
    const now = state.now + by;
    // `Presence` notices a server that went without a word by `NOTICED`, as it said nothing.
    const noticed = state.went !== null && now - state.went >= NOTICED;
    const server = noticed ? "off" : state.server;
    // The fallback looks whether to step aside within `ASIDE`.
    const aside = by >= ASIDE ? state.running && said({ ...state, server }) : state.aside;
    // The app's reconnects meanwhile, the last of which `Presence` has as it looks.
    const tried = state.reconnecting && none(state, "relay") ? { unserved: unserved(state.unserved, now - (by % AGAIN), "relay") } : {};
    // And the person's calls, the last of which `Presence` has as it looks.
    const last = now - (by % RETRY);
    const again = state.calling && none({ ...state, ...tried }, "call") ? { unserved: unserved(tried.unserved ?? state.unserved, last, "call"), asked: last } : {};
    // And the fallback, once it has stepped back, takes them, as it takes any call.
    const taken = state.calling && state.running && !state.booting && !aside && server !== "ready" ? { called: last, forgot: false } : {};
    const after = { ...state, ...tried, ...again, ...taken, calling: "asked" in again, now, server, aside, went: noticed ? null : state.went, replica: noticed ? false : state.replica, did: false };
    // It looks where it's due to, or where `Presence` noticed a server gone and told it.
    return now >= due || (told && noticed) ? look(after) : alert(after);
  };
  return {
    name,
    breaks,
    most: 40_000_000,
    init: [
      { now: WAKE, server: "ready", replica: false, running: false, aside: false, booting: false, began: null, kept: { started: null, slept: null, served: null, starting: null }, unserved: null, asked: null, answered: null, lost: null, relay: true, called: null, forgot: false, alarm: null, went: null, outage: null, firing: false, sent: null, broken: false, reconnecting: false, calling: false, spell: null, wake: null, looked: WAKE, did: false, owed: null, left: 4, ticks: 5 },
      { now: WAKE, server: "off", replica: false, running: false, aside: false, booting: false, began: null, kept: { started: null, slept: 0, served: null, starting: null }, unserved: null, asked: null, answered: null, lost: null, relay: true, called: null, forgot: false, alarm: null, went: null, outage: null, firing: false, sent: null, broken: false, reconnecting: false, calling: false, spell: null, wake: null, looked: WAKE, did: false, owed: null, left: 4, ticks: 5 },
    ],
    moves: (state) => {
      const moves: [string, State][] = [];
      // A server that comes back says so to `Presence`, which looks while it keeps an outage.
      // `tells`: the edge tells the fallback it changed (`Presence.tell`), which it may not: both are steps.
      const env = (label: string, after: Partial<State>, looks = false, tells = false) => {
        if (state.left <= 0) return;
        const next = { ...state, sent: null, did: false, ...after, left: state.left - 1 };
        const then = looks || (!ready(state) && ready(next) && next.outage !== null) ? alert(next) : next;
        moves.push([label, then]);
        if (tells) moves.push([`${label}, and the edge tells the fallback`, decides(then)]);
      };
      if (state.server === "ready") env("the server takes a call", {});
      if (state.running && !state.aside && !state.booting) env("the fallback takes a call", { called: state.now, forgot: false });
      if (state.booting) env("the fallback's server has started", { booting: false });
      if (state.running && !state.forgot) env("the fallback's program restarts onto an update, and says it has taken no call", { forgot: true });
      // It hears the server came or went, and looks.
      if (state.running && state.aside !== said(state)) env(said(state) ? "the fallback steps aside" : "the fallback steps back", { aside: said(state) }, false, true);
      // A client's request finds no server, whichever it is, or the edge's own notification does. The relay's do while
      // its tunnel has none, as it moves.
      for (const request of REQUESTS) {
        if (!none(state, request)) continue;
        // `Presence` looks as it's told, but for its own notification.
        env(`a ${request} finds no server`, { unserved: unserved(state.unserved, state.now, request), ...(request === "call" && { asked: state.now }) }, request !== "notification", request === "call");
      }
      if (!state.reconnecting && none(state, "relay")) env(`the app reconnects to the relay every ${AGAIN} ms till a server answers`, { reconnecting: true, unserved: unserved(state.unserved, state.now, "relay") }, true);
      if (state.calling) env("the person stops trying", { calling: false }, false);
      if (!state.calling && none(state, "call")) env(`the person's app calls again every ${RETRY / 1000} s till a server answers`, { calling: true, unserved: unserved(state.unserved, state.now, "call"), asked: state.now }, true, true);
      if (state.reconnecting) env("the person closes the app", { reconnecting: false });
      if (!state.broken && !state.running) env("the fallback can't start, as on a network with none", { broken: true });
      if (serving(state) && state.relay) env("the relay moves to another server", { relay: false });
      if (!state.relay) env("the relay's server runs it", { relay: true });
      if (state.server === "ready") {
        env("the server crashes", { server: "off", lost: state.now });
        env("the server goes without a word", { server: "gone", replica: true, went: state.now, lost: state.now });
        env("the server restarts onto an update", { server: "restarting" }, false, true);
      }
      if (state.server === "gone") {
        env("its network comes back", { server: "ready", went: null, replica: false }, false, true);
        if (state.replica) env("Cloudflare drops its replica", { replica: false });
      }
      if (state.server === "restarting") {
        env("the server is back on its update", { server: "ready" }, false, true);
        env("the server's update doesn't start, and it stays off", { server: "off", lost: state.now });
      }
      if (state.server === "off") env("the server comes back", { server: "ready" }, false, true);
      for (const after of AFTER) if (state.alarm === null) env(`an alarm is set for in ${after / 1000} s`, { alarm: state.now + after });
      // Time passes, with a look at the end.
      if (state.ticks > 0)
        for (const by of [LOOK, ASIDE, IDLE / 2, IDLE, WAKE]) {
          const next = { ...state, ticks: state.ticks - 1 };
          moves.push([`${by / 1000} s pass`, passes(next, by)]);
          // `Presence` noticing a server gone tells the fallback, which it may not.
          if (state.went !== null) moves.push([`${by / 1000} s pass, and the edge tells the fallback of a server gone`, passes(next, by, true)]);
        }
      return moves;
    },
    // Times as how long ago they were, where all the step compares them with is at most `WAKE`.
    key: (state) => {
      const ago = (at: number | null) => (at === null ? null : Math.min(state.now - at, WAKE + 1));
      const kept = { started: ago(state.kept.started), slept: ago(state.kept.slept), served: ago(state.kept.served), starting: ago(state.kept.starting) };
      return { ...state, now: 0, kept, outage: state.outage && { ...state.outage, since: ago(state.outage.since)! }, spell: ago(state.spell), looked: ago(state.looked), wake: state.wake === null ? null : state.wake - state.now, owed: state.owed === null ? null : state.owed - state.now, unserved: ago(state.unserved), asked: ago(state.asked), answered: ago(state.answered), lost: ago(state.lost), went: ago(state.went), called: ago(state.called), alarm: state.alarm === null ? null : Math.max(state.alarm - state.now, -WAKE - 1) };
    },
    always: (before, label, after) => {
      const looked = after.now > before.now;
      if (after.sent === "no_server" && before.firing) return `${label}: it fired again, with no server since ${after.outage?.since}, having fired already`;
      if (after.sent === "no_server" && ready(after)) return `${label}: it fired while a server is ready`;
      if (after.sent === "no_server_resolved" && !before.firing) return `${label}: it resolved what never fired`;
      if (after.sent === "no_server" && !after.broken && !before.booting && !after.booting && after.server !== "restarting") return `${label}: it fired while the fallback could take over, with the server ${after.server}`;
      if (looked && after.firing && ready(after)) return `${label}: it still fires at ${after.now}, with a server ready`;
      if (looked && !after.firing && after.spell !== null && after.now - after.spell >= NO_SERVER) return `${label}: requests found no server from ${after.spell} to ${after.unserved}, with none ready, and it hasn't fired at ${after.now}`;
      const slept = before.kept.slept ?? 0;
      if (!before.running && after.running) {
        // As its look saw the server, once it had asked the tunnel.
        if (said(after) || after.server === "restarting") return `${label}: it started while the other server was ${after.server}, as Presence had it`;
        const lost = after.lost !== null && after.answered !== null && after.answered > slept && unserving(after);
        const asked = after.asked !== null && after.asked > slept && after.now - after.asked < HOLD;
        const alarmed = after.alarm !== null && after.alarm > slept && after.alarm <= after.now;
        if (!lost && !asked && !alarmed && after.now - slept < WAKE) return `${label}: it started with no lost server, request, alarm or timed jobs to start for`;
      }
      // The tunnel lost the server it had, which a look since it last stopped saw answer, whatever `Presence` had.
      const lost = after.lost !== null && after.answered !== null && after.answered > slept && after.lost >= after.answered && unserving(after);
      if (after.did && !after.broken && !before.running && !after.running && lost) return `${label}: the tunnel lost the server at ${after.lost}, and it isn't running at ${after.now}`;
      if (after.did && !after.broken && !before.running && !after.running && !said(after) && after.server !== "restarting") {
        if (after.asked !== null && after.now - after.asked < HOLD && after.asked > slept) return `${label}: a request at ${after.asked} found no server, and it isn't running at ${after.now}`;
        if (after.alarm !== null && after.alarm <= after.now && after.alarm > slept) return `${label}: an alarm due at ${after.alarm} has no server to run it at ${after.now}`;
      }
      if (before.running && !after.running) {
        if (before.booting && !said(after) && after.now - before.began! < START) return `${label}: it stopped at ${after.now} while its server, started at ${before.began}, was still starting`;
        const idle = after.now - Math.max(before.called ?? 0, before.kept.started ?? after.now, before.kept.starting ?? 0) >= IDLE;
        const soon = !said(after) && after.alarm !== null && after.alarm > after.now && after.alarm - after.now < IDLE;
        if (!idle || soon) return `${label}: it stopped at ${after.now}, having last taken a call at ${before.called}${soon ? `, with an alarm due at ${after.alarm}` : ""}`;
      }
      // Aside for a server that's ready, it takes no call, and the same rule stops it.
      if (after.did && after.running && after.aside && after.server === "ready" && after.now - Math.max(after.called ?? 0, after.kept.started ?? after.now, after.kept.starting ?? 0) >= IDLE)
        return `${label}: it still runs at ${after.now}, aside while the server is ready, having last taken a call at ${after.called}`;
      // A server of its own that never starts doesn't keep it running.
      if (after.did && after.running && after.booting && after.now - after.began! >= START + IDLE) return `${label}: it still runs at ${after.now}, its server started at ${after.began} and never up`;
      // Its alarm is what its last look said it would need: time never passes what it owed itself, whatever it was told.
      if (!after.broken && before.owed !== null && before.now < before.owed && after.now > before.owed) return `${label}: time passed ${before.owed}, when its last look at ${before.looked} owed itself another, and it didn't look`;
      return null;
    },
  };
}

export const machines: Machine<State>[] = [
  machine("the network's fallback server, run while it's used", decide),
  // Mutants: each must break an invariant.
  machine("mutant: the alert fires as soon as a request finds no server", decide, probed, missed, true, true, (was, seen) => alerted(was && { ...was, since: was.since - NO_SERVER }, seen)),
  machine("mutant: the alert forgets it fired once nobody asks", decide, probed, missed, true, true, (was, seen) => alerted(was && seen.unserved !== null && seen.now - seen.unserved >= HOLD ? null : was, seen)),
  machine("mutant: the alert fires again each time requests come back", decide, probed, missed, true, true, (was, seen) => alerted(was && { ...was, fired: false }, seen)),
  machine("mutant: it starts whenever no server is ready, as one restarting onto an update isn't", (seen, kept) => decide({ ...seen, restarting: false }, kept), probed, missed, true),
  machine("mutant: it stops 5 min after it started while its server is still starting, as before 6 Dec", (seen, kept) => decide({ ...seen, up: true }, kept), probed, missed, true),
  machine("mutant: a server of its own that never starts keeps it running", (seen, kept) => decide(seen, { ...kept, started: seen.running && !seen.up ? seen.now : kept.started }), probed, missed, true),
  machine("mutant: it stops once it has run for 5 min, whatever it was asked", (seen, kept) => decide({ ...seen, called: null }, kept), probed, missed, true),
  machine("mutant: Presence forgets the calls a server's program took before it restarted onto an update, as before 4 Dec", decide, probed, missed, true, true, alerted, true),
  machine("mutant: alarms don't wake it", (seen, kept) => decide({ ...seen, alarms: [] }, kept), probed, missed, true),
  machine("mutant: an alarm the server that's ready runs keeps it running", (seen, kept) => decide(seen.running ? { ...seen, ready: false } : seen, kept), probed, missed, true),
  machine("mutant: the tunnel isn't asked, as before 4 Dec: only a request wakes it", decide, () => null, missed, true),
  machine("mutant: only Cloudflare's 530 is no replica, as before 4 Dec's test: a frozen server's 502s aren't", decide, (state) => (replica(state) && state.server === "gone" ? null : probed(state)), missed, true),
  machine("mutant: Presence doesn't take a server the tunnel lost as gone, but waits for it to say nothing for 45 s", decide, probed, missed, true, false),
  machine("mutant: the tunnel losing its server starts it even after it stopped with none there", (seen, kept) => decide(seen, { ...kept, served: kept.served === null ? null : Infinity }), probed, missed, true),
  machine("mutant: any request a client makes wakes it, as from 3 Dec, the app's relay retries and an open window's listening too", decide, probed, (was, now, request) => missed(was, now, request === "notification" ? request : "call"), true),
  machine("mutant: it doesn't look at the alarms and timed jobs it saw due, but leaves them to the cron", (seen, kept) => {
    const done = decide(seen, kept);
    return seen.running || seen.tunnel === null || seen.restarting ? done : { ...done, next: null };
  }, probed, missed, true),
  machine("mutant: it doesn't look again soon while something is changing, but leaves it to the cron", (seen, kept) => {
    const done = decide(seen, kept);
    return seen.running ? done : { ...done, next: done.next !== null && done.next - seen.now <= LOOK ? null : done.next };
  }, probed, missed, true),
  machine("mutant: the edge's own notification wakes it too", decide, probed, (was, now, request) => missed(was, now, request === "notification" ? "call" : request), true),
];
