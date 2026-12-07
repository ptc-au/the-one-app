// The network's own services that run on Workers (all-Workers step 5), each a Durable Object class of its own, which a
// server passes a call of (`POST /network/service`), and whose data it moves in from the bucket (`/network/service/move`,
// `apps_move_data`). Servers still decide who may call what. `SERVICES` in `core/runtime/src/serve/workers.rs` lists the same.

import { durable } from "./durable.ts";

/** The services there are: the namespace of each one's Durable Objects, and which one a call is for. */
const SERVICES = {
  // One for each owner.
  encryption: { of: (env: Env) => env.ENCRYPTION, named: (call: { subject: string | null }) => call.subject ?? "network" },
  // One for the network.
  permissions: { of: (env: Env) => env.PERMISSIONS, named: () => "network" },
  "soft-delete": { of: (env: Env) => env.SOFT_DELETE, named: () => "network" },
  // One for each owner.
  vault: { of: (env: Env) => env.VAULT, named: (call: { subject: string | null }) => call.subject ?? "network" },
} as const;

export const isService = (name: string): name is keyof typeof SERVICES => name in SERVICES;

type Service = { run(call: unknown): Promise<unknown>; move(message: unknown): Promise<unknown> } & Rpc.DurableObjectBranded;

/**
 * A call of a service, or a message of a move of its database (`moving`): what the service answered, or, where it
 * couldn't be reached, an error said as its own would be. Not tried again: a mutation that ran once isn't run twice.
 */
export function service(env: Env, moving: boolean, call: { service: keyof typeof SERVICES; subject: string | null; message?: unknown }): Promise<unknown> {
  const { of, named } = SERVICES[call.service];
  return durable(of(env) as DurableObjectNamespace<Service>, named(call), (object) => (moving ? object.move(call.message) : object.run(call)), { repeat: false }).catch((error: Error) => ({
    error: JSON.stringify({ name: "Error", message: `${call.service} on Workers failed: ${error.message}` }),
    failed: error.message,
  }));
}
