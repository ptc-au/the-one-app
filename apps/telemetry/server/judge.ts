// Whether an alert rule's candidate is worth waking the network's maintainer for, as a decision model through AI Gateway
// (`decisions`) answers it. A rule finds candidates cheaply and broadly, and this keeps the noise out: a release's
// restarts, one person's device, an outside service's limit.
//
// A decision model reads one text and answers each yes/no question put to it as a probability, in one pass, and it
// doesn't weigh a run of history against an instruction: asked "worth sending?" with the history, Jev missed 7 of 17
// real incidents on PTC's day of 3 Dec. So the model is asked several narrow questions about the candidate alone, side
// questions as `dspy-side-questions` calls them (cmpnd-ai), each a clue the answer turns on. They're combined in
// `verdict`: a candidate is sent if a question about trouble that must never be missed says yes, or no question about
// noise does. Its questions and thresholds were set on 104 candidates of both networks' 3 Dec, 27 of them worth
// sending: every incident among them was sent once. An alert is judged once per incident, by its rule and labels
// (`alerts.ts`), so what's already firing is never judged again; another host's or kind's alert is another problem.
//
// A release (a server, the edge or a device taking a build, as the network's telemetry says) cuts calls and bursts
// errors for a few minutes, and that stops by itself. `alerts.ts` holds a candidate that began just after one until the
// release has settled and its value has stopped rising, so what's judged still shows after it, and knows whether it
// stopped (`releaseOf`). The model is asked only what kind of failure it is (`release_burst`), not to weigh dates, and
// that counts as noise only where code finds a release behind the candidate: one that goes on after a release, or began
// with none, is judged as any other.
//
// A candidate's labels and detail say what failed, not whether it keeps failing: the same error a few times over three
// days and one a job hits all day read alike. So the telemetry is asked when it was seen and what ran since (`seens`,
// `after` in `rules.ts`), and told as `evidence`: a rare platform transient that recovered looks different from a job
// that keeps failing, which is what `platform_transient` turns on.
//
// A judge that can't be asked (no AI Gateway key, a provider that's down) sends the candidate, saying so: an alert lost
// while the network is in trouble costs more than one sent that wasn't needed.
import type { Env } from "one";
import { releaseOf, type Alert } from "./alerts.ts";

export const MODEL = "typesafe/jev-latest";

type Question = readonly [label: string, instructions: string, yes: string, no: string];

// Trouble no candidate may hide: sent whatever else it says. `label` is how the verdict names it.
const TROUBLE: Record<string, Question> = {
  crash_loop: [
    "crash loop",
    "Did a device or Worker crash, OOM, or restart again and again without a release or update to explain it? Not: an app reporting that it holds more memory than its own budget while it keeps running (one.client.memory.over), which is a warning, not a crash.",
    "A crash loop",
    "Not a crash loop",
  ],
  telemetry_database: [
    "telemetry pipeline",
    "Is the network's telemetry pipeline, R2 Iceberg storage, or Basin SQL query/alert evaluation failing or not receiving data? Not: a query its caller wrote wrong (invalid query, no field named, a syntax error), which is that caller's mistake.",
    "Telemetry is in trouble",
    "It is not about telemetry",
  ],
  backups: ["backups", "Is this about backups failing or not reporting?", "Backups are not working", "Not about backups"],
  missing_app: [
    "app calling what isn't there",
    "Does an app's own code or scheduled job (not a person or an agent typing a call) fail because a tool or app it calls doesn't exist (\"There's no tool ...\", \"There's no app ...\"), so that app is broken for whoever uses it?",
    "An app calls a tool or app that isn't there",
    "Not a missing tool or app",
  ],
  update_failure: [
    "failed update",
    "Does a device, server or the edge fail to take, check or start a new build of the One App (a build that doesn't start there, a download, signature or Gatekeeper check refused, an update rolled back)? Not: a device or app restarting as it takes an update that then works.",
    "An update is failing",
    "Not a failing update",
  ],
};

