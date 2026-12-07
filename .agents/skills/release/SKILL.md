---
name: release
description: Use once your change is on main, to put it live on the network by the smallest path it needs, or to see what is live. Whoever makes a change releases it.
---

Release from `main` as it is now, never an older commit, and only what your change touched: a release is split into
independent parts (`edge`, `client`), and any part whose inputs did not change is skipped.

Check `one builds` first: if the live build for your part already covers your commit, you are live and run nothing.
`tooling/release` performs the same check before building.

A release is part of your change: it is not done until it is live.

## Running it

`tooling/release edge` builds the edge bundle, publishes it to GitHub Releases, notifies every network's edge, and waits
until `one builds` shows the edge live (`Live after ...`), or fails if the deploy fails. Run it in the foreground or
wait with your harness's background wait; never wrap `tooling/release` in `timeout` or poll `one builds` in a loop.
If interrupted, run it again — `tooling/signoff` reuses already-built draft assets.

`bun edge.js deploy` by hand is only for a network's initial bootstrap deploy and refuses to run while the edge's own
deployer workflow is active. Protocol compatibility between the edge and clients is checked against `core/protocol.json`:
only raise `oldest` once active clients and the edge overlap on the newer protocol.

| Changed | Release |
| --- | --- |
| One of this repo's apps (`apps/<name>/`) | `one deploy --name <name> --files-from apps/<name>` once on `main` (and `ptc deploy` if PTC runs it). Other networks pick up core app changes automatically on the next edge release |
| An app in a network's own repo | `one deploy --name <name> --files-from apps/<name>` from that repo; rebase instead of `--force` if a newer commit is live |
| An app's native binary (`server/bin/`) | `tooling/programs`, then `tooling/publish-programs` once on `main` |
| An app's container image (`server/<folder>/Dockerfile` or inputs) | `tooling/publish-images` once on `main`, then deploy the app |
| The edge, UI library, or web client (`core/edge/`, `core/ui/`, `clients/web/`, `clients/app/page/`, `apps/*/edge/`) | `tooling/release edge` |
| The desktop app, CLI, or device runtime (`core/client/`, `core/runtime/`, `core/encryption/`, `clients/`) | `tooling/release client` |
| iOS app | `tooling/release client` triggers `tooling/testflight` automatically when native inputs change (see the `iphone` skill) |
| Docs, `tooling/`, `.agents/` | Nothing |

## Secrets

Secrets are resolved via `varlock` from `.env.schema`: this repo's for build/signing/release, and each network repo's
for `CLOUDFLARE_API_TOKEN` and Vault items (`tooling/vault-sync`).

## What is live

- `one builds` shows the live `edge` build (`<version>+<count>.<commit>`), `network.edge_update`, and connected `devices`.
- `git diff --stat <commit> origin/main` shows commits not yet live on that part.

## Mistakes already made

- Releasing everything when only one app changed. Deploying an app takes seconds; an edge or client release is only
  needed when edge/UI/client code changed.
- Renaming stored bucket keys, Durable Object tables, or wire formats without an expand-and-contract migration. Keep
  compatibility for one release before removing the old format.

## Report

Record what you released, which command you ran, and the time from commit on `main` to `one builds` (or `one apps`)
showing it live.
