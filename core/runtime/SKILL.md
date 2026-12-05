---
name: building-apps
description: Read before making or changing an app on the V8 runtime. Examples first, covering queries, mutations, Actors, bindings, placement, screens, and deploy checks.
---

An app is a folder of TypeScript files: `server/` for logic and `client/routes/` for screens. Every bit of I/O goes through `env` or `ctx`, recorded by the runtime so replay and the model checker control time, randomness, and every external answer.

Full type signatures: `core/runtime/types/one.d.ts`. Deploy checks: `core/runtime/check/README.md`.

## Quick start

```ts
// server/index.ts
import { query, mutation, type Env } from "one";

const SCHEMA = Object.freeze([
  "create table if not exists greetings (name text primary key, count integer not null)",
]);

export const count = query({
  description: "How many times someone has been greeted",
  args: {
    type: "object",
    properties: { name: { type: "string", description: "Who to look up" } },
    required: ["name"],
  },
  async handler(args, env: Env<"DB">) {
    const row = env.DB.sql.exec<{ count: number }>(
      "select count from greetings where name = ?",
      args.name,
    ).toArray()[0];
    return { name: args.name, count: row?.count ?? 0 };
  },
});

export const greet = mutation({
  description: "Greets someone and increments their count",
  args: {
    type: "object",
    properties: { name: { type: "string", description: "Who to greet" } },
    required: ["name"],
  },
  changes: ["count"],
  async handler(args, env: Env<"DB">) {
    const total = await env.DB.transaction(
      (sql) => {
        sql.exec(
          "insert into greetings (name, count) values (?, 1) on conflict(name) do update set count = count + 1",
          args.name,
        );
        return sql.exec<{ count: number }>("select count from greetings where name = ?", args.name).one().count;
      },
      { schema: SCHEMA },
    );
    return { greeting: `Hello, ${args.name}!`, count: total };
  },
});
```

