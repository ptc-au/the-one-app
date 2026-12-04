//! A computer's app windows: each is drawn by this process (`renderer`), as an app the system lists by its own name
//! and icon, whose shortcut starts a process of its own that hands over to this one (`host`); the launcher
//! (`computer`) starts them. On a phone an app's window, drawn natively over the page, talks over this channel too, in
//! memory, and every other app is a frame in the page, as on any phone. They have no client of
//! their own: each asks through this one, over a local channel that only this user on this machine reaches, a Unix
//! socket (`address`), or on Windows a named pipe, so there's one connection to the network, one sign-in
//! and one set of what's kept. What one asks is what a phone's page asks (`invoke`), by the same commands
//! (`command`), and it hears the same events.
//!
//! Each line on the channel is a JSON message. An app's window says first which app it is (`hello`), then asks (`id`,
//! `command`, `args`) and loads files (`id`, `file`); this side answers each (`id`, `result` or `error`), and tells it
//! what's said (`event`, `payload`). One app has one window: a second start of it brings the first forward and ends.
//! A second start of the app itself says only `again`, with the `one:` link it was started with, if any, and ends;
//! another network's app on the computer, which has the launcher's shortcut, says only `toggle` as it's pressed.
//! Ending this program ends the channel, and every app's window with it.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};

use data_encoding::BASE64;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::mpsc::{UnboundedSender, unbounded_channel};

#[cfg(not(mobile))]
use crate::computer;

/// The events the launcher's page hears that an app's window hears too. A `one:` link (`open`) is told only to the
/// launcher, which opens the app's window.
pub const EVENTS: [&str; 5] = ["changed", "idle", "stale", "state", "theme"];

/// The app windows that are open or starting, by the app they show (`key`), as the launcher's page names an open
/// app: `<subject>|<entrypoint>`.
static HOSTS: LazyLock<Hosts> = LazyLock::new(Hosts::default);

#[derive(Default)]
struct Hosts {
    open: Mutex<HashMap<String, Host>>,
    /// Each page drawn in another's frame (`renderer`), by its channel's label: told what every window is, but none's.
    frames: Mutex<HashMap<String, UnboundedSender<Value>>>,
    next: AtomicU64,
    /// The key of the window its person used last (`fronted`).
    front: Mutex<Option<String>>,
}

struct Host {
    /// Where to send it a message, once it's said hello; until then, the link it opens once it has.
    to: Option<UnboundedSender<Value>>,
    link: Option<String>,
    /// Its channel's number, where it's an app shim's window, which the One App asks what the inspector asks of it.
    shim: Option<u64>,
}

/// What the One App asked app shims (`ask_shim`), by its id, with the channel it was asked on, that isn't answered yet.
type AskedShims = HashMap<String, (UnboundedSender<Value>, tokio::sync::oneshot::Sender<Result<Value, Value>>)>;
static ASKED_SHIMS: LazyLock<Mutex<AskedShims>> = LazyLock::new(Default::default);

/// The app shims' windows' channels, each by its number (`Host::shim`).
#[cfg(target_os = "macos")]
pub(crate) fn shims() -> Vec<(u64, UnboundedSender<Value>)> {
    let open = HOSTS.open.lock().expect("no host panics");
    open.values().filter_map(|host| Some((host.shim?, host.to.clone()?))).collect()
}

/// Asks an app shim, over its channel `to`, `message`, and waits for its answer, or for it to end.
#[cfg(target_os = "macos")]
pub(crate) async fn ask_shim(to: &UnboundedSender<Value>, mut message: Value) -> Result<Value, Value> {
    let id = format!("shim-{}", HOSTS.next.fetch_add(1, Ordering::Relaxed));
    let (answer_to, answer) = tokio::sync::oneshot::channel();
    ASKED_SHIMS.lock().expect("no host panics").insert(id.clone(), (to.clone(), answer_to));
    message["id"] = json!(id);
    let _ = to.send(message);
    answer.await.unwrap_or_else(|_| Err(json!("its app ended")))
}

