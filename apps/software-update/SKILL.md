---
name: software-update
description: Read when the network's edge is behind its servers' build, when Software Update says the edge went back, before setting up a network's edge to update itself, to choose which devices get dev builds, to publish the network's installers, when someone wants the network's app on a computer or phone, asks where to download it, or to set the network's public TestFlight link.
metadata:
  title: "Software Update"
  subtitle: "Keeps your network's edge current"
  about: "Updates your network's web address, sign-in pages and web app to the build your servers run, by itself, after every update. Choose which of your devices get dev builds."
  category: Admin
---

The network's update takes its servers to each build. Once they're all up to date on one, the edge, the part of the
network at its address, deploys that build of itself (`core/edge/deployer/`): the edge's own update, `edge_update` in
`one builds`, which never holds the servers'. Its deployer takes the edge from the core's release of that build only
as the platform signed it, and deploys it in a Cloudflare Container of its own, with the network's Cloudflare token, a
secret of the deployer's Worker alone: no server of the network holds a token that can change the edge. The deploy
checks Cloudflare says the edge is live as that build and rolls every Worker back if not. `edge_update` says `needs_setup`
where the deployer has no token, or isn't deployed yet (Update Now tries again), and `failed`, with why, where the
deploy went back, ran out of time or its Container stopped, or a step after the edge was live (the Cloudflare server, the
Logpush job, the deployer) failed, which leaves the edge on the build and still `failed`: it's tried again by itself, after 1 min, then 5, then every
15, with `retry_at` saying when. One deploys at a time, whatever build it is: a newer build's waits
until the one under way ends, or its time is up, by which it's stopped, rolled back or not.

A network's first deploy is by hand, where the network's releases are made: `bun core/edge/edge.js deploy https://<address>`, with the token
from the network repo's `.env.schema`. It's refused while the edge's own deploy is under way, and gives the deployer
the token it deploys with. A new token reaches the deployer with `wrangler secret put CLOUDFLARE_API_TOKEN --name
network-deployer`.

Its section of Settings, Updates, shows whether this device's app has a newer build ready, with Update, which updates
it as the app's own Check for Updates does. An app's update is on its page in Settings.

## Dev builds

`dev_builds` lists your devices (Sign-In's apps), each with whether it gets dev builds, and `set_dev_build` switches
one: the network's one setting, which each person changes for their own devices. A device is on until it's switched
off, so a new one starts on. The Home Screen widget Dev Builds shows the same, a row to press for each device.
`tooling/release client` reads it and builds only for the devices that are on, saying which targets it skipped and why;
a device that's off keeps its build and gets the next release once it's on again. Servers and the edge always get every
release, so a device that's one of the network's servers isn't one of these: its target's `one` is built whenever a
server needs it, and it's no row to switch.

## Installers

The network's own installers, its app as a person installs it the first time on a Mac, Windows, Linux or Android, are
kept here: `installers` lists them, and `tooling/release client` publishes each (`publish_installer`, the file sent as
an upload: `one software-update publish_installer --platform mac --name "the PTC App.dmg" --build <build> --file-from
<path>`), in place of the one before, and `installer` gives one with a link that downloads it. From then on the app
updates itself, from the update feed.

## The update feed

<address>/download/latest.json is what a desktop app reads to take its next build: a plain GET, with no sign-in and no
server up (PTC asleep, or the app signed out), as Sparkle's appcast and Tauri's `latest.json` are read. It's Tauri's
updater's static file: `version`, `notes`, `pub_date` and `platforms`, an entry for each of `darwin-aarch64` (the
network's app, its disk image), `windows-x86_64` (its program) and `linux-x86_64`, and `darwin-aarch64-program`,
`windows-x86_64-program` and `linux-x86_64-program` (the platform's program, for an app that isn't the network's
own), each with `url`, `version`, `sha256`, `size` and the
platform's `signature`, which the app checks with the key built into it before it downloads anything. Its shape never
changes, so no app of any build is stranded by it. `tooling/installers` publishes each entry (`publish_update`) once
the installers are, and the files it names that this app keeps are served at <address>/download/update/<name>, public
the same way.

## The oldest build

`set_oldest_build` sets the oldest build of a client the network serves, as `one builds` names a build, or null for any.
A client built before it is refused at the edge, where its call would otherwise wake or hold a sleeping server: it's
told it's too old, and to download the app again from <address>/download. The calls an update is made of (its token,
`builds`, `download`, `update`) are the exception, as for any protocol: a client of any build can always update by
them. An app that reads the update feed asks none of them. Choose one below every device in use, which `one builds`
lists with each one's build.

## The download page

The network's download page is <address>/download, for whoever's signed in to the network: someone who isn't signs in
first and comes back to it. Send people there to get the network's app on a Mac, Windows, Linux or Android, or on an
iPhone through TestFlight. It offers what `installers` says, and serves each at <address>/download/<its name>.

An iPhone gets the app from TestFlight. With a public TestFlight link (`set_testflight_link`, as App Store Connect
gives it for an external group), the page offers that; without one, it opens TestFlight, where the app is listed for
whoever the network has invited as a tester.
