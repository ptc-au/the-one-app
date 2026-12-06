// Whether an alert rule's candidate is worth waking the network's maintainer for, as a decision model through AI Gateway
// (`decisions`) answers it, after code has dropped what's already firing. A rule finds candidates cheaply and broadly,
// and this keeps the noise out: a release's restarts, one person's device, an outside service's limit, what's already
// firing.
//
// A decision model reads one text and answers each yes/no question put to it as a probability, in one pass, and it
// doesn't weigh a run of history against an instruction: asked "worth sending?" with the history, Jev missed 7 of 17
// real incidents on PTC's day of 3 Dec. So the history is code (`repeats`: a candidate that reads like an alert already
// firing is that alert), and the model is asked several narrow questions about the candidate alone, side questions as
// `dspy-side-questions` calls them (cmpnd-ai), each a clue the answer turns on. They're combined in `verdict`: a
// candidate is sent if a question about trouble that must never be missed says yes, or no question about noise does.
// Its questions and thresholds were set on 104 candidates of both networks' 3 Dec, 27 of them worth sending: every
// incident among them was sent once, with the noise that's left mostly what reads like no alert firing.
//
// A release (a server, the edge or a device taking a build, as the network's telemetry says) cuts calls and bursts
// errors for a few minutes, and that stops by itself. `alerts.ts` holds a candidate that began just after one until the
// release has settled and its value has stopped rising, so what's judged still shows after it, and knows whether it
// stopped (`releaseOf`). The model is asked only what kind of failure it is (`release_burst`), not to weigh dates, and
// that counts as noise only where code finds a release behind the candidate: one that goes on after a release, or began
// with none, is judged as any other.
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
    "Did a server or device end or restart again and again without being asked and with no release to explain it?",
    "A crash loop",
    "Not a crash loop",
  ],
  telemetry_database: [
    "telemetry database",
    "Is the network's telemetry database (GreptimeDB) failing, restarting or failing its elections?",
    "The telemetry database is in trouble",
    "It is not about the telemetry database",
  ],
  backups: ["backups", "Is this about backups failing or not reporting?", "Backups are not working", "Not about backups"],
};

