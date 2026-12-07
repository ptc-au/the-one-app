---
name: release
description: Use once your change is on main, to put it live on the network by the smallest path it needs, or to see what is live. Whoever makes a change releases it.
---

Release from `main` as it is now, never an older commit, and only what your change touched: releases run in GitHub
Actions (`.github/workflows/release.yml`), split into independent parts (`edge`, `client`, `ios`), and any part whose
inputs did not change is skipped.

Check `one builds` first: if the live build for your part already covers your commit, you are live and run nothing.
The workflow performs the same check before building or deploying.

A release is part of your change: it is not done until it is live.

## Running it

Trigger `.github/workflows/release.yml` on `main` (either with `tooling/release` or `gh workflow run` directly):

- Edge only: `tooling/release edge` (or `gh workflow run release.yml --ref main -f part=edge`)
- Clients (desktop, Android, iOS TestFlight): `tooling/release client` (or `gh workflow run release.yml --ref main -f part=client`)
- iOS TestFlight only: `tooling/release ios`
- Everything: `tooling/release`

`tooling/release` verifies `HEAD` is on `origin/main`, checks whether live edges or an active/finished run already covers
your commit (attaching to it instead of dispatching a duplicate), dispatches `.github/workflows/release.yml` only if
needed, polls via GraphQL every 60 s (never burning the shared 5000/h GitHub REST API limit), and automatically follows
a newer superseding run if another agent pushes right after you. Pass `--force` to bypass input-hash skipping, or
`--network one|ptc` to target one network.

Never run plain `gh run watch` (it polls every 3 s and exhausts the shared GitHub REST API quota for every agent on the
machine). Use `tooling/release`, or if inspecting a run manually, pass `gh run watch <id> --interval 60` or use
`gh run view <id>`.

The workflow runs the kept invariant tests (`bun run test:ts` for edge, `cargo test -p client -p runtime` for clients),
deploys each network in `tooling/networks.json` directly via `wrangler deploy`, builds/signs/packages all desktop and
mobile clients on native GitHub runners, publishes to GitHub Releases and each network's `/download/latest.json` update
feed, and uploads both iOS apps to TestFlight.

Run `tooling/release` in the foreground or wait with your harness's background wait; never wrap it in `timeout`.

| Changed | Release |
| --- | --- |
| One of this repo's apps (`apps/<name>/`) | `one deploy --name <name> --files-from apps/<name>` once on `main` (and `ptc deploy` if PTC runs it), built on your machine with Bun and git. Other networks pick up core app changes automatically on the next edge release, which carries every core app built in its run |
| An app in a network's own repo | `one deploy --name <name> --files-from apps/<name>` from that repo; rebase instead of `--force` if a newer commit is live |
| An app's native binary (`server/bin/`) | `tooling/programs`, then `tooling/publish-programs` once on `main` |
| An app's container image (`server/<folder>/Dockerfile` or inputs) | `tooling/publish-images` once on `main`, then deploy the app |
| The edge, UI library, or web client (`core/edge/`, `core/ui/`, `clients/web/`, `clients/app/page/`, `apps/*/edge/`) | `tooling/release edge` |
| The desktop app, CLI, or device runtime (`core/client/`, `core/runtime/`, `core/encryption/`, `clients/`) | `tooling/release client` |
| iOS app | `tooling/release client` (or `tooling/release ios`) |
| Docs, `tooling/`, `.agents/` | Nothing |

## Secrets

Release and signing secrets live in GitHub Actions: repo secrets for platform signing keys (`BUILD_SIGNING_KEY`,
`PAGE_SIGNING_KEY`, `DEVELOPER_ID_P12*`, `APPLE_DISTRIBUTION_*`, `ASC_API_KEY_P8`, `ANDROID_KEYSTORE_*`,
`ARTIFACT_SIGNING_*`), and per-network GitHub Environments (`one`, `ptc`) for `CLOUDFLARE_API_TOKEN`,
`NETWORK_REPO_SSH_KEY`, and `ONE_DEVICE_KEY`. Network Vault items are synced via `tooling/vault-sync`.

## What is live

- `one builds` shows the live `edge` build (`<version>+<count>.<commit>`) and connected `devices`.
- `git diff --stat <commit> origin/main` shows commits not yet live on that part.

## Mistakes already made

- Releasing everything when only one app changed. Deploying an app takes seconds; an edge or client release is only
  needed when edge/UI/client code changed.
- Renaming stored bucket keys, Durable Object tables, or wire formats without an expand-and-contract migration. Keep
  compatibility for one release before removing the old format.

## Report

Record what you released, which command/run you used, and the time from commit on `main` to `one builds` (or `one apps`)
showing it live.
