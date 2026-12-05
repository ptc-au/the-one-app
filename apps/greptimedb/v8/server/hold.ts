// Which server runs GreptimeDB, as `hold.json` in GreptimeDB's bucket says: the network's active server, as the edge names
// it with an epoch, once the one before it has stopped its GreptimeDB. GreptimeDB has no fencing of what it writes to its
// bucket, so two never run at once: the one that runs it holds the hold, `{by: its key, epoch: the edge's, until: ms since
// 1970}`, and renews it each minute while the edge still names it; one that isn't named any more stops its GreptimeDB
// first and only then lets it go (`released`). Its container reads the hold too, as it starts and every 20 s, and runs
// only while it's its server's and hasn't run out, killing GreptimeDB within 30 s of that (`image/entrypoint.sh`), so one
// started late, or by a server that can't renew, stops by itself. A server named after it takes it once it's let go, or
// `SKEW` past its `until`.
//
// Plain functions of what the hold says and the time.

export interface HoldBlob {
  by: string;
  epoch: number;
  until: number;
}

/** How long a hold lasts once taken or renewed, in ms: three minutes, renewed each minute. */
export const LEASE = 3 * 60_000;

// How far past a hold's `until` another takes it, in ms: the 30 s its container takes to stop after it, and what clocks may differ by.
const SKEW = 60_000;

/**
 * Whether `me`, which the edge names the network's active server in `epoch`, runs GreptimeDB at `now`, and the blob that
 * says so: `[true, held]` where it held it already, or it's let go or ran out and no newer epoch's; else `[false, was]`.
 */
export function take(was: HoldBlob | null, me: string, epoch: number, now: number): [boolean, HoldBlob] {
  if (was && was.by !== me && was.until + SKEW > now) return [false, was];
  if (was && was.epoch > epoch) return [false, was];
  return [true, { by: me, epoch, until: now + LEASE }];
}

/** Whether `me` may run GreptimeDB on, at `now`, by the hold it last took, renewed or read, `held`. */
export const holds = (held: Pick<HoldBlob, "by" | "until"> | null, me: string, now: number) => held !== null && held.by === me && now < held.until;

/** The blob once `me` stopped its GreptimeDB: run out now, where it's still `me`'s; else as it is. */
export const released = (was: HoldBlob, me: string): HoldBlob => (was.by === me ? { ...was, until: 0 } : was);
