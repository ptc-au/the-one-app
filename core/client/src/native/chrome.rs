//! `env.CHROME`: the device's own Google Chrome, started hidden (`--headless=new`) or, for its person to set up or update
//! a profile, as a window of its own on their screen, and driven over the Chrome DevTools Protocol on a WebSocket, as
//! `one.d.ts` says. A browser's folder is `<apps folder>/<app>/browsers/<session>`, whose `profile` is its user data
//! dir. A browser outlives the program that started it, as it restarts for an update: Chrome runs detached, with its pid
//! and last use in the folder's `chrome.json`, and the next start connects to it again (`adopt`). It runs as the person on their computer, so there's no wall: the computer is theirs. Its cookies travel as
//! DevTools gives them (`cookies.json`), as Chrome's own file is encrypted with a key of this computer's.
use super::{PlatformAnswer, PlatformCall};
use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as Std};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, OnceCell, mpsc, oneshot, watch};
use tokio_tungstenite::tungstenite::Message;

/// How long a browser may go unused before it's stopped: its folder, so its profile, stays.
const IDLE: Duration = Duration::from_secs(2 * 60 * 60);
/// How often at most a browser's use is written to its folder, for the next start to know how long it's been idle.
const RECORD_EVERY: Duration = Duration::from_secs(60);
/// What keeps a hidden Chrome from work nobody asked it for. A window its person uses runs as their own Chrome does,
/// without these (a renderer limit, no component updates), so what its extensions need is as in any Chrome.
const QUIET: &[&str] = &[
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-breakpad",
    "--disable-features=Translate,OptimizationHints,MediaRouter",
    "--renderer-process-limit=4",
];
/// What of a profile travels: `Local State` and `Default` without its caches, and its cookies as DevTools gives them.
/// Chrome's own Cookies file stays: it's encrypted with this computer's key. Service workers are left out whole: an
/// extension's script cache that outlives its install (a profile saved before an update, or one whose extension Chrome
/// dropped) answers a new install with the old build's script, which asks for files the new build doesn't have, and
/// 1Password's popup spins on it. Chrome registers its extensions' workers again as it loads them, and a site's as it's
/// visited. Excluded on unpack too, so a profile saved before this still opens clean.
const LEFT_OUT: &[&str] = &[
    "Default/Cookies",
    "Default/Cookies-journal",
    "Default/Cache",
    "Default/Code Cache",
    "Default/GPUCache",
    "Default/DawnGraphiteCache",
    "Default/DawnWebGPUCache",
    "Default/Service Worker",
];
const COOKIES: &str = "cookies.json";
/// What a browser's folder says of the Chrome running from it, for the next start to find it by.
const RECORD: &str = "chrome.json";
const PACKED: &str = "user-data.tar.gz";

fn leave_out(tar: &mut Command) {
    for exclude in LEFT_OUT {
        tar.arg(format!("--exclude=./{exclude}"));
    }
}

fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

type Answer = Result<Value, String>;

/// This computer's browsers, by `<app>/<session>`.
#[derive(Default)]
pub struct Chrome {
    running: Mutex<HashMap<String, Arc<Browser>>>,
    /// Whether the browsers a program before this one left running are connected to again yet.
    adopted: OnceCell<()>,
}

struct Browser {
    pid: u32,
    cdp: Cdp,
    folder: PathBuf,
    created: u128,
    used: Std<Instant>,
    /// When `used` was last written to the folder's record.
    recorded: Std<Instant>,
    headed: bool,
}

impl Browser {
    fn used(&self) {
        let now = Instant::now();
        *self.used.lock().expect("no panics") = now;
        let mut recorded = self.recorded.lock().expect("no panics");
        if recorded.elapsed() >= RECORD_EVERY {
            *recorded = now;
            self.record(0);
        }
    }

    /// Writes what the next start needs to find this Chrome again, with it unused for `idle` already.
    fn record(&self, idle: u128) {
        let used = millis(SystemTime::now()) - idle;
        let record = json!({ "pid": self.pid, "headed": self.headed, "created": self.created, "used": used });
        let _ = std::fs::write(self.folder.join(RECORD), record.to_string());
    }