/// Where the channel is, named after the client's folder, so a client of each folder has its own: a Unix socket in
/// this user's own folder for them (Linux's `XDG_RUNTIME_DIR`, a Mac's `TMPDIR`), as a socket's address is short, and
/// on Windows a named pipe.
#[cfg(not(mobile))]
pub fn address(home: &std::path::Path) -> String {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    home.hash(&mut hasher);
    let name = format!("{}-{:016x}", ::client::identifier(), hasher.finish());
    #[cfg(unix)]
    {
        let folder = std::env::var_os("XDG_RUNTIME_DIR").map_or_else(std::env::temp_dir, std::path::PathBuf::from);
        folder.join(format!("{name}.sock")).to_string_lossy().into_owned()
    }
    #[cfg(windows)]
    format!(r"\\.\pipe\{name}")
}

/// Tells the app already running for `home`, if there is one, that it was started again, with the `one:` link it was
/// started with: the Dock's or taskbar's icon clicked, or a link opened. → whether it was told, so this start ends.
#[cfg(not(mobile))]
pub fn again(home: &std::path::Path, link: Option<&str>) -> bool {
    use std::io::Write;
    let line = format!("{}\n", json!({"again": {"link": link}}));
    #[cfg(unix)]
    let connected = std::os::unix::net::UnixStream::connect(address(home));
    #[cfg(windows)]
    let connected = std::fs::OpenOptions::new().read(true).write(true).open(address(home));
    connected.and_then(|mut running| running.write_all(line.as_bytes())).is_ok()
}

/// Serves the channel for as long as this program runs, on its runtime.
#[cfg(not(mobile))]
pub fn serve(home: &std::path::Path) -> anyhow::Result<()> {
    let address = address(home);
    let _inside = computer::runtime().enter();
    #[cfg(unix)]
    {
        // A socket left by a program that ended without removing it is in the way of a new one.
        let _ = std::fs::remove_file(&address);
        let listener = tokio::net::UnixListener::bind(&address)?;
        // Only this user reaches it.
        std::fs::set_permissions(&address, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
        crate::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                crate::spawn(talk(stream));
            }
        });
    }
    #[cfg(windows)]
    {
        use tokio::net::windows::named_pipe::ServerOptions;
        // A named pipe takes one client per instance, so another waits for the next as each connects. Its default
        // security lets only this user, the system and administrators write to it, and no other machine reaches it.
        let mut server = ServerOptions::new().first_pipe_instance(true).reject_remote_clients(true).create(&address)?;
        crate::spawn(async move {
            while server.connect().await.is_ok() {
                let Ok(next) = ServerOptions::new().reject_remote_clients(true).create(&address) else { return };
                crate::spawn(talk(std::mem::replace(&mut server, next)));
            }
        });
    }
    Ok(())
}

/// Tells every app's window `message`.
pub fn tell_all(message: Value) {
    for host in HOSTS.open.lock().expect("no host panics").values() {
        if let Some(to) = &host.to {
            let _ = to.send(message.clone());
        }
    }
    for to in HOSTS.frames.lock().expect("no host panics").values() {
        let _ = to.send(message.clone());
    }
}

/// Has every app's window end, as the device's session starts again, or the app does.
pub fn close_all() {
    tell_all(json!({"quit": true}));
}

/// Has every app's window end but `kept`'s (`<subject>|<entrypoint>`): a phone's Home, which leaves its launcher.
#[cfg(mobile)]
pub fn close_all_but(kept: Option<&str>) {
    for (key, host) in HOSTS.open.lock().expect("no host panics").iter() {
        if let Some(to) = host.to.as_ref().filter(|_| Some(key.as_str()) != kept) {
            let _ = to.send(json!({"quit": true}));
        }
    }
}

/// The apps whose windows are open, each as `open_window` opens it: its entrypoint and who it's for.
#[cfg(not(mobile))]
pub fn open_now() -> Vec<(String, Option<String>)> {
    let open = HOSTS.open.lock().expect("no host panics");
    let front = HOSTS.front.lock().expect("no host panics");
    let mut keys: Vec<_> = open.keys().collect();
    // The window in front first, which opens again first.
    keys.sort_by_key(|key| front.as_ref() != Some(*key));
    keys.into_iter()
        .filter_map(|key| key.split_once('|'))
        .map(|(subject, entrypoint)| (entrypoint.to_owned(), (!subject.is_empty()).then(|| subject.to_owned())))
        .collect()
}