// What a candidate is when it isn't worth sending. `release_burst`, `server_restart` and `release` count only for one that began just
// after a release and has stopped rising (`releaseOf`). `release` never counts for a kind that has lasted across two or
// more builds: that isn't what one release caused. `server_restart` is told, in the candidate's text, what each build and
// server restart was and when its value last rose, so a run of builds one after another is judged as one burst, and a
// server that didn't come back, or a value that kept rising after every server was ready, isn't.
const RELEASE_NOISE = ["release_burst", "server_restart", "release"];
const NOISE: Record<string, Question> = {
  release_burst: [
    "a release's burst",
    "Is this a request that failed in transit: a call cut off, a connection closed, a response that was empty or couldn't be read, a timeout, or something that stopped while it ran a call? A server restarting or the edge being replaced does that for a few minutes, and it stops by itself. Not: a person's call failing in an app, a wrong answer, anything that keeps going, or data, backups or storage failing.",
    "A burst a release causes",
    "Not what a release causes",
  ],
  server_restart: [
    "servers restarting for builds",
    "Is this a failure to reach a server (the edge answering 5xx such as 502, 503 or 530, a timeout, a call cut off) caused by the network's servers restarting for builds? Yes where the text shows servers restarted for builds around when it began or while it ran, every update that began restarting finished, and its value last rose no more than 5 minutes after the last server was ready. Builds taken one after another, each restarting a server, make one long burst. No where it is an error in code or data rather than a failure to reach a server, no server restarted, an update that began restarting did not finish, a server stopped and did not come back, its value kept rising long after every server was ready, or it is tens of thousands of failures.",
    "The servers were restarting for builds",
    "Not what restarting servers cause",
  ],
  release: [
    "a build or release",
    "Does the candidate's own label and detail only note that a build, deploy or release happened? Not: something failing to build, deploy or start.",
    "It only notes a build, deploy or release",
    "It says something failed, or names none",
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

// How much two texts share, as the share of all their words, from which one reads like the other.
const REPEAT = 0.2;

export interface Candidate {
  rule: string;
  description: string;
  labels: Record<string, string>;
  value?: number | null;
  detail?: string | null;
  since: number;
  rose?: number;
  callers?: readonly Caller[];
  /** What the network's servers did about builds from 30 minutes before it began (`rules.ts`); `null` where unknown. */
  took?: readonly string[] | null;
  /** Whether the network's servers came back ready after any restart/outage (`rules.ts`); `null` where unknown. */
  serversReady?: boolean | null;
}

/** A client and the host it called from, with how many of its calls logged what a candidate is about. */
export interface Caller {
  client: string;
  host: string;
  calls: number;
}

export interface Firing {
  rule: string;
  labels: Record<string, string>;
  detail?: string | null;
  kind?: string | null;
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

const wordsOf = (a: { labels?: Record<string, string>; detail?: string | null }) =>
  new Set(`${Object.values(a.labels ?? {}).join(" ")} ${a.detail ?? ""}`.toLowerCase().match(/[a-z][a-z0-9_?.:]{2,}/g) ?? []);

function jaccard(a: Set<string>, b: Set<string>) {
  const both = [...a].filter((w) => b.has(w)).length;
  return both / Math.max(1, new Set([...a, ...b]).size);
}

/**
 * The alert in `firing` that `candidate` reads like (a different row, or the same rule's row would be the same alert),
 * or `undefined`: the words of their labels and details overlap by `REPEAT` or more.
 */
export function repeats(candidate: Candidate, firing: readonly Firing[]): Firing | undefined {
  const words = wordsOf(candidate);
  return firing.find(
    (alert) =>
      !(alert.rule === candidate.rule && JSON.stringify(alert.labels) === JSON.stringify(candidate.labels)) &&
      jaccard(words, wordsOf(alert)) >= REPEAT,
  );
}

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
  // A short-lived release/restart burst only lasts a few minutes; if it's still going past 15 min without servers back ready, release noise doesn't suppress it.
  const stillShortLived = now - candidate.since < 900 || candidate.serversReady === true;
  const noise = Object.keys(NOISE).find(
    (name) =>
      (answers[name] ?? 0) >= 0.5 &&
      (!RELEASE_NOISE.includes(name) || (release !== null && stillShortLived && (name !== "release" || oneBuild))),
  );
  if (trouble) {
    const label = TROUBLE[trouble]![0];
    return { send: true, kind: label, reason: `A ${label} (${percent(answers[trouble]!)})` };
  }
  if (noise) {
    const label = NOISE[noise]![0];
    const after = RELEASE_NOISE.includes(noise) ? ": it began within minutes of a build being taken, and has stopped rising" : "";
    return { send: false, kind: label, reason: `Noise: ${label} (${percent(answers[noise]!)})${after}` };
  }
  return { send: true, kind: candidate.rule, reason: "Nothing marks it as noise" };
}

const questions = () =>
  Object.fromEntries(
    Object.entries({ ...TROUBLE, ...NOISE }).map(([name, [, instructions, yes, no]]) => [
      name,
      { type: "noul", instructions, criteria: { true: yes, false: no } },
    ]),
  );

const textOf = (c: Candidate, now: number) => {
  const lasted = Math.max(0, Math.round((now - c.since) / 60));
  const ready = c.serversReady === true ? "\nServers back ready: yes" : c.serversReady === false ? "\nServers back ready: no" : "";
  return `A candidate alert from a One App network's telemetry, found by a rule.
Rule: ${c.rule}. ${c.description}
This candidate: ${labelsOf(c)}; value ${c.value}${c.detail ? `; detail: ${c.detail}` : ""}
Duration so far: ${lasted} min.${ready}${
    c.callers?.length ? `\nThe calls that logged it came from: ${c.callers.map((k) => `client ${k.client} on host ${k.host} (${k.calls} calls)`).join("; ")}` : ""
  }${tookText(c)}`;
};

// What the network's servers did about builds around a candidate (`took` in `rules.ts`), one line each.
const tookText = (c: Candidate) =>
  c.took ? `\nWhat the network's servers did about builds, from 30 minutes before it began until now:${c.took.map((line) => `\n- ${line}`).join("")}` : "";

/**
 * The verdict on `candidate` given what's `firing` and the `model` (null for the default): where each question's
 * probability is `answers`. A model that can't be asked sends it, saying so.
 */
export async function ask(
  env: Env<"APPS">,
  candidate: Candidate,
  context: { firing: readonly Firing[]; releases: readonly number[]; now: number },
  model: string | null,
): Promise<Judged> {
  const asked = model ?? MODEL;
  const firing = repeats(candidate, context.firing);
  if (firing) {
    return {
      send: false,
      kind: firing.kind ?? firing.rule,
      reason: `Reads like ${firing.rule} (${labelsOf(firing)}), already firing`,
      answers: null,
      model: null,
    };
  }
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
