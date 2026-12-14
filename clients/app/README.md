# the One App

This folder builds the One App, plain: with its own name and identifier and no network in it. A network's own app is
this build, finished for it afterwards, as white-label apps are made: its name, identifier, the schemes and hosts of
its links and its address are written in, and it's signed for it. The network's settings are in its repo's `app/`, as
a Tauri config (`tauri.conf.json`: `productName`, `identifier`, `plugins.deep-link.mobile`) and its address
(`address`), and never in this repo or its GitHub runs, whose logs anyone can read. An iPhone's is finished and sent to
TestFlight by `.github/workflows/release.yml` (`testflight` in `tooling/release-lib.ts`), a Mac's made there too (`mac-profile`
in the same file), and an Android APK finished by `tooling/android-apk`, which puts in its name, icon and address and
signs it with the platform's Android release key: its identifier and link hosts stay the One App's, built into its
manifest and Rust. The workflow publishes each of these to the network's download page (`software-update`'s
`publish_installer`). `tooling/network` starts a network on this machine and opens an app built from
here on it.

Android needs an Android SDK and its NDK (`ANDROID_HOME`, `NDK_HOME`), and iPhone a Mac with Xcode, `xcodegen` and
Rust's iOS targets, signed by an Apple team (`APPLE_DEVELOPMENT_TEAM`). Their projects are `gen/android` and
`gen/apple`. The iPhone's is `gen/apple/project.yml`: `./generate` there makes `app.xcodeproj` from it with
`xcodegen`, which the build uses as it's committed. GitHub's macOS runner builds it (`build-ios` in `.github/workflows/release.yml`).
`xcrun devicectl device install app` puts what's built in `gen/apple/build/app_iOS.xcarchive/Products/Applications/` on a paired iPhone, and `xcodebuild -sdk iphonesimulator` builds it for the simulator.