- `args` is plain JSON Schema (MCP's `inputSchema`). TypeScript infers `args` inside `handler` from it with zero runtime dependencies.
- Every exported `query` and `mutation` is an MCP tool by default and requires a `description`. Use `internal: true` only for tiny helpers; anything a screen calls must be exposed.
- Declare bindings on `handler`'s `env` parameter (`env: Env<"DB" | "AI">`). Deploy reads them statically; unannotated `env` has no bindings.

## Actors (live state, SQLite, alarms)

Use an `Actor` (Cloudflare Durable Object surface) when state lives between calls, needs a timer (`setAlarm` / `alarm()`), or coordinates concurrent work. One holder runs per id; the runtime owns the lease.

```ts
// server/scheduler.ts
import { Actor, type Env } from "one";

export class BoardScheduler extends Actor<Env<"EVENTS">> {
  async schedulePost(channel: string, body: string, atMs: number) {
    this.ctx.storage.sql.exec(
      "insert into scheduled (channel, body, at_ms) values (?, ?, ?)",
      channel,
      body,
      atMs,
    );
    const next = await this.ctx.storage.getAlarm();
    if (next === null || atMs < next) await this.ctx.storage.setAlarm(atMs);
  }

  override async alarm() {
    const now = this.ctx.now();
    const due = this.ctx.storage.sql
      .exec<{ id: number; channel: string; body: string }>(
        "select id, channel, body from scheduled where at_ms <= ?",
        now,
      )
      .toArray();
    for (const row of due) {
      await this.env.EVENTS.emit("message_posted", { channel: row.channel, text: row.body });
      this.ctx.storage.sql.exec("delete from scheduled where id = ?", row.id);
    }
    const next = this.ctx.storage.sql.exec<{ at_ms: number }>("select min(at_ms) as at_ms from scheduled").toArray()[0];
    if (next?.at_ms != null) await this.ctx.storage.setAlarm(next.at_ms);
  }
}
```

Call an Actor's public RPC methods through `env.ACTORS.namespace(BoardScheduler).getByName(id)`.

## Placement and bindings

Set `placement` on any `query` or `mutation`:

- `"smart"` (default): runtime chooses device or server based on bindings and locality.
- `"device"`: runs on the person's device (phone or computer). Can use `DB` (local copy, queued writes), `BLOBS`, `FETCH`, `APPS`, `WASM`, `FILES`, `ACTORS`, and device-only `VISION` / `DEVICE`. Server-only bindings are refused at deploy.
- `"server"`: runs on a network server. Can use `AI`, `NOTIFY`, `EVENTS`, `HOOKS`, `TABLE`, `PROGRAM`, `CONTAINERS`, `BUCKET`, `SECRETS`, `DEVICES`, `WEBHOOKS`, `TELEMETRY`. Device-only bindings are refused at deploy.

Secrets stay out of app code:
- A person's secrets open on their own devices.
- Network and OAuth secrets are injected by the edge: `await env.FETCH("https://api.example.com/...", { vault: "google-account", account })`.

## Callers, subjects, and housekeeping

Every call carries `ctx.subject` (`users/<name>`, `groups/<name>`, `"network"`, `links/<id>`, or `null` for housekeeping) and `ctx.caller` explicitly. Nothing lives in hidden process state.

- **Sharing links**: set `byLink: true` on a query/mutation to allow link holders (`ctx.caller.kind === "link"`). Keep to what `env.BLOBS.reach(...)` allows.
- **Housekeeping**: `schedule({ every, description, permissions, handler })` runs with `ctx.subject === null` and `ctx.caller.kind === "housekeeping"`. Its `permissions` are listed to network owners.
- **Events & hooks**: `onEvent({ event, handler })` subscribes to `<app>.<event>` (at-least-once); `onHook({ hook, handler })` answers platform or app hooks (`reach`, `renamed`, `google-account.scopes`, `soft-delete.moved`); `webhook({ name, handler })` handles inbound HTTP webhooks.
- **Untrusted apps**: run on servers only, in their own OS process and V8 isolate behind the wall. Every `APPS.call`, `FETCH`, `AI`, or `NOTIFY` call must be covered by `permissions`.

## Screens (Solid 2.0 file routes as MCP Apps)

Each file in `client/routes/` is both a screen route (SolidStart conventions: `index.tsx`, `[id].tsx`, `channels/[channel].tsx`) and an MCP Apps tool. Export `description` (required), optional `args` (route `[param]`s are automatically required string args), and a default Solid 2.0 component.

- **Reads**: call exposed queries inside an async `createMemo`. The runtime keeps it live and fine-grained.
- **Writes**: wrap exposed mutations in Solid's `action()` with `createOptimisticStore` for instant UI updates and automatic rollback on failure.

```tsx
// client/routes/[name].tsx
import { createMemo, createOptimisticStore } from "solid-js";
import { action, type RouteProps } from "one";
import { Button, Screen, Text } from "ui";
import { count, greet } from "../../server/index.ts";

export const description = "Show and increment someone's greeting count";
export const args = {
  type: "object",
  properties: { name: { type: "string", description: "Who to show" } },
  required: ["name"],
} as const;

export default function GreetingScreen(props: RouteProps<typeof args>) {
  const [state, setState] = createOptimisticStore(async () => count({ name: props.params.name }), {
    name: props.params.name,
    count: 0,
  });
  const live = createMemo(() => count({ name: props.params.name }));

  const sayHello = action(async () => {
    setState((draft) => { draft.count += 1; });
    await greet({ name: props.params.name });
  });

  return (
    <Screen heading={props.params.name}>
      <Text>{`Greeted ${state.count} times (live: ${live()?.count ?? state.count})`}</Text>
      <Button loading={sayHello.pending()} onPress={() => sayHello()}>Greet</Button>
    </Screen>
  );
}
```

## Multi-database writes

When a mutation writes to two databases or calls another app's mutation after writing its own `env.DB`, make the second write idempotent so retries never double-apply:

```ts
await env.DB.transaction((sql) => { sql.exec("update claims set status = 'sending' where id = ?", args.id); });
await env.APPS.call("gmail", "send", { to: [finance], subject, body }, { idempotencyKey: `claim-send:${args.id}` });
```

## Checking before deploy

```sh
bun core/runtime/check/check.ts <app-dir>           # trusted app
bun core/runtime/check/check.ts <app-dir> --untrusted
```

This runs all lint rules (descriptions, screen exposure, placement bindings, untrusted permissions, idempotent second writes, no mutable module state) and strict `tsgo` (`typescript@7.0.2`).
