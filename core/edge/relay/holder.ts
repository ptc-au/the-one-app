// @pure
// Which network server runs the network's relay (`presence.ts`, `OneCore.Tunnel`). Two endpoints meet only on the same
// relay, and Cloudflare can't be told which replica of a tunnel a request goes to, so one server runs it at a time.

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
