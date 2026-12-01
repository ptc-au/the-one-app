// @pure
// Which server a call the edge passes on goes to first (`forward` in `relay.ts`). A call runs on a server that has what it needs
// (`OneCore.Apps.Calls`): its database's lease holder, say. The edge pinged every ready server and passed a call
// to whichever answered first, which, where that wasn't the one that runs it, passed it on in a second hop (PTC,
// 30 Nov: 0.25 to 0.9 s, about half of Andre's calls). Now a server's answer says which server ran it
// (`_meta.server`), the relay keeps that for whoever asked and the app, and their next call of it pings that server
// first, alone, and the rest only where it hasn't answered within `HEAD`. Only a ready server is pinged: one the relay
// judges overloaded isn't ready (`detector.ts`).

/**
 * How long a call waits for the server that last ran its app to answer its ping before every other ready server is
 * pinged too, in milliseconds. On PTC a server's ping took 0.2 to 0.6 s mostly, 3 s at worst under load (30 Nov), and a
 * second hop 0.25 to 0.9 s: within this, waiting for the server that runs the call is quicker than a hop.
 */
export const HEAD = 1_000;

/** A JSON-RPC call, as much of it as says what it is. */
type Call = { method?: unknown; params?: { name?: unknown } };

/**
 * What a call is, to keep where it ran: whoever it's for, as the lists of servers name them (`users/<name>/`), whose
 * data it's asked for (`subject`), and its tool's app, which is its name up to the first `_`, or for anything but a
 * tool's call, its method. What One Core lists any server answers alike, so it goes first to the one that answered it
 * last: pinging every ready server for each was most of what the relay was asked as every open page listed its apps'
 * files again at a release (PTC, 30 Nov, 04:16 UTC: 5 pings a listing, and the relay overloaded).
 */
export function routeOf(of: string, subject: unknown, call: Call): string | undefined {
  const what = call.method === "tools/call" ? (typeof call.params?.name === "string" ? call.params.name.split("_")[0] : undefined) : call.method;
  if (typeof what !== "string") return undefined;
  return `${of} ${typeof subject === "string" ? subject : ""} ${what}`;
}

/**
 * Where a route's calls last ran (`server`), and whether that server was `slow`: pinged first, alone, it didn't answer
 * within `HEAD`, as one asleep, restarting or busy doesn't, so every ready server is pinged at once again.
 */
export type Kept = { server: string; slow?: boolean };

/**
 * The ready servers a call pings, in groups, each `HEAD` after the one before where none answered yet: the one that
 * last ran its app, alone, while it's ready and wasn't slow; then the rest. A slow one is raced with the others, never
 * pinged alone.
 */
export function order(ready: string[], kept: Kept | undefined): string[][] {
  const head = kept && !kept.slow && ready.includes(kept.server) ? [kept.server] : [];
  return [head, ready.filter((server) => !head.includes(server))].filter((group) => group.length);
}

/**
 * The server that ran a call `reached` answered with `answer`, a JSON-RPC response: the one it says (`_meta.server`),
 * as a tool's answer passed on from another does, or else the one that answered.
 */
export function ranOn(answer: string | null, reached: string): string {
  try {
    const server = JSON.parse(answer ?? "null")?.result?._meta?.server;
    return typeof server === "string" && /^[0-9a-f]{64}$/.test(server) ? server : reached;
  } catch {
    return reached;
  }
}

/**
 * What the relay keeps for a route after a call, from what it `kept`, whether the server pinged first, alone, missed
 * `HEAD` (`late`), the server that took the call (`reached`, none where none answered), and the one its answer says ran
 * it (`said`): `undefined` for no change. One that ran the call where it's another is kept instead, as servers ran it
 * there; one that was late is slow, and stays slow, its calls pinging every server, until it's the first of them to
 * answer again, or runs a call another passed it.
 */
export function learned(kept: Kept | undefined, late: boolean, reached: string | undefined, said: string | undefined): Kept | undefined {
  if (said !== undefined && said !== kept?.server) return { server: said };
  if (!kept) return undefined;
  if (late) return { server: kept.server, slow: true };
  const slow = !!kept.slow && reached !== kept.server && said !== kept.server;
  if (slow === !!kept.slow) return undefined;
  return { server: kept.server, ...(slow && { slow }) };
}
