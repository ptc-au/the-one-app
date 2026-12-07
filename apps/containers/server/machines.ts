// What every app that runs something on a person's own machines does the same way: Containers and Chrome find the
// machines that can run it, ask one, and stop what's gone unused. They import this beside their own code, as the Google
// apps import `google-account`'s, and so do Android Emulator and iPhone Simulator, which are in drevantonder/one-apps.
import { RefusedError, type Env, type JsonObject } from "one";

/** How long what a machine runs (a container, an emulator, a simulator) may go unused before it's stopped. */
export const IDLE_MS = 2 * 60 * 60 * 1000;

/** Why each machine that didn't answer couldn't, by its name: what it has is left out. */
export const failedSchema = {
  type: "object",
  additionalProperties: { type: "string" },
  description: "Why each machine that didn't answer couldn't, by its name: what it has is left out",
} as const;

export const said = (why: unknown) => (why instanceof Error ? why.message : String(why));

export interface Machine {
  readonly id: string;
  readonly name: string;
}

/** Asks a machine, its name first in what went wrong. */
export async function ask<T>(env: Env<"DEVICES">, machine: Machine, tool: string, args: JsonObject = {}, options?: { readonly direct?: boolean }): Promise<T> {
  try {
    return await env.DEVICES.call<T>(machine.id, tool, args, options);
  } catch (why) {
    if (why instanceof RefusedError) throw why;
    throw new RefusedError(`${machine.name}: ${said(why)}`);
  }
}

/** What a machine's app answers `about` with: what it lacks to run this (null if nothing), and anything else it says of itself. */
export interface About {
  readonly lacks: string | null;
}

export interface Machines<A extends About> {
  /** The machines that answered and lack nothing, each with what it said of itself. */
  readonly ready: (Machine & Omit<A, "lacks">)[];
  /** What each machine that answered lacks, by its name. */
  readonly lacks: Record<string, string>;
  /** Why each machine that didn't answer in time couldn't, by its name. */
  readonly failed: Record<string, string>;
  /** The machines that are off. */
  readonly off: Machine[];
}

/** The caller's machines of these systems, each asked its `about` together: one that doesn't answer in time has none. */
export async function machines<A extends About>(env: Env<"DEVICES">, systems: readonly string[]): Promise<Machines<A>> {
  const all = (await env.DEVICES.list()).filter((d) => systems.includes(d.os)).map((d) => ({ ...d, name: d.name ?? d.id }));
  const found: { ready: (Machine & Omit<A, "lacks">)[]; lacks: Record<string, string>; failed: Record<string, string>; off: Machine[] } = {
    ready: [],
    lacks: {},
    failed: {},
    off: all.filter((d) => !d.online).map((d) => ({ id: d.id, name: d.name })),
  };
  await Promise.all(
    all
      .filter((d) => d.online)
      .map(async (d) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const { lacks, ...about } = await Promise.race([
            env.DEVICES.call<A>(d.id, "about"),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("its app didn't answer")), 5000);
            }),
          ]);
          if (lacks === null) found.ready.push({ id: d.id, name: d.name, ...about });
          else found.lacks[d.name] = lacks;
        } catch (why) {
          found.failed[d.name] = said(why);
        } finally {
          clearTimeout(timer);
        }
      }),
  );
  return found;
}

/** Something a machine runs, as `stopUnused` reads it. */
export interface Running {
  readonly name: string;
  readonly state: string;
  readonly last_used: number;
  readonly machine: string;
  readonly machineName: string;
}

/** Stops each of `shown` that's running and has gone unused for `IDLE_MS`, with `stop`: which it stopped, and, in `failed`, why a machine's couldn't be. */
export async function stopUnused<T extends Running>(shown: readonly T[], failed: Record<string, string>, stop: (item: T, machine: Machine) => Promise<void>) {
  const stopped: { machine: string; name: string }[] = [];
  for (const item of shown) {
    if (item.state !== "running" || Date.now() - item.last_used <= IDLE_MS) continue;
    const machine = { id: item.machine, name: item.machineName };
    try {
      await stop(item, machine);
      stopped.push({ machine: machine.name, name: item.name });
    } catch (why) {
      failed[machine.name] = said(why);
    }
  }
  return { stopped, failed };
}
