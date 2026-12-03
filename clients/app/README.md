# the One App

This folder builds the One App, plain: with its own name and identifier and no network in it. A network's own app is
this build, finished for it afterwards, as white-label apps are made: its name, identifier, the schemes and hosts of
its links and its address are written in, and it's signed for it. The network's settings are in its repo's `app/`, as
a Tauri config (`tauri.conf.json`: `productName`, `identifier`, `plugins.deep-link.mobile`) and its address
(`address`), and never in this repo or its GitHub runs, whose logs anyone can read. An iPhone's is finished and sent to
TestFlight by `tooling/testflight <the network's repo>`, a Mac's made by `tooling/mac-app`, and an Android APK
finished by `tooling/android-apk`, which puts in its name, icon and address and signs it with the platform's Android
release key: its identifier and link hosts stay the One App's, built into its manifest and Rust. `tooling/installers`
publishes each of these for the network's download page. Its link hosts are where its web view uses the network's
passkeys (`webcredentials:`) and its links (`applinks:`), all but those that finish in the browser, as the network's edge says
(`apps/sign-in/edge/links/browser-paths.json`). `tooling/network` starts a network on this machine and opens an app built from
here on it.

Android needs an Android SDK and its NDK (`ANDROID_HOME`, `NDK_HOME`), and iPhone a Mac with Xcode, `xcodegen` and
Rust's iOS targets, signed by an Apple team (`APPLE_DEVELOPMENT_TEAM`). Their projects are `gen/android` and
`gen/apple`. The iPhone's is `gen/apple/project.yml`: `./generate` there makes `app.xcodeproj` from it with
`xcodegen`, which the build uses as it's committed. GitHub's macOS runner builds it (`.github/workflows/iphone.yml`).
`xcrun devicectl device install app` puts what's built in `gen/apple/build/arm64` on a paired iPhone, and `--target
aarch64-sim --debug` builds it for the simulator.

A phone's client is kept in the app's own folder, on an iPhone the one it shares with its notification extension, and
is told its network's address by a `network` file put there (`{"address": "https://..."}`), as `mix network` writes one
for a network with an address. An app with none there starts on the network its own resources name, in a `network`
file of the same kind: beside its program, in a Mac bundle's `Contents/Resources`, or in an APK's `assets`. It starts
on that network's sign-in page.

## On a Mac

A Mac's app is its bundle, `macos/` with the program as `Contents/MacOS/one`, which `tooling/release` signs in it. It
goes in `/Applications`, and the app makes `~/.local/bin/one` a link to the program in it as it starts (what's there
already is left alone, unless it's a link to a program that's gone), so the CLI, a server and `one update` all run and
replace that one program. Its identifier, name and command, and with them the folder its client is kept in, are its
bundle's Info.plist's (`CFBundleExecutable` is the command: `one`, or `ptc` for PTC's), so a network's own app
(`tooling/mac-app`) keeps its own beside the One App's, and an update replaces its program alone. The program, signed
in the One App's bundle, runs in another's, though `codesign --verify` then says its Info.plist was changed.

## On Windows

Windows' app is installed by its installer, `installer.nsi`, for its user alone, with no administrator: `one.exe` in
`%LOCALAPPDATA%\Programs\the One App`, on the user's PATH, in the Start menu and in Settings > Apps. A person
downloads it from their network (`one download --target windows-x86_64`'s `one-setup`), and the app updates itself
from then on.

## Its page from the network

A phone's window's page (`page/`) is built into its app (a computer's windows are all native), and its network's edge serves it too, at `<address>/page/`, from
the commit the edge was deployed from (`core/edge/edge.js`). As the app opens, it asks for that, keeps a newer one it
runs on, and loads it from its next start, as Expo Updates do by default (`src/page.rs`); without one, or with no
network, it loads its own. So a change to the page goes live with an edge deploy, with no build of the app. It takes one only signed by the platform's key, whose public half is built in, checked again each start: the
deploy signs it with `PAGE_SIGNING_KEY` (resolved from `.env.schema` via `varlock` when unset), and refuses
without a key, but a local network's edge, which signs with a key of its own that no app trusts. `page/update.json` says the lowest build of the app the page runs on (`native`): a change to the page that
needs something new of the app's Rust half (a command, an event) raises it to the build that adds that, so an app
older than that keeps its own page until it's updated.

The UI library the app's own pages draw with (its sign-in, update and recovery key screens, `src/hosts.rs`) comes the
same way: built into the app (`ui` in `build.rs`) as where it starts, and the edge's `update.json` lists the network's
build of it, served at `<address>/ui/client/`, which the app keeps with the page, on a computer too, where only that
is used. So a change to the UI library alone is an edge deploy too. It's taken only where its tables need no newer
runtime than the app's renderer (`runtime`), and a change to it that the app's own pages need a newer app for raises
`native`, as the page's does. Apps' pages load the one their server built them with, not this.
