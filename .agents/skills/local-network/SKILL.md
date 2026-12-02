---
name: local-network
description: Use to run a whole network of your own on this machine, to try a change, call its tools as different users, or open the app against it, without touching the owner's live network.
---

    tooling/network start <folder> [--standby | --standby-from <checkout>] [--owner <name>] [--live-edge]
    tooling/network stop <folder>
    tooling/network restart <folder> [the same flags]
    tooling/network pages|google|allow|freeze|unfreeze|suspend|resume|gap <folder> ...

Its header says what each flag does. `start` returns once the network answers, printing `READY <address>` and how to
use it, or at once with why it failed and exit status 1; it prints how long each part took, and `network.log` in
the folder has the rest. Don't wait for a start with `sleep` or a log's last line: a command that returns is ready.
`stop` returns once everything is stopped, and clears what a `kill -9` left; start it again straight after. It builds what isn't built (the UI library, then the server's `mix compile` as it
starts, which builds the Rust workspace's debug build with `cargo build`), starts the server, and prints how to use it once it's
running. A worktree's first build starts from a copy of the build of a worktree beside it (`tooling/copy-build`, which
`tooling/network` and `mix compile` run; run it yourself before a first `cargo`), so its first network builds only what
differs, its own crates incrementally (`tooling/rustc-wrapper`, which this machine's `~/.cargo/config.toml` sets), and starts in about 45 s on the shared Linux machine. In it, a new folder starts in 35 to 45 s and a stopped one again in about 13, and a stop takes 1 s (1 Dec, a machine at load 40 to 55).
Put the folder in your scratch folder. Without `start`, it runs in the foreground, as `docker compose up` does.

On Linux each server is run by `one serve run`, as a live server's machine runs it, from `<folder>/<server>-device`
(that machine's `one` home, whose record names this checkout's code as its build), and it's running once `one` says
READY=1, as systemd waits for: so a change to what `one serve run` and the server say to each other, or to what a
start reads, shows here first (2 Dec: a restart that hung on the live servers hangs here too). A checkout given to
`--standby-from` has to be one from after that.

## The fastest loop

- An app, One Core's Elixir, the UI library (`core/ui`) or any Rust changed: just call a tool, or reload the app's
  page. Before a client's request, the network's code reloader (`tooling/code_reloader.exs`) loads what changed into
  every server, as Phoenix's code reloader does: One Core's changed modules, the Rust workspace built again (`one`
  and app NIFs), the UI library built again and served, and an app deployed as `one deploy --files-from` deploys
  it. A build error is that request's error, saying so. A changed One Core NIF is loaded as a new build beside the one before.
  What only a start builds (a supervisor's children) stays as it was until then.
- The client's page (`clients/app/page`, `clients/web`), or the pages of an app's edge function (the sign-in page,
  Privacy, Downloads): `tooling/network pages <folder>` builds them again in the running edge in about 2 s. A Worker's
  code (`core/edge/`, an app's `edge/`) is the edge changed: start it with `--live`, and `wrangler dev` builds each
  Worker again as it's saved. Without it, the edge runs its Workers bundled as they're deployed, which saves about
  110 MB, and a change to one takes a restart.
- The deps or the config changed, or a request says to: `tooling/network restart <folder>`.
- A commit, or a rebase that moves it, builds `one` again once (about 5 s, only that crate and its link): a build is named by its commit, in `clients/one`.

## Acting as someone

    export ONE_HOME=<folder>/client ONE_AS=owner
    target/debug/one permissions group --name family
    ONE_AS=alice target/debug/one permissions groups
    ONE_SUBJECT=network target/debug/one deploy --name <app> --files-from apps/<app>

Always set `ONE_HOME`: without it, the installed `one` is the owner's live client on the live network, and a debug
build (yours) is a client of its own that's on no network. `<folder>/client` is `owner`'s device, signed in at the
network's address as any device is; `ONE_AS` picks the user it acts as, which a server of a network being built
believes; `ONE_SUBJECT=groups/<name>` or `ONE_SUBJECT=network` runs a call for a group or the network.

`owner`, `alice` and `bob` start with their encryption set up, their keys on `<folder>/client`'s device, so the
Vault opens at once in `one` and in the app run with that home. Anyone else is set up as a passkey would, from that
device: `ONE_PROGRAM=target/debug/one ONE_AS=<name> bun tooling/keys.ts setup`. To try the passkey itself, a headless Chromium with
a CDP virtual authenticator that has PRF joins by `one sign-in invite`'s link (type a name in its field first, which
is drawn: click it, then type) and opens `unlock_with_passkey`'s.

## A browser signed in

`<folder>/browser.json` is Playwright's storage state for a browser signed in as `owner`, made as the network starts,
with no passkey (`one sign-in browser`, which only a network being built answers). Load it and open the address:

    const context = await browser.newContext({ storageState: "<folder>/browser.json" })

`ONE_AS=alice one sign-in browser > alice.json` signs one in as anyone else. A new person sees Welcome first;
`one home-screen tip --name welcome --seen true` skips it. Chromium draws the page with WebGPU, so launch it with
`--enable-unsafe-webgpu --enable-gpu --use-angle=vulkan --ignore-gpu-blocklist`.

## Only the edge

A change to an edge page that asks no server (the sign-in page, the web client's files, an app's `edge/`) needs no
network: `cd core/edge && bun install --frozen-lockfile && bun edge.js dev --live --port <port> --persist-to <folder>`
runs the edge alone, in about 10 s. Stop it by its process group (`kill -- -<pgid>`): Wrangler's `workerd` outlives `bun`.

## Signing a device in

A device that isn't `<folder>/client` (a phone, the simulator, another client home) signs in at the network's
address, which it prints. Put `{"address": "<the address>"}` in its home's `network` file (or in its own resources: `clients/app/README.md`),
open it, and it shows a code. Then, as whoever it's to be, one step:

    ONE_AS=alice one sign-in approve --code WDJB-MJHT

The device asks every 5 s whether it's approved, and at once if its `one` is sent SIGUSR1 after the approval
(`kill -USR1 <its pid>`), as a push would tell a phone.

On a network being built anyone may be named, the owner too, with no `--owner` and no passkey. For an emulator,
`adb reverse tcp:<port> tcp:<port>` first, `adb shell run-as app.theone.client sh -c 'cat > network'` writes its
`network`, and `adb shell pm grant app.theone.client android.permission.POST_NOTIFICATIONS` skips Android's question.
The app says its code in `adb logcat -s RustStdoutStderr`, as `this device's session: SignIn { … code: "…" }`. A
device's key is only ever handed over by a passkey (Unlock with Passkey), so to open the Vault there, use one there.

## Looking inside the server

Each server is an Erlang node: `iex --sname dbg-$$ --cookie $(cat <folder>/cookie) --remsh <node>` attaches, with the
node's name as `tooling/network` prints it. `:recon`, `:recon_trace` and `:observer_cli.start()` are there.

## A network path that's open one way

`--standby` gives two servers on this machine, each listening on the UDP port in its home's `port` file. To have one
reach the other only one way on an address, as a firewall or a Mac's local network privacy does, drop that direction
with `sudo iptables -I OUTPUT -p udp --sport <from's port> --dport <to's port> -d <address> -j DROP` (the relay is
TCP, so it's untouched), and remove it with `-D` in place of `-I` when you're done: the machine is shared.

## Faults

What a person's network meets, one server at a time, while the tools you're checking run: with `--standby`, make
the fault in `standby` and call tools as the client does, which asks `server`. Each must answer from the servers
that do, naming the one that didn't in `failed`, or fail fast saying why; never hang or answer nothing. A device's
app is faulted the same way, by its own PID.

- Frozen, as a machine asleep: `tooling/network freeze <folder> standby`, and `unfreeze` after. Its connections go
  silent and are given up in 4 s (`SILENT`, `core/client/src/transport.rs`), so a frozen one is the easy case.
- Stuck, as a server that's connected and says it's still running, but never answers: `tooling/network suspend <folder>
  standby` (its apps' process, `:sys.suspend(OneCore.Apps)`), and `resume` after. Nothing below the app gives up on
  that, so only a deadline does: this is the one that hangs.
- Slow: `cpulimit -p $(cat <folder>/standby.pid) -l 2` (apt's or Homebrew's `cpulimit`), which stops and continues
  it, and leaves it stopped if it's killed, so `kill -CONT` it after.
- Packets dropped: the UDP of its port (`<folder>/standby/port`), both ways, as under A network path that's open one
  way; its relay, over TCP, still carries it.
- Behind a firewall with a far relay, as a laptop after it wakes: it answers the relay, and the edge reaches it, but
  the other servers can't in time. Drop every UDP port it listens on (`ss -uanp`, by its PID), and delay its relay
  connection 1.5 s each way with netem on `lo` for that connection's port alone (a `prio` qdisc with a `u32` filter
  on `sport` and `dport`).
- The edge gone for a few seconds, as while it's deployed: `tooling/network gap <folder> 8`. Every connection to the
  network's address is reset and a new one is refused (a `connection refused`, as a deploy gives) until it's over, then
  the servers' relay connections are made again. The address is `tooling/gateway.ts`, which passes each connection on
  to the edge (`edge_port` in `<folder>/edge.env`), so no restart of the edge is needed. Calls made by a client that
  reaches a server directly keep working in it; what goes through the edge, and a server finding the relay again,
  doesn't until it's back.
- A server of another build, or of a protocol the others don't speak: `--standby-from <checkout>` is `--standby` with
  the second server running that checkout, a `git worktree add --detach <path> <commit>` of an older commit, or of this
  one with `core/protocol.json` changed (`{ "oldest": 6, "newest": 6 }`). It's built from a copy of this build as a
  worktree's is (`tooling/copy-build`), and the code reloader doesn't load this checkout into it. Servers of ranges
  that don't overlap say so (`server speaks protocol 1 to 5 and standby 6, so they don't talk until one is updated`) and
  ask each other nothing; `ONE_HOME=<folder>/only-standby` asks it alone, which answers that what asked is older.
  Joins last, after the people's keys are made: one of a protocol the others don't speak can't be handed any.
- Its relay connection lost: the relay connection is the one to the network's address (`gateway` in `<folder>/edge.env`)
  with the most `segs_out` in `ss -tnpi`. Reset it with `ss -K` on that port, or drop it silently, as a sleep or a
  network change does, with iptables `DROP` on `lo` for its port both ways. A new `GET /relay` in `edge.log` is it
  connecting again: within seconds of a reset, and of a silent drop once its pings go unanswered.

## Outside services

A network's apps reach Google, GitHub and AI models, which a local network can't sign in to. They're emulators here
(emulate, https://emulate.dev, and `tooling/emulate/google-chat.ts` and `google-workspace.ts` for what it has none of), started by
`tooling/network` and told in `<folder>/outside.json`: its `rewrite` maps the address an app calls
(`https://gmail.googleapis.com/`) to its emulator's, which the server sends the request to as every one of them
leaves (`Network.Outside`, a Req plugin in `tooling/network.ex`, so no app changes), and its `emulators` says where each
is. Their state starts empty each time the network starts.

| Emulated | What answers |
|---|---|
| Google sign-in, Gmail, Drive, Calendar's calendars | emulate's `google` |
| Docs, Sheets, Slides, Calendar's events, Gmail's profile | `google-workspace.ts`, stateful: a document is its owner's alone (another user gets 403) and a file in their Drive. What its header says it takes is all it takes (no Sheets `batchUpdate`, no table in Docs, no repeats of a repeating event) |
| Google Chat, Workspace Events, the Pub/Sub push, a Chat app's service account token | `google-chat.ts`: a space, `spaces/AAAAteam`; a subscription lasts 4 hours; a message over 4,096 characters is refused |
| ai-gateway's `https://api.openai.com/v1` and `api.anthropic.com` | emulate's `ai`, which echoes the last message unless a rule says otherwise (`POST <ai>/_ai/rules`) |
| GitHub (`https://api.github.com/`) | emulate's `github` |

    tooling/network google <folder>

installs the Google apps, signs `owner`, `alice` and `bob` in to `owner@example.com`, `alice@example.com` and
`bob@example.com` (as a browser does, which picks the account on emulate's page), and sets the Chat app up, so
`board-google-chat map --space spaces/AAAAteam --channel <channel>` mirrors a Board channel.
`start` sets it up again by itself in a folder it ran in (`<folder>/google`), after a `restart` too, since the emulators
begin empty. A call to the emulated Google's API as a user, for what no tool does (a document's second tab, a Slides
deck to read), is its token, the user's name:

    curl -H 'authorization: Bearer owner' -d '{"requests":[{"addDocumentTab":{"tabProperties":{"title":"Notes"}}}]}' \
      "$(jq -r '.emulators["google-workspace"]' <folder>/outside.json)/v1/documents/<id>:batchUpdate"

An AI endpoint is a Vault item (`url` `https://api.openai.com/v1`, `api_key` anything, site `api.openai.com`), which
only a person's screen switches on for an app: `tooling/network allow <folder> <item> ai-gateway` is that, as the
signed-in browser.

The Chat emulator is told what to do over HTTP, at `jq -r '.emulators["google-chat"]' <folder>/outside.json`:

    POST /_chat/messages  {"space": "spaces/AAAAteam", "text": "..."}   a person writes: its watchers get the push
    POST /_chat/fault     {"down": true, "status": 503}                  every Chat and Workspace Events call fails
    POST /_chat/fault     {"ttl": 20}                                    subscriptions made or renewed now last 20 s
    POST /_chat/expire    {}                                             ends every subscription (a lapsed one)
    POST /_chat/forget    {}                                             forgets them, so a renewal answers 404
    GET  /_chat/state                                                    spaces, messages, subscriptions, pushes sent

Checked this way: Chat down and Board's outbox retrying once it's back; a message over 4,096 characters sent as two;
a lapsed subscription made again by `google-chat-app renew_subscriptions`, with what was said while it lapsed lost; a
person's message in Chat on the board. A browser opening a sign-in link goes to the real accounts.google.com: send
it to emulate's as `outside.json` says (`tooling/emulate/setup.ts`'s `signIn` is that, with no browser).

## Logs and stopping

Everything is in the folder: `server.log`, `reloader.log`, `edge.log` (and `standby.log` with that flag), the servers'
and the edge's state, and the client's home; but the bucket, which is one of the machine's bucket store's, kept in
`~/.local/state/one-networks` with its `bucket.log`, its bucket named in the folder's `edge.env`. Starting again in the
same folder carries on with what's there; a new network in a folder you emptied has a new bucket, and the old one is
removed. The store is started by the first network that needs it and stops once the last one has: never stop it
yourself, as other agents' networks are in it. It runs in a systemd scope of its own, so stopping the network that started it leaves it for the rest; if it's gone anyway, every network using it says `FAILED bucket stopped`, with what systemd logged for the store's scope (who stopped it, or the OOM killer), and ends. What its servers build of its apps (their entrypoints, compiled Elixir
and downloaded NIFs) is every server's on the machine, in `~/.cache/one_core` (`OneCore.BuildCache`), so a new network
beside another builds none of it again; it's safe to delete, and goes by itself once unused for a month.

Stop it with `tooling/network stop <folder>`, which stops all of it. Started again in the same folder it keeps its
ports, so a server installed with `one serve on` there reconnects by itself.

## Mistakes already made

- Starting a network with `--owner` and joining it with a virtual passkey just to approve a phone, or to see a page
  signed in: `browser.json` is signed in.
- Starting a whole network to work on an edge page that asks no server.
- Running `iex -S mix` in a fresh worktree, which has no deps: `mix deps.get` in `core/server/` first
  (`tooling/network` does it itself).
- Restarting the network to try a change to an app, rather than deploying it into the running one.
- Starting the app where there's no desktop without `dbus-run-session` (see `qa`'s Screens).
- Writing a fake Google, or Chat, or Pub/Sub, to try an app against: they're emulated here (Outside services).
- Setting `CARGO_TARGET_DIR`: `tooling/network` runs `target/debug/one` from the repo, and worktrees sharing one run
  each other's builds.
