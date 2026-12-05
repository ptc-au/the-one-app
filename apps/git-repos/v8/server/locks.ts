// What one repo's mirror is doing, one at a time on every server: the app's database, the network's, is held by one runtime,
// so a lock kept in its memory is the network's one. A lock a server held and never gave back (it stopped) runs out after
// `LEASE`.
import { Actor } from "one";

/** The longest a repo's mirror is held by one piece of work, in ms: git is given 10 minutes at most. */
const LEASE = 12 * 60_000;

export class Repos extends Actor {
  #held = new Map<string, { token: string; until: number; released: Promise<void>; release: () => void }>();

  /** Waits for the repo `name`'s turn, and gives the token to give back with `unlock`. */
  async lock(name: string): Promise<string> {
    for (;;) {
      const was = this.#held.get(name);
      if (!was || was.until <= Date.now()) {
        const token = crypto.randomUUID();
        let release = () => {};
        const released = new Promise<void>((resolve) => (release = resolve));
        this.#held.set(name, { token, until: Date.now() + LEASE, released, release });
        return token;
      }
      await Promise.race([was.released, new Promise((resolve) => setTimeout(resolve, was.until - Date.now()))]);
    }
  }

  unlock(name: string, token: string) {
    const was = this.#held.get(name);
    if (was?.token !== token) return;
    this.#held.delete(name);
    was.release();
  }
}
