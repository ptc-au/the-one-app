// @pure
// Which of the edge's held exports a minute keeps, and as what (`Batch.keep` in `worker.ts`): chosen once, and kept
// in the Durable Object's storage before the bucket is written, so an alarm that runs again after it wrote, as
// Cloudflare runs one again where it threw, writes the same blob, which the bucket then has.

/** What the edge makes exports of, each a minute's blob of its own. */
export const SIGNALS = ["traces", "logs"] as const;
export type Signal = (typeof SIGNALS)[number];

/** The most a minute keeps, in bytes: past it, the newest. */
export const MOST = 2 * 1024 * 1024;

/** A minute being kept: the blob it's kept as, the keys it holds, oldest first, and those past `MOST` it lets go. */
export interface Minute {
  name: string;
  keys: string[];
  gone: string[];
}

/** The minute of `held`, each export's key and its size in bytes, oldest first, kept at `now` in milliseconds since 1970. */
export function minute(held: [string, number][], now: number, signal: Signal): Minute {
  let bytes = 0;
  const newest = [...held].reverse().filter(([, size]) => (bytes += size) <= MOST);
  const keys = newest.map(([key]) => key).reverse();
  const size = newest.reduce((sum, [, size]) => sum + size, 0);
  const at = new Date(now).toISOString();
  return {
    name: `otlp/${at.slice(0, 10)}/${at.slice(11, 13)}/${now * 1e6}-edge-${size}.${signal}`,
    keys,
    gone: held.map(([key]) => key).filter((key) => !keys.includes(key)),
  };
}
