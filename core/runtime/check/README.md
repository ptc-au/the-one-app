# Deploy checks (`core/runtime/check`)

Every app deploy runs `bun core/runtime/check/check.ts <app-dir> [--untrusted]`, which runs the AST lint rules and strict `tsgo` (`typescript@7.0.2`) with `tsconfig.app.json`.

| # | Rule | Checked by | What it enforces |
|---|---|---|---|
| 1 | `exposed-needs-description` | Type + Lint | Every `query`/`mutation` without `internal: true`, and every route file in `client/routes/**/*.tsx`, must have a non-empty `description`. |
| 2 | `screen-calls-exposed` | Lint | Anything a `client/` file imports from `server/` must be an exposed `query` or `mutation` (`internal: true` and raw helpers are refused). |
| 3 | `placement-bindings` | Type + Lint | `placement: "device"` refuses server-only bindings (`AI`, `NOTIFY`, `EVENTS`, `HOOKS`, `TABLE`, `PROGRAM`, `CONTAINERS`, `BUCKET`, `SECRETS`, `DEVICES`, `WEBHOOKS`, `TELEMETRY`); `placement: "server"` refuses device-only bindings (`VISION`, `DEVICE`). |
| 4 | `untrusted-permissions` | Lint | With `--untrusted`: server placement only, no privileged host bindings (`PROGRAM`, `CONTAINERS`, `BUCKET`, `SECRETS`, `DEVICES`, `TABLE`, `TELEMETRY`), and every `env.APPS.call`, `env.FETCH`, `env.AI`, and `env.NOTIFY` call must match a declared entry in `permissions`. |
| 5 | `idempotent-second-write` | Lint | Any handler writing to two or more databases/stores (`env.DB`, `env.APPS.call`, `env.BLOBS`, `env.BUCKET`, `env.ACTORS`) must make the second and later writes idempotent (`env.DB.idempotent`, `{ idempotencyKey }`, `{ ifNoneMatch: "*" }`, or `idempotent: true` on the mutation). |
| 6 | `runtime-subset` | Lint | In `server/`: no Node/Deno imports or globals (`node:*`, `fs`, `net`, `child_process`, `Deno`, `process`, `require`), and no mutable module-level state (`let`/`var`, unfrozen literals, `/g`/`/y` regexes). |
| 7 | `strict-tsgo` | Type (`tsgo`) | `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `noImplicitReturns`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `isolatedModules`, `noEmit`. |
