// Trace validation of the network's update: its live steps, each as the updater said what it was given and decided
// (`network update update` and `network update expire`, events of its `network update` spans, `updater/updater.ts`),
// run again through the same functions (`updater/rules.ts`) and held to what `update.ts` checks and `assumptions.ts`
// assumes:
//
//   bun core/edge/checks/trace-validation.ts [hours, 1 if left out, up to 24] [the network's command, `one` if left out]
//
// with that command (`one`, or `ptc` for PTC's network) signed in. It says, with each trace's id:
// - each step that decided otherwise here: where `rules.ts` is the same at the build the edge ran as here, the code
//   that ran isn't what the check runs;
// - each step that violated what `update.ts` checks of every step: two servers restarting at once, one told to go while
//   it was the last ready server for anyone it acts for (but by Update Now), an update that doesn't take the newest
//   build published, and preparing or restarting with no end in time;
// - each thing the environment did that an assumption rules out, or that `update.ts`'s servers never do, which makes the
//   check's fake for them too narrow: the alarm going before it was due (`do-alarm`, which also says how late it went, as
//   no doc bounds that), and a report no server of the check says (the build it's taking said while up to date, or not
//   said once it has checked it).
// A step that moved nothing and told nobody anything isn't said, so a day holds only steps that did.
import { alarmAt, covered, digest, expire, instructions, newer, update, PREPARING, RESTARTING, type ActsFor, type Input, type Presence, type Reported, type State } from "../updater/rules.ts";
import { assumptions } from "./assumptions.ts";

type Step = {
  trace: string;
  step: "update" | "expire";
  now: number;
  was: State;
  reported: Record<string, Reported>;
  input?: Input;
  presence?: Record<string, Presence | null>;
  acts_for?: ActsFor | null;
  edge: string | null;
  decided: string;
  alarm?: number | null;
  due?: boolean;
  changed?: boolean;
};

const [hours, command] = [Number(process.argv[2] ?? 1), process.argv[3] ?? "one"];
// Its spans, from the network's telemetry in GreptimeDB (the skill `greptimedb`), each with its events.
const sql = `SELECT trace_id, span_events FROM opentelemetry_traces WHERE span_name = 'network update' AND timestamp > now() - INTERVAL '${hours} hours' ORDER BY timestamp`;
const answer = Bun.spawnSync([command, "greptimedb", "sql", "--sql", sql], { stderr: "inherit" });
if (answer.exitCode !== 0) throw new Error(`${command} greptimedb sql failed`);
const rows = JSON.parse(answer.stdout.toString()).results[0].rows as [string, string | { name: string; attributes: Record<string, string> }[]][];
const spans = rows.map(([trace, events]) => ({ trace, events: typeof events === "string" ? JSON.parse(events) : events }));
const steps: Step[] = spans
  .flatMap((span) =>
    (span.events ?? [])
      .filter((event) => event.name.startsWith("network update "))
      .map((event) => ({ trace: span.trace, ...Object.fromEntries(Object.entries(event.attributes).map(([key, value]) => [key.replace(/^one\.update\./, ""), key === "one.update.step" || key === "one.update.decided" || key === "one.update.edge" ? value : JSON.parse(value)])) }) as Step),
  )
  .sort((a, b) => a.now - b.now);

// Whether `rules.ts` at the commit a build names (`0.37.302+6291.1e88b88261a9`) is the one here.
const same = new Map<string, boolean>();
const sameRules = (edge: string | null) => {
  const commit = edge?.split(".").at(-1);
  if (!commit) return false;
  if (!same.has(commit)) same.set(commit, Bun.spawnSync(["git", "diff", "--quiet", commit, "--", "core/edge/updater/rules.ts"]).exitCode === 0);
  return same.get(commit)!;
};

const assumed = (id: string) => {
  if (!assumptions.some((assumption) => assumption.id === id)) throw new Error(`No assumption ${id} in assumptions.ts`);
  return id;
};
const found: { kind: "decided otherwise" | "invariant" | "assumption" | "fake"; trace: string; at: number; what: string }[] = [];
const say = (kind: (typeof found)[number]["kind"], step: Step, what: string) => found.push({ kind, trace: step.trace, at: step.now, what });
const builds = new Map<string, number>();
const older: Step[] = [];
let alarm: { at: number; set: Step } | null = null;
const late: number[] = [];

