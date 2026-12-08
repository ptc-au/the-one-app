//! The app keeps itself on its network's latest build, and its window on the latest page (`page`), by itself and
//! without asking, as Chrome and VS Code update and start again: the network's only channel is its dev channel, where
//! its person sees each change as soon as it's live. Its servers tell it as the network's update moves
//! (`notifications/one/update`, `core/runtime/src/serve/presence.rs`), with the latest build of each `one` and the
//! build of the edge, which serves the page; a computer's app that isn't its network's server takes its builds from the
//! network's update feed (`apps/software-update`), a plain GET that needs no sign-in or server up, so the notice is only
//! a hint to look now. It asks as it opens, as it reconnects, as a window comes on screen, and
//! every five minutes while it runs, whatever its windows are doing, for what it missed, at most once a minute: a
//! server that couldn't reach it forgets it watches, and one that wrote into a
//! connection that had gone said it was sent, so a notice alone can be missed for good. A computer's app also hears
//! its own program replaced, as its device's server or `one update` replaces it, so that alone has it start again,
//! whatever it heard. What it decides it reports (`one.client.update.*`), as Telemetry shows.
//!
//! A computer's app takes a newer build of itself (on a device that's also a server, beside its server, which runs it
//! from its next start, or by its server as it restarts on one that changed what it runs, `cli::serving`), and starts
//! again on it (`computer::restart`), its app windows opening again where they were, once its person is away from it or
//! is in something else, none of its windows holding the keyboard (`ready`). A newer page it loads in place,
//! as a browser reloads a tab, keeping the program and its connections to its servers (`computer::page`): starting
//! again for each one cost every call 1.1 to 1.3 s while it connected again, as the network's edge was deployed every
//! few minutes (3 Dec). A phone's app reloads a newer page once it's off screen. An iPhone's own builds come
//! from its store (TestFlight), and an Android phone's from its network, whose own APK Software Update publishes
//! (`tooling/installers`): downloaded, and installed in place once the app's off screen (`apk`). Either waits while a
//! window on screen holds something its person typed and hasn't sent: in a web view a field typed in that still holds
//! text, which its page says (`editing`),
//! and in a native window an input with typing to undo (`renderer::typed`), until that window is put away or closed, or
//! what's typed is sent.

use std::collections::BTreeSet;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

/// The windows whose page says they hold something typed, by their label (`hosts::command`): `main`, the Home
/// Screen's, and each app's.
static EDITING: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
/// The windows of this app that hold the keyboard, by their label: its person is in the app while one does
/// (`focus`).
#[cfg(not(mobile))]
static FOCUSED: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
/// The windows whose page is in a call or showing a live video, by their label (`calling`).
#[cfg(not(mobile))]
static CALLING: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
/// A newer build or page is in place, to start again on, or reload, once nothing typed is in the way.
static DUE: AtomicBool = AtomicBool::new(false);
/// What's due is a newer build of this program, or the name its network gave its app, which it starts again on.
#[cfg(not(mobile))]
static PROGRAM: AtomicBool = AtomicBool::new(false);
/// One build taken at a time.
#[cfg(not(mobile))]
static TAKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// When the network was last asked what the app missed (`looked`).
static ASKED: Mutex<Option<Instant>> = Mutex::new(None);
/// Whether what it waits for has been reported, once for each time something's due.
static WAITING: AtomicBool = AtomicBool::new(false);
/// The network's newer APK of the app, downloaded, to install once nothing's in the way (`apk`).
#[cfg(target_os = "android")]
static APK: Mutex<Option<std::path::PathBuf>> = Mutex::new(None);

/// How long the app goes between asking the network what it missed, whatever its windows are doing: a notice it
/// didn't hear, as a Mac's locked app napping through one, is found within this after it was sent.
const EVERY: Duration = Duration::from_secs(300);

/// Starts keeping the app on what's latest, as it opens: a computer's hears its own program replaced, and it asks the
/// network what it has.
pub fn start() {
    #[cfg(not(mobile))]
    replaced();
    // An Android APK it downloaded is gone once it's installed, or is downloaded again.
    #[cfg(target_os = "android")]
    if let Ok(home) = crate::app().shell.home() {
        let _ = std::fs::remove_file(home.join("update.apk"));
    }
    looked();
    asking();
}

