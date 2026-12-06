---
name: building-apps
description: Read before making or changing an app on the V8 runtime. Examples first, covering queries, mutations, the database Actor, bindings, screens, and the deploy check.
---

An app is a folder of TypeScript: `server/` for what it does and `client/routes/` for its screens. Its words are its
ecosystems': Convex's `query` and `mutation`, a Durable Object's storage and `alarm()`, Workers' `env` bindings,
`Request` and `Response`, SolidStart's file routes, MCP's tools. Every bit of I/O goes through `env` or `ctx`, and time
and random values come from the Web APIs (`Date.now()`, `crypto`, timers), all recorded by the runtime, so replay and
the model checker control them.

The types are the reference: `core/runtime/types/one.d.ts`. Examples: `core/runtime/examples/` (Gmail, Agent Board,
Claims).

## Quick start

```ts
// server/index.ts
import { defineApp, mutation, query, type Env } from "one";

export const app = defineApp({
  name: "greetings",
  title: "Greetings",
  subtitle: "Who said hello",
  about: "Counts the hellos each person got.",
  category: "Utilities",
  icon: "icon.svg",
  migrations: ["create table greetings (name text primary key, count integer not null)"],
});

export const count = query({
  description: "How many times someone has been greeted.",
  args: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  handler(args, env: Env<"DB">) {
    const row = env.DB.sql.exec<{ count: number }>("select count from greetings where name = ?", args.name).toArray()[0];
    return { name: args.name, count: row?.count ?? 0 };
  },
});

export const greet = mutation({
  description: "Greets someone.",
  args: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  handler(args, env: Env<"DB">) {
    env.DB.sql.exec(
      "insert into greetings values (?, 1) on conflict(name) do update set count = count + 1",
      args.name,
    );
    return { greeting: `Hello, ${args.name}!` };
  },
});
```

- `args` is JSON Schema, MCP's `inputSchema`; the handler's `args` type is inferred from it.
- Every exported query and mutation is an MCP tool and needs a `description`. `internal: true` is for tiny helpers;
  anything a screen calls is exposed.
- A function names the bindings it uses on its `env` (`env: Env<"DB" | "AI">`), and a deploy reads them. An `env`
  without a type has none.
- A query's answers are kept on clients and asked again when a mutation writes what it read; `changes` on a mutation
  narrows which, and `ctx.changed()` says so where no write to `env.DB` does (an outside service changed).

## The database is an Actor

Each subject with data (a person, a group, the network for an `own: "network"` app) has one SQLite database, held by
one runtime at a time. `env.DB` is its Durable Object storage: `sql.exec`, `transactionSync`, and its alarm. A call's
writes up to its first `await` commit together. `migrations` run once each, in order.

For a timer, or RPC methods over the same SQLite, the app extends `Actor` and names the class:

```ts
export class Board extends Actor<Env<"EVENTS">> {
  override async alarm() {
    const due = this.ctx.storage.sql.exec<{ id: string; channel: string; body: string }>(
      "select id, channel, body from schedules where next_at <= ?", Date.now(),
    ).toArray();
    for (const row of due) {
      this.ctx.storage.sql.exec("delete from schedules where id = ?", row.id);
      await this.env.EVENTS.emit("message_posted", { channel: row.channel, text: row.body });
    }
    const next = this.ctx.storage.sql.exec<{ at: number | null }>("select min(next_at) as at from schedules").one().at;
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }
}

export const app = defineApp({ /* ... */ database: Board });
```

A mutation sets the alarm with `await env.DB.setAlarm(at)`, and reaches the class's own methods with
`env: Env<"DB", Board>`.

## Bindings

| Binding | What it is |
|---|---|
| `DB` | The database (above). |
| `BLOBS` | The subject's artifact of this app, with an R2 bucket's API (`get`, `put`, `head`, `list`, `delete`); `create` and `open` reach other artifacts. |
| `FETCH` | `fetch`. With `{ vault: "<item>" }` the edge adds that Vault item's secret or OAuth token, so code never sees it. |
| `IMAGES` | Native image and PDF rasterizer, following Workers' Images binding: `info(source)` (dimensions or PDF pages' `typed`), `input(source, { page?, render? }).transform(...).draw(...).output({ format, quality })`, and `pdf(pages)` to join JPEGs into one PDF. |
| `APPS` | `call(app, tool, args)` another app's query or mutation, as the same subject. |
| `ASSETS` | The files deployed with the app, as Workers' static assets: `fetch(path)`. |
| `AI` | Workers AI's `run(model, { messages })`, through the network's AI Gateway. Servers only. |
| `NOTIFY`, `EVENTS`, `HOOKS` | Notifications, the app's events, and the hooks it offers. Servers only. |
| `PROGRAM`, `DEVICES`, `WEBHOOKS` | Programs on the server, the subject's devices, and addresses outside services post to. Servers only. |
| `NETWORK` | The network's address, servers, program name (`one` / `ptc`), and first owner. Servers only. |