// Noise categories. `release_burst` and `release` only apply when code has already verified a recent edge release
// or device update AND that the candidate's value has stopped rising (`releaseOf`). `release` never suppresses a
// condition that spans two or more builds.
const RELEASE_NOISE = ["release_burst", "release"];
export const RELEASE_BURST_THRESHOLD = 0.35;
const NOISE: Record<string, Question> = {
  release_burst: [
    "a release's burst",
    "Is this a transient burst caused by an edge release or a device updating its build — such as WebSocket or link resets, presence or edge request timeouts, connections closed or empty responses, a brief dip in connected relay devices, or an app reloading and logging errors on a host that just updated — where the context shows a recent edge release or device update and the value has stopped rising? Not: a code bug (TypeError, ReferenceError, missing RPC method), a Durable Object or app hitting its memory limit (OOM), a failure in app logic, data, backups or storage, or anything that keeps rising.",
    "A burst a release or device update causes",
    "Not what a release or device update causes",
  ],
  release: [
    "a build or release",
    "Does the candidate's own label and detail only note that a build, deploy or release happened? Not: something failing to build, deploy or start.",
    "It only notes a build, deploy or release",
    "It says something failed, or names none",
  ],
  platform_transient: [
    "a platform's rare transient",
    "Is this a rare, transient error that the hosting platform itself reports (Cloudflare's \"Network connection lost\", a connection reset, an internal error it asks to retry), seen a few times a day or less across the whole network and not rising, and followed by the network working again (its calls and hosts running after it without it), where nothing in the detail says that the work itself broke — a job or app that failed, hung or stopped? Not: an error the network's own code raised (a TypeError, a ReferenceError, a value or method that's missing), anything many times an hour or rising, a job or device that kept failing, or a failed update.",
    "A rare platform transient",
    "Not a rare platform transient",
  ],
  outside_limit: ["an outside service's limit", "Is this an outside service's quota or rate limit?", "An outside limit", "Not an outside limit"],
  own_setup: [
    "one person's own setup",
    "Is this about an app or feature on one person's own device being set up, signed out, or misconfigured?",
    "One person's own setup",
    "Not one person's setup",
  ],
  test_calls: ["an agent's own test", "Did an agent's own testing, probing or comparing of the network make this error? Yes where the calls that logged it came from a client that is a test or check tool, not a coding assistant or app doing someone's work (a client named like a test, probe or answer-comparison tool), or the error is about test data (an address at example.com, a made-up name like nobody or alice). No where no callers are given and the error reads like a real failure.", "An agent's own test or dry run", "Not a test"],
  one_user: [
    "one user, device or call",
    "Is this limited to one named user, one device, or a single stray call?",
    "Limited to one user, device or call",
    "Not limited to one",
  ],
};

export interface Candidate {
  rule: string;
  description: string;
  labels: Record<string, string>;
  value?: number | null;
  detail?: string | null;
  since: number;
  rose?: number;
  callers?: readonly Caller[];
  /** Edge releases and device updates from 30 minutes before it began until now (`rules.ts`); `null` where unknown. */
  took?: readonly string[] | null;
  /** When the error was seen in the last 3 days and what ran since (`rules.ts`); `null` where unknown. */
  evidence?: readonly string[] | null;
}

/** A client and the host it called from, with how many of its calls logged what a candidate is about. */
export interface Caller {
  client: string;
  host: string;
  calls: number;
}

export interface Judged {
  send: boolean;
  kind: string | null;
  reason: string | null;
  answers: Record<string, number> | null;
  model: string | null;
}

const labelsOf = (a: { labels?: Record<string, string> }) =>
  Object.entries(a.labels ?? {})
    .map(([k, v]) => `${k}: ${v}`)
    .join("; ");

const percent = (p: number) => `${Math.round(p * 100)}%`;

/**
 * Whether to send `candidate`, given the probability the model gave each question and `releases` (when the network
 * took a build, in seconds) at `now`.
 */
export function verdict(
  candidate: Candidate,
  answers: Record<string, number>,
  releases: readonly number[],
  now: number,
): Pick<Judged, "send" | "kind" | "reason"> {
  const release = releaseOf(candidate as Pick<Alert, "since" | "rose">, releases, now);
  const trouble = Object.keys(TROUBLE).find((name) => (answers[name] ?? 0) >= 0.5);
  const oneBuild = releases.filter((r) => r >= candidate.since && r <= now).length < 2;
  // A release burst only lasts a few minutes; if an alert is still active past 15 min, release noise cannot suppress it.
  const stillShortLived = now - candidate.since < 900;
  const noise = Object.keys(NOISE).find((name) => {
    const p = answers[name] ?? 0;
    if (!RELEASE_NOISE.includes(name)) return p >= 0.5;
    if (release === null || !stillShortLived) return false;
    if (name === "release") return p >= 0.5 && oneBuild;
    // Code already verified a recent edge release or device update and that the burst has stopped rising.
    return p >= RELEASE_BURST_THRESHOLD;
  });
  if (trouble) {
    const label = TROUBLE[trouble]![0];
    return { send: true, kind: label, reason: `A ${label} (${percent(answers[trouble]!)})` };
  }
  if (noise) {
    const label = NOISE[noise]![0];
    const after = RELEASE_NOISE.includes(noise) ? ": it began within minutes of a release or update, and has stopped rising" : "";
    return { send: false, kind: label, reason: `Noise: ${label} (${percent(answers[noise]!)})${after}` };
  }
  return { send: true, kind: candidate.rule, reason: "Nothing marks it as noise" };
}

