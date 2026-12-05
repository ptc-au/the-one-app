// What one repo's mirror is doing, one at a time on every server: the app's database, the network's, is held by one runtime,
// so a lock kept in its memory is the network's one. A lock a server held and never gave back (it stopped) runs out after
// `LEASE`.
import { Actor } from "one";

/** The longest a repo's mirror is held by one piece of work, in ms: git is given 10 minutes at most. */
const LEASE = 12 * 60_000;
/** How often a piece of work waiting for a repo's turn asks again, in ms. */
const AGAIN = 100;

export class Repos extends Actor {
  #held = new Map<string, { token: string; until: number }>();

  /** Takes the repo `name`'s turn if nobody has it: the token to give back with `unlock`, or `null`. */
  take(name: string): string | null {
    const was = this.#held.get(name);
    if (was && was.until > Date.now()) return null;
    const token = crypto.randomUUID();
    this.#held.set(name, { token, until: Date.now() + LEASE });
    return token;
  }

  unlock(name: string, token: string) {
    if (this.#held.get(name)?.token === token) this.#held.delete(name);
  }
}

/** The repos' locks, as the app's database gives them (each a message to it, answered later). */
export type Locks = Pick<Repos, "take" | "unlock">;

/**
 * Runs `work` in the repo `name`'s turn, and gives its answer. A database takes one message at a time, so a message
 * can't wait in it for another to give the turn back: whoever waits asks again, outside it.
 */
export async function inTurn<T>(locks: Locks, name: string, work: () => Promise<T>): Promise<T> {
  let token: string | null;
  while ((token = await locks.take(name)) === null) await new Promise((resolve) => setTimeout(resolve, AGAIN));
  try {
    return await work();
  } finally {
    await locks.unlock(name, token);
  }
}
