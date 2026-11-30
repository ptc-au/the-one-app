// @pure
// Which server a call the edge passes on goes to first (`forward` in `relay.ts`). A call runs on the narrowest server
// that's up and runs its app for whoever's data it keeps (`OneCore.Apps.first?/3`): for most of a person's apps, their
// own server. The edge pinged every ready server and passed a call to whichever answered first, which, where that
// wasn't the one that runs it, passed it on in a second hop (PTC, 30 Nov: 0.25 to 0.9 s, about half of Andre's calls).
// Now a server's answer says which server ran it (`_meta.server`), the relay keeps that for whoever asked and the app,
// and their next call of it pings that server first, alone, and the rest only where it hasn't answered within `HEAD`.
// A server that says it's overloaded (`server_overloaded`, `OneCore.Load`) is asked nothing first while another that's
// ready isn't, unless servers ran the last call on it while it said so, as they do where it ranks first all the same
// (`OneCore.Apps.rank/2`: one whose machine doesn't sleep before a laptop): what it says is a hint, which may be stale
// or wrong, so it's still pinged once those miss `HEAD`, and where every ready one says so, they're all pinged at once,
// the least busy answering first.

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
 * data it's asked for (`subject`), and its tool's app, which is its name up to the first `_`. None for anything but a
 * tool's call: what One Core lists, any server answers alike.
 */
export function routeOf(of: string, subject: unknown, call: Call): string | undefined {
  if (call.method !== "tools/call" || typeof call.params?.name !== "string") return undefined;
  return `${of} ${typeof subject === "string" ? subject : ""} ${call.params.name.split("_")[0]}`;
}

/**
 * Where a route's calls last ran (`server`), whether that server was `slow`: pinged first, alone, it didn't answer
 * within `HEAD`, as one asleep, restarting or busy doesn't, so every ready server is pinged at once again; and whether
 * it was `busy`, saying it's overloaded as it ran the last, so servers run its calls there all the same.
 */
export type Kept = { server: string; slow?: boolean; busy?: boolean };

/**
 * The ready servers a call pings, in groups, each `HEAD` after the one before where none answered yet: the one that
 * last ran its app, alone, while it's ready, wasn't slow, and isn't `overloaded` where another ready one isn't, unless
 * it was as it ran the last; then those that aren't overloaded; then the rest. A slow one is raced with the others,
 * never pinged alone, and a group of every ready one pings them all at once, as it does where all of them are
 * overloaded, the least busy answering first.
 */
export function order(ready: string[], kept: Kept | undefined, overloaded: (server: string) => boolean): string[][] {
  const free = ready.filter((server) => !overloaded(server));
  const head = kept && !kept.slow && ready.includes(kept.server) && (free.includes(kept.server) || !free.length || kept.busy) ? [kept.server] : [];
  const others = free.filter((server) => !head.includes(server));
  const next = others.length === 1 && kept?.slow && others[0] === kept.server ? [] : others;
  const rest = ready.filter((server) => !head.includes(server) && !next.includes(server));
  return [head, next, rest].filter((group) => group.length);
}

/** The server an `answer`, a JSON-RPC response, says ran it (`_meta.server`), if it says. */
export function ranOn(answer: string | null): string | undefined {
  try {
    const server = JSON.parse(answer ?? "null")?.result?._meta?.server;
    return typeof server === "string" && /^[0-9a-f]{64}$/.test(server) ? server : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the relay keeps for a route after a call, from what it `kept`, whether the server pinged first, alone, missed
 * `HEAD` (`late`), the server that took the call (`reached`, none where none answered), the one its answer says ran
 * it (`said`), and whether a server says it's `overloaded`: `undefined` for no change. One that ran the call where
 * it's another is kept instead, as servers ran it there; one that was late is slow, and stays slow, its calls pinging
 * every server, until it's the first of them to answer again, or runs a call another passed it; and one that ran it is
 * kept `busy` while it said it's overloaded as it did.
 */
export function learned(kept: Kept | undefined, late: boolean, reached: string | undefined, said: string | undefined, overloaded: (server: string) => boolean): Kept | undefined {
  if (said !== undefined && said !== kept?.server) return overloaded(said) ? { server: said, busy: true } : { server: said };
  if (!kept) return undefined;
  if (late) return { ...kept, slow: true };
  const slow = !!kept.slow && reached !== kept.server && said !== kept.server;
  const busy = said === kept.server ? overloaded(said) : !!kept.busy;
  if (slow === !!kept.slow && busy === !!kept.busy) return undefined;
  return { server: kept.server, ...(slow && { slow }), ...(busy && { busy }) };
}
