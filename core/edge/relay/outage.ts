// Whether the network has no server for its people, as the edge sees it: the alert the network can't raise itself, as
// GreptimeDB's alerts are raised by its servers (`apps/greptimedb`). A pure step, of what `Presence` saw as it looked
// and what it kept, which `checks/fallback.ts` runs through every interleaving with the fallback server's.
//
// It fires once requests have found no server for `NO_SERVER`, each within `HOLD` of the one before, while none is
// ready: longer than the fallback server takes to start for a request (`fallback/decide.ts`), so it fires only where
// that can't take over either (a network with no fallback, one that fails to start, or a server stuck restarting onto
// an update), and not while nobody asks, as a network whose one machine sleeps at night with its fallback stopped. It
// resolves once a server is ready, once, and only if it fired.
import { HOLD } from "../fallback/decide.ts";

/** How long requests find no server, with none ready, before it's an alert, in milliseconds. */
export const NO_SERVER = 3 * 60_000;

/** Since when requests have found no server, with none ready, and whether it fired. */
export type Outage = { since: number; fired: boolean };

/** What `Presence` saw as it looked: whether any server is ready, and when a request last found none. */
export type Looked = { now: number; ready: boolean; unserved: number | null };

/** What to keep, and what to send: `"no_server"`, `"no_server_resolved"`, or nothing. */
export function outage(was: Outage | null, seen: Looked): { kept: Outage | null; send: "no_server" | "no_server_resolved" | null } {
  const { now, ready, unserved } = seen;
  if (ready) return { kept: null, send: was?.fired ? "no_server_resolved" : null };
  const asking = unserved !== null && now - unserved < HOLD;
  // Nobody asked for a while: one that fired stays so until a server is ready, and one that didn't is forgotten.
  if (!asking) return { kept: was?.fired ? was : null, send: null };
  const since = was?.since ?? unserved;
  if (!was?.fired && now - since >= NO_SERVER) return { kept: { since, fired: true }, send: "no_server" };
  return { kept: { since, fired: was?.fired ?? false }, send: null };
}
