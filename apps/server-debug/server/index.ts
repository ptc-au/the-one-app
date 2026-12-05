// Server Debug: the runtime's own ways of looking into an app as it runs on a live server, for whoever deploys it: its
// isolates and the calls in flight, what its calls say to `console` at every level, and a trace of one function. All
// of it is `env.RUNTIME`; this checks who may. Who may: an `editor` of the app, as for deploying it, and only on its
// calls for themselves, or for a group or the network they own: a trace and a log show what a call was given, which is
// someone's. An app that says it's `sensitive` is never looked into.
//
// What changed from the BEAM: `processes` are isolates (CPU time for reductions, `queued` for message_queue_len, the
// databases they hold for ETS tables), a trace names a `module` file and an exported `function` with no `arity`, and
// `load` and `reset` are gone: One Core's own code is Rust now, which no server loads in place.
import { defineApp, query, RefusedError, type CallContext, type Env, type Subject } from "one";

export const app = defineApp({
  name: "server-debug",
  title: "Server Debug",
  subtitle: "Look inside a running app",
  about: "For developers: read an app's debug logs, see what it's running and trace it live on your servers, when it goes wrong and the error doesn't say why.",
  category: "Developer tools",
  icon: "icon.svg",
  requires: { permissions: "to say who may look into an app" },
});

const common = {
  app: { type: "string", description: "The app, by the name you find it by: agent-memory" },
  subject: {
    type: "string",
    description: "Whose calls: yours if left out, or a group's or the network's you own (groups/family, network)",
  },
  server: {
    type: "string",
    description: "The server to look on, by its machine's name or its key. Left out, one that runs the app",
  },
} as const;

const looked = {
  app: { type: "string" },
  server: { type: "string", description: "The server it looked on, by its machine's name or its key" },
  for: { type: "string", description: "Whose calls" },
  build: {
    type: ["string", "null"],
    description: "The app's build that server has, running or only described there: its commit and generation, `<commit>.<generation>`",
  },
} as const;

const lines = (description: string) => ({ type: "array", items: { type: "string" }, description }) as const;

// The app `app` as whoever `subject` is finds it, if whoever asked may look into it.
async function target(args: { readonly app: string; readonly subject?: string }, env: Env<"RUNTIME" | "APPS">, ctx: CallContext) {
  if (ctx.caller.kind !== "person") throw new RefusedError("Only a person looks into an app");
  const actor = ctx.caller.user;
  const whose = (args.subject ?? actor) as Subject;
  // Another person's calls are never looked at, whoever owns the network: what they were given is theirs.
  const group = whose === "network" || whose.startsWith("groups/");
  if (!(whose === actor || (group && (await ctx.owns(whose)))))
    throw new RefusedError(`You look only at your own calls, or a group's or the network's you own, and ${whose} isn't one`);

  const found = await env.RUNTIME.app(args.app, whose);
  if (!found) throw new RefusedError(`${whose} has no app named ${args.app}`);
  const editor =
    found.artifact.startsWith(`${actor}/`) ||
    (await env.APPS.call<{ may: boolean }>("permissions", "check", { who: actor, relation: "editor", artifact: found.artifact })).may;
  if (!editor) throw new RefusedError(`You aren't an editor of ${args.app} (${found.artifact}): only whoever may deploy it looks into it`);
  if (found.sensitive)
    throw new RefusedError(`${args.app} is sensitive: what it's given and keeps are secrets, so nothing looks into it as it runs`);
  return { actor, whose, build: found.build };
}

const say = <T extends { readonly server: string }>(a: { readonly app: string }, t: { readonly whose: Subject; readonly build: string | null }, r: T) => ({
  ...r,
  app: a.app,
  for: t.whose,
  build: t.build,
});

