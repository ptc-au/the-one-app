---
name: server-debug
description: Read when an app you deploy misbehaves on a live server and the network's telemetry (warnings and errors in GreptimeDB) doesn't say why, to read its debug logs, see its processes or trace a function as it runs, or to try a change to One Core's own code on one server without a release.
metadata:
  title: "Server Debug"
  subtitle: "Look inside a running app"
  about: "For developers: read an app's debug logs, see what it's running and trace it live on your servers, when it goes wrong and the error doesn't say why."
  category: Developer tools
---

Erlang's own ways of looking into a running app, for a server nothing attaches to as a node: Logger, observer_cli's
process list and `:recon_trace`. Start with the network's telemetry in SQL (the skill `greptimedb`): it keeps every call's span and every
warning and error. Reach for these when that isn't enough.

- `logs` follows what the app says to `Logger`, every level from debug up, which the network's telemetry doesn't keep. The first
  call starts following (`minutes`, `lines`) and answers what's said within `wait` seconds; call the app, then
  `logs` again for what it said. `stop` ends it early. Each call waits 25 seconds at most, so any MCP client's
  timeout holds.
- `processes` lists its processes as observer_cli does: memory, reductions, message queue and current function,
  the top `top` by `sort`, and the ETS tables they own. A queue that grows or memory that climbs is where to look.
- `trace` runs `:recon_trace.calls` on one `function` of a `module` (as the app wrote it: not One Core's own, `OneCore.…`), or all of the
  module's, for `calls` calls or `seconds`, showing each call's arguments and what it returned or raised. Call the
  app while it runs, from another shell or agent. Recon's limit counts everyone's calls, so a trace of a function
  that's called a lot stops early, and the server carries on. One trace runs on a server at a time.

Who may: an `editor` of the app, as for deploying it. You see only calls running for you, or for `subject`, a group or
the network you own, since what a call was given is its person's. Its processes kept between calls are shown where
everyone it's deployed for is `subject`. An app that says it's `sensitive` (Vault, Encryption, Sign-in) is never looked
into. For an untrusted app the same tools look inside its sandbox's VM on that server, which a call starts.

Each server runs its own calls: `server` names which to look on, by its machine's name; left out, it's one that
runs the app. The answer says which. A follow is on one server, and a client may ask another next time, so pass
the `server` the first answer names to each `logs` call after it, and call the app through that one too where
you can.

## Try One Core's own code on one server

Where a change to One Core's Elixir (`core/server/lib/…`) has to be tried on a device a local network can't be, a
server release is minutes each guess. `load` compiles the source you send and loads its modules on one `server`
alone, as IEx's `r/1` does in a node: the next call to them there runs your code, and no other server's does.

    one server-debug load --server surface --protocol "$(cat core/protocol.json)" \
      --files "$(jq -n --rawfile v core/server/lib/one_core/sandbox.ex '{"core/server/lib/one_core/sandbox.ex": $v}')"
    one server-debug reset --server surface

`reset` loads the release's own version of every module that differs, and a restart of the server does the same.
A module `load` added that the release hasn't stays loaded, unused, until a restart. Each `load` and `reset` is a
warning in the network's telemetry, saying who, which modules and which server.

Only the network's owners may. It refuses, loading nothing:

- source whose `core/protocol.json` isn't the range the server speaks (`--protocol`): a change to what crosses the wire
  raises `newest`, so source with another range would send and answer what the other servers and clients don't
  expect. It checks what the checkout says, so a wire change not marked there is the bug it always was;
- `OneCore.Protocol`, which holds that range, a file that isn't only `defmodule OneCore…`, and the apps' own modules
  (`OneCore.Apps.V<hash>`);
- a `server` that doesn't run Server Debug. A file that doesn't compile says why, and what was loaded before it stays
  until `reset`. Modules that read a file as they compile (`OneCore.Mcp`, `OneCore.Protocol`) can't be loaded.

On a network on your own machine (`tooling/network`), attach to the server with `iex --remsh` instead.
