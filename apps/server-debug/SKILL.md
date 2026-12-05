---
name: server-debug
description: Read when an app you deploy misbehaves on a live server and the network's telemetry (warnings and errors in GreptimeDB) doesn't say why, to read its debug logs, see its isolates or trace a function as it runs.
metadata:
  title: "Server Debug"
  subtitle: "Look inside a running app"
  about: "For developers: read an app's debug logs, see what it's running and trace it live on your servers, when it goes wrong and the error doesn't say why."
  category: Developer tools
---

The runtime's own ways of looking into a running app. Start with the network's telemetry in SQL (the skill
`greptimedb`): it keeps every call's span and every warning and error. Reach for these when that isn't enough.

- `logs` follows what the app says to `console`, every level from debug up, which the network's telemetry doesn't
  keep. The first call starts following (`minutes`, `lines`) and answers what's said within `wait` seconds; call the
  app, then `logs` again for what it said. `stop` ends it early. Each call waits 25 seconds at most, so any MCP
  client's timeout holds.
- `processes` lists its isolates as observer_cli lists processes: memory, CPU time, calls in flight, turns waiting
  and the call running, the top `top` by `sort`, and the databases they hold. A queue that grows or memory that
  climbs is where to look.
- `trace` traces one exported `function` of a `module` file as the app wrote it (`server/index.ts`), or all of the
  file's, for `calls` calls or `seconds`, showing each call's arguments and what it returned or threw. Call the app
  while it runs, from another shell or agent. The limit counts everyone's calls, so a trace of a function that's
  called a lot stops early, and the app carries on.

Who may: an `editor` of the app, as for deploying it. You see only calls running for you, or for `subject`, a group
or the network you own, since what a call was given is its person's. An app that says it's `sensitive` (Vault,
Encryption, Sign-in) is never looked into.

Each server runs its own calls: `server` names which to look on, by its machine's name; left out, it's one that runs
the app. The answer says which. A follow is on one server, and a client may ask another next time, so pass the
`server` the first answer names to each `logs` call after it, and call the app through that one too where you can.

One Core's own code is Rust and no server loads it in place: try a change to it on a network on your own machine
(`tooling/network`).