/// Asks the network what the app missed every `EVERY`, for as long as it runs: the servers tell it when a build is
/// there, and one of those notices can be lost, so nothing is left waiting for one.
fn asking() {
    crate::spawn(async {
        loop {
            tokio::time::sleep(EVERY).await;
            looked();
        }
    });
}

/// A window came on screen, or the app opened: the network is asked what the app missed, if it wasn't in the last
/// minute.
pub fn looked() {
    let mut asked = ASKED.lock().expect("nothing panics holding it");
    if asked.is_some_and(|at| at.elapsed() < Duration::from_secs(60)) {
        return;
    }
    *asked = Some(Instant::now());
    crate::spawn(caught_up());
}

/// Says what it decided to Telemetry, as `name`.
pub(crate) fn report(name: &str, attributes: Value) {
    eprintln!("{name} {attributes}");
    if let Ok(views) = crate::views() {
        views.client.report(json!({"name": name, "attributes": attributes}));
    }
}

/// Hears this program's file replaced, by its device's server, `one update` or anyone, and starts again on it once
/// it's a newer build (`in_place`), whether or not the network said so: the system says each change to its folder
/// (FSEvents, inotify, ReadDirectoryChangesW).
#[cfg(not(mobile))]
fn replaced() {
    use notify::{RecursiveMode, Watcher};
    let Ok(program) = cli::serving::program() else { return };
    let (Some(folder), Some(name)) = (program.parent().map(std::path::Path::to_owned), program.file_name().map(ToOwned::to_owned)) else { return };
    let heard = move |event: notify::Result<notify::Event>| {
        // Opening it isn't changing it: inotify says each open, and asking its build (`one --version`) opens it, which
        // on Linux heard itself over and over, hundreds of programs started a second.
        if event.is_ok_and(|event| !event.kind.is_access() && event.paths.iter().any(|path| path.file_name() == Some(&name))) {
            crate::spawn(in_place())
        }
    };
    let watching = notify::recommended_watcher(heard).and_then(|mut watcher| watcher.watch(&folder, RecursiveMode::NonRecursive).map(|()| watcher));
    match watching {
        // It hears for as long as the app runs.
        Ok(watcher) => std::mem::forget(watcher),
        Err(error) => eprintln!("the app doesn't hear its program replaced: {error}"),
    }
}

/// What the network's update says, as a server tells the app (`notifications/one/update`).
pub async fn heard(update: Value) {
    report("one.client.update.heard", json!({"one.build.latest": update["latest"][cli_name()], "one.edge.build": update["edge"]}));
    // What it says of each `one` is what servers run (`serving`, `core/runtime/src/serve/builds.rs`), which may be
    // older than the app's latest build, so the network is asked for that.
    #[cfg(not(mobile))]
    caught_up().await;
    #[cfg(target_os = "android")]
    apk().await;
}

/// Asks the network for what the app missed while it didn't reach it: its latest build.
pub async fn caught_up() {
    #[cfg(not(mobile))]
    if let Ok(views) = crate::views() {
        match cli::serving::latest_program(&views.client).await {
            Ok(Some(latest)) => take(&latest).await,
            Ok(None) => {}
            Err(error) => eprintln!("couldn't ask the network for its latest build: {error:#}"),
        }
        #[cfg(any(windows, target_os = "linux"))]
        named(&views.client).await;
    }
    #[cfg(target_os = "android")]
    apk().await;
}

/// Asks the network's feed for the name its app has now, which the app takes by starting again (`cli::serving::take_name`):
/// once while it runs, as a name changes with a release, which starts it again anyway.
#[cfg(all(not(mobile), any(windows, target_os = "linux")))]
async fn named(client: &::client::Client) {
    static ASKED: AtomicBool = AtomicBool::new(false);
    if ASKED.load(Ordering::Relaxed) {
        return;
    }
    match cli::serving::take_name(client).await {
        Ok(changed) => {
            ASKED.store(true, Ordering::Relaxed);
            if changed && !PROGRAM.swap(true, Ordering::Relaxed) {
                report("one.client.update.due", json!({"one.name": ::client::app_name()}));
                due().await
            }
        }
        Err(error) => eprintln!("couldn't ask the network for its app's name: {error:#}"),
    }
}

