---
name: live-network
description: Use before you run the installed `one`, or anything else, against the owner's live network rather than one you started yourself: what you may and may not do there.
---

The installed `one` (and the One App's MCP tools) act on the owner's live network, as the owner. The machines here
run it alongside your work: never install over the installed `one`, stop it, or run it with your own build. For
anything you build, use a network of your own (`tooling/network`, whose header says how).

## You may

- Read: `one builds`, `one --help`, `ONE_SUBJECT=network one code --name <app>`, an app's read-only tools.
- Release your own change, once it's on `main`, by the smallest path (`release`).
- Put a key in the network's Vault: declare its item in the network repo's `.env.schema` and run `tooling/vault-sync`.
  Never `one vault set` by hand.

## Try a change on one device

An app of this repo is live on the owner's network about 3 seconds after you deploy it, with no server release:

    ONE_SUBJECT=network one deploy --name <app> --files-from apps/<app>     # the commit pushed to main
    ONE_SUBJECT=network one deploy https://github.com/ptc-au/the-one-app --name <app> --path apps/<app> --ref <commit>   # back to an earlier one

What's live is a commit: changes not committed are tried on a network of your own (`tooling/network`), never deployed here. It
compiles first and refuses with the compile error, keeping the build that runs. It reaches this network's servers
only: every other network takes the app at its next server release (`release`).

`ONE_SERVER=<machine's name, or the server's key>` before any command (or in the environment of the `one mcp` an
agent's MCP entry runs) has an app's tool run on that server, which only that server runs, where otherwise the
narrowest server that's up takes it, and the Linux ones always win. One it doesn't run (no such machine, or the app
isn't run there for you) says which machines do; one it can't reach says why, fast. It's an ordinary call from there
on, so what needs another server's lease asks for it from there. One Core's own tools (`builds`, `deploy`…) ignore it.

    ONE_SERVER=surface one remote-shell run --command "ver"

One Core's own Elixir (`core/server/lib/one_core/sandbox.ex`, say) is tried on one server the same way, with no release,
by the owner's `server-debug load` (its skill says how): the modules your source defines run on that server alone,
and `reset` or a restart puts the release's back. Reset when you're done.

A Windows device has Remote Shell: its commands run in the logged-in session where the server runs, and it copies
files, so a program built for it (`tooling/cached-build … --target x86_64-pc-windows-msvc`) is `one remote-shell
upload`ed and run there with one call each, which wait and give its exit and output: no ssh, scheduled task or polling.

## You may not, without the owner saying so

- Delete or rewrite anything stored: blobs, databases, Recently Deleted, backups.
- Remove an app, a server, a device or a person.
- Switch a Vault item on for an app (`vault grant`, `use`), remove one, or read a secret.
- Send anything outside: email, messages, notifications to people.

The network's address, its servers' names and where its secrets are kept are in Agent Memory, not the repo. Never
write them into a commit. Never print the client's own files (under `~/.local/share/app.theone.client` or its config folder) to find
them: they hold this device's token.

## Mid-update or broken?

`one builds` lists each server with its `build`, whether it's `server_ready` (`server_membership` active and
`server_daemon_status` running) or its `server_ready_reason` (`joining`, `starting`, `draining`, or `stopped` with
`last_seen`), its `build` and the `runtime` it runs on, and its `server_update_status`: `downloading`, whose
`server_update_stage` is `checking` once it's downloaded (the build is started to check it), then `checked`, waiting
for the network's update to say go, then `verifying`, whose stage is `starting` the new build and `one` in its place
(it hands its work to another and stops), and `up_to_date` once they're kept. If they don't answer, it goes back to the pair before by
itself and says why in `went_back`: read its log, not the network's. A
server neither ready nor coming back after a few minutes is broken; say so, and don't release over it.
