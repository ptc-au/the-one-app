// Edge self-update state machine: tracks the newest published edge and client builds (`latest`)
// and triggers `EdgeDeploy` whenever `latest.edge` is newer than the running edge version.

export type Input =
  | { published: string; latest: Record<string, string> }
  | { now: true }
  | { status: true }
  | { expired: true }
  | { edge_deploy: { build: string; why?: string; setup?: boolean } };

export interface EdgeUpdate {
  build: string;
  status: "deploying" | "deployed" | "needs_setup" | "failed";
  why?: string;
  until?: number;
  tries?: number;
  retry_at?: number;
}

export interface State {
  build?: string;
  latest?: Record<string, string>;
  edge?: string;
  edge_update?: EdgeUpdate | null;
}

export const DEPLOYING_EDGE = 10 * 60_000;
const RETRIES = [1, 5, 15].map((minutes) => minutes * 60_000);

const count = (build: string | undefined) => Number(/\+(\d+)/.exec(build ?? "")?.[1] ?? 0);

export function initial(): State {
  return {};
}

export function update(was: State, input: Input, edgeVersion: string | undefined, now: number) {
  const state: State = structuredClone(was);
  if (edgeVersion) state.edge = edgeVersion;
  let deploy: { build: string; until: number } | undefined;

  if ("published" in input) {
    state.latest = { ...state.latest, ...input.latest };
    if (count(input.published) > count(state.build)) {
      state.build = input.published;
    }
    const targetEdge = state.latest.edge;
    if (targetEdge && state.edge_update && state.edge_update.status !== "deploying" && state.edge_update.build !== targetEdge) {
      state.edge_update = null;
    }
  } else if ("edge_deploy" in input) {
    const { build, why, setup } = input.edge_deploy;
    if (state.edge_update?.status === "deploying" && state.edge_update.build === build) {
      if (!why) {
        state.edge_update = { build, status: "deployed" };
      } else if (setup) {
        state.edge_update = { build, status: "needs_setup", why };
      } else {
        const tries = (state.edge_update.tries ?? 0) + 1;
        const delay = RETRIES[Math.min(tries - 1, RETRIES.length - 1)]!;
        state.edge_update = { build, status: "failed", why, tries, retry_at: now + delay };
      }
    }
  } else if ("expired" in input) {
    if (state.edge_update?.status === "deploying" && (state.edge_update.until ?? 0) <= now) {
      const tries = (state.edge_update.tries ?? 0) + 1;
      const delay = RETRIES[Math.min(tries - 1, RETRIES.length - 1)]!;
      state.edge_update = {
        build: state.edge_update.build,
        status: "failed",
        why: "the edge deploy timed out",
        tries,
        retry_at: now + delay,
      };
    }
  }

  const targetEdge = state.latest?.edge;
  const currentEdge = state.edge;
  if (targetEdge && currentEdge && count(currentEdge) >= count(targetEdge) && state.edge_update?.status === "deployed") {
    state.edge_update = null;
  }

  const wantsNow = "now" in input;
  const needsEdge = !!targetEdge && (!currentEdge || count(targetEdge) > count(currentEdge));
  const retryDue = state.edge_update?.status === "failed" && state.edge_update.retry_at !== undefined && state.edge_update.retry_at <= now;
  const busy = state.edge_update?.status === "deploying" && (state.edge_update.until ?? 0) > now;

  if (needsEdge && !busy) {
    const blocked = state.edge_update && state.edge_update.build === targetEdge && (state.edge_update.status === "deployed" || state.edge_update.status === "needs_setup" || (state.edge_update.status === "failed" && !retryDue));
    if (!blocked || wantsNow) {
      const until = now + DEPLOYING_EDGE;
      const tries = state.edge_update?.build === targetEdge ? state.edge_update.tries : undefined;
      state.edge_update = { build: targetEdge, status: "deploying", until, ...(tries ? { tries } : {}) };
      deploy = { build: targetEdge, until };
    }
  }

  const alarm =
    state.edge_update?.status === "deploying"
      ? (state.edge_update.until ?? null)
      : state.edge_update?.status === "failed"
        ? (state.edge_update.retry_at ?? null)
        : null;

  return { state, deploy, alarm, status: statusOf(state) };
}

export function expire(was: State, now: number) {
  const timedOut = was.edge_update?.status === "deploying" && (was.edge_update.until ?? 0) <= now;
  const due = was.edge_update?.status === "failed" && (was.edge_update.retry_at ?? Infinity) <= now;
  return { timedOut, due };
}

export function statusOf(state: State) {
  return {
    network_update_status: state.edge_update?.status === "deploying" ? "deploying" : "up_to_date",
    build: state.build ?? state.edge ?? null,
    latest: state.latest ?? {},
    edge: state.edge ?? null,
    edge_update: state.edge_update ?? null,
  };
}