/// Downloads the network's APK of the app into its home, if it's a newer build than this one, which is then due. It's
/// the network's own (its name, icon and address), signed with the platform's Android release key, which Android
/// checks against the app it replaces, so nobody else's APK takes its place. A developer's build is what they're
/// trying, which the network's never takes the place of.
#[cfg(target_os = "android")]
async fn apk() {
    static ASKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = ASKING.lock().await;
    if cfg!(debug_assertions) || from_play() || APK.lock().expect("nothing panics holding it").is_some() {
        return;
    }
    match downloaded().await {
        Ok(Some((build, file))) => {
            report("one.client.update.due", json!({"one.build.next": build}));
            *APK.lock().expect("nothing panics holding it") = Some(file);
            due().await
        }
        Ok(None) => {}
        Err(error) => eprintln!("couldn't ask the network for its Android app: {error:#}"),
    }
}

/// The network's Android installer (Software Update's), downloaded into the app's home where it's a newer build, with
/// its build.
#[cfg(target_os = "android")]
async fn downloaded() -> anyhow::Result<Option<(String, std::path::PathBuf)>> {
    let views = crate::views().map_err(anyhow::Error::msg)?;
    let call = async |name: &str, arguments: Value| -> anyhow::Result<Value> {
        let mut result = views.client.request("tools/call", json!({"name": name, "arguments": arguments})).await?;
        if result["isError"] == true {
            anyhow::bail!("{name}: {}", result["content"][0]["text"].as_str().unwrap_or("it failed"));
        }
        Ok(result["structuredContent"].take())
    };
    let listed = call("software-update_installers", json!({})).await?;
    let Some(installer) = listed["installers"].as_array().into_iter().flatten().find(|installer| installer["platform"] == "android") else {
        return Ok(None);
    };
    let build = installer["build"].as_str().unwrap_or_default().to_owned();
    if cli::serving::count(&build) <= cli::serving::count(::client::build()) {
        return Ok(None);
    }
    let link = call("software-update_installer", json!({"name": installer["name"]})).await?;
    let file = crate::app().shell.home()?.join("update.apk");
    let bytes = ::client::web()?.get(link["link"].as_str().unwrap_or_default()).send().await?.error_for_status()?.bytes().await?;
    if Some(bytes.len() as u64) != installer["size"].as_u64() {
        anyhow::bail!("the APK of {build} didn't download whole");
    }
    std::fs::write(&file, &bytes)?;
    Ok(Some((build, file)))
}

/// Downloads and installs a newer Android APK immediately when the user taps Update.
#[cfg(target_os = "android")]
pub async fn update_now() -> Result<String, String> {
    if from_play() {
        return Ok("Google Play updates this app.".to_owned());
    }
    if let Some(apk) = APK.lock().expect("nothing panics holding it").take() {
        install(&apk).map_err(|error| format!("Android didn't install it: {error}"))?;
        return Ok(String::new());
    }
    match downloaded().await.map_err(|error| format!("{error:#}"))? {
        Some((_build, apk)) => {
            install(&apk).map_err(|error| format!("Android didn't install it: {error}"))?;
            Ok(String::new())
        }
        None => Ok("This app is already on the latest build.".to_owned()),
    }
}