export const processes = query({
  description:
    "An app's isolates on a server, as observer_cli lists processes: the top by memory, CPU or turns waiting, with each one's running call, and the databases they hold. Only those running your calls, and the app's own where it's deployed only for whoever `subject` is",
  args: {
    type: "object",
    required: ["app"],
    properties: {
      ...common,
      sort: { type: "string", enum: ["memory", "cpu", "queued"], description: "memory if left out" },
      top: { type: "integer", minimum: 1, maximum: 100, description: "How many: 20 if left out" },
    },
  },
  returns: {
    type: "object",
    required: ["app", "server", "for", "count", "isolates", "databases"],
    properties: {
      ...looked,
      count: { type: "integer", description: "How many isolates it has" },
      isolates: {
        type: "array",
        description: "The top ones",
        items: {
          type: "object",
          required: ["id", "memory", "cpu", "calls", "queued"],
          properties: {
            id: { type: "string" },
            name: { type: ["string", "null"], description: "The Actor class or module it runs" },
            memory: { type: "integer", description: "Heap, in bytes" },
            cpu: { type: "integer", description: "Milliseconds of CPU it has used" },
            calls: { type: "integer", description: "Calls in flight" },
            queued: { type: "integer", description: "Turns waiting behind them" },
            current_function: { type: ["string", "null"], description: "`<module>.<function>` of the call running" },
          },
        },
      },
      databases: {
        type: "array",
        description: "The databases they hold",
        items: {
          type: "object",
          required: ["subject", "holder", "size"],
          properties: {
            subject: { type: "string", description: "Whose it is" },
            holder: { type: "string", description: "The isolate that holds it" },
            size: { type: "integer", description: "In bytes" },
          },
        },
      },
    },
  },
  async handler(args, env: Env<"RUNTIME" | "APPS">, ctx) {
    const t = await target(args, env, ctx);
    const r = await env.RUNTIME.isolates({ app: args.app, subject: t.whose, server: args.server, sort: args.sort ?? "memory", top: args.top ?? 20 });
    return say(args, t, r);
  },
});

export const logs = query({
  description:
    "Follows what an app says to console, every level from debug up, as it runs your calls, for up to `minutes` or `lines`. The first call starts following; each call answers what was said since the last, waiting up to `wait` seconds for a first line. Call the app in between",
  args: {
    type: "object",
    required: ["app"],
    properties: {
      ...common,
      minutes: { type: "integer", minimum: 1, maximum: 60, description: "How long to follow: 10 if left out" },
      lines: { type: "integer", minimum: 1, maximum: 5000, description: "The most lines to hear: 1000 if left out" },
      wait: { type: "integer", minimum: 0, maximum: 25, description: "Seconds to wait for a line: 10 if left out" },
      stop: { type: "boolean", description: "Stops following" },
    },
  },
  returns: {
    type: "object",
    required: ["app", "server", "for", "lines", "ended"],
    properties: {
      ...looked,
      lines: lines("What was said since the last call"),
      ended: { type: ["string", "null"], description: "Why it stopped following, once it has" },
      until: { type: ["string", "null"], description: "When it stops following, in ISO 8601, while it follows" },
    },
  },
  async handler(args, env: Env<"RUNTIME" | "APPS">, ctx) {
    const t = await target(args, env, ctx);
    const r = await env.RUNTIME.follow({
      app: args.app,
      subject: t.whose,
      server: args.server,
      follower: t.actor,
      minutes: args.minutes ?? 10,
      lines: args.lines ?? 1000,
      wait: args.wait ?? 10,
      stop: args.stop,
    });
    return say(args, t, r);
  },
});

export const trace = query({
  description:
    "Traces a function of an app as your calls run it: what it was called with and what it returned or threw, for up to `calls` calls or `seconds`. Call the app while it runs. A trace of a function everyone calls often ends early at `calls`",
  args: {
    type: "object",
    required: ["app", "module"],
    properties: {
      ...common,
      module: { type: "string", description: "Its module, as the app wrote it: server/index.ts or server/hello.ts" },
      function: { type: "string", description: "Its exported function: all of the module's if left out" },
      calls: { type: "integer", minimum: 1, maximum: 100, description: "How many calls: 10 if left out" },
      seconds: { type: "integer", minimum: 1, maximum: 60, description: "How long: 20 if left out" },
    },
  },
  returns: {
    type: "object",
    required: ["app", "server", "for", "lines", "calls", "ended"],
    properties: {
      ...looked,
      lines: lines("Each call and what it returned or threw"),
      calls: { type: "integer", description: "How many of your calls ran it" },
      ended: { type: ["string", "null"], description: "Why the trace ended" },
    },
  },
  async handler(args, env: Env<"RUNTIME" | "APPS">, ctx) {
    const t = await target(args, env, ctx);
    const r = await env.RUNTIME.trace({
      app: args.app,
      subject: t.whose,
      server: args.server,
      module: args.module,
      function: args.function,
      calls: args.calls ?? 10,
      seconds: args.seconds ?? 20,
    });
    return say(args, t, r);
  },
});
