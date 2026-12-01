// @pure
// Whether a server is overloaded, judged from outside, as a failure detector does: by how long it takes to answer the
// relay's heartbeat (`HEARTBEAT` in `worker.ts`), against the heartbeat's SLO. A server said itself whether its
// machine was busy, by its load average (`OneCore.Load`, gone): load isn't how fast it answers, and a server that's
// stuck says nothing. PTC's `workspace`, at a load of 75 on 1 Dec, held its person's databases and keys, and every call
// passed to it waited, one for 21 minutes. Only the time it takes to answer says whether it keeps up, and the relay,
// which asks every server, sees that the same for all of them.
//
// The detector is the simplest that works, a fixed timeout: a server is overloaded while its last heartbeat was
// answered later than `SLO`, or is still unanswered past it, and ready again once one is answered within it. The relay
// asks the next only once the last was answered, so an answer is always its ask's; a heartbeat is asked every 15 s, so
// a server is judged again that often at least.

/**
 * How long a server has to answer the relay's heartbeat, in milliseconds: as long as the edge gives one to answer its
 * ping before a call goes to another (`REACH` in `relay.ts`). It answers both only while it does real work
 * (`OneCore.Liveness`), which a server under load did within 3 s (PTC, 30 Nov).
 */
export const SLO = 5_000;

/** A server's heartbeats: when the last was `asked`, when one was last `answered`, and how long that one `took`. */
export type Heartbeat = { asked?: number; answered?: number; took?: number };

/** Whether a server whose heartbeats are `heartbeat` is overloaded at `now`. */
export function overloaded({ asked, answered, took }: Heartbeat, now: number): boolean {
  if (asked !== undefined && (answered === undefined || answered < asked) && now - asked > SLO) return true;
  return took !== undefined && took > SLO;
}

/** Whether the relay asks a server whose heartbeats are `heartbeat` for another: it answered the last. */
export const asks = ({ asked, answered }: Heartbeat) => asked === undefined || (answered !== undefined && answered >= asked);

/** A server's heartbeats once it answered one at `now`. */
export const answered = (heartbeat: Heartbeat, now: number): Heartbeat => ({ ...heartbeat, answered: now, took: heartbeat.asked === undefined ? undefined : now - heartbeat.asked });
