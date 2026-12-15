// How the edge's Workers call a Durable Object: every call goes through `durable`.
import { env } from "cloudflare:workers";
import { timed } from "./trace.ts";

/**
 * How long a call to a Durable Object is tried again, in milliseconds. A deploy resets the objects on the code before
 * (`Error: Durable Object reset because its code was updated.`) and leaves them on it while they're busy, up to
 * `max_delay` in `wrangler.jsonc`. Cloudflare marks such an error `retryable` and has callers try again, on a new
 * stub, waiting longer each time, here up to a second, so a try comes soon after the switch. An `overloaded` one isn't
 * tried again, as the docs say. It's within what a server waits for an answer, 15 seconds.
 */
const SWITCH = 12_000;

/**
 * Where every object is made on its first call (`getByName`'s `locationHint`; an object never moves after that). The
 * networks' people are in Australia, and an object's first caller can be anywhere: cron runs in whatever colo
 * Cloudflare picks, and made Schedules in London and Dallas.
 */
const PLACE: DurableObjectLocationHint = "oc";

/**
 * The data centers of `PLACE`, as Cloudflare's status page groups them under Oceania (cloudflarestatus.com). An object in
 * one is near the network's people. Auckland counts: hint `oc` can pick it, so a move to get out of it could land there again.
 */
export const NEAR = new Set(["ADL", "AKL", "BNE", "CBR", "CHC", "HBA", "MEL", "NOU", "PER", "PPT", "SUV", "SYD", "WLG"]);

type Options = {
  /** Whether the call is safe to make twice, as one that reads, or that the object keeps once, is. `true` unless said. */
  repeat?: boolean;
};

/**
 * Whether `error` is Cloudflare's for a call whose connection to the object broke: the object was reset, restarted or
 * moved, so the call may not have reached it, or its answer didn't come back, which it marks `retryable`.
 */
export function transient(error: unknown): boolean {
  return (error as { retryable?: boolean } | null)?.retryable === true;
}

/**
 * Gives what `call` gives of the object `name` of `namespace`, tried again, with a new stub, for up to `SWITCH` where
 * its error is `retryable` and not `overloaded`, and the call is safe to repeat.
 */
export async function durable<T extends Rpc.DurableObjectBranded | undefined, R>(
  namespace: DurableObjectNamespace<T>,
  name: string,
  call: (stub: DurableObjectStub<T>) => Promise<R>,
  { repeat = true }: Options = {},
): Promise<R> {
  const until = Date.now() + SWITCH;
  let method = "call";
  // Records which method is called, for the span's name.
  const named = (stub: DurableObjectStub<T>) =>
    new Proxy(stub, {
      get(target, key) {
        const value = (target as Record<string | symbol, unknown>)[key];
        if (typeof value !== "function" || typeof key !== "string") return value;
        method = key;
        return (...args: unknown[]) => (target as unknown as Record<string, (...args: unknown[]) => unknown>)[key]!(...args);
      },
    });
  for (let wait = 250; ; wait = Math.min(wait * 2, 1_000)) {
    try {
      return await timed(() => `${bindingOf(namespace)} ${method}`, () => call(named(namespace.getByName(name, { locationHint: PLACE }))), { "one.object": name });
    } catch (error) {
      const { overloaded } = error as { overloaded?: boolean };
      if (!repeat || !transient(error) || overloaded || Date.now() + wait > until) throw error;
      console.log(JSON.stringify({ durable: "tried again", name, error: String(error) }));
      await scheduler.wait(wait);
    }
  }
}

const bindings = new WeakMap<object, string>();

/** The binding `namespace` is in the Worker's env, as `ACTORS`: the one that names an object as it does. */
function bindingOf(namespace: { idFromName(name: string): DurableObjectId }): string {
  let binding = bindings.get(namespace);
  if (binding === undefined) {
    const id = namespace.idFromName("network").toString();
    binding = Object.entries(env).find(([, value]) => typeof (value as Partial<DurableObjectNamespace>)?.idFromName === "function" && (value as DurableObjectNamespace).idFromName("network").toString() === id)?.[0] ?? "durable";
    bindings.set(namespace, binding);
  }
  return binding;
}

/**
 * The Durable Object name of generation `generation` of the Actor `actor` (`<app>/<name>`). An Actor that finds it lives
 * far from the network moves its data to the next generation, which is a new object made in `PLACE`, since an object
 * can't move once made. Generation 0 is the name as it was before Actors moved.
 */
export function actorObject(actor: string, generation: number): string {
  return generation === 0 ? actor : `${actor}#${generation}`;
}

/**
 * Each Actor's generation, as far as this isolate knows: from the Permissions object (`learnGenerations`), and from an
 * old object's `moved` answer, which covers a move that happened since. Generations only grow, so one never goes stale.
 */
const generations = new Map<string, number>();

/** The isolate's first read of the generations Permissions keeps, which every `callActor` waits for. */
let learning: Promise<void> | undefined;

/** Takes in the generations Permissions keeps (`actor id` to generation), so calls go to the newest object at once. */
export function learnGenerations(actors: Record<string, number>): void {
  for (const [id, generation] of Object.entries(actors)) if (generation > (generations.get(id) ?? 0)) generations.set(id, generation);
  learning ??= Promise.resolve();
}

/** What a moved Actor's old object answers in place of running a call: the generation that has its data now. */
export type Moved = { moved: number };

/**
 * `durable` for the Actor `<app>/<name>`: calls its newest generation this isolate knows of, and follows `moved`
 * answers to the next. Every call to an Actor goes through here.
 */
export async function callActor<R>(app: string, name: string, call: (stub: DurableObjectStub<import("./edge").AppActor>) => Promise<R>, options: Options = {}): Promise<R> {
  const id = `${app}/${name}`;
  // A request reads them with the access stamp, but an app's Actor calling another app runs in a request that was handed its stamp.
  learning ??= durable(env.PERMISSIONS, "network", (permissions) => permissions.stamp()).then(({ actors }) => learnGenerations(actors), (error) => {
    learning = undefined;
    throw error;
  });
  await learning;
  for (;;) {
    const answer = await durable(env.ACTORS, actorObject(id, generations.get(id) ?? 0), call, options);
    const moved = (answer as Partial<Moved> | null)?.moved;
    if (typeof moved !== "number") return answer;
    generations.set(id, moved);
  }
}
