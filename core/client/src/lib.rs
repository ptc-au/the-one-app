//! One Core in a client: what every client and every app's client-side code stands on. It holds the device's key,
//! reaches a server by its key and asks it, keeps what servers answered (`kept`), and answers what an app's page asks
//! through its bridge (`Subscription`). The clients are programs on it (`clients/`): the CLI and MCP, and the app, a window
//! on it. A program is built with the native code of the apps it ships with, which fills in what a device does of
//! a tool's inputs (`resolve`).
//!
//! A client asks a server in MCP's JSON-RPC: one message on a stream of its own, and the answer back on that stream.
//! A server tells a client something the same way, on a stream the server opens. No connection is kept open for
//! that: a client that wants to hear, as the app does while it runs, says it's watching, and a server connects to it
//! when there's something to say. A server acting for its person asks a watching client to call a tool of the device's
//! own the same way too, as MCP has a server send requests to its client (`DeviceTools`).

/// The files agent tools read in their person's home folder, kept as their network says.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub mod agent_files;
/// The AI plans signed in on a computer, read from their providers.
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
pub mod ai_usage;
pub mod builds;
mod auth;
mod cache;
/// Wake-ups: the events this device's person subscribed it to, sent to destinations on this computer.
pub mod events;
/// How busy a computer or server is, which a phone isn't asked.
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
pub mod load;
#[cfg(feature = "relay")]
pub mod relay;
mod link;
mod poll;
mod resolve;
mod rpc;
pub mod scanned;
pub mod sealed;
pub mod signed;
pub mod serve;
mod state;
pub mod status;
pub mod native;
pub mod stdio;
pub mod system;
mod telemetry;
pub use telemetry::report_unopened;
mod transport;
pub mod wakes;
pub mod watched;

use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant, SystemTime};
use std::{env, fs};

use anyhow::{Context, Result};
use futures_util::future::BoxFuture;
use iroh::SecretKey;
use serde_json::{Value, json};
use tokio::sync::{Mutex, broadcast, watch};
use tokio::time::timeout;

pub use resolve::{InputResolver, Input};
pub use cache::{Changed, Subscription};
pub use state::{State, Connection};
pub use auth::{Network, DeviceAuthorization, NotApproved};
pub use poll::{Heard, heard};
pub use wakes::{Arrived, Limits, Wake, Wakes};
pub use transport::{ALPN, LIMIT, CONNECT, THERE, REFUSED, STOPPED, endpoint, address, relay, relays, RequestError, Reached, Unreached, notify};
pub use rpc::{RpcError, progress_token, request_id, progress, progress_message};
use auth::{NetworkConfig, sessions};
use transport::{Reach, Link, accept};
use state::reconnecting;
use telemetry::resource;

static BUILD: std::sync::OnceLock<&'static str> = std::sync::OnceLock::new();

/// Says which build this program is, the commit it was built from (`build_name.rs`), which only the program that is it
/// knows without every library it's built on being built again for each commit. It's the first thing a program does,
/// as `main` does; a phone's entries say it each, whichever the system starts first, and the first is kept.
pub fn set_build(build: &'static str) {
    BUILD.get_or_init(|| build);
}

/// The build this program is, as it said (`set_build`).
pub fn build() -> &'static str {
    BUILD.get().expect("a program says its build before anything else (client::set_build)")
}

/// The kind of machine this build is for, as builds are named, the same as a server names it (`OneCore.Builds`):
/// `linux-x86_64`, `macos-aarch64`. It's the target it was compiled for, so the x64 build an ARM PC runs emulated says
/// `windows-x86_64`.
pub fn target() -> String {
    format!("{}-{}", env::consts::OS, env::consts::ARCH)
}

/// The protocols this build speaks with the network's other parts, from `oldest` to `newest` (`core/protocol.json`),
/// numbered as MCP's `protocolVersion` is, apart from the builds that speak them: what crosses the wire between a
/// client, the edge and a server. Every part says its range (`_meta.protocol` in each request, and as a server or a
/// device says what it is), and two parts are refused only where their ranges don't overlap. A change to what crosses
/// the wire raises `newest`, the newer part speaking the older protocol beside it; `oldest` is raised in a change of
/// its own, once every part has the newer build (`tooling/release` refuses it before then).
pub static PROTOCOL: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| {
    let protocol: Value =
        serde_json::from_str(include_str!("../../protocol.json")).expect("core/protocol.json is JSON");
    json!({"oldest": protocol["oldest"], "newest": protocol["newest"]})
});

/// What a device says of itself as it asks for its token, which the network keeps so a list of its devices says
/// which build each is: its build, the protocols it speaks, its kind of machine and its name, and the `command` that
/// ran it if a terminal did (`Client::terminal`), which a device let in before the network asked for it says here.
fn device_info(command: Option<&str>) -> Value {
    json!({"build": build(), "protocol": *PROTOCOL, "target": target(), "name": name(), "command": command})
}

