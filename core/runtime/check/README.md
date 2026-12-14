# Deploy check (`core/runtime/check`)

Every deploy runs `bun core/runtime/check/check.ts <app-dir>` on the app's folder (with `--untrusted` for an app that isn't
trusted) once its packages are installed, in the build step `core/edge/deploy/job/job.ts`, which the CLI, a release and the network's build sandbox all
use. The edge doesn't take a client's word for an app that isn't trusted: it builds that one again in its sandbox from the source it was sent, and drops the client's build. An app that fails it isn't built: the deploy is refused with what the check printed. By hand, after `bun install`
here, it's the same command, with the paths in what it prints relative to the app's folder.

Strict `tsgo` (`tsconfig.app.json`, with `one` and the UI library's page types) checks what the types say: an exposed
query or mutation has a `description`, and server code has the Web APIs of a Worker (with the runtime's Base64 methods on
`Uint8Array`) and no Node or Deno API. The rules in `check.ts` are what types can't say:

| Rule | What it refuses |
|---|---|
| `module-state` | A top-level `let` or `var` in `server/`: state every call in an isolate shares. |
| `route-description` | A file in `client/routes/` without `export const description`: each route is an MCP Apps tool. |
| `route-tool` | A route's `export const tool` naming something that isn't an exposed query or mutation of the app. |
| `screen-calls-exposed` | A screen importing from `server/` anything but an exposed query or mutation. |
| `untrusted-permissions` | With `--untrusted`: a device's binding, `env.PROGRAM` or `env.DEVICES`, or an `env.AI`, `env.NOTIFY`, `env.APPS.call` or `env.FETCH` its `permissions` don't cover. |
