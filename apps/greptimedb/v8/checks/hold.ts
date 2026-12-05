// Who runs GreptimeDB, in every interleaving: `bun tooling/explore/explore.ts apps/greptimedb/v8/checks/hold.ts`.
//
// Server a runs GreptimeDB, holding `hold.json` in GreptimeDB's bucket (`hold.ts`), as the edge named it the network's
// active server in epoch 1. The edge then names b in epoch 2. Each minute, as `rules.ts`' server job does: a server the
// edge names takes or renews the hold, and starts its container or keeps it up, renewing again where it just started it;
// one that can't reach the hold runs on while it lasts, and stops it after; one the edge doesn't name, or that didn't
// get the hold, stops its container where it runs one, and then lets the hold go. Each change is a conditional write
// (`conditional-writes`, `core/server/checks/assumptions`). Either server may stop at any step, and a request to the
// bucket may be lost. b's clock runs 20 s ahead of a's.
//
// A container starts GreptimeDB only where the hold is its server's and hasn't run out, and stops it within 30 s of the
// hold no longer being so (`image/entrypoint.sh`: it looks every 20 s, and kills it 10 s after it asked it to stop), so
// it may run until 30 s past the last `until` its server wrote. The invariant: no GreptimeDB starts while another may
// still run, as GreptimeDB has no fencing of what it writes to its bucket. `MUTANT=skew` takes a hold as soon as its
// `until` passes, and `MUTANT=unfenced` has a container start whatever the hold says: each must fail.
import { ask, clock, step, Unanswered, type Scenario } from "../../../../tooling/explore/explore.ts";
import { type HoldBlob, holds, LEASE, released, take as takeHold } from "../server/hold.ts";

const take: typeof takeHold =
  process.env.MUTANT === "skew" ? (was, me, epoch, now) => takeHold(was && { ...was, until: was.until - 60_000 }, me, epoch, now) : takeHold;

/** The bucket's blob and its tag, each server's container (when it may run until, or stopped), and what overlapped. */
type World = { blob: HoldBlob | null; tag: number; containers: Record<string, number | "stopped">; overlap: string | null };

/** The checker's own clock: the time as a server with a true clock reads it. */
const mono = () => Date.now();

/** A server: its name, and how far ahead its clock runs. */
class Server {
  asks = 0;
  constructor(
    readonly world: World,
    readonly me: string,
    readonly epoch: number,
    readonly skew: number,
  ) {}

  now = () => Date.now() + this.skew;
  // A time of this server's clock, as the checker's.
  mono = (system: number) => system - this.skew;

  /** A conditional write over what was read, or read again; "lost" where the bucket's answer was. */
  async getAndUpdate(change: (was: HoldBlob | null) => [HoldBlob, HoldBlob | null] | [null, HoldBlob | null]): Promise<HoldBlob | null | "lost"> {
    const n = this.asks++;
    for (;;) {
      let read: { was: HoldBlob | null; tag: number };
      try {
        read = await ask(`${this.me} read ${n}`, () => ({ was: this.world.blob, tag: this.world.tag }), true, { reads: ["hold"] });
      } catch (error) {
        if (error instanceof Unanswered) return "lost";
        throw error;
      }
      const [get, now] = change(read.was);
      if (now === read.was) return get;
      try {
        const done = await ask(
          `${this.me} write ${n}`,
          () => {
            if (this.world.tag !== read.tag) return false;
            this.world.blob = now;
            this.world.tag++;
            this.renewed(now);
            return true;
          },
          false,
          { writes: ["hold"] },
        );
        if (done) return get;
      } catch (error) {
        if (error instanceof Unanswered) return "lost";
        throw error;
      }
    }
  }

  /** A hold written: where its server's container runs, it runs on till 30 s past its new `until`, as it looks again. */
  renewed(hold: HoldBlob | null) {
    const up = hold && this.world.containers[hold.by];
    if (hold && typeof up === "number") this.world.containers[hold.by] = Math.max(up, hold.until - this.skewOf(hold.by));
  }
  skewOf = (by: string) => (by === "b" ? 20_000 : 0);

  /** `me`'s container started, or kept up, where the hold is `me`'s and hasn't run out, as its entrypoint looks: none other may still run then. */
  async started() {
    await step(`start ${this.me}`, { reads: ["hold"] });
    const hold = this.world.blob;
    const fenced = process.env.MUTANT !== "unfenced";
    if (!fenced || (hold?.by === this.me && this.now() < hold.until)) {
      for (const [other, until] of Object.entries(this.world.containers)) {
        if (other !== this.me && until !== "stopped" && mono() < until + 30_000) {
          this.world.overlap = `${this.me}'s GreptimeDB started while ${other}'s may run, till ${until + 30_000 - mono()} ms from now`;
        }
      }
      this.world.containers[this.me] = this.mono(hold!.until);
    }
  }

  /** `me`'s container stopped, where it runs, and then the hold let go. */
  async stop(state: State): Promise<State> {
    if (state.up) {
      await step(`stop ${this.me}`, { writes: ["containers"] });
      this.world.containers[this.me] = "stopped";
      await this.getAndUpdate((was) => [null, was && released(was, this.me)]);
    }
    return { up: false, until: 0 };
  }

  /** A take as `rules.ts` gives it: the hold where it was taken, else `false`. */
  taken() {
    return this.getAndUpdate((was) => {
      const [yes, hold] = take(was, this.me, this.epoch, this.now());
      return yes ? [hold, hold] : [null, was];
    });
  }
}

type State = { up: boolean; until: number };

/** One server's minutes: `named` says whether the edge names it, minute by minute. `up` is whether its GreptimeDB runs as it starts, its hold renewed just then. */
const server = (me: string, epoch: number, named: boolean[], skew: number, up: boolean) => async (world: World) => {
  const s = new Server(world, me, epoch, skew);
  let state: State = { up, until: up ? s.now() + LEASE : 0 };
  for (const isNamed of named) {
    if (!isNamed) state = await s.stop(state);
    else {
      const got = await s.taken();
      if (got === "lost") state = holds({ by: me, until: state.until }, me, s.now()) ? state : await s.stop(state);
      else if (got?.by === me) {
        const wasUp = state.up;
        await s.started();
        let until = got.until;
        if (!wasUp) {
          const again = await s.taken();
          if (again && again !== "lost") until = again.until;
        }
        state = { up: true, until };
      } else state = await s.stop(state);
    }
    await step("a minute passes", { writes: ["clock"] });
    clock.jump(60_000);
  }
  return state;
};

/** a runs GreptimeDB, its hold renewed just now. */
const held = async (): Promise<World> => ({
  blob: { by: "a", epoch: 1, until: Date.now() + LEASE },
  tag: 0,
  containers: { a: mono() + LEASE },
  overlap: null,
});

const b = server("b", 2, [true, true, true, true, true], 20_000, false);
const always: Scenario<World>["always"] = ({ world }) => world.overlap;

export const scenarios: Scenario<World>[] = [
  { name: "the edge names b; a hears it at once", world: held, requests: { a: server("a", 1, [false], 0, true), b }, crashes: 1, loses: 1, always },
  { name: "the edge names b; a hears it only after its next minute, and keeps it up then", world: held, requests: { a: server("a", 1, [true, false], 0, true), b }, crashes: 1, loses: 1, always },
  { name: "the edge names b; a never hears it, as one cut off from the edge, and loses the bucket's answer", world: held, requests: { a: server("a", 1, [true, true, true], 0, true), b }, loses: 1, always },
];