/// What an app's native code does on the device itself, when a server acting for the device's person asks: a call of
/// one of the app's tools that act on the device, as Computer Use's on a phone's own screen. A server asks it as MCP's
/// `tools/call`, the tool named as the network names its tools (`computer-use_screenshot`), and it's answered as a
/// tool's call is. Only a client that's watching is asked, as the app is while it runs.
pub trait DeviceTools: Send + Sync {
    /// The app whose tools these are.
    fn app(&self) -> &'static str;

    /// Which of these tools `name`, as the network names it, is, asked with `meta` (the request's `_meta`): `name`
    /// without its app's name, or none where it isn't one of these.
    fn tool<'a>(&self, name: &'a str, _meta: &Value) -> Option<&'a str> {
        name.strip_prefix(self.app())?.strip_prefix('_')
    }

    /// Calls the tool named `tool`, without its app's name, with `arguments`, and gives its result, as MCP's
    /// `CallToolResult`. An error is its result too, with `isError`.
    fn call<'a>(&'a self, tool: &'a str, arguments: Value) -> BoxFuture<'a, Result<Value>>;

    /// `call`, for the call its person signed that it's done for (`signed`), none where a grant covers it or the
    /// network, being built, has no edge: what an app's tools do for whichever app asked differs by it (`stdio::Programs`).
    fn call_for<'a>(&'a self, tool: &'a str, arguments: Value, _signed: Option<signed::Call>) -> BoxFuture<'a, Result<Value>> {
        self.call(tool, arguments)
    }

    /// Whether `call`, which this device's person signed, asks for `tool` (without its app's name) with `arguments`:
    /// that it's a call of that tool with them (`signed::asks_for`). An app whose server asks its tools for something
    /// else a person called says here what it allows, which no server can change.
    fn allows(&self, tool: &str, arguments: &Value, call: &signed::Call) -> bool {
        signed::asks_for(&format!("{}_{tool}", self.app()), arguments, call)
    }
}

/// A device's own runtime of the apps' tools: it runs, in its own V8, a tool whose bindings it has all of (`FETCH`, `APPS`,
/// `ASSETS`: what a server's listing marks `_meta["one/local"]`), where a call would otherwise go to a server and back.
pub trait Local: Send + Sync {
    /// Runs `export` of `app` at `code`, as `caller` (the person asking, on this device) for `subject`, with `args`, and
    /// gives its result as MCP's `CallToolResult`, or why it couldn't be run at all.
    fn call<'a>(&'a self, app: &'a str, export: &'a str, code: &'a str, args: Value, subject: Option<String>, caller: Value) -> BoxFuture<'a, Result<Value>>;
}

/// What this device is called, as its person named it and its system says to an app that asks without a
/// permission: a Mac's name in its settings ("Andre's MacBook Air"), a Linux machine's pretty hostname if it has one,
/// and another computer's name as a host; an Android phone's name in its settings or else its model, and an iPhone's
/// name from UIKit, which without Apple's entitlement for it is "iPhone" or "iPad". It names a device and a server
/// alike. A phone has no name of its own as a host: that's `localhost`.
#[cfg(target_os = "macos")]
pub fn name() -> String {
    let named = std::process::Command::new("scutil").args(["--get", "ComputerName"]).output();
    match named {
        Ok(named) if named.status.success() => String::from_utf8_lossy(&named.stdout).trim().to_owned(),
        _ => gethostname::gethostname().to_string_lossy().into_owned(),
    }
}