A tool runs where its bindings are, so there's nothing to set. If the runtime that's calling it has all of them, it runs
there. Else if one device has all of them, it runs on that device. Else it runs on the active server. A device has
`FETCH`, `APPS` and `ASSETS` (a tool with only these, or nothing, runs on its caller's device where that has a
runtime: the One App, `one`; a browser has none, so its calls run on the server), its own `CHROME`, `DESKTOP`,
`ACCESSIBILITY`, `SHELL`, `FILES`, `MCP`, `INSPECTOR` and `DEVICE`, and `BLOBS` through its server. Any other binding
is the server's, and a tool using one runs there. Databases stay on the active server: a client's speed comes from its
query cache and optimistic mutations.

## Bytes

Big bytes stay in the host. A blob's `body`, a `fetch` response's body, an `IMAGES` output's `image()`/`response()`, and an asset's are host streams: pass them on (to `put`, to `FETCH`, to `IMAGES`, or in a `Response`) and they never enter V8. A tool that answers a file returns a `Response`:

```ts
const blob = await env.BLOBS.get(args.key);
if (!blob) throw new RefusedError(`No file ${args.key}.`);
return new Response(blob.body, { headers: { "content-type": blob.httpMetadata?.contentType ?? "application/octet-stream" } });
```

## Heavy work

A step that runs past 50 ms without an `await` is stopped so other calls on the thread stay fast. Offload heavy pure
CPU work with the Web's `Worker` (`postMessage` / `onmessage`, plain data in and out):

```ts
const worker = new Worker(new URL("./heavy.ts", import.meta.url), { type: "module" });
const result = await new Promise((resolve, reject) => {
  worker.onmessage = (e) => resolve(e.data);
  worker.onerror = (e) => reject(new Error(e.message));
  worker.postMessage(input);
});
worker.terminate();
```

A worker runs on the host's worker pool (no bindings, clock or randomness) and is killed if its caller is killed.

## Callers, schedules, events and hooks

Every call carries `ctx.subject` and `ctx.caller` (a person, a sharing link, or housekeeping); nothing hides in
process state. `byLink: true` lets a sharing link's holder call a function.

`schedule({ cron })`, `onEvent({ event })`, `onHook({ hook })` and `webhook({ name })` run on servers. One without
`permissions` runs once for each subject with data, as that subject. One with `permissions` is housekeeping: it runs
once, with no subject, and the network's owners see what it may reach.

An untrusted app runs on servers only, in its own process, and reaches only what its functions' `permissions` declare.

## Screens

Each file in `client/routes/` is a SolidStart file route and an MCP Apps tool. It exports `description`, `args` for
its `[param]`s and inputs, and its component. It draws with the UI library (`ui`), reads with an async `createMemo`
(or an optimistic store over the query), and writes with Solid's `action`, a generator:

```tsx
// client/routes/[name].tsx
import { action, createOptimisticStore, refresh } from "solid-js";
import type { RouteSectionProps } from "one";
import { Button, Screen, Text } from "ui";
import { count, greet } from "../../server/index.ts";

export const description = "Someone's greetings, and a button to greet them";
export const args = { type: "object", properties: { name: { type: "string" } }, required: ["name"] } as const;

export default function Greeting(props: RouteSectionProps<typeof args>) {
  const [shown, setShown] = createOptimisticStore(() => count({ name: props.params.name }), { name: props.params.name, count: 0 });
  const sayHello = action(async function* () {
    setShown((s) => { s.count += 1; }); // the guess, until the action settles
    await greet({ name: props.params.name });
    yield;
    refresh(shown);
  });
  return (
    <Screen heading={props.params.name}>
      <Text>{`Greeted ${shown.count} times`}</Text>
      <Button onPress={() => sayHello()}>Greet</Button>
    </Screen>
  );
}
```

A route that is the screen of one of the app's own queries or mutations says so with `export const tool = "inbox"`:
the tool keeps its name and its answer is what the screen shows. Without it a route is a tool of its own, named by its
path.

A screen goes to another by its path, `navigate("/claims/c_123")` from `ui`, as SolidStart's `useNavigate()` does, and
Back goes back. A route opened again with other params starts again from them.

A list beside its item is a layout route: `client/routes/receipts.tsx` draws the list and `props.children`, where
`client/routes/receipts/[id].tsx` goes.

## The deploy check

```sh
bun core/runtime/check/check.ts <app-dir> [--untrusted]
```

Strict tsgo against these types and the UI library's, and the few rules types can't say
(`core/runtime/check/README.md`).

## Model checks

What keeps state over time is checked in every interleaving its environment allows, by the model checker
(`tooling/explore/explore.ts`), with the app on the real runtime (`tooling/explore/runtime.ts`, as Miniflare runs
workerd): its code, database and actors are real, and every binding the server would answer is a step the model
checker chooses, answered by the scenario.

```sh
bun tooling/explore/explore.ts apps/vault/checks/expire.ts
```

`apps/vault/checks/` is the example: `world.ts` answers the bindings, each scenario's requests call tools
(`rt.call`), and `after` rings an alarm (`rt.alarm`) and reads the database (`rt.sql`).

A binding's answer is named by what it is (`apps.call`, `blobs.put`, `secrets.seal`, `fetch`; a timer is `sleep`) and
handed its arguments and who asked; what it throws, the code hears. An answer may say what it reads and writes
(`touches`), so two steps that touch nothing of each other's are run in one order only; one that doesn't touches
everything. `tooling/explore/bucket.ts` answers `env.ARTIFACTS` so. The environment's assumptions the checks keep to
are in `checks/assumptions`.
