// Sandbox: the wall an untrusted app runs behind. The runtime makes it itself (`core/runtime/src/untrusted.rs`): each
// untrusted app runs in an isolate of its own, in a process of its own, under bubblewrap with no network and nothing of the
// machine's to write, and reaches only what its functions' `permissions` name. So this app starts nothing. It says, on each
// server, whether the machine can make that wall, so an owner reads what a server lacks before an untrusted app fails to start there.
import { defineApp, query, type Env } from "one";

export const app = defineApp({
  name: "sandbox",
  title: "Sandbox",
  subtitle: "Apps you don't know, kept apart",
  about: "Runs apps you don't fully trust walled off from your machines, with only what you let them have.",
  category: "Admin",
  icon: "icon.svg",
  own: "network",
});

export const wall = query({
  internal: true,
  description:
    "Says on each of the network's servers whether its machine can make the wall untrusted apps run behind (a process of its own under bubblewrap, with no network, none of the machine's files and only the tools and hosts its permissions name), and what it lacks if not",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      servers: {
        type: "array",
        items: {
          type: "object",
          properties: {
            server: { type: "string", description: "The server's key" },
            lacks: { type: ["string", "null"], description: "What its machine lacks to make the wall, or null if it has what it needs" },
          },
          required: ["server", "lacks"],
        },
      },
    },
    required: ["servers"],
  },
  placement: "server",
  async handler(_args, env: Env<"NETWORK" | "RUNTIME">) {
    const servers = await env.NETWORK.servers();
    return { servers: await Promise.all(servers.map((one) => env.RUNTIME.wall(one.key))) };
  },
});