#[cfg(target_os = "linux")]
pub fn name() -> String {
    // Where systemd keeps it, as `hostnamectl set-hostname --pretty` sets it.
    let info = fs::read_to_string("/etc/machine-info").unwrap_or_default();
    let pretty = info.lines().find_map(|line| line.strip_prefix("PRETTY_HOSTNAME="));
    match pretty.map(|pretty| pretty.trim_matches('"').trim()).filter(|pretty| !pretty.is_empty()) {
        Some(pretty) => pretty.to_owned(),
        None => gethostname::gethostname().to_string_lossy().into_owned(),
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android", target_os = "macos", target_os = "linux")))]
pub fn name() -> String {
    gethostname::gethostname().to_string_lossy().into_owned()
}

#[cfg(target_os = "ios")]
pub fn name() -> String {
    // UIKit answers on the main thread.
    dispatch2::run_on_main(|main| objc2_ui_kit::UIDevice::currentDevice(main).name().to_string())
}

#[cfg(target_os = "android")]
pub fn name() -> String {
    use jni::objects::{JObject, JString};
    let named = || -> jni::errors::Result<String> {
        let (vm, context) = android_context();
        let vm = unsafe { jni::JavaVM::from_raw(vm.cast()) }?;
        let mut env = vm.attach_current_thread()?;
        let context = unsafe { JObject::from_raw(context.cast()) };
        let text = |env: &mut jni::JNIEnv, string: JObject| -> jni::errors::Result<String> {
            if string.is_null() {
                return Err(jni::errors::Error::NullPtr("nothing was said"));
            }
            Ok(env.get_string(&JString::from(string))?.into())
        };
        let set = (|| {
            let resolver =
                env.call_method(&context, "getContentResolver", "()Landroid/content/ContentResolver;", &[])?.l()?;
            let setting = env.new_string("device_name")?;
            let get = "(Landroid/content/ContentResolver;Ljava/lang/String;)Ljava/lang/String;";
            let string = env
                .call_static_method(
                    "android/provider/Settings$Global",
                    "getString",
                    get,
                    &[(&resolver).into(), (&setting).into()],
                )?
                .l()?;
            text(&mut env, string)
        })();
        if set.is_err() {
            env.exception_clear()?;
        }
        set.or_else(|_| {
            let model = env.get_static_field("android/os/Build", "MODEL", "Ljava/lang/String;")?.l()?;
            text(&mut env, model)
        })
    };
    named().unwrap_or_else(|_| "An Android phone".to_owned())
}

/// The app's Java VM and its application's context on Android, for native code that asks Android something through
/// JNI: what the app's window gives `ndk_context` as it starts, or what the app gave `started_without_window` where it
/// started for something else first, as a push that wakes it does. Each is valid until the process ends.
#[cfg(target_os = "android")]
pub fn android_context() -> (*mut std::ffi::c_void, *mut std::ffi::c_void) {
    match WITHOUT_WINDOW.get() {
        Some(&(vm, context)) => (vm as _, context as _),
        None => {
            let android = ndk_context::android_context();
            (android.vm(), android.context())
        }
    }
}

/// Keeps the app's Java VM and its application's context, a global reference, where the app starts without its
/// window: the window's runtime gives `ndk_context` its own as it starts, once, and refuses to if it was given one
/// already, so this is kept apart from it.
///
/// # Safety
///
/// Both must stay valid until the process ends.
#[cfg(target_os = "android")]
pub unsafe fn started_without_window(vm: *mut std::ffi::c_void, context: *mut std::ffi::c_void) {
    let _ = WITHOUT_WINDOW.set((vm as usize, context as usize));
}

#[cfg(target_os = "android")]
static WITHOUT_WINDOW: std::sync::OnceLock<(usize, usize)> = std::sync::OnceLock::new();

/// What asks over the web: the presigner at a network's address, the bucket by a link, and the core's release, whose
/// builds every update downloads. Its TLS is the one iroh reaches the relay with.
pub fn web() -> Result<reqwest::Client> {
    let mut tls = iroh::tls::CaTlsConfig::default().client_config(iroh::tls::default_provider())?;
    // HTTP/2 where the site speaks it, as the network's edge does, so what's asked at once shares one connection: a
    // server's start asks the presigner up to 16 things at once (`serving/prefetch.rs`), each over a TLS connection
    // of its own on HTTP/1.1. reqwest offers neither by itself with a TLS config it's given.
    tls.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(reqwest::Client::builder().tls_backend_preconfigured(tls).connect_timeout(WEB_CONNECT).build()?)
}

/// How long an app's client waits for a server's answer where a request says none (`Client::waits`).
pub const WAITS: Duration = Duration::from_secs(30);

/// How long connecting over the web may take: TCP sends a connection's first packet again after one second and then
/// three more, so two lost on a lossy link take seven. At three seconds, an update's download from GitHub timed out
/// now and then from machines whose every other connection worked (20 Nov). What must fail fast says so itself
/// (`.timeout(CONNECT)`).
const WEB_CONNECT: Duration = Duration::from_secs(15);

/// How long a client that closes waits for a connection to a server still being made, before it ends without telling
/// one what it kept, which it tells next time: `one serve run` waited 26 s to end once its server had stopped (2 Dec).
const CLOSING: Duration = Duration::from_secs(1);

fn hex(bytes: &[u8]) -> String {
    data_encoding::HEXLOWER.encode(bytes)
}

/// The key kept in `file`, which is made on first use. It's made whole under a name of its own and then given its
/// name only if nothing has it yet, so of two programs that start at once in a new home, as the app and a command
/// can, one makes it and the other reads it whole. `tempfile` gives it that name without a hard link where the
/// system has a rename that won't replace, which a phone needs: Android lets an app make no hard links. It's on the
/// disk before it has its name and the name after (`cache::write`), so a system that dies in between leaves no file
/// with nothing in it. A file that is one anyway, from before that or a disk that failed, holds no key and never
/// will, so it's made again: the device is a new one. Its token was made for the key it had, which no network takes
/// with another (`This network doesn't know you`, for good), so a key made anew drops the token kept beside it
/// (`forget_token`) before it's given its name: nobody's, the device asks to be let in, and the old key's device is
/// left in the network's list until its token ends.
pub fn key(file: &Path) -> Result<SecretKey> {
    let read = || -> Result<Option<SecretKey>> {
        match fs::read(file) {
            Ok(bytes) => Ok(<[u8; 32]>::try_from(bytes).ok().map(|bytes| SecretKey::from_bytes(&bytes))),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error).with_context(|| format!("couldn't read {}", file.display())),
        }
    };
    if let Some(key) = read()? {
        return Ok(key);
    }
    let folder = file.parent().context("a key is kept in a folder")?;
    fs::create_dir_all(folder)?;
    // A file that holds no key is taken away first, so the one made after it is given the name with nothing there.
    match fs::remove_file(file) {
        Err(error) if error.kind() != ErrorKind::NotFound => {
            return Err(error).with_context(|| format!("couldn't remove {}, which holds no key", file.display()));
        }
        _ => {}
    }
    auth::forget_token(folder)?;
    let key = SecretKey::generate();
    let write_key = || -> Result<()> {
        let mut making = tempfile::NamedTempFile::new_in(folder)?;
        making.write_all(&key.to_bytes())?;
        making.as_file().sync_all()?;
        making.persist_noclobber(file).map_err(|error| error.error)?;
        cache::sync_folder(folder)
    };
    match write_key() {
        Ok(()) => Ok(key),
        Err(error) if error.downcast_ref::<std::io::Error>().is_some_and(|error| error.kind() == ErrorKind::AlreadyExists) => {
            read()?.context("another program made a key that holds none")
        }
        Err(error) => Err(error).with_context(|| format!("couldn't make {}", file.display())),
    }
}

/// The folder a client on a computer is kept in: `ONE_HOME` if that's set, as a network made to build or test with
/// sets it, and otherwise where the system keeps an app's data on this machine, under a name of this client's own:
/// on Windows `%LOCALAPPDATA%`, as a device's key and a server's builds are this PC's and never roam with its person.
/// A phone gives its app a folder instead.
pub fn home() -> Result<PathBuf> {
    match env::var_os("ONE_HOME") {
        Some(home) => Ok(home.into()),
        None => Ok(dirs::data_local_dir().context("this system has no folder for an app's data: set ONE_HOME")?.join(identifier())),
    }
}

/// What the app is to the system it's on: the name of its folder, and of the app among a phone's. On a Mac it's the
/// identifier of the bundle its program is in (`ONE_PROGRAM`'s, where another runs for it, as an app's own bundle's
/// does, `clients/app/src/app_shim.rs`), as the system knows it, which a network's finishing sets
/// (`tooling/mac-app`), so a network's own app keeps its own folder beside the One App's, and is never compiled
/// in. Elsewhere, or out of a bundle, it's the build's Tauri identifier (`build.rs`). The app before this one is
/// `one` and `the One App` there, and this is neither. A debug build's has `.dev` after it (`build.rs`): a client of
/// its own, never the installed one's.
pub fn identifier() -> &'static str {
    &bundle().identifier
}

