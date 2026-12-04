//! A Mac app's own process, as Chrome's app shims are for its installed web apps: each app's bundle in
//! `~/Applications/<this app's name>/` (`shortcuts`) starts this program, which draws that app's window itself, so
//! macOS gives it its own Dock tile, Cmd-Tab entry and menu bar, named and drawn as its bundle is ("PTC App · Git
//! Repos"). It holds no client of its own: what its window asks of the network, and what the client keeps, it asks the
//! One App, over the channel every app's window talks on (`hosts`), started if it isn't running, which tells it what
//! every window hears. It ends as its last window closes, as a Mac app whose windows are its documents does, and as
//! the One App ends, which every app's window does with it.
//!
//! The One App opens an app that has a bundle by starting its bundle (`launch`), which then says hello for its window,
//! so it's brought forward and told where to go as a window of the One App's own is.

use std::collections::HashMap;
use std::process::ExitCode;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc::{UnboundedSender, unbounded_channel};
use tokio::sync::oneshot;

/// This process's channel to the One App, where it's an app shim.
static UPSTREAM: OnceLock<Upstream> = OnceLock::new();

/// The channel to the One App: what's sent on it, and what was asked that isn't answered yet, by its number.
pub(crate) struct Upstream {
    to: UnboundedSender<Value>,
    asked: Mutex<HashMap<u64, oneshot::Sender<Result<Value, Value>>>>,
    next: AtomicU64,
    /// What the client says of itself (`client`), as it said it as this started.
    client: OnceLock<Value>,
    /// Its window's app and who it's for, and where its last frame is kept (`native::snapshot_file`), as the One App
    /// said as this started.
    snapshot: OnceLock<(String, Option<String>, Option<std::path::PathBuf>)>,
}

/// The One App's channel, where this process is an app shim.
pub(crate) fn upstream() -> Option<&'static Upstream> {
    UPSTREAM.get()
}

impl Upstream {
    /// Asks the One App `message`, a command (`command`, `args`) or a file (`file`), as a window does, and waits for its
    /// answer.
    pub(crate) async fn ask(&self, mut message: Value) -> Result<Value, Value> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (answer_to, answer) = oneshot::channel();
        self.asked.lock().expect("nothing panics holding it").insert(id, answer_to);
        message["id"] = json!(id);
        if self.to.send(message).is_err() {
            return Err(json!("the One App ended"));
        }
        answer.await.unwrap_or_else(|_| Err(json!("the One App ended")))
    }

    /// Asks the One App's client `command` with `args` (`hosts::command`).
    pub(crate) async fn command(&self, command: &str, args: Value) -> Result<Value, Value> {
        self.ask(json!({"command": command, "args": args})).await
    }

    /// Tells the One App's client `command` with `args`, and doesn't wait for its answer.
    pub(crate) fn tell(&self, command: &str, args: Value) {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let _ = self.to.send(json!({"id": id, "command": command, "args": args}));
    }

    /// Where `entrypoint`'s window's last frame is kept, for `subject` (`native::snapshot_file`).
    pub(crate) fn snapshot_file(&self, entrypoint: &str, subject: Option<&str>) -> Option<std::path::PathBuf> {
        let (app, whom, file) = self.snapshot.get()?;
        (app == entrypoint && whom.as_deref() == subject).then(|| file.clone()).flatten()
    }

    /// What the One App's client says of itself (`commands::client`).
    pub(crate) fn client(&self) -> Result<Value, String> {
        self.client.get().cloned().ok_or_else(|| "the One App hasn't said what its client is".to_owned())
    }
}

/// The windows this process has open or is opening, as Chrome's keep-alives keep its process running: an app shim ends
/// as the last goes. One taken as a window is asked for and held by it once it's open, so one that's replaced (a page
/// that didn't open, by the window that says why) never leaves none.
static KEPT_ALIVE: AtomicUsize = AtomicUsize::new(0);

/// One window open or opening (`KEPT_ALIVE`).
pub(crate) struct KeepAlive(());

impl KeepAlive {
    pub(crate) fn new() -> KeepAlive {
        KEPT_ALIVE.fetch_add(1, Ordering::Relaxed);
        KeepAlive(())
    }
}

impl Drop for KeepAlive {
    fn drop(&mut self) {
        if KEPT_ALIVE.fetch_sub(1, Ordering::Relaxed) == 1 && upstream().is_some() {
            // After what the windows' thread has to do as the window closes (its place and its last frame kept).
            match renderer::platform::Native::get() {
                Ok(native) => native.run(|_| std::process::exit(0)),
                Err(_) => std::process::exit(0),
            }
        }
    }
}

