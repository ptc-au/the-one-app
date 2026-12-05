# Deploy check (`core/runtime/check`)

A deploy runs `bun core/runtime/check/check.ts <app-dir> [--untrusted]` (after `bun install` here and in `core/ui`).

Strict `tsgo` (`tsconfig.app.json`, with `one` and the UI library's page types) checks what the types say: an exposed
query or mutation has a `description`, a `placement: "device"` function uses no server binding, and server code has
the Web APIs of a Worker and no Node or Deno API. The rules in `check.ts` are what types can't say:

| Rule | What it refuses |
|---|---|
| `module-state` | A top-level `let` or `var` in `server/`: state every call in an isolate shares. |
| `route-description` | A file in `client/routes/` without `export const description`: each route is an MCP Apps tool. |
| `route-tool` | A route's `export const tool` naming something that isn't an exposed query or mutation of the app. |
| `screen-calls-exposed` | A screen importing from `server/` anything but an exposed query or mutation. |
| `untrusted-permissions` | With `--untrusted`: device placement, `env.PROGRAM` or `env.DEVICES`, or an `env.AI`, `env.NOTIFY`, `env.APPS.call` or `env.FETCH` its `permissions` don't cover. |
