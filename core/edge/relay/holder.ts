// @pure
// Which network server runs the network's relay (`presence.ts`, `core/runtime/src/serve/tunnel.rs`). Two endpoints
// meet only on the same relay, and Cloudflare can't be told which replica of a tunnel a request goes to, so one server
// runs it at a time.

/**
 * The server that runs the relay once `key` has said what it is, where `was` ran it: `was` while it's here and still one
 * of the network's own (`own`), so whoever is connected stays, and otherwise `key` where it's one of the network's
 * own, so a relay that's gone is run again by the next of them to say what it is. `null` where neither is.
 */
export function holder(was: string | null, key: string, here: (key: string) => boolean, own: string[]): string | null {
  if (was !== null && here(was) && own.includes(was)) return was;
  if (own.includes(key)) return key;
  return null;
}

/** The network's active server and its epoch, which goes up each time another becomes it or none is. */
export type Active = { key: string | null; epoch: number };

/**
 * The network's active server once the edge has looked (`Presence.active`), where `was` was: the one server that runs
 * the network's work, its databases, jobs and calls, and holds what they hold. `was`
 * stays while it `stays`: it's one of the network's own and ready, or restarting onto an update by the same key. Each
 * move would have everything it holds move twice, as the Cloudflare server taking over during a release's restart did (personal
 * network, 4 Dec, 01:59 and 04:26). Otherwise the first of `ready`, the network's own servers that are ready, becomes
 * it, or none, with the next epoch: a server's work is fenced by it, so an old one cut off knows it's not the active
 * server once it hears the epoch moved.
 */
export function active(was: Active, stays: boolean, ready: string[]): Active {
  if (was.key !== null && stays) return was;
  const next = ready[0] ?? null;
  return next === was.key ? was : { key: next, epoch: was.epoch + 1 };
}

/**
 * Whether a server is here at `now` (`Presence.on`): its WebSocket is `open`, or it ended without the server saying it's
 * stopping, known at `closed`, less than `keepalive` before; or it posted what it is at `heard`, less than `silent` before.
 */
export function here(open: boolean, closed: number | undefined, heard: number | undefined, now: number, keepalive: number, silent: number): boolean {
  return open || (closed !== undefined && now - closed < keepalive) || (heard !== undefined && now - heard < silent);
}

/**
 * A server's WebSocket here (`Presence.fetch` in `presence.ts`) is its one signal of being here: it pings at the protocol level every third of
 * `KEEPALIVE`, which Cloudflare's runtime answers without waking this object, and runs writes only while a pong came
 * within it (`core/runtime/src/serve/writes.rs`). One whose WebSocket ended without saying it's stopping (its network
 * dropped, or Cloudflare ended it) is taken as gone `KEEPALIVE` after this object knew, by when it can have had no pong
 * for that long, so no two servers run writes at once (`checks/keepalive.ts`).
 */
export const KEEPALIVE = 30_000;