/// The app's name, as a person sees it: its Mac bundle's (`CFBundleName`), as for `identifier`, on Windows and Linux
/// its `network`'s, and otherwise `clients/app/tauri.conf.json`'s `productName` (`build.rs`).
pub fn app_name() -> &'static str {
    &bundle().name
}

/// What a person types to run this program, which a network names as it names its app, by Tauri's `mainBinaryName`
/// (`tooling/mac-app` makes the bundle's program that): `one`, or `ptc` for PTC's. It's what the program says of itself
/// where a person or an agent reads it, and what `git-remote-` and `::` in a git address are followed by. On a Mac it's
/// its bundle's (`CFBundleExecutable`), through any link to it, as for `identifier`, on Windows and Linux its
/// `network`'s; elsewhere it's `one`.
pub fn command() -> &'static str {
    &bundle().command
}

struct Bundle {
    identifier: String,
    name: String,
    command: String,
}

fn bundle() -> &'static Bundle {
    static BUNDLE: std::sync::OnceLock<Bundle> = std::sync::OnceLock::new();
    BUNDLE.get_or_init(|| {
        #[cfg(target_os = "macos")]
        if let Some(info) = env::var_os("ONE_PROGRAM").map(PathBuf::from).or_else(|| env::current_exe().ok()).and_then(|program| system::bundle_info(&program)) {
            let said = |key: &str| info.get(key).and_then(|value| value.as_string()).map(str::to_owned);
            if let (Some(identifier), Some(name), Some(command)) =
                (said("CFBundleIdentifier"), said("CFBundleName"), said("CFBundleExecutable"))
            {
                return Bundle { identifier, name, command };
            }
        }
        let built = Bundle { identifier: env!("ONE_IDENTIFIER").to_owned(), name: env!("ONE_APP_NAME").to_owned(), command: "one".to_owned() };
        // On Windows and Linux, where an app has no bundle that says them, a network's own app says them in its
        // `network`, beside its address, as its network names them (`tooling/installers`).
        #[cfg(any(windows, target_os = "linux"))]
        if let Some(named) = bundled_file().and_then(|network| serde_json::from_slice::<Named>(&network).ok()) {
            return Bundle {
                identifier: named.identifier.unwrap_or(built.identifier),
                name: named.name.unwrap_or(built.name),
                command: named.command.unwrap_or(built.command),
            };
        }
        built
    })
}

