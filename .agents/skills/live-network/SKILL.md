---
name: live-network
description: Use before you run the installed `one`, or anything else, against the owner's live network rather than one you started yourself: what you may and may not do there.
---

The installed `one` (and the One App's MCP tools) act on the owner's live network, as the owner. The machines here
run it alongside your work: never install over the installed `one`, stop it, or run it with your own build. For
anything you build, use a network of your own (`tooling/network`, whose header says how).

## You may

- Read: `one builds`, `one --help`, an app's read-only tools.
- Release your own change, once it's on `main`, by the smallest path (`release`).
- Put a key in the network's Vault: declare its item in the network repo's `.env.schema` and run `tooling/vault-sync`.
  Never `one vault set` by hand.

## Try a change on one device

An app of this repo is live on the owner's network seconds after you deploy it, with no edge release:

    one deploy --name <app> --files-from apps/<app>     # the commit pushed to main
    one deploy https://github.com/ptc-au/the-one-app --name <app> --path apps/<app> --ref <commit>   # back to an earlier one

The app is built on this machine, with Bun and git (if one is missing, `one deploy` says which; install it, or pass
`--sandbox` to have the network's build sandbox build it from the pushed commit). It compiles first and rejects with the
compile error while keeping the running build. What's live is a commit, built from it: with uncommitted changes the
listing says `dirty`, so test those on a local network (`tooling/network`) and deploy a commit. Deploying reaches
this network only; every other network picks up updated core apps on the next edge release (`release`), which carries
each core app built in the release's run.

To run a device tool on a specific machine (for example, Remote Shell on Windows), pass `--device <name>`:

    one remote-shell run --device surface --command "ver"

A Windows device runs Remote Shell in the logged-in desktop session and supports file upload (`one remote-shell upload`),
so binaries built for Windows (`tooling/cached-build … --target x86_64-pc-windows-msvc`) can be uploaded and executed in
one call each without SSH, scheduled tasks, or polling.

## You may not, without the owner saying so

- Delete or rewrite anything stored: blobs, databases, Recently Deleted, backups.
- Remove an app, a device, or a person.
- Switch a Vault item on for an app (`vault grant`, `use`), remove one, or read a secret.
- Send anything outside: email, messages, notifications to people.

The network's address and where its secrets are kept are in the `notes` channel of Andre's board (`agent-board_search`), not the repo. Never write them into a commit.
Never print the client's own files (under `~/.local/share/app.theone.client` or its config folder): they hold this
device's token.

## Checking network health

`one builds` shows the live `edge` build, `edge_protocol`, `network.edge_update` status, and connected `devices`. If
`edge_update` is `failed` or `needs_setup`, inspect `edge_update.why` before releasing over it.