/// Runs `entrypoint`'s window for `subject`, at `link`, as its own app, until it closes or the One App ends.
pub fn run(entrypoint: String, subject: Option<String>, link: String) -> ExitCode {
    let started = std::time::Instant::now();
    let home = match ::client::home() {
        Ok(home) => home,
        Err(error) => {
            eprintln!("{entrypoint} didn't open: {error:#}");
            return ExitCode::FAILURE;
        }
    };
    crate::computer::keep_log(&home);
    crate::begin(Shim, started);
    // Its windows' thread starts while it connects to the One App, not after: starting it (its GPU and the display's
    // link) took 55-120 ms of every open of an app with its own bundle (4 Dec).
    std::thread::spawn(|| {
        if let Err(error) = renderer::platform::Native::get() {
            eprintln!("no native window here: {error:#}");
        }
    });
    let runtime = crate::computer::runtime();
    if let Err(error) = runtime.block_on(connect(&home, &entrypoint, subject.as_deref(), &link)) {
        eprintln!("{entrypoint} didn't open: {error:#}");
        return ExitCode::FAILURE;
    }
    use tao::event_loop::{ControlFlow, EventLoopBuilder};
    use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS};
    let mut event_loop = EventLoopBuilder::<()>::with_user_event().build();
    event_loop.set_activation_policy(ActivationPolicy::Regular);
    let _menu = crate::computer::menu();
    muda::MenuEvent::set_event_handler(Some(|event: muda::MenuEvent| match event.id.0.as_str() {
        "settings" => drop(home_link("one:settings")),
        id => drop(renderer::platform::menu_chosen(id)),
    }));
    crate::spawn(async move {
        if let Err(error) = crate::hosts::open_window(entrypoint.clone(), subject, link) {
            eprintln!("{entrypoint} didn't open: {error}");
            std::process::exit(1);
        }
    });
    event_loop.run(|_, _, flow| *flow = ControlFlow::Wait)
}

/// Compiles the pipelines its windows draw with and ends, as the One App runs each app's bundle once as it makes it
/// (`ONE_WARM`, `shortcuts`): a Mac keeps what Metal compiled for each app by its bundle, so a bundle's first window
/// waited for all of them, half a second of its first open (My Week's 507 ms, then 7 ms, 4 Dec).
pub fn warm() -> ExitCode {
    match renderer::render::context::Context::new() {
        Ok(context) => {
            context.prepare();
            context.wait_compiled();
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("this Mac's GPU didn't say it's there: {error:#}");
            ExitCode::FAILURE
        }
    }
}

/// Opens `link` as the One App does a `one:` link (`hosts::again`): in its launcher, or in its app's own window.
pub(crate) fn home_link(link: &str) -> bool {
    ::client::home().is_ok_and(|home| crate::hosts::again(&home, Some(link)))
}

/// Connects to the One App, started if it isn't running, says hello as `entrypoint`'s window, and asks what its client
/// is; then hears it for as long as it runs.
async fn connect(home: &std::path::Path, entrypoint: &str, subject: Option<&str>, link: &str) -> anyhow::Result<()> {
    let stream = crate::host::connect(&crate::hosts::address(home)).await?;
    let (read, mut write) = tokio::io::split(stream);
    let (to, mut out) = unbounded_channel::<Value>();
    let _ = to.send(json!({"hello": {"entrypoint": entrypoint, "subject": subject, "link": link, "appShim": true}}));
    crate::spawn(async move {
        while let Some(message) = out.recv().await {
            if write.write_all(format!("{message}\n").as_bytes()).await.is_err() {
                return;
            }
        }
    });
    let upstream = Upstream { to, asked: Mutex::default(), next: AtomicU64::new(1), client: OnceLock::new(), snapshot: OnceLock::new() };
    if UPSTREAM.set(upstream).is_err() {
        anyhow::bail!("an app shim connects once");
    }
    let (app, whom) = (entrypoint.to_owned(), subject.map(str::to_owned));
    crate::spawn(async move {
        let mut lines = BufReader::new(read).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
            heard(message, &app, whom.as_deref());
        }
        // The One App ended, and every app's window with it, as each of its own does.
        std::process::exit(0);
    });
    let upstream = self::upstream().expect("it's set");
    let client = upstream.command("client", json!({})).await.map_err(|error| anyhow::anyhow!("the One App didn't say what its client is: {error}"))?;
    let _ = upstream.client.set(client);
    let snapshot = upstream.command("snapshot_file", json!({"entrypoint": entrypoint, "subject": subject})).await.unwrap_or_default();
    let _ = upstream.snapshot.set((entrypoint.to_owned(), subject.map(str::to_owned), snapshot.as_str().map(std::path::PathBuf::from)));
    Ok(())
}