/// A network's own app's icon on Windows, an .ico beside its program, as its `network` is (`tooling/installers`), which
/// an update, replacing the program alone, leaves: its notifications' and its ring's, where it has one, as its windows'
/// are (`register_window_class` in the renderer).
#[cfg(windows)]
pub fn icon() -> Option<PathBuf> {
    Some(env::current_exe().ok()?.with_file_name("icon.ico")).filter(|icon| icon.exists())
}

/// What a network's own app's `network` says of it beside its address, where its network names it, as Tauri's config
/// does (`productName`, `identifier`, `mainBinaryName`): its name, its identifier and its command.
#[cfg(any(windows, target_os = "linux"))]
#[derive(serde::Deserialize)]
struct Named {
    name: Option<String>,
    identifier: Option<String>,
    command: Option<String>,
}

/// The `network` file an app made for one network has among its resources, if it has one: `{"address": "https://..."}`,
/// with its name, identifier and command on Windows and Linux (`Named`), which the network's finishing puts in the
/// plain build, as white-label apps are made (`tooling/testflight`). An app with none starts on no network until one is
/// given. Its resources are beside its program, or a Mac bundle's
/// `Contents/Resources`, or on Android its APK's `assets`.
fn bundled() -> Result<Option<NetworkConfig>> {
    let Some(network) = bundled_file() else { return Ok(None) };
    Ok(Some(serde_json::from_slice(&network).context("the app's own `network` isn't a network's address")?))
}

/// The address of the network an app was made for (`bundled`), which it knows before it opens its client: an Android
/// app's own links are its network's.
pub fn bundled_address() -> Option<String> {
    bundled().ok().flatten().map(|config| config.address)
}

#[cfg(not(target_os = "android"))]
fn bundled_file() -> Option<Vec<u8>> {
    let program = env::current_exe().ok()?.canonicalize().ok()?;
    let folder = program.parent()?;
    #[cfg(target_os = "macos")]
    let folder = &folder.parent()?.join("Resources");
    fs::read(folder.join("network")).ok()
}

#[cfg(target_os = "android")]
fn bundled_file() -> Option<Vec<u8>> {
    use jni::objects::JObject;
    let (vm, context) = android_context();
    let vm = unsafe { jni::JavaVM::from_raw(vm.cast()) }.ok()?;
    let mut env = vm.attach_current_thread().ok()?;
    let context = unsafe { JObject::from_raw(context.cast()) };
    let mut read = || -> jni::errors::Result<Vec<u8>> {
        let assets = env.call_method(&context, "getAssets", "()Landroid/content/res/AssetManager;", &[])?.l()?;
        let name = env.new_string("network")?;
        let stream = env.call_method(&assets, "open", "(Ljava/lang/String;)Ljava/io/InputStream;", &[(&name).into()])?.l()?;
        let buffer = env.new_byte_array(4096)?;
        let mut bytes = Vec::new();
        loop {
            let count = env.call_method(&stream, "read", "([B)I", &[(&buffer).into()])?.i()?;
            if count < 0 {
                break;
            }
            let mut chunk = vec![0i8; count as usize];
            env.get_byte_array_region(&buffer, 0, &mut chunk)?;
            bytes.extend(chunk.into_iter().map(|byte| byte as u8));
        }
        env.call_method(&stream, "close", "()V", &[])?;
        Ok(bytes)
    };
    let bytes = read();
    // An app with no `network` among its assets: AssetManager says so by throwing.
    if bytes.is_err() {
        let _ = env.exception_clear();
    }
    bytes.ok()
}