/// Whether Google Play installed this app, which updates it itself, so the network's APK isn't installed over it.
#[cfg(target_os = "android")]
fn from_play() -> bool {
    use jni::objects::{JClass, JObject};
    let (vm, context) = ::client::android_context();
    let Ok(vm) = (unsafe { jni::JavaVM::from_raw(vm.cast()) }) else { return false };
    let Ok(mut env) = vm.attach_current_thread() else { return false };
    let context = unsafe { JObject::from_raw(context.cast()) };
    let mut asked = || -> jni::errors::Result<bool> {
        let loader = env.call_method(&context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?.l()?;
        let name = env.new_string("app.theone.client.Updates")?;
        let class = env.call_method(&loader, "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;", &[(&name).into()])?.l()?;
        env.call_static_method(JClass::from(class), "fromPlay", "(Landroid/content/Context;)Z", &[(&context).into()])?.z()
    };
    asked().unwrap_or_else(|_| {
        let _ = env.exception_clear();
        false
    })
}

/// Installs `apk` in place of this app with Android's PackageInstaller (`Updates.kt`), which ends this process.
#[cfg(target_os = "android")]
fn install(apk: &std::path::Path) -> jni::errors::Result<()> {
    use jni::objects::{JClass, JObject};
    let (vm, context) = ::client::android_context();
    let vm = unsafe { jni::JavaVM::from_raw(vm.cast()) }?;
    let mut env = vm.attach_current_thread()?;
    let context = unsafe { JObject::from_raw(context.cast()) };
    let mut installed = || -> jni::errors::Result<()> {
        // The app's own class, by its class loader: this thread's is the system's, which doesn't have it.
        let loader = env.call_method(&context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?.l()?;
        let name = env.new_string("app.theone.client.Updates")?;
        let class = env.call_method(&loader, "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;", &[(&name).into()])?.l()?;
        let path = env.new_string(apk.to_string_lossy())?;
        let signature = "(Landroid/content/Context;Ljava/lang/String;)V";
        env.call_static_method(JClass::from(class), "install", signature, &[(&context).into(), (&path).into()])?;
        Ok(())
    };
    let done = installed();
    if done.is_err() {
        let _ = env.exception_describe();
        let _ = env.exception_clear();
    }
    done
}

/// Takes `latest`, if it's newer than this build (`cli::serving::take_latest`): on a device that's also a server put in
/// place beside it, or, where it changed what a server runs, by its server as it restarts on it (`replaced`).
#[cfg(not(mobile))]
async fn take(latest: &str) {
    if cli::serving::count(latest) <= cli::serving::count(::client::build()) {
        return;
    }
    {
        let _one = TAKING.lock().await;
        if !PROGRAM.load(Ordering::Relaxed) {
            // A newer build is there, as the network's update feed says, or its servers (`cli::serving::latest_program`).
            report("one.client.update.found", json!({"one.build.latest": latest}));
            let Ok(views) = crate::views() else { return };
            if let Err(error) = cli::serving::take_latest(&views.client).await {
                return report("one.client.update.failed", json!({"one.build.latest": latest, "error": format!("{error:#}")}));
            }
        }
    }
    in_place().await
}

/// Whether the program's file is a newer build than the one running, which is then due: what's started again is that
/// file.
#[cfg(not(mobile))]
async fn in_place() {
    let Ok(program) = cli::serving::program() else { return };
    let Ok(Some(there)) = cli::serving::build_of(&program).await.map(|stated| stated.build()) else { return };
    // The system says each change to the program's folder, often several for one replacement: the first is taken.
    if cli::serving::count(&there) > cli::serving::count(::client::build()) && !PROGRAM.swap(true, Ordering::Relaxed) {
        report("one.client.update.due", json!({"one.build.next": there}));
        due().await
    }
}

async fn due() {
    DUE.store(true, Ordering::Relaxed);
    WAITING.store(false, Ordering::Relaxed);
    ready().await
}

/// Window `label`'s page says whether it holds something typed.
pub fn editing(label: &str, editing: bool) {
    let mut typed = EDITING.lock().expect("nothing panics holding it");
    if editing {
        typed.insert(label.to_owned());
    } else {
        typed.remove(label);
    }
    drop(typed);
    crate::spawn(ready());
}

/// Window `label` took the keyboard, or lost it, or was put away or closed: its person is in the app, or isn't. What's
/// due looks again once they aren't.
#[cfg(not(mobile))]
pub fn focus(label: &str, focused: bool) {
    let mut windows = FOCUSED.lock().expect("nothing panics holding it");
    let changed = if focused { windows.insert(label.to_owned()) } else { windows.remove(label) };
    drop(windows);
    if changed {
        crate::computer::tell_in_use();
    }
    if changed && !focused {
        crate::spawn(ready());
    }
}

/// Window `label`'s page began a call or a live video, or ended its last: its person is using the app while one is,
/// whichever app they type in.
#[cfg(not(mobile))]
pub fn calling(label: &str, calling: bool) {
    let mut windows = CALLING.lock().expect("nothing panics holding it");
    let changed = if calling { windows.insert(label.to_owned()) } else { windows.remove(label) };
    drop(windows);
    if changed {
        crate::computer::tell_in_use();
    }
}

/// Whether one of this app's windows holds the keyboard.
#[cfg(not(mobile))]
pub(crate) fn in_app() -> bool {
    !FOCUSED.lock().expect("nothing panics holding it").is_empty()
}

/// Whether its person is using this app: one of its windows holds the keyboard, or one is in a call.
#[cfg(not(mobile))]
pub(crate) fn in_use() -> bool {
    in_app() || !CALLING.lock().expect("nothing panics holding it").is_empty()
}

/// Window `label` closed, or went off screen: what it held is no longer in the way.
pub fn gone(label: &str) {
    EDITING.lock().expect("nothing panics holding it").remove(label);
    crate::spawn(ready());
}

/// Starts again on a newer build that's due, or loads a newer page in place, unless a window on screen holds something typed, or a phone's
/// window is on screen.
pub async fn ready() {
    if !DUE.load(Ordering::Relaxed) {
        return;
    }
    if let Some(typed) = typing().await {
        if !WAITING.swap(true, Ordering::Relaxed) {
            report("one.client.update.waiting", json!({"one.typed_in": typed}));
        }
        return;
    }
    #[cfg(mobile)]
    if crate::views().is_ok_and(|views| views.on_screen()) {
        return;
    }
    // A computer's person never sees it update, as Chrome, Slack and VS Code don't start again under them: what's due
    // waits while they're in the app, one of its windows holding the keyboard, until they're away (`computer::idle`),
    // they're in something else, or it next starts. Each build started it again while its person worked in it, its
    // windows closing and opening, three times in half an hour (4 Dec). Waiting while any window was on screen waited
    // all day, as one always is (Andre's Mac, 4 Dec: 7057 taken at 15:12, started at 16:52).
    #[cfg(not(mobile))]
    if !crate::computer::idle() && in_app() {
        if !WAITING.swap(true, Ordering::Relaxed) {
            report("one.client.update.waiting", json!({"one.in_use": true}));
        }
        return;
    }
    if !DUE.swap(false, Ordering::Relaxed) {
        return;
    }
    #[cfg(not(mobile))]
    if PROGRAM.load(Ordering::Relaxed) {
        // What it reports is kept, and told from the next start where it isn't before.
        report("one.client.update.restart", json!({}));
        return crate::app().shell.restart();
    }
    #[cfg(target_os = "android")]
    if let Some(apk) = APK.lock().expect("nothing panics holding it").take() {
        report("one.client.update.install", json!({}));
        if let Err(error) = install(&apk) {
            report("one.client.update.failed", json!({"error": format!("Android didn't install it: {error}")}));
        }
    }
}

/// Which window on screen holds something its person typed and hasn't sent, if one does: its label, or `native`.
async fn typing() -> Option<String> {
    let shown = crate::views().map(|views| views.on_screen.lock().expect("no view panics").clone()).unwrap_or_default();
    if let Some(label) = EDITING.lock().expect("nothing panics holding it").iter().find(|label| shown.contains(*label)) {
        return Some(label.clone());
    }
    if crate::native::typed().await {
        return Some("native".to_owned());
    }
    None
}

/// This program's name among the network's builds, on a computer.
fn cli_name() -> String {
    #[cfg(not(mobile))]
    return cli::serving::name();
    #[cfg(mobile)]
    return String::new();
}