/// Keeps that its person is using the window for `entrypoint`, as it takes the keyboard.
pub fn fronted(entrypoint: &str, subject: Option<&str>) {
    *HOSTS.front.lock().expect("no host panics") = Some(format!("{}|{entrypoint}", subject.unwrap_or_default()));
}

/// Opens an app in its own window, drawn here (`renderer`), at `link` (`<app>/<page>[#<fragment>]`, as a `one:` link
/// says it), or brings its window forward there if it's open. One whose page this program can't draw, or that didn't
/// open, is a window that says so, and Telemetry hears why (`native::open`). → whether its window is new and drawn
/// here, which puts the launcher away as it's first drawn (`native::events`), so the launcher stays till then.
#[cfg(not(mobile))]
pub fn open_window(entrypoint: String, subject: Option<String>, link: String) -> Result<bool, String> {
    open(entrypoint, subject, link)
}

/// Opens an app's native window again, in place of the one it had, as it reloads its page.
#[cfg(not(mobile))]
pub fn reopen(entrypoint: String, subject: Option<String>, link: String) -> Result<bool, String> {
    forget(&entrypoint, subject.as_deref());
    open(entrypoint, subject, link)
}

/// Opens an app's native window again over the page, in place of the one it had, as it reloads its page.
#[cfg(mobile)]
pub fn reopen(entrypoint: String, subject: Option<String>, link: String) -> Result<(), String> {
    forget(&entrypoint, subject.as_deref());
    crate::spawn(async move {
        let _ = open_window(entrypoint, subject, link, None).await;
    });
    Ok(())
}

/// Forgets the window open for `entrypoint`, as it's opened again in its place: what it said is no one's.
pub fn forget(entrypoint: &str, subject: Option<&str>) {
    HOSTS.open.lock().expect("no host panics").remove(&format!("{}|{entrypoint}", subject.unwrap_or_default()));
}

/// A phone opens an app in its page, as a frame, unless its page is of a version this program speaks: then
/// its window is drawn natively over the page (`renderer`), or brought forward if it's open. → whether it was.
#[cfg(mobile)]
pub async fn open_window(entrypoint: String, subject: Option<String>, link: String, icon: Option<renderer::geometry::Bounds<f32>>) -> Result<bool, String> {
    let key = format!("{}|{entrypoint}", subject.as_deref().unwrap_or_default());
    {
        let mut open = HOSTS.open.lock().expect("no host panics");
        if WEB_VIEWS.lock().expect("no host panics").contains(&key) {
            return Ok(false);
        }
        if let Some(Host { to: Some(to), .. }) = open.get(&key) {
            let _ = to.send(json!({"event": "open", "payload": link}));
            return Ok(true);
        }
        open.insert(key.clone(), Host { to: None, link: None, shim: None });
    }
    let opened = crate::native::open(&entrypoint, subject.as_deref(), &link, icon).await;
    if opened != Ok(true) {
        HOSTS.open.lock().expect("no host panics").remove(&key);
    }
    opened
}

/// The apps whose native window closed as it sent a version of the protocol this program doesn't speak, which open
/// in the page from then on.
#[cfg(mobile)]
static WEB_VIEWS: LazyLock<Mutex<std::collections::HashSet<String>>> = LazyLock::new(Default::default);

/// Opens an app in the page, as a frame, in place of its native window, as `open_window` does one that isn't drawn natively.
#[cfg(mobile)]
pub fn open_web_view(entrypoint: String, subject: Option<String>, link: String) -> Result<(), String> {
    let key = format!("{}|{entrypoint}", subject.as_deref().unwrap_or_default());
    HOSTS.open.lock().expect("no host panics").remove(&key);
    WEB_VIEWS.lock().expect("no host panics").insert(key);
    crate::app().shell.emit("open", json!(link));
    Ok(())
}

#[cfg(not(mobile))]
fn open(entrypoint: String, subject: Option<String>, link: String) -> Result<bool, String> {
    let Some(key) = claim(&entrypoint, subject.as_deref(), &link)? else { return Ok(false) };
    crate::spawn(draw(key, entrypoint, subject, link));
    Ok(true)
}