for (const step of steps) {
  builds.set(step.edge ?? "?", (builds.get(step.edge ?? "?") ?? 0) + 1);
  // The alarm goes at least once after the time it was last set for (`do-alarm`), which is when an `expire` is said:
  // never before. How late it went is said, as no doc bounds it.
  if (step.step === "expire") {
    if (!alarm || step.now < alarm.at) say("assumption", step, `${assumed("do-alarm")}: the alarm went at ${new Date(step.now).toISOString()}, before it was due (${alarm ? new Date(alarm.at).toISOString() : "none set"})`);
    else late.push(step.now - alarm.at);
  }
  let after: State;
  let reported: Record<string, Reported>;
  if (step.step === "update") {
    const decided = update(step.was, step.reported, step.input!, step.presence!, step.acts_for ?? undefined, step.edge ?? undefined, step.now);
    [after, reported] = [decided.state, decided.reported];
    if (digest(after, reported) !== step.decided || decided.alarm !== step.alarm) (sameRules(step.edge) ? say("decided otherwise", step, `${"published" in step.input! ? "a build published" : Object.keys(step.input!)[0]}: it decided otherwise here, at ${step.edge}`) : older.push(step));
  } else {
    const expired = expire(step.was, step.reported, step.now);
    [after, reported] = [expired.state, step.reported];
    if (digest(after, reported) !== step.decided || expired.due !== step.due) (sameRules(step.edge) ? say("decided otherwise", step, `the alarm: it decided otherwise here, at ${step.edge}`) : older.push(step));
  }
  const next = alarmAt(after);
  alarm = next === null ? null : { at: next, set: step };

  // What `update.ts` checks of every step, as far as the updater's own view shows it.
  const went = after.servers.filter((server) => server.went !== undefined && server.ready === undefined).map((server) => server.key);
  if (went.length > 1) say("invariant", step, `${went.join(" and ")} restart at once`);
  if (step.step === "update" && step.presence) {
    const before = instructions(step.was, step.reported);
    const told = instructions(after, reported);
    for (const key of Object.keys(told).filter((key) => told[key] === "go" && before[key] !== "go"))
      if (!after.now && !covered(key, step.presence, step.acts_for ?? undefined)) say("invariant", step, `${key.slice(0, 8)} was told to go while it was the last ready server for someone it acts for`);
    // A newer build of what a server runs (`serving`) is what the update then takes, or a newer one it took already.
    if ("published" in step.input!) {
      const { published, serving } = step.input;
      const moved = Object.entries(serving).some(([name, build]) => !step.was.serving?.[name] || newer(build, step.was.serving[name]));
      if (moved && (!after.build || newer(published, after.build))) say("invariant", step, `the update takes ${after.build}, not the newest, ${published}`);
    }
    // What `update.ts`'s servers say, as `one serve`'s record does (`record.rs`): no build they're taking while up to
    // date, the one they took once they've checked it and as they verify it, and as they download, none until they've
    // read the latest builds (`prepare`), then the one they take and check (`latest`).
    if ("reported" in step.input! && step.input.reported.server_update_status) {
      const { key, server_update_status: status, next_build } = step.input.reported;
      if (status !== "downloading" && (status !== "up_to_date") !== !!next_build) say("fake", step, `${key.slice(0, 8)} said ${status} with ${next_build ? `next_build ${next_build}` : "no next_build"}, which no server of update.ts says`);
    }
  }
  // That each ends in time is checked after an update, as `update.ts` checks it after the alarm and the update the relay
  // then asks (`updater.ts`): what the alarm alone leaves, as one restarting it no longer waits for, the next moves on.
  if (step.step === "expire") continue;
  const preparing = after.servers.some((server) => server.prepared === undefined && server.ready === undefined);
  const due = alarmAt(after);
  if (after.network_update_status !== "up_to_date" && preparing && (due === null || due > step.now + PREPARING)) say("invariant", step, `preparing has no end within ${PREPARING / 60_000} min`);
  if (after.network_update_status === "restarting" && (due === null || due > step.now + Math.max(PREPARING, RESTARTING))) say("invariant", step, `restarting has no end within ${RESTARTING / 60_000} min`);
}

const first = steps[0]?.now;
console.log(
  `${steps.length} steps of the network's update in the last ${hours} hour(s)${first ? ` (from ${new Date(first).toISOString()})` : ""}: ${steps.filter((s) => s.step === "update").length} told something, ${steps.filter((s) => s.step === "expire").length} by the alarm; by the edge's build: ${[...builds].map(([build, n]) => `${build} ${n}`).join(", ")}`,
);
const inputs = new Map<string, number>();
for (const step of steps) if (step.input) inputs.set(Object.keys(step.input)[0], (inputs.get(Object.keys(step.input)[0]) ?? 0) + 1);
console.log(`what it was told: ${[...inputs].map(([kind, n]) => `${kind} ${n}`).join(", ") || "nothing"}`);
if (late.length) console.log(`the alarm went ${late.length} times, at most ${Math.max(...late)} ms after it was due (median ${late.sort((a, b) => a - b)[late.length >> 1]} ms)`);
if (older.length) console.log(`${older.length} steps decided otherwise on a build whose rules.ts isn't this one (not counted)`);
for (const kind of ["decided otherwise", "invariant", "assumption", "fake"] as const) {
  const these = found.filter((f) => f.kind === kind);
  console.log(`${these.length ? "BROKEN" : "ok    "} ${kind}: ${these.length}`);
  for (const f of these.slice(0, 20)) console.log(`  ${new Date(f.at).toISOString()} trace ${f.trace}: ${f.what}`);
  if (these.length > 20) console.log(`  … and ${these.length - 20} more`);
}
process.exit(found.length ? 1 : 0);
