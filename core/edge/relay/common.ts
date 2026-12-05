// What the edge (`relay.ts`, `presence.ts`) and the network's fallback server's Worker (`fallback/worker.ts`) both say:
// what a server says of itself, and how the Durable Object of who's here is reached.
import type { Presence as Here } from "./presence.ts";
/** The protocols the edge speaks, and the cutoff for parts too old to say theirs (`core/protocol.json`). */
import PROTOCOL_CONFIG from "../../protocol.json";

/**
 * How long a call to the Durable Object of who's here is tried again, in milliseconds. A deploy leaves the object on the
 * code before while it's busy, up to `max_delay` in `wrangler.jsonc`, and a Worker on either side of the deploy may
 * call it meanwhile, as Cloudflare says (Durable Objects' "Code updates"): a call the other doesn't take yet, or no
 * longer, fails until it's switched over. That's also what a reset or a broken connection to it fails with, which
 * Cloudflare has callers try again, on a new stub, waiting longer each time, here up to a second, so a try comes soon
 * after it's switched over. An overloaded one isn't tried again. It's within what a server waits for an answer,
 * 15 seconds.
 */
const SWITCH = 12_000;
/** The protocols a part speaks, from `oldest` to `newest` (`core/protocol.json`). */
export type Protocol = { oldest: number; newest: number };
/** The protocols the edge speaks, from `oldest` to `newest`. */
export const SPEAKS: Protocol = { oldest: PROTOCOL_CONFIG.oldest, newest: PROTOCOL_CONFIG.newest };
/** Whether a part that speaks `theirs` talks with the edge: their ranges overlap. */
export const talk = (theirs: Protocol | undefined) => !!theirs && theirs.oldest <= SPEAKS.newest && SPEAKS.oldest <= theirs.newest;
/** The protocols a part speaks, as it `said`: none known for one that said none, as `core/protocol.json` says. */
export function spoken(said: unknown): Protocol | undefined {
  const { oldest, newest } = (said ?? {}) as Partial<Protocol>;
  return Number.isInteger(oldest) && Number.isInteger(newest) && oldest! <= newest! ? { oldest: oldest!, newest: newest! } : undefined;
}
export type ServerMembership = "inactive" | "joining" | "active" | "leaving";
export type ServerDaemonStatus = "starting" | "running" | "stopping" | "stopped";
export type ServerReadyReason = "joining" | "starting" | "draining" | "aside" | "stopped";
/** What a server last said it is (`/presence`), and when. */
export interface ServerStatus {
  server_membership: ServerMembership;
  server_daemon_status: ServerDaemonStatus;
  /** Where its update is (`core/runtime/src/serve/presence.rs`): `up_to_date` for one that stops with none under
   * way, for good. */
  server_update_status?: string;
  /** When it last took a call, and when the next alarm it saw is due, in ms since 1970
   * (`core/runtime/src/serve/presence.rs`). */
  last_call?: number;
  alarm?: number;
  /** Whether it stepped aside (`core/runtime/src/serve/presence.rs`), so it isn't ready though it runs. */
  aside?: boolean;
  at: number;
}

/**
 * Whether a server or a device is here: `connected` now, or when it was `last_seen` (ms since 1970). A server's
 * `server_membership` and `server_daemon_status` too, the daemon stopped once it's gone, and from those whether it's
 * `server_ready`, active, running and here, or the reason it isn't.
 */
export interface Presence {
  connected: boolean;
  last_seen?: number;
  server_membership?: ServerMembership;
  server_daemon_status?: ServerDaemonStatus;
  server_update_status?: string;
  server_ready?: boolean;
  server_ready_reason?: ServerReadyReason;
  last_call?: number;
  alarm?: number;
  /** Whether it answered a ping within `REACH`, where `/presence` was asked to ping it. */
  answered?: boolean;
}

/** Gives what `call` gives of the network's one `Presence`, tried again for up to `SWITCH` where it fails. */
export async function here<T>(presences: DurableObjectNamespace<Here>, call: (presence: DurableObjectStub<Here>) => Promise<T>): Promise<T> {
  const until = Date.now() + SWITCH;
  for (let wait = 250; ; wait = Math.min(wait * 2, 1_000)) {
    try {
      return await call(presences.getByName("network"));
    } catch (error) {
      if ((error as { overloaded?: boolean }).overloaded || Date.now() + wait > until) throw error;
      console.log(JSON.stringify({ presence: "tried again", error: String(error) }));
      await scheduler.wait(wait);
    }
  }
}

/** Whether each of `keys`, servers' and devices', is here (`Presence`), or `null` for one never seen. */
export async function presence(env: Env, keys: string[]): Promise<Record<string, Presence | null>> {
  // Disposed of once it's copied, so the relay's call ends as it answers. Its own keys are copied, not its disposer.
  using presence = await here(env.PRESENCE, (presence) => presence.presence(keys));
  return Object.fromEntries(Object.entries(presence));
}