/// Opens an app's window as `open_window` does, and returns once it's open, so the next opens after it, not beside it:
/// a restarted app's windows each start a JS thread and a GPU context, which together on 4 cores took Settings 850 to
/// 1,100 ms to open where it takes 130 to 190 ms alone (the Surface, 4 Dec).
#[cfg(not(mobile))]
pub async fn open_window_in_turn(entrypoint: String, subject: Option<String>, link: String) -> Result<bool, String> {
    let Some(key) = claim(&entrypoint, subject.as_deref(), &link)? else { return Ok(false) };
    draw(key, entrypoint, subject, link).await;
    Ok(true)
}

/// Takes the window for `entrypoint` among those open, as `link` opens it: where it's open or starting already, `link`
/// is told to it. → its key where it's to be drawn here.
#[cfg(not(mobile))]
fn claim(entrypoint: &str, subject: Option<&str>, link: &str) -> Result<Option<String>, String> {
    let key = format!("{}|{entrypoint}", subject.unwrap_or_default());
    let mut open = HOSTS.open.lock().expect("no host panics");
    if let Some(host) = open.get_mut(&key) {
        match &host.to {
            Some(to) => drop(to.send(json!({"event": "open", "payload": link}))),
            None => host.link = Some(link.to_owned()),
        }
        return Ok(None);
    }
    // On a Mac an app with a bundle of its own runs in its own process, which says hello for its window (`app_shim`).
    #[cfg(target_os = "macos")]
    if crate::app_shim::upstream().is_none() && crate::app_shim::launch(entrypoint, subject) {
        open.insert(key, Host { to: None, link: Some(link.to_owned()), shim: None });
        return Ok(None);
    }
    open.insert(key.clone(), Host { to: None, link: None, shim: None });
    Ok(Some(key))
}

/// Draws `entrypoint`'s window here, for `subject`, at `link`, as it's `key` among the windows open: or the window that
/// says why it couldn't.
#[cfg(not(mobile))]
fn draw(key: String, entrypoint: String, subject: Option<String>, link: String) -> impl std::future::Future<Output = ()> + Send + 'static {
    #[cfg(target_os = "macos")]
    let alive = crate::app_shim::KeepAlive::new();
    async move {
        #[cfg(target_os = "macos")]
        let _alive = alive;
        let started = std::time::Instant::now();
        let why = match crate::native::open(&entrypoint, subject.as_deref(), &link, None).await {
            Ok(true) => return,
            Ok(false) => {
                let why = "this One App doesn't draw its page: it needs a newer One App, or the app has no such page".to_owned();
                crate::native::reported(&entrypoint, started, &why);
                why
            }
            Err(why) => why,
        };
        HOSTS.open.lock().expect("no host panics").remove(&key);
        crate::native::unopened(entrypoint, subject, link, why, false);
    }
}

/// An app's bundle started to open its window ended (`app_shim::launch`): where it didn't say hello, its window is
/// forgotten, and where it didn't start, it opens here, so it opens all the same.
#[cfg(target_os = "macos")]
pub(crate) fn unlaunched(entrypoint: &str, subject: Option<String>, started: bool) {
    let key = format!("{}|{entrypoint}", subject.as_deref().unwrap_or_default());
    let mut open = HOSTS.open.lock().expect("no host panics");
    let Some(host) = open.get_mut(&key).filter(|host| host.to.is_none()) else { return };
    let link = host.link.take().unwrap_or_else(|| entrypoint.to_owned());
    if started {
        open.remove(&key);
        return;
    }
    drop(open);
    crate::spawn(draw(key, entrypoint.to_owned(), subject, link));
}