export const questions = () =>
  Object.fromEntries(
    Object.entries({ ...TROUBLE, ...NOISE }).map(([name, [, instructions, yes, no]]) => [
      name,
      { type: "noul", instructions, criteria: { true: yes, false: no } },
    ]),
  );

export const textOf = (c: Candidate, now: number) => {
  const lasted = Math.max(0, Math.round((now - c.since) / 60));
  return `A candidate alert from a One App network's telemetry, found by a rule.
Rule: ${c.rule}. ${c.description}
This candidate: ${labelsOf(c)}; value ${c.value}${c.detail ? `; detail: ${c.detail}` : ""}
Duration so far: ${lasted} min.${
    c.callers?.length ? `\nThe calls that logged it came from: ${c.callers.map((k) => `client ${k.client} on host ${k.host} (${k.calls} calls)`).join("; ")}` : ""
  }${tookText(c)}${evidenceText(c)}`;
};

export interface ReleaseEvent {
  kind: "edge_released" | "edge_ver" | "core_deployed" | "client_updated" | "device_ver";
  host: string;
  service?: string;
  build?: string;
  previous?: string;
  at: number;
}

/** Formats edge releases and device updates relative to `alert.since`, plus whether the candidate has stopped rising. */
export function formatReleaseContext(alert: Pick<Alert, "since" | "rose">, events: readonly ReleaseEvent[], atNow: number): string[] {
  const rel = (t: number) => {
    const m = Math.round((t - alert.since) / 60);
    return m < 0 ? `${-m} min before it began` : m === 0 ? "as it began" : `${m} min after it began`;
  };
  const seenDeviceBuild = new Set<string>();
  const lines: string[] = [];
  const sorted = [...events].sort((a, b) => a.at - b.at);
  for (const e of sorted) {
    if (e.kind === "client_updated") {
      seenDeviceBuild.add(`${e.host}\0${e.build ?? ""}`);
      const from = e.previous ? ` from ${e.previous}` : "";
      const to = e.build ? ` to ${e.build}` : "";
      const svc = e.service ? ` (${e.service})` : "";
      lines.push(`Host ${e.host}${svc} updated${from}${to} ${rel(e.at)}`);
    }
  }
  for (const e of sorted) {
    if (e.kind === "edge_released") {
      lines.push(`Edge received a release notification ${rel(e.at)}`);
    } else if (e.kind === "edge_ver") {
      lines.push(`Edge started build ${e.build} ${rel(e.at)}`);
    } else if (e.kind === "core_deployed") {
      lines.push(`Edge deployed core apps at ${e.build} ${rel(e.at)}`);
    } else if (e.kind === "device_ver") {
      if (seenDeviceBuild.has(`${e.host}\0${e.build ?? ""}`)) continue;
      lines.push(`Host ${e.host} switched to build ${e.build} ${rel(e.at)}`);
    }
  }
  if (!lines.length) lines.push("No edge release or device update in this window");
  const roseAt = alert.rose ?? alert.since;
  const quietMin = Math.max(0, Math.round((atNow - roseAt) / 60));
  if (alert.rose == null || alert.rose <= alert.since) lines.push(`Candidate value has not risen since it began (${quietMin} min ago)`);
  else {
    const roseMin = Math.round((roseAt - alert.since) / 60);
    const stopped = atNow - roseAt >= 120 ? `, and has stopped rising (${quietMin} min ago)` : ", and is still rising";
    lines.push(`Candidate value last rose ${roseMin} min after it began${stopped}`);
  }
  return lines;
}

const tookText = (c: Candidate) =>
  c.took ? `\nEdge releases and device updates (from 30 minutes before it began until now):${c.took.map((line) => `\n- ${line}`).join("")}` : "";

const evidenceText = (c: Candidate) =>
  c.evidence?.length ? `\nIts occurrences, and what ran since:${c.evidence.map((line) => `\n- ${line}`).join("")}` : "";

/**
 * The verdict on `candidate` given the `model` (null for the default): where each question's probability is
 * `answers`. A model that can't be asked sends it, saying so.
 */
export async function ask(
  env: Env<"APPS">,
  candidate: Candidate,
  context: { releases: readonly number[]; now: number },
  model: string | null,
): Promise<Judged> {
  const asked = model ?? MODEL;
  try {
    const response = await env.APPS.call<{ answers: Record<string, { noul: number }> }>("ai-gateway", "decisions", {
      model: asked,
      input: textOf(candidate, context.now),
      questions: questions(),
    });
    const answers = Object.fromEntries(Object.entries(response.answers).map(([name, a]) => [name, a.noul]));
    return { ...verdict(candidate, answers, context.releases, context.now), answers, model: asked };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return { send: true, kind: null, reason: `Sent unjudged: ${asked} couldn't be asked (${why.slice(0, 200)})`, answers: null, model: asked };
  }
}
