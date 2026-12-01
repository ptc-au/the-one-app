// @pure
// Whether a server is overloaded, judged from outside, as a failure detector does: by how long it takes to answer the
// relay's heartbeat (`HEARTBEAT` in `worker.ts`), against the heartbeat's SLO. A server said itself whether its
// machine was busy, by its load average (`OneCore.Load`, gone): load isn't how fast it answers, and a server that's
// stuck says nothing. PTC's `workspace`, at a load of 75 on 1 Dec, held its person's databases and keys, and every call
// passed to it waited, one for 21 minutes. Only the time it takes to answer says whether it keeps up, and the relay,
// which asks every server, sees that the same for all of them.
//
// The detector is the simplest that works, a fixed timeout counted in consecutive misses, as Envoy's outlier detection
// does: a heartbeat answered later than `SLO` is a miss, and a server is overloaded after two in a row, and ready again
// once one is answered within it. One late answer isn't enough: PTC's Surface answers in 6 to 14 s every few minutes,
// and each blip moved a lease. A heartbeat still unanswered when the next would be asked (`EVERY`) is two misses by
// itself, as the next would have been one too, so a server that's stuck is overloaded then. The relay asks the next
// only once the last was answered, so an answer is always its ask's.

/**
 * How long a server has to answer the relay's heartbeat, in milliseconds: as long as the edge gives one to answer its
 * ping before a call goes to another (`REACH` in `relay.ts`). It answers both only while it does real work
 * (`OneCore.Liveness`), which a server under load did within 3 s (PTC, 30 Nov).
 */
export const SLO = 5_000;

/** How often the relay's alarm asks a heartbeat (`SILENT / 3` in `worker.ts`), in milliseconds. */
export const EVERY = 15_000;

/** How many misses a heartbeat that has waited `waited` milliseconds for its answer is. */
const missed = (waited: number) => (waited >= EVERY ? 2 : waited > SLO ? 1 : 0);

/**
 * A server's heartbeats: when the last was `asked`, when one was last `answered`, how long that one `took`, and how
 * many misses in a row the answers had up to it (`late`).
 */
export type Heartbeat = { asked?: number; answered?: number; took?: number; late?: number };

/** Whether a server whose heartbeats are `heartbeat` is overloaded at `now`: it missed twice in a row. */
export function overloaded({ asked, answered, late = 0 }: Heartbeat, now: number): boolean {
  const waiting = asked !== undefined && (answered === undefined || answered < asked);
  return late + (waiting ? missed(now - asked) : 0) >= 2;
}

/** Whether the relay asks a server whose heartbeats are `heartbeat` for another: it answered the last. */
export const asks = ({ asked, answered }: Heartbeat) => asked === undefined || (answered !== undefined && answered >= asked);

/** A server's heartbeats once it answered one at `now`. */
export function answered(heartbeat: Heartbeat, now: number): Heartbeat {
  const took = heartbeat.asked === undefined ? undefined : now - heartbeat.asked;
  return { ...heartbeat, answered: now, took, late: took === undefined || took <= SLO ? 0 : (heartbeat.late ?? 0) + missed(took) };
}