/// Talks with one app's window until it ends, or with a second start of the app (`again`).
pub(crate) async fn talk(stream: impl AsyncRead + AsyncWrite + Send + 'static) {
    let (read, mut write) = tokio::io::split(stream);
    let mut lines = BufReader::new(read).lines();
    let (to, mut out) = unbounded_channel::<Value>();
    crate::spawn(async move {
        while let Some(message) = out.recv().await {
            let mut line = message.to_string();
            line.push('\n');
            if write.write_all(line.as_bytes()).await.is_err() {
                return;
            }
        }
    });
    let number = HOSTS.next.fetch_add(1, Ordering::Relaxed);
    let label = format!("host-{number}");
    let mut key = None;
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
        #[cfg(not(mobile))]
        if let Some(again) = message.get("again") {
            computer::again(again["link"].as_str().map(str::to_owned));
            return;
        }
        // Another network's app on this computer has the launcher's shortcut, which was pressed with this one's
        // network used last (`computer::shortcut`).
        #[cfg(not(mobile))]
        if let Some(toggle) = message.get("toggle") {
            computer::toggle(toggle["key"].as_str().map(str::to_owned));
            return;
        }
        // A page in another's frame is no app's window: it's opened as its frame is, never by a link.
        if message["hello"]["frame"] == true {
            HOSTS.frames.lock().expect("no host panics").insert(label.clone(), to.clone());
            continue;
        }
        if let Some(hello) = message.get("hello") {
            let entrypoint = hello["entrypoint"].as_str().unwrap_or_default();
            let subject = hello["subject"].as_str();
            let at = format!("{}|{entrypoint}", subject.unwrap_or_default());
            let shim = (hello["appShim"] == true).then_some(number);
            let mut open = HOSTS.open.lock().expect("no host panics");
            match open.get_mut(&at) {
                // Its window is open already, as when its app was opened from the system while it was: that one comes
                // forward, at the link this one was opened at.
                Some(Host { to: Some(other), .. }) => {
                    let _ = other.send(json!({"event": "open", "payload": hello["link"]}));
                    let _ = to.send(json!({"quit": true}));
                    return;
                }
                Some(host) => {
                    let link = host.link.take();
                    host.to = Some(to.clone());
                    host.shim = shim;
                    if let Some(link) = link {
                        let _ = to.send(json!({"event": "open", "payload": link}));
                    }
                }
                None => drop(open.insert(at.clone(), Host { to: Some(to.clone()), link: None, shim })),
            }
            key = Some(at);
            continue;
        }
        let Some(id) = message.get("id").cloned() else { continue };
        // An app shim's answer to what it was asked (`ask_shim`).
        if message.get("result").is_some() || message.get("error").is_some() {
            if let Some((_, answer)) = id.as_str().and_then(|id| ASKED_SHIMS.lock().expect("no host panics").remove(id)) {
                let _ = answer.send(message.get("error").cloned().map_or_else(|| Ok(message["result"].clone()), Err));
            }
            continue;
        }
        let (to, label) = (to.clone(), label.clone());
        crate::spawn(async move {
            let answer = match message.get("file").and_then(Value::as_str) {
                Some(address) => file(address).await.map_err(Value::from),
                None => command(&label, message["command"].as_str().unwrap_or_default(), message["args"].clone()).await,
            };
            let _ = to.send(match answer {
                Ok(result) => json!({"id": id, "result": result}),
                Err(error) => json!({"id": id, "error": error}),
            });
        });
    }
    HOSTS.frames.lock().expect("no host panics").remove(&label);
    // What it was asked and won't answer is answered so.
    ASKED_SHIMS.lock().expect("no host panics").retain(|_, (asked, _)| !asked.same_channel(&to));
    // It's forgotten, unless another window has taken its place (`open_web_view`).
    if let Some(key) = key {
        let mut open = HOSTS.open.lock().expect("no host panics");
        if open.get(&key).is_some_and(|host| host.to.as_ref().is_some_and(|ours| ours.same_channel(&to))) {
            open.remove(&key);
        }
    }
    if let Some(views) = crate::app().views.get() {
        views.gone(&label);
    }
    crate::updater::gone(&label);
}

// The UI library built into this program (`ui` in build.rs), which the network's goes in place of where it keeps a
// newer one (`page`).
include!(concat!(env!("OUT_DIR"), "/ui.rs"));