/// A client, kept in its home folder: its `key`, where its `network` is or its `servers` are, and what servers
/// answered (`kept`).
pub struct Client {
    home: PathBuf,
    key: SecretKey,
    /// Its network's address, if it has one: a network on one machine has none.
    address: Option<String>,
    /// Where it is with its network, which only `moved` changes.
    state: watch::Sender<State>,
    /// One ask of the network's address for this device's token at a time (`admit`), however many find at once that
    /// it may be nobody's.
    admitting: Mutex<()>,
    /// Said by its person trying again, so a network that didn't answer is asked now rather than when it next would
    /// (`reconnecting`).
    again: Arc<tokio::sync::Notify>,
    /// Said by whatever tells it its person approved it, so a device showing a code asks at once (`approved`).
    approval: Arc<tokio::sync::Notify>,
    /// Its endpoint, its network and whose device it is, which are made again with each new token (`relink`).
    link: std::sync::RwLock<Link>,
    /// The endpoint the last `relink` replaced, open until its token ends or the next `relink`, whichever is first.
    retired: std::sync::Mutex<Option<iroh::Endpoint>>,
    reach: Mutex<Reach>,
    notifications: broadcast::Sender<(String, Value)>,
    /// What every request says of who it's from and for, where the environment says: `ONE_LINK` is a sharing link,
    /// whose holder asks, `ONE_AS` names a user to act as, which only a server of a network being built allows,
    /// `ONE_SUBJECT` names the group it's for (`groups/family`), or `network`, and `ONE_SERVER` the server, by its
    /// machine's name or its key, that runs each app's tool it calls, which only that server runs.
    says: Vec<(&'static str, String)>,
    /// Whether this client is to hear what changes, so its servers are to tell it.
    watching: AtomicBool,
    /// What its views read, as it says it to each server it watches (`watched`), and the views (`Subscription`).
    watched: std::sync::Mutex<watched::Watched>,
    views: std::sync::Mutex<Vec<std::sync::Weak<Subscription>>>,
    /// What the native code of the apps the program ships with fills in of a tool's inputs (`resolve`).
    resolvers: Vec<Arc<dyn InputResolver>>,
    /// The tools of the device's own that the native code of the apps the program ships with answers a server.
    tools: Vec<Arc<dyn DeviceTools>>,
    /// Its person's apps and grants, as the network's edge last listed them (`signed`), when it listed them, and when it
    /// was last asked.
    theirs: Mutex<Option<(Option<signed::Theirs>, Instant, Instant)>>,
    /// What each call it did for its person answered, by its claim, for a while (`transport::answer`).
    done: std::sync::Mutex<std::collections::HashMap<String, (futures_util::future::Shared<BoxFuture<'static, Value>>, Instant)>>,
    /// What this client knows of each tool, as a server last listed them (`resolve`).
    listed: std::sync::Mutex<Option<Arc<resolve::Listed>>>,
    /// Asking a server for `tools/list`, one at a time, so concurrent startup calls don't stampede.
    listing: Mutex<()>,
    /// The runtime that runs the tools this device's bindings give, once its program opened one (`set_local`).
    local: std::sync::OnceLock<Arc<dyn Local>>,
    /// The idempotency key of each write answered with a task, by its `taskId`, until the task is seen ended: what
    /// opens an answer the task keeps sealed (`rpc::opened_task`).
    tasks: std::sync::Mutex<std::collections::HashMap<String, String>>,
    /// What this device has seen of each app's data, as servers answered it (`_meta.session`), which each request says,
    /// so whichever server answers next answers no older (`OneCore.Call.session/2`), as Cosmos DB's session token
    /// is kept. It's kept in its home (`session`), as `one` is a new run for each command.
    session: std::sync::Mutex<serde_json::Map<String, Value>>,
    /// What this client says of itself in what it records (`report`), as OpenTelemetry's resource attributes say a
    /// service: which client it is (`service.name`), its build, its device's name and its operating system, until its
    /// SDK is made, as it first records something (`telemetry`).
    resource: Arc<std::sync::RwLock<serde_json::Map<String, Value>>>,
    telemetry: Arc<std::sync::OnceLock<telemetry::Telemetry>>,
    /// Telling a server what was recorded, one at a time.
    sending: Mutex<()>,
    /// Since when no server has answered, if none has, and whether this device was offline then (`offline`).
    unanswered: std::sync::Mutex<Option<(Instant, bool)>>,
    /// How long it waits for a server's answer to a request that says none (`_meta.timeout`), as an MCP client's request
    /// timeout: what a person is looking at waits no longer than `WAITS`, and what an agent or a command runs for may
    /// run as long as it takes, which a server tells it is still running (`THERE`).
    waits: Option<Duration>,
    /// Whether its person is away from the device (`away`), where its program can tell, as a computer's idle time says.
    away: AtomicBool,
    /// Whether the edge said the network's servers are all off (`NETWORK_ASLEEP`) and nothing its person did has asked
    /// since (`Client::sleeping`): what's asked in the background is then answered so without asking, and the relay isn't
    /// connected to.
    asleep: AtomicBool,
    /// When a request in the background was last let through while it's asleep (`rpc::PROBE`), which finds out that
    /// the network is awake again without its person asking.
    probed: std::sync::Mutex<Option<Instant>>,
    /// Told when it wakes (`Client::awake`), which a call in the background held while asleep waits for.
    woke: tokio::sync::Notify,
    /// Told when the run's link to the network's edge is made anew (`relink`), as its token ends: its WebSocket is of the old one (`link`).
    relinked: Arc<tokio::sync::Notify>,
    /// Whether a call in the background last found the network unreachable (`rpc::unavailable`), so losing and
    /// regaining reachability is reported once each at INFO rather than per call.
    background_offline: AtomicBool,
    me: std::sync::Weak<Client>,
    /// The runtime the client was opened on, which telling a server runs on, since a record may come from a thread
    /// with none, as a window's commands do.
    runtime: tokio::runtime::Handle,
}

impl Client {
    /// The command that ran this client if a terminal did, `ptc`: every program but the app is run from one. It's what a
    /// network lists a device it signed in as, "ptc CLI on workspace".
    pub(crate) fn terminal(&self) -> Option<&'static str> {
        let service = self.resource.read().expect("no report panics").get("service.name").and_then(Value::as_str) != Some("app");
        service.then(command)
    }

    /// Which server this client asks now, by its key's first 12 hex digits, and how it reaches it (`direct` or
    /// `relay`), for what it reports of a request: `None` where it reaches none, or it's reaching one now.
    pub fn asking(&self) -> Option<String> {
        let reach = self.reach.try_lock().ok()?;
        let open = reach.open.as_ref().filter(|open| open.open())?;
        Some(format!("{} {}", &open.connection().remote_id().to_string()[..12], open.path()))
    }

    /// Opens the client kept in `home`, which fills in of a tool's inputs what One Core does and what `resolvers` do,
    /// and answers a server's call of `tools`, the device's own. It opens whether or not its device is in its network:
    /// where that is, is its `state`, which it moves on by itself from here (`sessions`). Only a home it can't read
    /// is an error. `service` is which program it's of, as all it reports says (OpenTelemetry's `service.name`:
    /// `cli`, `app`, `server`, `mcp`), from the first thing it reports, which may be as it opens.
    pub async fn open(
        home: impl Into<PathBuf>,
        service: &str,
        resolvers: Vec<Arc<dyn InputResolver>>,
        tools: Vec<Arc<dyn DeviceTools>>,
    ) -> Result<Arc<Self>> {
        let home = home.into();
        // First, as a key made anew drops the token that `NetworkConfig` reads.
        let key = key(&home.join("key"))?;
        let config = match NetworkConfig::read(&home).context("couldn't read `network`")? {
            Some(config) => Some(config),
            // An app made for one network knows its address.
            None => bundled()?,
        };
        // What a program of this device was on before is kept in its `network`, beside its token: one that's now on
        // another was updated.
        let updated = config.as_ref().and_then(|config| config.build.clone()).filter(|was| was != build());
        // A device with a token is in, and renews it as it goes, but one whose token has ended renews it before
        // anything is asked with it, as no server takes it, and carries on with it if its network doesn't answer.
        // One with none asks for one, and while it's nobody's, for a code to be let in by. A network on one machine
        // has no address, and whatever started it says who this acts as.
        let connection = Connection::Connecting;
        let (network, who, state) = match &config {
            None => (None, None, State::SignedIn { connection }),
            Some(config) => match &config.token {
                Some(token) => {
                    let network = Network { address: config.address.clone(), token: token.clone() };
                    let state = match config.ends() > SystemTime::now() {
                        true => State::SignedIn { connection },
                        false => State::Opening { connection },
                    };
                    (Some(network), config.who.clone(), state)
                }
                None => (None, None, State::Opening { connection }),
            },
        };
        let link = Link::run(&key, network, who, !tools.is_empty()).await?;
        let says = [("as", "ONE_AS"), ("link", "ONE_LINK"), ("subject", "ONE_SUBJECT"), ("server", "ONE_SERVER")];
        let says = says.into_iter().filter_map(|(says, variable)| Some((says, env::var(variable).ok()?))).collect();
        let notifications = broadcast::channel(16).0;
        let endpoint = link.endpoint.clone();
        let link = std::sync::RwLock::new(link);
        let watching = AtomicBool::new(false);
        let listed = std::sync::Mutex::default();
        let listing = Mutex::default();
        let reach = Mutex::default();
        let resource = Arc::new(std::sync::RwLock::new(resource(service)));
        let address = config.map(|config| config.address);
        let session = fs::read(home.join("session")).ok().and_then(|kept| serde_json::from_slice(&kept).ok()).unwrap_or_default();
        let session = std::sync::Mutex::new(session);
        let client = Arc::new_cyclic(|me| Self {
            home, key, address, state: watch::Sender::new(state), admitting: Mutex::default(),
            again: Arc::default(), approval: Arc::default(), link, retired: std::sync::Mutex::default(), reach, notifications, says, watching, resolvers, tools, theirs: Mutex::default(), done: std::sync::Mutex::default(),
            listed, listing, local: Default::default(), tasks: std::sync::Mutex::default(), session, resource, telemetry: Arc::default(), sending: Mutex::default(), unanswered: std::sync::Mutex::default(), watched: std::sync::Mutex::default(), views: std::sync::Mutex::default(),
            waits: matches!(service, "app" | "widget").then_some(WAITS), away: AtomicBool::new(false), asleep: AtomicBool::new(false), probed: std::sync::Mutex::new(None), woke: tokio::sync::Notify::new(), relinked: Arc::default(), background_offline: AtomicBool::new(false), me: me.clone(), runtime: tokio::runtime::Handle::current(),
        });
        accept(endpoint, client.me.clone());
        client.panics();
        if let Some(was) = updated {
            client.report(json!({"name": "one.client.updated", "attributes": {"one.build.previous": was}}));
        }
        tokio::spawn(sessions(Arc::downgrade(&client)));
        tokio::spawn(reconnecting(Arc::downgrade(&client)));
        if !client.tools.is_empty() {
            tokio::spawn(link::run(Arc::downgrade(&client)));
        }
        tokio::spawn(cache::evicting(Arc::downgrade(&client)));
        Ok(client)
    }

    /// This client's key, as others know it.
    pub fn key(&self) -> String {
        self.key.public().to_string()
    }

    /// This device's own key, for the native code of the apps the program ships with: what's encrypted to the
    /// device opens with it. No app's page and no server is handed it.
    pub fn device_key(&self) -> &SecretKey {
        &self.key
    }

    /// The network's address, if it has one.
    pub fn address(&self) -> Option<String> {
        self.address.clone()
    }

    /// What servers tell this client: each a JSON-RPC notification, with the key of the server that said it.
    pub fn notifications(&self) -> broadcast::Receiver<(String, Value)> {
        self.notifications.subscribe()
    }

    /// Ends the connection, if one was made, and tells the server. The goodbye leaves this machine at once. What
    /// else closing an endpoint waits for is a server that was tried and never answered, which QUIC gives three
    /// seconds, so that isn't waited for, nor is a connection still being made, past `CLOSING`.
    pub async fn close(&self) {
        // What's left to tell is told first, to a server this run reached, or kept for next time (`send_reports`).
        if let Some(telemetry) = self.telemetry.get() {
            telemetry.flush();
        }
        if timeout(CLOSING, self.reach.lock()).await.is_ok_and(|reach| reach.open.is_some()) {
            self.send_reports().await;
        }
        if let Ok(Some(open)) = timeout(CLOSING, self.reach.lock()).await.map(|mut reach| reach.open.take()) {
            open.connection().close(0u32.into(), b"done");
            let _ = timeout(Duration::from_millis(100), self.link().endpoint.close()).await;
        }
    }

}

/// The files of `folder`, by their paths in it, as an app's folder is deployed: names starting with a dot are left
/// out, and so is whatever the `.gitignore` files in it and above it leave out, as git would, in a git repo or not.
/// So is an app's native code but what a server runs: the clients are built with its `client/native/`, and the
/// source of a program, a folder of its `server/bin/`, stays here, but for what's built from it for each kind of
/// machine, `<kind>` there, which is deployed though git ignores it as built.
pub fn files(folder: &Path) -> Result<Vec<String>> {
    let mut files = Vec::new();
    let root = folder.to_owned();
    let never = move |entry: &ignore::DirEntry| {
        let path = entry.path().strip_prefix(&root).unwrap_or(entry.path());
        path == Path::new("client/native")
            || path.parent() == Some(Path::new("server/bin"))
                && entry.file_type().is_some_and(|kind| kind.is_dir())
    };
    let walk = ignore::WalkBuilder::new(folder).require_git(false).filter_entry(move |entry| !never(entry)).build();
    for entry in walk {
        let entry = entry?;
        if entry.file_type().is_some_and(|kind| kind.is_file()) {
            let path = entry.path().strip_prefix(folder)?;
            files.push(path.iter().map(|part| part.to_string_lossy()).collect::<Vec<_>>().join("/"));
        }
    }
    for source in fs::read_dir(folder.join("server/bin")).into_iter().flatten() {
        let source = source?;
        for built in fs::read_dir(source.path()).into_iter().flatten() {
            let built = built?.file_name().to_string_lossy().into_owned();
            if ["linux-", "macos-", "windows-"].iter().any(|os| built.starts_with(os)) {
                files.push(format!("server/bin/{}/{built}", source.file_name().to_string_lossy()));
            }
        }
    }
    files.sort();
    Ok(files)
}