    /// Whether its person can use it: Chrome runs, and a window of its own is open if it has one. Chrome on a Mac keeps
    /// running after its last window closes, which is a browser its person has closed.
    async fn alive(&self) -> bool {
        self.cdp.open() && (!self.headed || self.cdp.pages().await.is_ok_and(|pages| pages > 0))
    }

    /// Ends Chrome at once. Its pid is killed only while its DevTools connection is open, which is while it's still the
    /// Chrome that pid was.
    async fn stop(&self) {
        if self.cdp.open() {
            kill(self.pid);
            let _ = tokio::time::timeout(Duration::from_secs(5), self.cdp.ended()).await;
        }
        let _ = std::fs::remove_file(self.folder.join(RECORD));
    }

    /// Quits Chrome as a person would, so it writes everything down, cookies included.
    async fn quit(&self) -> Result<(), String> {
        cookies_out(&self.cdp, &self.folder.join("profile")).await?;
        let _ = tokio::time::timeout(Duration::from_secs(10), self.cdp.send(None, "Browser.close", json!({}))).await;
        if tokio::time::timeout(Duration::from_secs(10), self.cdp.ended()).await.is_err() {
            self.stop().await;
        }
        let _ = std::fs::remove_file(self.folder.join(RECORD));
        Ok(())
    }
}

impl Chrome {
    /// What `chrome.*` a platform call is, answered as the binding says.
    pub async fn call(self: Arc<Self>, base: PathBuf, call: PlatformCall) -> PlatformAnswer {
        let op = call.what.strip_prefix("chrome.").unwrap_or_default().to_owned();
        let args = &call.args;
        // What an earlier program left running is connected to again before any call.
        let me = self.clone();
        self.adopted.get_or_init(|| me.adopt(base.parent().map(Path::to_owned).unwrap_or_default())).await;
        let plain = |v: Value| Ok((v, None));
        let key = |session: &str| format!("{}/{session}", call.app);
        match op.as_str() {
            "version" => plain(match chrome() {
                Some(chrome) => version(&chrome).await.map(Value::from).unwrap_or(Value::Null),
                None => Value::Null,
            }),
            "list" => plain(self.list(&base.join("browsers")).await),
            _ => {
                let session = session(args)?;
                let folder = base.join("browsers").join(session);
                let key = key(session);
                match op.as_str() {
                    "launch" => {
                        self.launch(&key, &folder, args["headed"] == true, call.body.as_deref()).await?;
                        plain(Value::Null)
                    }
                    "send" => plain(self.send(&key, args).await?),
                    "quit" => plain(self.quit(&key, &folder).await?),
                    "packed" => {
                        let tarball = std::fs::read(folder.join(PACKED))
                            .map_err(|_| refused(format!("{session} hasn't been quit, so there's nothing packed.")))?;
                        Ok((Value::Null, Some(tarball.into())))
                    }
                    "close" => {
                        if let Some(browser) = self.running.lock().await.remove(&key) {
                            browser.stop().await;
                        }
                        let _ = std::fs::remove_dir_all(&folder);
                        plain(Value::Null)
                    }
                    "downloads" => {
                        let mut names: Vec<String> = std::fs::read_dir(folder.join("Downloads"))
                            .into_iter()
                            .flatten()
                            .flatten()
                            .filter(|e| e.path().is_file())
                            .map(|e| e.file_name().to_string_lossy().into_owned())
                            .collect();
                        names.sort();
                        plain(json!(names))
                    }
                    "download" => {
                        let file =
                            folder.join("Downloads").join(plain_name(args["name"].as_str().unwrap_or_default())?);
                        let text = std::fs::read_to_string(&file).map_err(|_| {
                            refused(format!("{} isn't downloaded.", args["name"].as_str().unwrap_or_default()))
                        })?;
                        if args["remove"] == true {
                            let _ = std::fs::remove_file(&file);
                        }
                        plain(json!(text))
                    }
                    other => Err(refused(format!("Chrome has no {other} on a device."))),
                }
            }
        }
    }

    async fn running(&self, key: &str, session: &str) -> Result<Arc<Browser>, String> {
        let browser =
            self.running.lock().await.get(key).cloned().ok_or_else(|| refused(format!("{session} isn't running.")))?;
        browser.used();
        Ok(browser)
    }