/// One file of an app's, for an app's window, as the launcher's page loads one (`Views::file`).
pub(crate) async fn file(address: &str) -> Result<Value, String> {
    // An app shim asks the One App, which keeps the network's UI library.
    #[cfg(target_os = "macos")]
    if let Some(upstream) = crate::app_shim::upstream() {
        return upstream.ask(json!({"file": address})).await.map_err(|error| error.as_str().map_or_else(|| error.to_string(), str::to_owned));
    }
    // The client's own pages are in this program, not the network's, and the UI library they're drawn with too, or
    // the network's newer one it keeps.
    if let Some(path) = address.strip_prefix(crate::native::CLIENT) {
        let kind = if path.ends_with(".json") { "application/json" } else { "text/javascript" };
        let page = crate::native::PAGES.iter().find(|(page, _)| *page == path).map(|(_, file)| BASE64.encode(file));
        let ui = || path.starts_with("/ui/").then(|| crate::page::kept(path)).flatten().map(|file| BASE64.encode(&file));
        let built_in = || UI.iter().find(|(file, _)| *file == path).map(|(_, body)| BASE64.encode(body));
        let body = page.or_else(ui).or_else(built_in).ok_or_else(|| format!("the client has no {path}"))?;
        return Ok(json!({"kind": kind, "body": body}));
    }
    let (kind, file) = crate::views()?.file(address).await.map_err(|error| format!("{error:#}"))?;
    Ok(json!({"kind": kind, "body": BASE64.encode(&file)}))
}

/// A file a tool answered with, a `data:` address or where this client keeps it (`/.file/<name>/<type>`), written to a
/// file of its own in the temporary folder and opened by the app the device has for its kind of file.
async fn open_file(address: &str) -> Result<(), String> {
    let (kind, bytes) = match address.strip_prefix("data:") {
        Some(data) => {
            let (kind, body) = data.split_once(',').ok_or("that isn't a file")?;
            (kind.trim_end_matches(";base64").to_owned(), BASE64.decode(body.as_bytes()).map_err(|error| error.to_string())?)
        }
        None => {
            let at = url::Url::parse("oneapp://files.localhost/").and_then(|base| base.join(address)).map_err(|error| error.to_string())?;
            crate::views()?.file(at.as_str()).await.map_err(|error| format!("{error:#}"))?
        }
    };
    let extension = mime_guess::get_mime_extensions_str(&kind).and_then(|extensions| extensions.first()).ok_or_else(|| format!("This device has no app for {kind}."))?;
    let (mut file, path) = tempfile::Builder::new().prefix("one-").suffix(&format!(".{extension}")).tempfile().map_err(|error| error.to_string())?.keep().map_err(|error| error.to_string())?;
    std::io::Write::write_all(&mut file, &bytes).map_err(|error| error.to_string())?;
    crate::app().shell.open_file(&path)
}

/// The file at `address`, an app's for an app's window (`file`), as what it is never changes: the version it's of
/// (`Views::resource`), or for the client's own pages, the client's, with the network's page it keeps, which is
/// another as a phone's window reloads on a newer one (`page::load`).
pub(crate) async fn resource(address: &str) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    if let Some(upstream) = crate::app_shim::upstream() {
        let resource = upstream.command("resource", json!({"address": address})).await;
        return resource.map(|resource| resource.as_str().unwrap_or_default().to_owned()).map_err(|error| error.to_string());
    }
    if address.starts_with(crate::native::CLIENT) {
        return Ok(crate::page::version().map_or_else(|| address.to_owned(), |version| format!("{address}#{version}")));
    }
    let address = url::Url::parse(address).map_err(|error| error.to_string())?;
    let (resource, _) = crate::views()?.resource(&address).await.map_err(|error| format!("{error:#}"))?;
    Ok(resource)
}

