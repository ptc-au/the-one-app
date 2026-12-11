// What the edge tells clients unasked: `notifications/one/changed`, down the WebSocket each device holds open
// (`relay/link.ts`), so a client's kept list of apps and the answers its views were given are read again as they change,
// rather than when they go stale (`core/client/src/cache.rs`'s `STALE_TIME`).
import { durable } from "./durable.ts";
import { cachedDevices } from "./network.ts";

/**
 * What changed, as `Changed::of` reads it in `core/client/src/cache.rs`: `tools` the answers of those tools, else `app` the
 * answers of that app's tools, else anything (an install, update or removal changes the list of apps too). `deployed`
 * names each app a deploy began and when, in ms since the epoch.
 */
export type Changed = { app?: string; tools?: string[]; deployed?: Record<string, number> };

/**
 * Tells the connected devices of `subject` (a group's are its members'), or of the whole network, that `changed`. A device that isn't connected
 * isn't woken: it reads again as it connects.
 */
export async function notifyDevices(env: Env, scope: { all?: boolean; subject?: string }, changed: Changed): Promise<void> {
  const group = !scope.all && scope.subject?.startsWith("groups/") ? scope.subject : undefined;
  const users = group ? await durable(env.PERMISSIONS, "network", (permissions) => permissions.usersWith(group, "member")) : [scope.all || !scope.subject?.startsWith("users/") ? undefined : scope.subject];
  const [linked, devices] = await Promise.all([durable(env.PRESENCE, "network", (presence) => presence.linkedIds()), Promise.all(users.map((user) => cachedDevices(env, user)))]);
  const on = new Set(linked);
  const message = JSON.stringify({ notification: { jsonrpc: "2.0", method: "notifications/one/changed", params: changed } });
  await Promise.all(devices.flat().filter((device) => on.has(device.id)).map((device) => durable(env.LINK, device.id, (link) => link.notify(message)).catch(() => {})));
}