    /// The browsers with a folder here: each session's, and whether it runs.
    async fn list(&self, folders: &Path) -> Value {
        let app =
            folders.parent().and_then(|p| p.file_name()).map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let mut listed = Vec::new();
        for entry in std::fs::read_dir(folders).into_iter().flatten().flatten() {
            let session = entry.file_name().to_string_lossy().into_owned();
            let running = self.running.lock().await.get(&format!("{app}/{session}")).cloned();
            let created =
                entry.metadata().ok().and_then(|m| m.created().or(m.modified()).ok()).map(millis).unwrap_or_default();
            let (created, used, running) = match &running {
                Some(browser) => {
                    let ago = browser.used.lock().expect("no panics").elapsed().as_millis();
                    (browser.created, millis(SystemTime::now()) - ago, browser.alive().await)
                }
                None => (created, created, false),
            };
            listed.push(json!({ "session": session, "running": running, "created": created, "lastUsed": used }));
        }
        json!(listed)
    }

    /// Starts the browser for `session` (nothing if it runs): from its folder as it was, or from `user_data`, a gzipped
    /// tar as `quit` packed it, if the folder isn't there yet.
    async fn launch(
        self: &Arc<Self>,
        key: &str,
        folder: &Path,
        headed: bool,
        user_data: Option<&[u8]>,
    ) -> Result<(), String> {
        let there = self.running.lock().await.get(key).cloned();
        if let Some(browser) = there {
            if browser.alive().await {
                browser.used();
                return Ok(());
            }
            // Gone, or with no window left: it starts again from its folder.
            let _ = browser.quit().await;
            self.running.lock().await.remove(key);
        }
        let chrome = chrome()
            .ok_or_else(|| refused("Google Chrome isn't installed on this computer: google.com/chrome has it."))?;
        let io = |e: std::io::Error| refused(format!("Couldn't prepare the browser's folder: {e}"));
        let profile = folder.join("profile");
        let fresh = !profile.exists();
        std::fs::create_dir_all(&profile).map_err(io)?;
        std::fs::create_dir_all(folder.join("Downloads")).map_err(io)?;
        if let (true, Some(bytes)) = (fresh, user_data) {
            let tarball = folder.join("handed.tar.gz");
            std::fs::write(&tarball, bytes).map_err(io)?;
            let mut tar = Command::new("tar");
            tar.arg("-xzf").arg(&tarball).arg("-C").arg(&profile);
            leave_out(&mut tar);
            let unpacked = tar.output().await.map_err(io)?;
            let _ = std::fs::remove_file(&tarball);
            if !unpacked.status.success() {
                return Err(refused(format!(
                    "Couldn't open the profile {key} was handed: {}",
                    String::from_utf8_lossy(&unpacked.stderr).trim()
                )));
            }
        }
        downloads_to(&profile, &folder.join("Downloads")).map_err(io)?;
        link_native_messaging_hosts(&profile);
        let _ = std::fs::remove_file(profile.join("DevToolsActivePort"));
        let log = folder.join("chrome.log");
        let mut command = Command::new(&chrome);
        command.arg(format!("--user-data-dir={}", profile.display())).arg("--remote-debugging-port=0");
        command.args(["--no-first-run", "--no-default-browser-check", "--window-size=1280,800"]);
        if headed {
            command.arg("--new-window");
        } else {
            command.args(["--headless=new", "--disable-blink-features=AutomationControlled"]);
            command.arg(format!("--user-agent={}", agent(&chrome).await)).args(QUIET);
        }
        // Its profile is the One App's, whose cookies travel as DevTools gives them, so it keeps them with no key of
        // the computer's: a Mac's keychain must never prompt on its person's screen for a browser they didn't open, and
        // on Linux, where no keyring answers D-Bus, Chrome waits 25 s for one before it takes its first cookie.
        if cfg!(target_os = "macos") {
            command.args(["--use-mock-keychain", "--disable-crash-reporter"]);
        } else if cfg!(target_os = "linux") {
            command.arg("--password-store=basic");
        }
        command.arg("about:blank");
        command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(std::fs::File::create(&log).map_err(io)?);
        detached(&mut command);
        let mut child = command.spawn().map_err(|e| refused(format!("Couldn't start {}: {e}", chrome.display())))?;
        let pid = child.id().unwrap_or_default();
        let port = match devtools(&profile, &mut child, &log).await {
            Ok(port) => port,
            Err(why) => {
                let _ = child.kill().await;
                return Err(refused(why));
            }
        };
        let cdp = match Cdp::connect(port, None).await {
            Ok(cdp) => cdp,
            Err(why) => {
                let _ = child.kill().await;
                return Err(refused(why));
            }
        };
        if let Ok(saved) = std::fs::read(profile.join(COOKIES)) {
            let cookies = cookies_in(serde_json::from_slice(&saved).unwrap_or_default());
            if let Err(why) = cdp.send(None, "Storage.setCookies", json!({ "cookies": cookies })).await {
                let _ = child.kill().await;
                return Err(refused(format!("Couldn't put back the profile's cookies: {why}")));
            }
            let _ = std::fs::remove_file(profile.join(COOKIES));
        }
        // Chrome isn't killed as this program ends: this reaps it while this runs, the system after.
        tokio::spawn(async move {
            let _ = child.wait().await;
        });
        let browser = Arc::new(Browser {
            pid,
            cdp,
            folder: folder.to_owned(),
            created: millis(SystemTime::now()),
            used: Std::new(Instant::now()),
            recorded: Std::new(Instant::now()),
            headed,
        });
        browser.record(0);
        self.running.lock().await.insert(key.to_owned(), browser.clone());
        self.watch(key, &browser);
        Ok(())
    }