/// What an app's native window changes of this device (`client({ ... })` in the UI library), answered as the window
/// page answers a web view's (`respond` in bridge.js): its person signs it out, a phone's push tries again, a phone's
/// Settings page opens, it becomes a server or stops being one, it takes its update, or on a computer the launcher's
/// shortcut is chosen (`shortcut`, global-hotkey's words, or null for its default), or let go of while another is
/// recorded (`shortcutPaused`), or another network's app on the computer shows its launcher in this one's place
/// (`network`).
async fn change(args: &Value) -> Result<Value, String> {
    use crate::*;
    if args["leave"] == true {
        return sign_out().await.map(|()| Value::Null);
    }
    if args["push"] == true {
        return push().await;
    }
    if let Some(which) = args.get("settings") {
        #[cfg(target_os = "ios")]
        if which == "app" {
            return settings().map(|()| json!({"message": ""}));
        }
        let _ = which;
        return Err("This device has no Settings to open here.".into());
    }
    if let Some(on) = args.get("login") {
        #[cfg(not(mobile))]
        return crate::login::set(on == true).map(|()| json!({"message": ""})).map_err(|error| format!("{error:#}"));
        #[cfg(mobile)]
        return Err(format!("This device has no login items ({on})."));
    }
    if let Some(keys) = args.get("shortcut") {
        #[cfg(not(mobile))]
        return crate::computer::change_shortcut(keys.as_str().map(str::to_owned)).await;
        #[cfg(mobile)]
        return Err(format!("This device has no shortcut ({keys})."));
    }
    if let Some(network) = args.get("network") {
        #[cfg(not(mobile))]
        return crate::computer::switch(network.as_str().unwrap_or_default());
        #[cfg(mobile)]
        return Err(format!("This device runs one network ({network})."));
    }
    if let Some(paused) = args.get("shortcutPaused") {
        #[cfg(not(mobile))]
        return crate::computer::pause_shortcut(paused == true).await;
        #[cfg(mobile)]
        return Err(format!("This device has no shortcut ({paused})."));
    }
    if let Some(on) = args.get("serve") {
        return serve(on == true).await.map(|message| json!({"message": message}));
    }
    if args["update"] == true {
        return update().await.map(|message| json!({"message": if message.is_empty() { "Updating…".into() } else { message }}));
    }
    let changes: Vec<&String> = args.as_object().into_iter().flat_map(|args| args.keys()).collect();
    Err(format!("This client changes no {}", changes.iter().map(|change| change.as_str()).collect::<Vec<_>>().join(", ")))
}

/// What the launcher's page (`main`) or an app's window (`label`) asks, by the page's commands (`invoke`).
pub(crate) async fn command(label: &str, command: &str, args: Value) -> Result<Value, Value> {
    // An app shim asks the One App's client, but for the recovery key's window, which is a sheet on its own window.
    #[cfg(target_os = "macos")]
    if let Some(upstream) = crate::app_shim::upstream().filter(|_| command != "recovery") {
        return upstream.command(command, args).await;
    }
    match command {
        // What a page asks the network, answered with the JSON-RPC error its server, or the client, said
        // (`commands::request`), where every other command's error is a message.
        "request" => {
            let text = |name: &str| args[name].as_str().map(str::to_owned);
            let view = text("view").unwrap_or_default();
            crate::views().map_err(Value::from)?.asked(label, &view);
            crate::request(view, text("method").unwrap_or_default(), args["params"].clone()).await
        }
        _ => answered(label, command, args).await.map_err(Value::from),
    }
}