/// What the One App said: an answer to what this asked, what the inspector asks of this process's windows (`inspect`),
/// its window brought forward to a link (`open`), or what every window hears, which this process's windows are told.
fn heard(message: Value, entrypoint: &str, subject: Option<&str>) {
    let upstream = upstream().expect("it's set");
    if let Some(inspect) = message.get("inspect").cloned() {
        let (id, to) = (message["id"].clone(), upstream.to.clone());
        crate::spawn(async move {
            use ::client::DeviceTools;
            let tool = inspect["tool"].as_str().unwrap_or_default();
            let answer = match crate::native::Inspector.call(tool, inspect["arguments"].clone()).await {
                Ok(result) => json!({"id": id, "result": result}),
                Err(error) => json!({"id": id, "error": format!("{error:#}")}),
            };
            let _ = to.send(answer);
        });
        return;
    }
    if let Some(id) = message["id"].as_u64() {
        if let Some(answer) = upstream.asked.lock().expect("nothing panics holding it").remove(&id) {
            let _ = answer.send(match message.get("error") {
                Some(error) => Err(error.clone()),
                None => Ok(message["result"].clone()),
            });
        }
        return;
    }
    // Opened again, as its app was in the launcher, by a link, or from the system: its window comes forward, at the
    // link, opened if it isn't open yet.
    if message["event"] == "open" {
        let link = message["payload"].as_str().unwrap_or(entrypoint).to_owned();
        if let Err(error) = crate::hosts::open_window(entrypoint.to_owned(), subject.map(str::to_owned), link) {
            eprintln!("{entrypoint} didn't come forward: {error}");
        }
        return;
    }
    crate::hosts::tell_all(message);
}

/// An app shim's window, as what's here tells and asks it (`Shell`): what's the One App's is asked of it.
struct Shim;

impl crate::Shell for Shim {
    fn home(&self) -> anyhow::Result<std::path::PathBuf> {
        ::client::home()
    }

    fn emit(&self, event: &str, payload: Value) {
        if event == "open" {
            home_link(&format!("one:{}", payload.as_str().unwrap_or_default()));
        }
    }

    fn reload(&self) {}

    fn open_url(&self, url: &str) -> Result<(), String> {
        open::that_detached(url).map_err(|error| error.to_string())
    }

    fn open_file(&self, path: &std::path::Path) -> Result<(), String> {
        open::that_detached(path).map_err(|error| error.to_string())
    }

    /// The One App restarts as it's updated, which ends this as it ends.
    fn restart(&self) {}

    fn opened_at(&self) -> Option<String> {
        None
    }

    fn listen(&self, _: std::sync::Arc<::client::Client>) {}

    fn theme(&self, _: Option<crate::Theme>) {}
}

/// Opens `entrypoint`'s window for its person, for `subject`, at `link`, by starting its app's bundle, where it has one:
/// it says hello for its window once it's up (`hosts::talk`). → whether it did. It's forgotten if its bundle ends
/// without having said hello, as LaunchServices says, so the app opens again next time it's asked. Each window is a
/// process of its own (`open -n`), as only a window not open yet is opened so: one for a group is a second of its
/// bundle, beside its person's own, whose Dock tile is named and drawn as its app is, where the One App's showed the
/// app's icon under the One App's name (4 Dec).
pub(crate) fn launch(entrypoint: &str, subject: Option<&str>) -> bool {
    let Some(bundle) = crate::shortcuts::bundle(entrypoint) else { return false };
    let mut open = std::process::Command::new("/usr/bin/open");
    open.args(["-n", "-W"]);
    if let Some(subject) = subject {
        open.arg("--env").arg(format!("ONE_SUBJECT={subject}"));
    }
    let started = open.arg("-a").arg(&bundle).stdin(std::process::Stdio::null()).spawn();
    let mut open = match started {
        Ok(open) => open,
        Err(error) => {
            eprintln!("{} didn't start: {error}", bundle.display());
            return false;
        }
    };
    let (entrypoint, subject) = (entrypoint.to_owned(), subject.map(str::to_owned));
    std::thread::spawn(move || {
        let ended = open.wait();
        if !ended.as_ref().is_ok_and(|ended| ended.success()) {
            eprintln!("{entrypoint}'s app didn't start: {ended:?}");
        }
        crate::hosts::unlaunched(&entrypoint, subject, ended.is_ok_and(|ended| ended.success()));
    });
    true
}