    /// Stops the browser once it's unused for `IDLE`, whether or not anything's asked after; it starts again from its
    /// folder.
    fn watch(self: &Arc<Self>, key: &str, browser: &Arc<Browser>) {
        let (me, key, unused) = (Arc::downgrade(self), key.to_owned(), Arc::downgrade(browser));
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(IDLE).await;
                let (Some(me), Some(browser)) = (me.upgrade(), unused.upgrade()) else { return };
                if browser.used.lock().expect("no panics").elapsed() >= IDLE {
                    let _ = browser.quit().await;
                    me.running.lock().await.remove(&key);
                    return;
                }
            }
        });
    }

    /// A DevTools command to a page of the browser, or to the browser itself.
    async fn send(&self, key: &str, args: &Value) -> Answer {
        let session = args["session"].as_str().unwrap_or_default();
        let browser = self.running(key, session).await?;
        let method = args["method"].as_str().ok_or_else(|| refused("No method was given."))?;
        let params = if args["params"].is_null() { json!({}) } else { args["params"].clone() };
        let target = match args["target"].as_str() {
            Some("browser") => None,
            Some(id) => Some(id.to_owned()),
            None => Some(browser.cdp.first_page().await.map_err(refused)?),
        };
        let session_id = match &target {
            Some(id) => Some(browser.cdp.attached(id).await.map_err(refused)?),
            None => None,
        };
        browser.cdp.send(session_id.as_deref(), method, params).await.map_err(refused)
    }

    /// Quits the browser's Chrome as a person would, so it writes everything down, and packs what of its profile
    /// travels into a gzipped tar beside it.
    async fn quit(&self, key: &str, folder: &Path) -> Answer {
        let session = key.split('/').next_back().unwrap_or(key);
        let browser = self.running(key, session).await?;
        let profile = folder.join("profile");
        browser.quit().await.map_err(refused)?;
        self.running.lock().await.remove(key);
        let preferences = profile.join("Default/Preferences");
        if let Ok(was) = std::fs::read_to_string(&preferences) {
            std::fs::write(&preferences, was.replace(r#""exit_type":"Crashed""#, r#""exit_type":"Normal""#))
                .map_err(|e| refused(e.to_string()))?;
        }
        let tarball = folder.join(PACKED);
        let mut tar = Command::new("tar");
        tar.arg("-czf").arg(&tarball).arg("-C").arg(&profile);
        leave_out(&mut tar);
        let parts = ["./Local State", "./Default", "./cookies.json"];
        tar.args(parts.iter().filter(|part| profile.join(part).exists()));
        let packed = tar.output().await.map_err(|e| refused(e.to_string()))?;
        // A Chrome that writes a file as it's read is still packed (tar says 1).
        if !matches!(packed.status.code(), Some(0 | 1)) {
            return Err(refused(format!(
                "Couldn't pack {session}'s user data dir: {}",
                String::from_utf8_lossy(&packed.stderr).trim()
            )));
        }
        let size = std::fs::metadata(&tarball).map_err(|e| refused(e.to_string()))?.len();
        Ok(json!({ "size": size }))
    }
}

/// Where a browser started by something that ended is, from its folder: Chrome writes its DevTools port, with the path
/// that only that browser answers on, to its profile's `DevToolsActivePort`, so a port another program has taken since
/// isn't taken for it.
async fn reach(folder: &Path) -> Option<Cdp> {
    let said = std::fs::read_to_string(folder.join("profile/DevToolsActivePort")).ok()?;
    let mut lines = said.lines();
    let (port, path) = (lines.next()?.trim().parse().ok()?, lines.next()?.trim());
    Cdp::connect(port, Some(path)).await.ok()
}

impl Chrome {
    /// Connects to the browsers that the program before this one started and left running (as it restarted for an
    /// update), each by its folder's record, so they carry on with their tabs. One that's been idle for `IDLE`, or whose
    /// window its person closed, is quit, as it would have been.
    async fn adopt(self: &Arc<Self>, apps: PathBuf) {
        for app in std::fs::read_dir(&apps).into_iter().flatten().flatten() {
            for session in std::fs::read_dir(app.path().join("browsers")).into_iter().flatten().flatten() {
                let folder = session.path();
                let Some(record) =
                    std::fs::read(folder.join(RECORD)).ok().and_then(|r| serde_json::from_slice::<Value>(&r).ok())
                else {
                    continue;
                };
                let Some(cdp) = reach(&folder).await else {
                    let _ = std::fs::remove_file(folder.join(RECORD));
                    continue;
                };
                let idle = millis(SystemTime::now()).saturating_sub(record["used"].as_u64().unwrap_or_default().into());
                let browser = Arc::new(Browser {
                    pid: record["pid"].as_u64().unwrap_or_default() as u32,
                    cdp,
                    folder: folder.clone(),
                    created: record["created"].as_u64().unwrap_or_default().into(),
                    used: Std::new(
                        Instant::now().checked_sub(Duration::from_millis(idle as u64)).unwrap_or_else(Instant::now),
                    ),
                    recorded: Std::new(Instant::now()),
                    headed: record["headed"] == true,
                });
                if idle >= IDLE.as_millis() || !browser.alive().await {
                    let _ = browser.quit().await;
                    continue;
                }
                let key = format!("{}/{}", app.file_name().to_string_lossy(), session.file_name().to_string_lossy());
                self.running.lock().await.insert(key.clone(), browser.clone());
                self.watch(&key, &browser);
            }
        }
    }
}

/// Writes the browser's cookies into its profile (`COOKIES`), for whatever starts from it next.
async fn cookies_out(cdp: &Cdp, profile: &Path) -> Result<(), String> {
    let got = cdp
        .send(None, "Storage.getCookies", json!({}))
        .await
        .map_err(|why| format!("Couldn't read the browser's cookies: {why}"))?;
    std::fs::write(profile.join(COOKIES), got["cookies"].to_string()).map_err(|e| e.to_string())
}

/// DevTools' cookies as `Storage.setCookies` takes them: a host-only cookie by the URL it's for, a domain cookie by its
/// domain, a session cookie with no expiry.
fn cookies_in(cookies: Vec<Value>) -> Vec<Value> {
    cookies
        .into_iter()
        .map(|c| {
            let mut out = json!({ "name": c["name"], "value": c["value"], "path": c["path"], "secure": c["secure"], "httpOnly": c["httpOnly"], "priority": c["priority"] });
            let domain = c["domain"].as_str().unwrap_or_default();
            if domain.starts_with('.') {
                out["domain"] = json!(domain);
            } else {
                let secure = c["secure"] == true || c["sourceScheme"] == "Secure";
                out["url"] = json!(format!("{}://{domain}{}", if secure { "https" } else { "http" }, c["path"].as_str().unwrap_or("/")));
            }
            if c["session"] != true {
                out["expires"] = c["expires"].clone();
            }
            for field in ["sameSite", "sourceScheme", "sourcePort", "partitionKey"] {
                if !c[field].is_null() {
                    out[field] = c[field].clone();
                }
            }
            out
        })
        .collect()
}

/// A DevTools connection to a browser: one WebSocket, its commands answered by `id`, as the protocol has them.
struct Cdp {
    to: mpsc::UnboundedSender<String>,
    waiting: Arc<Std<HashMap<u64, oneshot::Sender<Value>>>>,
    next: AtomicU64,
    /// The sessions attached to pages (`Target.attachToTarget`, flattened), by target: a page's state (its DOM's node
    /// ids) is its session's, so a page keeps one across commands until it's gone.
    attached: Arc<Mutex<HashMap<String, String>>>,
    /// Whether Chrome's WebSocket has closed, which it does as Chrome ends.
    ended: watch::Receiver<bool>,
}

impl Cdp {
    /// Connects to the browser on `port`, which must be the one whose DevTools path is `path`, if that's given.
    async fn connect(port: u16, path: Option<&str>) -> Result<Self, String> {
        let version: Value = reqwest::get(format!("http://127.0.0.1:{port}/json/version"))
            .await
            .map_err(|e| format!("Chrome's DevTools didn't answer: {e}"))?
            .json()
            .await
            .map_err(|e| format!("Chrome's DevTools said what isn't JSON: {e}"))?;
        let url = version["webSocketDebuggerUrl"].as_str().ok_or("Chrome's DevTools gave no WebSocket.")?;
        if path.is_some_and(|path| !url.ends_with(path)) {
            return Err("That port is another browser's.".into());
        }
        let (socket, _) = tokio_tungstenite::connect_async(url)
            .await
            .map_err(|e| format!("Couldn't connect to Chrome's DevTools: {e}"))?;
        let (mut write, mut read) = socket.split();
        let (to, mut out) = mpsc::unbounded_channel::<String>();
        let waiting: Arc<Std<HashMap<u64, oneshot::Sender<Value>>>> = Default::default();
        let attached: Arc<Mutex<HashMap<String, String>>> = Default::default();
        let (over, ended) = watch::channel(false);
        tokio::spawn(async move {
            while let Some(line) = out.recv().await {
                if write.send(Message::text(line)).await.is_err() {
                    return;
                }
            }
        });
        let (answers, gone) = (waiting.clone(), attached.clone());
        tokio::spawn(async move {
            while let Some(Ok(message)) = read.next().await {
                let Message::Text(text) = message else { continue };
                let Ok(said) = serde_json::from_str::<Value>(&text) else { continue };
                match said["id"].as_u64() {
                    Some(id) => {
                        if let Some(sender) = answers.lock().expect("no panics").remove(&id) {
                            let _ = sender.send(said);
                        }
                    }
                    None if said["method"] == "Target.detachedFromTarget" => {
                        let session = said["params"]["sessionId"].as_str().unwrap_or_default().to_owned();
                        gone.lock().await.retain(|_, s| *s != session);
                    }
                    None => {}
                }
            }
            // Chrome ended: whatever was asked is answered by the dropped senders.
            let _ = over.send(true);
            answers.lock().expect("no panics").clear();
        });
        Ok(Self { to, waiting, next: AtomicU64::new(1), attached, ended })
    }

    fn open(&self) -> bool {
        !*self.ended.borrow()
    }

    /// Waits until Chrome has ended.
    async fn ended(&self) {
        let _ = self.ended.clone().wait_for(|ended| *ended).await;
    }

    /// How many pages (tabs, not workers or extensions) the browser has open.
    async fn pages(&self) -> Result<usize, String> {
        let targets = self.send(None, "Target.getTargets", json!({})).await?;
        Ok(targets["targetInfos"].as_array().into_iter().flatten().filter(|t| t["type"] == "page").count())
    }

    /// `method` with `params` to the browser, or to the page `session` is attached to: its `result`, or what DevTools said.
    async fn send(&self, session: Option<&str>, method: &str, params: Value) -> Result<Value, String> {
        if !self.open() {
            return Err("Chrome has ended.".to_owned());
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (sender, answer) = oneshot::channel();
        self.waiting.lock().expect("no panics").insert(id, sender);
        let mut message = json!({ "id": id, "method": method, "params": params });
        if let Some(session) = session {
            message["sessionId"] = json!(session);
        }
        self.to.send(message.to_string()).map_err(|_| "Chrome has ended.".to_owned())?;
        let mut said = tokio::time::timeout(Duration::from_secs(120), answer)
            .await
            .map_err(|_| format!("Chrome didn't answer {method} in 120 seconds."))?
            .map_err(|_| "Chrome ended before it answered.".to_owned())?;
        match said.get_mut("error") {
            Some(error) => Err(error["message"].as_str().unwrap_or("DevTools refused that").to_owned()),
            None => Ok(said["result"].take()),
        }
    }

    /// The first page there is (a tab, not a worker or an extension).
    async fn first_page(&self) -> Result<String, String> {
        let targets = self.send(None, "Target.getTargets", json!({})).await?;
        targets["targetInfos"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|t| t["type"] == "page")
            .and_then(|t| t["targetId"].as_str().map(str::to_owned))
            .ok_or_else(|| "The browser has no page open.".to_owned())
    }

    async fn attached(&self, target: &str) -> Result<String, String> {
        if let Some(session) = self.attached.lock().await.get(target) {
            return Ok(session.clone());
        }
        let attached = self.send(None, "Target.attachToTarget", json!({ "targetId": target, "flatten": true })).await?;
        let session = attached["sessionId"].as_str().ok_or("DevTools gave no session.")?.to_owned();
        self.attached.lock().await.insert(target.to_owned(), session.clone());
        Ok(session)
    }
}

/// Has `command` start with no tie to this program: its own process group (a terminal's or a service manager's signal to
/// this one's doesn't reach it), and no console on Windows. Chrome keeps running as this program ends.
fn detached(command: &mut Command) {
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    command.creation_flags(0x0000_0008 | 0x0000_0200); // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
}

/// Ends the Chrome with process `pid` at once, with the processes it started: on a Unix, its process group (`detached`),
/// so none is left to write into its folder as that goes.
fn kill(pid: u32) {
    #[cfg(unix)]
    // SAFETY: kill(2) takes plain integers.
    unsafe {
        libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
    }
    #[cfg(windows)]
    let _ = std::process::Command::new("taskkill").args(["/F", "/T", "/PID", &pid.to_string()]).output();
}

/// The computer's own Google Chrome, where Google's installer puts it.
fn chrome() -> Option<PathBuf> {
    let candidates: Vec<PathBuf> = match std::env::consts::OS {
        "macos" => {
            let app = "Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
            let mine = std::env::var_os("HOME").map(|home| Path::new(&home).join(app));
            [Some(Path::new("/").join(app)), mine].into_iter().flatten().collect()
        }
        "windows" => ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
            .iter()
            .filter_map(std::env::var_os)
            .map(|root| Path::new(&root).join("Google/Chrome/Application/chrome.exe"))
            .collect(),
        _ => {
            let path = std::env::var_os("PATH").unwrap_or_default();
            std::iter::once(PathBuf::from("/opt/google/chrome/chrome"))
                .chain(std::env::split_paths(&path).map(|d| d.join("google-chrome")))
                .collect()
        }
    };
    candidates.into_iter().find(|path| path.exists())
}

/// The user agent a person's Chrome of this version says on this kind of computer, which a hidden Chrome is to say
/// too (it says HeadlessChrome): reduced to its major version, and a Mac's says Intel and 10_15_7 whatever it is.
async fn agent(chrome: &Path) -> String {
    let major =
        version(chrome).await.and_then(|v| v.split('.').next().map(str::to_owned)).unwrap_or_else(|| "140".into());
    let system = match std::env::consts::OS {
        "macos" => "Macintosh; Intel Mac OS X 10_15_7",
        "windows" => "Windows NT 10.0; Win64; x64",
        _ => "X11; Linux x86_64",
    };
    format!("Mozilla/5.0 ({system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36")
}

/// Chrome's version, as four numbers: a Windows Chrome says none to `--version`, and keeps each version's files in a
/// folder named for it beside its program.
async fn version(chrome: &Path) -> Option<String> {
    let said = if cfg!(windows) {
        std::fs::read_dir(chrome.parent()?)
            .ok()?
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .find(|n| n.contains('.'))?
    } else {
        String::from_utf8_lossy(&Command::new(chrome).arg("--version").output().await.ok()?.stdout).into_owned()
    };
    said.split(|c: char| !c.is_ascii_digit() && c != '.').find(|part| part.matches('.').count() == 3).map(str::to_owned)
}

/// The port Chrome's DevTools listens on, which it writes to its profile's `DevToolsActivePort` once it does.
async fn devtools(profile: &Path, chrome: &mut Child, log: &Path) -> Result<u16, String> {
    let file = profile.join("DevToolsActivePort");
    for _ in 0..300 {
        if let Ok(said) = std::fs::read_to_string(&file)
            && let Some(port) = said.lines().next().and_then(|line| line.trim().parse().ok())
        {
            return Ok(port);
        }
        if let Ok(Some(status)) = chrome.try_wait() {
            let said = std::fs::read_to_string(log).unwrap_or_default();
            let last: Vec<&str> = said.lines().filter(|line| !line.trim().is_empty()).collect();
            return Err(format!(
                "Chrome ended at once ({status}): {}",
                last[last.len().saturating_sub(3)..].join("\n")
            ));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err("Chrome's DevTools didn't start in 30 seconds.".into())
}

/// Has Chrome save what it downloads in the browser's own folder, where `downloads` and `download` find it.
fn downloads_to(profile: &Path, downloads: &Path) -> std::io::Result<()> {
    let file = profile.join("Default/Preferences");
    std::fs::create_dir_all(profile.join("Default"))?;
    let mut preferences: Value =
        std::fs::read(&file).ok().and_then(|was| serde_json::from_slice(&was).ok()).unwrap_or_else(|| json!({}));
    preferences["download"] = json!({ "default_directory": downloads, "prompt_for_download": false });
    std::fs::write(&file, preferences.to_string())
}

/// Symlinks user-level native messaging host manifests from Chrome's default user data
/// directory into `<profile>/NativeMessagingHosts`. Chrome looks there when started with
/// `--user-data-dir` on macOS and Linux; Windows uses the registry instead.
#[cfg(unix)]
fn link_native_messaging_hosts(profile: &Path) {
    let Some(source) = user_native_messaging_hosts() else { return };
    let Ok(entries) = std::fs::read_dir(&source) else { return };
    let dest = profile.join("NativeMessagingHosts");
    if dest.symlink_metadata().is_ok_and(|m| m.file_type().is_symlink()) {
        let _ = std::fs::remove_file(&dest);
    }
    if std::fs::create_dir_all(&dest).is_err() {
        return;
    }
    if let Ok(existing) = std::fs::read_dir(&dest) {
        for entry in existing.flatten() {
            let path = entry.path();
            if path.symlink_metadata().is_ok_and(|m| m.file_type().is_symlink()) && !path.exists() {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
    for entry in entries.flatten() {
        let target = entry.path();
        if target.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let link = dest.join(entry.file_name());
        if link.symlink_metadata().is_ok() {
            let _ = std::fs::remove_file(&link);
        }
        let _ = std::os::unix::fs::symlink(&target, &link);
    }
}

#[cfg(not(unix))]
fn link_native_messaging_hosts(_profile: &Path) {}

#[cfg(unix)]
fn user_native_messaging_hosts() -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        let home = std::env::var_os("HOME")?;
        Some(Path::new(&home).join("Library/Application Support/Google/Chrome/NativeMessagingHosts"))
    } else {
        let config = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| Path::new(&h).join(".config")))?;
        Some(config.join("google-chrome/NativeMessagingHosts"))
    }
}

fn session(args: &Value) -> Result<&str, String> {
    plain_name(args["session"].as_str().unwrap_or_default())
}

/// A name that's a file's in its folder, never a path out of it.
fn plain_name(name: &str) -> Result<&str, String> {
    if name.is_empty() || name.contains(['/', '\\']) || name == "." || name == ".." {
        return Err(refused(format!("{name:?} isn't a name.")));
    }
    Ok(name)
}

fn millis(time: SystemTime) -> u128 {
    time.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis()
}