async fn answered(label: &str, command: &str, args: Value) -> Result<Value, String> {
    use crate::*;
    let text = |name: &str| args[name].as_str().map(str::to_owned);
    let launcher = label == "main";
    let done = |()| Value::Null;
    match command {
        // Where the device is, and for an app's window the name of its app, as its shortcut has it.
        "start" => {
            #[allow(unused_mut)]
            let mut started = start().await?;
            // A phone's page names its apps, not its shortcuts.
            #[cfg(not(mobile))]
            if !launcher {
                started["name"] = json!(text("entrypoint").and_then(|entrypoint| crate::shortcuts::name(&entrypoint)));
            }
            Ok(started)
        }
        // An app opened from the launcher comes in front, and the launcher goes.
        #[cfg(not(mobile))]
        "open_window" => {
            let drawn = open_window(text("entrypoint").unwrap_or_default(), text("subject"), text("link").unwrap_or_default())?;
            if launcher && !drawn {
                computer::hide(false);
            }
            Ok(Value::Null)
        }
        // On a phone, another app an app opens opens as a link the page follows.
        #[cfg(mobile)]
        "open_window" => Ok(done(app().shell.emit("open", json!(text("link").unwrap_or_default())))),
        // The Home Screen, from an app's own window: on a phone under every app's window, which close, and not
        // itself, which closing every window did, black until the app started again.
        #[cfg(not(mobile))]
        "front" => Ok(done(computer::summon())),
        #[cfg(mobile)]
        "front" => Ok(done(crate::native::computer::summon())),
        // Escape on the launcher, or its page done with it (`leave`).
        #[cfg(not(mobile))]
        "hide" => Ok(done(computer::hide(true))),
        // As tall as the launcher's content, or its tallest (`fit` in bridge.js).
        #[cfg(not(mobile))]
        "resize" if launcher => Ok(done(computer::resize(None, args["height"].as_f64()))),
        "theme" if launcher => Ok(done(theme(serde_json::from_value(args["theme"].clone()).unwrap_or_default()))),
        "theme" => Ok(done(chose(serde_json::from_value(args["theme"].clone()).unwrap_or_default()))),
        "open_url" => {
            let url = text("url").filter(|url| url.starts_with("https://") || url.starts_with("http://")).ok_or("that isn't a web address")?;
            app().shell.open_url(&url).map(done)
        }
        // A file an app opened (`open` in core/ui).
        "open_file" => open_file(&text("address").unwrap_or_default()).await.map(done),
        "retry" => retry().await.map(done),
        "apps" => apps(text("subject")).await,
        "refresh" => refresh(text("view").unwrap_or_default()).await.map(done),
        "client" => client(),
        "serve" => serve(args["on"].as_bool() == Some(true)).await.map(Value::from),
        "update" => update().await.map(Value::from),
        "visible" => {
            let views = views()?;
            views.shown(label, args["onScreen"].as_bool() == Some(true));
            if args["onScreen"].as_bool() == Some(true) {
                crate::updater::looked();
            }
            crate::spawn(crate::updater::ready());
            if args["onScreen"].as_bool() == Some(true) {
                views.caught_up().await
            }
            Ok(Value::Null)
        }
        "upload" => {
            let body = BASE64.decode(args["body"].as_str().unwrap_or_default().as_bytes()).map_err(|error| error.to_string())?;
            upload_file(args["app"].as_str().unwrap_or_default(), body).await
        }
        "change" => change(&args).await,
        "recovery" => crate::native::recovery(args["typed"] == true, text("subject"), args["owner"].as_u64()).await.map(|done| json!({"done": done})),
        "recovery_key" => recovery_key(text("subject")).await.map(Value::from),
        "recover" => recover(text("key").unwrap_or_default(), text("subject")).await.map(done),
        "close" => close(text("view").unwrap_or_default()).map(done),
        // Whether the window holds something its person typed and hasn't sent, which a new build waits for (`updater`).
        "editing" => Ok(done(crate::updater::editing(label, args["editing"].as_bool() == Some(true)))),
        "reconnect" => reconnect().map(done),
        "sign_out" => sign_out().await.map(done),
        "push" => push().await,
        "listen" => listen().map(done),
        "opened" => opened(text("view").unwrap_or_default(), args["ms"].as_u64().unwrap_or_default() as u32).map(done),
        "report" => Ok(done(report(args["record"].clone()))),
        "waited" => Ok(done(waited(text("view").unwrap_or_default(), text("place").unwrap_or_default(), args["ms"].as_u64().unwrap_or_default()))),
        // What an app shim's window does that only the One App knows of (`app_shim`).
        "resource" => resource(&text("address").unwrap_or_default()).await.map(Value::from),
        "deployed" => Ok(done(deployed(&text("app").unwrap_or_default()))),
        "snapshot_file" => Ok(json!(crate::native::snapshot_file(&text("entrypoint").unwrap_or_default(), text("subject").as_deref()))),
        #[cfg(not(mobile))]
        "menu_bar_extra" => Ok(done(computer::menu_bar(&text("app").unwrap_or_default(), args["change"].clone()))),
        // A phone's status bar and haptics, and the web view's own back and forward, which the launcher has none of.
        "status_bar" | "navigation_gestures" => Ok(Value::Null),
        command if command.starts_with("plugin:") => Ok(Value::Null),
        _ => Err(format!("The app has no {command}")),
    }
}
