// What the edge (`relay.ts`, `presence.ts`) and the network's Cloudflare server's Worker (`server/worker.ts`) both say:
// what a server says of itself, and the keys of who's here.
import { durable } from "../durable.ts";
import type { Reported } from "../updater/rules.ts";
/** The protocols the edge speaks, and the cutoff for parts too old to say theirs (`core/protocol.json`). */
import PROTOCOL_CONFIG from "../../protocol.json";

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

/** Whether each of `keys`, servers' and devices', is here (`Presence`), or `null` for one never seen. */
export async function presence(env: Env, keys: string[]): Promise<Record<string, Presence | null>> {
  // Disposed of once it's copied, so the relay's call ends as it answers. Its own keys are copied, not its disposer.
  using presence = await durable(env.PRESENCE, "network", (presence) => presence.presence(keys));
  return Object.fromEntries(Object.entries(presence));
}

/** What a range is, said: `1`, `1 to 2`, or `none`. */
const named = (protocol: Protocol | undefined) => (!protocol ? "none" : protocol.oldest === protocol.newest ? `${protocol.oldest}` : `${protocol.oldest} to ${protocol.newest}`);

const MEMBERSHIPS: ServerMembership[] = ["joining", "active", "leaving"];
const SAID: ServerDaemonStatus[] = ["starting", "running", "stopping"];
/** What a server is told where it said no status it may say. */
export const STATUS = `A server says what it is with {"server_membership": ${MEMBERSHIPS.join("|")}, "server_daemon_status": ${SAID.join("|")}}`;

/** What a server says of its update, which the relay passes to the network's updater. */
const UPDATE: (keyof Reported)[] = ["name", "installed", "server_update_status", "next_build", "program_name", "program", "next_program", "went_back"];

/**
 * What the server `key` said of itself, `said`, as `Presence.report` takes it, from `/presence` or its WebSocket there:
 * its build, protocols, status (none where it said none it may), what it says of its update, the runs of clients
 * connected to the relay where it runs it, and why the edge sends it nothing where it speaks no protocol the edge
 * does. Or why it isn't a report, where it says no build.
 */
export function reportOf(key: string, said: Record<string, unknown>) {
  const it = said as { server_membership?: ServerMembership; server_daemon_status?: ServerDaemonStatus; version?: unknown; protocol?: unknown; devices?: unknown; last_call?: unknown; alarm?: unknown; aside?: unknown } & Reported;
  const version = typeof it.version === "string" ? it.version : undefined;
  if (!version) return `A server says its build, {"version": <it>}`;
  const protocol = spoken(it.protocol);
  const status: ServerStatus | undefined =
    MEMBERSHIPS.includes(it.server_membership!) && SAID.includes(it.server_daemon_status!)
      ? {
          server_membership: it.server_membership!,
          server_daemon_status: it.server_daemon_status!,
          ...(typeof it.server_update_status === "string" && { server_update_status: it.server_update_status }),
          ...(Number.isSafeInteger(it.last_call) && { last_call: it.last_call as number }),
          ...(Number.isSafeInteger(it.alarm) && { alarm: it.alarm as number }),
          ...(it.aside === true && { aside: true }),
          at: Date.now(),
        }
      : undefined;
  const update: Reported = { version, ...Object.fromEntries(Object.entries(it).filter(([name]) => UPDATE.includes(name as keyof Reported))) };
  const error = !talk(protocol) ? `${key.slice(0, 8)} speaks protocol ${named(protocol)} and the edge ${named(SPEAKS)}, so the edge sends it nothing until one is updated` : undefined;
  const key64 = (key: unknown): key is string => typeof key === "string" && /^[0-9a-f]{64}$/.test(key);
  const devices =
    it.devices && typeof it.devices === "object" && !Array.isArray(it.devices)
      ? Object.fromEntries(Object.entries(it.devices).filter(([device, runs]) => key64(device) && Array.isArray(runs) && runs.every(key64)) as [string, string[]][])
      : undefined;
  return { version, protocol, status, update, devices, error };
}
