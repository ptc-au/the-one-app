---
name: release
description: Use once your change is on main, to put it live on the network by the smallest path it needs, or to see what is live. Whoever makes a change releases it.
---

Release from `main` as it is now, never an older commit, and only what your change touched: a release is made of parts
(a server's code and runtime, the edge, each client), and one whose inputs didn't change is left as it is, so it restarts
or deploys nothing.

Check `one builds` first: if the build for your part is from a commit that has yours, you're live and run nothing.
`tooling/release` checks the same before it builds, and builds nothing a build the network has already covers.

A release is part of your change: it isn't done until it's live.

## Running it

`tooling/release server` ends, with its exit status, once every server that's on runs a build with your changes
(`Live after 4 min 28 s: ...` is its last line), or after 25 minutes saying which server isn't and why. Run it in the
foreground, or with `run_in_background` and wait for it with your harness's own wait (`t3_background_wait`), and read
its last line: nothing else is needed to know it's live. Never wrap it in `timeout` (a release cut off while it
publishes was redone from the start, 24 Nov), never `tail -f` it into a `grep`, and run no loop over `one builds`.
Run it again if it was cut off: it picks up where it stopped and says what was done already. Every part a machine
builds is signed off (`tooling/signoff`: its files go to the release's draft and the commit gets the status
`signoff/<part>`), so a release one machine began, any other finishes by taking those files, and builds only what isn't
signed off. How it works is in
`tooling/release`'s header and, for how a network takes a build, `core/edge/updater/updater.ts`.

Run no `one update` for a release: each network's servers take the build by themselves, and the network's edge
deploys itself and its Cloudflare server once every one of them is on it (`core/edge/deployer/`), one deploy at a time. `bun
edge.js deploy` by hand is for a network's first deploy, and refused while the edge's own is under way. A version names a release and refuses
nothing: parts talk where their protocols overlap (`core/protocol.json`), so any release mixes with what's live.
`tooling/release` refuses a build that speaks no protocol a server, the edge or a device that talks with them does:
drop an old protocol only once none of them speaks only it.

| Changed | Release |
| --- | --- |
| One of this repo's apps (`apps/<name>/`) | `one deploy --name <name> --files-from apps/<name>` once it's on `main`, and `ptc deploy` the same where PTC runs it: seconds, and no server restarts. Every network takes it anyway with the next server build, whose active server deploys each of this repo's apps whose folder changed |
| An app of a network's own repo | `one deploy --name <name> --files-from apps/<name>`, from that repo. If someone else's newer change is live, rebase and deploy again, never `--force` |
| An app's program (`server/bin/`) | `tooling/programs`, then `tooling/publish-programs` once it's on `main` |
| An app's container image (`server/<folder>/Dockerfile` or what it copies) | `tooling/publish-images` once it's on `main`, so a network with no server that has Podman (PTC, on its Cloudflare server) deploys it; then the app's release as above |
| The server and the UI library (`core/runtime/`, `core/ui/`, the rest of `core/` but its edge) | `tooling/release server`: the network's servers restart |
| The edge (`core/edge/`, `clients/web/`, `clients/app/page/`, an app's `edge/`) | `tooling/release edge`: only the edge deploys, by itself, about a minute after it's published, and no server is built or restarts. `tooling/release` with no argument releases each part that changed |
| The network server's image (`core/edge/server-image/`), which a server release builds, with an edge of the same build to deploy it | `tooling/server-image`, once it's on `main` (`tooling/release server` runs it) |
| The desktop app or CLI (`core/client/`, `clients/`) | `tooling/release client` |
| A phone's app | `tooling/release client`; the iPhone's goes to TestFlight (the skill `iphone`), and a network's people get one at a milestone only, which Andre calls |
| Docs, `tooling/`, `.agents/` | Nothing |

## Secrets

Secrets are resolved through `varlock` from a repo's `.env.schema`: this repo's for build, signing and release, and each
network repo's for its `CLOUDFLARE_API_TOKEN`, which only a deploy by hand and the network's deployer hold, never a
server, and its Vault items (the skill `live-network`).

## What is live

- `one builds` gives the network's update (`network`), each server's `build` as `<version>+<count>.<commit>`, and the
  `edge`'s.
- `git diff --stat <commit> origin/main` is what isn't live on the server.

## Mistakes already made

- Releasing everything when one app changed. A server release is minutes and restarts every server; an app is
  seconds. On 5 Dec, 76 server releases restarted every server about every 19 minutes, and 18 of them changed only
  apps or clients, nothing a server runs: a 40-minute check on the runtime never had a clean run.
- Releasing a server build onto storage whose stored names it had renamed. A rename of anything kept (a blob prefix,
  a database, a table) needs a one-time rename of what's stored first; say so in the commit and do it before
  releasing.
- Changing what servers ask each other (`hooks/call`, `apps/call`, what a call passed on says in `_meta`) so the
  version before reads it wrongly while the release reaches them (`This device isn't signed in here`, 240 times in
  three minutes): keep it compatible for one release, the new beside the old. A server that can't take its update
  (`permissions couldn't decide it`) is taken by hand, as its program would: download the build `one download --target <kind>` links, unpack it in its
  `server/builds/<build>` past `ONE_BUILD=<build> v8/serve --check` saying that build, set `next` to
  `{"build": <it>, "program": <its one --version>}` and `server_update_status` to `verifying` in `server/state.json`,
  and restart its unit (`systemctl --user restart one-server-<key's first 12>`, or on a Mac
  `launchctl kickstart -k gui/$(id -u)/app.theone.server.<key's first 12>`); it goes back by itself if it doesn't
  answer.

## Report

What you released, by which command, and the minutes from your commit reaching `main` to `one builds` (or
`one apps`, for an app) showing it live: for a server, its `network.timings`.
