//! An MCP server that a device runs as a program of its own, over MCP's stdio transport: the device starts it, writes
//! each JSON-RPC message to its stdin and reads each from its stdout, one a line. It's how an app's device side runs
//! beside `one` (Playwright's MCP server for Chrome), as an MCP host runs a local server. What it asks of its client
//! (roots, sampling) is refused, and what it notifies is let go: a device only calls its tools.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::oneshot;


/// The protocol version this client asks for, the newest it knows.
const PROTOCOL: &str = "2025-06-18";

/// How many requests wait their turn for a program before more are refused, as a bounded queue sheds load: it's asked
/// one at a time, as Cua Driver answers one at a time, and hundreds of screenshots queued behind one took 25-40 s each
/// and ran on after their callers had gone (2 Dec). A request dropped while it waits, as one past its caller's deadline
/// is (`Client::answer`), leaves the queue.
const QUEUE: usize = 16;

/// A running MCP server's program. It's stopped when this is dropped, or with `stop`.
pub struct Server {
    child: tokio::sync::Mutex<Child>,
    /// Its process group, which it leads: a program it starts is in it too, as Computer Use's helper starts itself
    /// again and then Cua Driver, which outlived the helper killed alone, for hours (4 Dec).
    #[cfg(unix)]
    group: Option<i32>,
    stdin: Arc<tokio::sync::Mutex<ChildStdin>>,
    waiting: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    next: AtomicU64,
    /// The one request it's asked at a time.
    turn: tokio::sync::Semaphore,
    /// How many requests wait for their turn.
    queued: Arc<AtomicUsize>,
}

/// A request waiting its turn, counted while it does.
struct Queued(Arc<AtomicUsize>);

impl Drop for Queued {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

/// A request asked of the program and not answered yet. One dropped unanswered, as one past its caller's deadline is,
/// is forgotten and cancelled, as MCP's `notifications/cancelled` says.
struct Asked {
    id: u64,
    waiting: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    stdin: Arc<tokio::sync::Mutex<ChildStdin>>,
}

impl Drop for Asked {
    fn drop(&mut self) {
        if self.waiting.lock().expect("no panics").remove(&self.id).is_some() {
            let (stdin, id) = (self.stdin.clone(), self.id);
            tokio::spawn(async move {
                let cancelled = json!({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": id, "reason": "nobody waits for it"}});
                let _ = write(&stdin, &cancelled).await;
            });
        }
    }
}

impl Server {
    /// Starts `command` and initializes it as MCP's lifecycle has it. What it writes to stderr goes to `log`, a file.
    pub async fn start(mut command: Command, log: &std::path::Path) -> Result<Self> {
        let log = std::fs::File::create(log).with_context(|| format!("couldn't write {}", log.display()))?;
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(log).kill_on_drop(true);
        #[cfg(unix)]
        command.process_group(0);
        let mut child = command.spawn().context("couldn't start the MCP server")?;
        let stdin = child.stdin.take().context("no stdin")?;
        let stdout = child.stdout.take().context("no stdout")?;
        let waiting: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>> = Default::default();
        let stdin = Arc::new(tokio::sync::Mutex::new(stdin));
        let server = Self {
            #[cfg(unix)]
            group: child.id().map(|id| id as i32),
            child: child.into(),
            stdin: stdin.clone(),
            waiting: waiting.clone(),
            next: AtomicU64::new(1),
            turn: tokio::sync::Semaphore::new(1),
            queued: Arc::default(),
        };
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
                match (message.get("id"), message.get("method")) {
                    // A request of the server's own, which a device doesn't answer.
                    (Some(id), Some(_)) => {
                        let refusal = json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": "not offered"}});
                        let _ = write(&stdin, &refusal).await;
                    }
                    (Some(id), None) => {
                        let sender = id.as_u64().and_then(|id| waiting.lock().expect("no panics").remove(&id));
                        if let Some(sender) = sender {
                            let _ = sender.send(message);
                        }
                    }
                    _ => {}
                }
            }
            // Its program ended: whatever was asked is answered by the dropped senders.
            waiting.lock().expect("no panics").clear();
        });
        let about = json!({"protocolVersion": PROTOCOL, "capabilities": {}, "clientInfo": {"name": "one", "version": crate::build()}});
        server.request("initialize", about).await?;
        server.write(&json!({"jsonrpc": "2.0", "method": "notifications/initialized"})).await?;
        Ok(server)
    }

    /// Calls the tool `name` with `arguments`, and gives its result, MCP's `CallToolResult`.
    pub async fn call(&self, name: &str, arguments: Value) -> Result<Value> {
        self.request("tools/call", json!({"name": name, "arguments": arguments})).await
    }

    /// Asks the server `method` with `params`, and gives its result, or its error as one.
    pub async fn request(&self, method: &str, params: Value) -> Result<Value> {
        let queued = Queued(self.queued.clone());
        if self.queued.fetch_add(1, Ordering::Relaxed) >= QUEUE {
            bail!("it's busy with {QUEUE} requests waiting already: try again in a moment");
        }
        let _turn = self.turn.acquire().await.context("the MCP server stopped")?;
        drop(queued);
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (sender, answer) = oneshot::channel();
        self.waiting.lock().expect("no panics").insert(id, sender);
        let _asked = Asked { id, waiting: self.waiting.clone(), stdin: self.stdin.clone() };
        self.write(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})).await?;
        let mut answer = answer.await.context("the MCP server stopped before it answered")?;
        match answer.get_mut("error") {
            Some(error) => bail!("{}", error["message"].as_str().unwrap_or("the MCP server refused")),
            None => Ok(answer["result"].take()),
        }
    }

    async fn write(&self, message: &Value) -> Result<()> {
        write(&self.stdin, message).await
    }

    /// Whether its program still runs.
    pub async fn running(&self) -> bool {
        matches!(self.child.lock().await.try_wait(), Ok(None))
    }

    /// Stops its program, and what it started.
    pub async fn stop(&self) {
        self.kill_group();
        let mut child = self.child.lock().await;
        let _ = child.kill().await;
    }

    fn kill_group(&self) {
        // SAFETY: it only signals the group this server's program leads.
        #[cfg(unix)]
        if let Some(group) = self.group {
            unsafe { libc::killpg(group, libc::SIGKILL) };
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.kill_group();
    }
}

async fn write(stdin: &tokio::sync::Mutex<ChildStdin>, message: &Value) -> Result<()> {
    let mut line = message.to_string();
    line.push('\n');
    let mut stdin = stdin.lock().await;
    stdin.write_all(line.as_bytes()).await.context("the MCP server isn't running")?;
    stdin.flush().await.context("the MCP server isn't running")
}

/// An app's own MCP servers that run on this computer as programs of their own, over stdio, as the app's server says
/// (`mcp_call`): a build the app publishes, a `.tar.gz` fetched from its `url` and checked by its `sha256`, of which
/// `program` is the program to run, as an app's helper for a Mac is. The server names the build, so the computer runs
/// only one its own developer signed, as the One App is, as the helper of the app whose call its person signed
/// (`signed_as_ours`): a hacked server can name an old helper of that app's, and nothing of its own or another app's,
/// as Contacts' helper for a call of iMessage's. Each is started as it's first called, and
/// stopped once it's gone unused for ten minutes. A server acting for this computer's person may run one, as it may
/// run a command (Remote Shell): the computer is theirs.
#[derive(Default)]
pub struct Programs {
    running: tokio::sync::Mutex<HashMap<String, (Arc<Server>, std::time::Instant)>>,
}

/// How long a program may go unused before it's stopped.
const IDLE: std::time::Duration = std::time::Duration::from_secs(10 * 60);

impl crate::DeviceTools for Programs {
    fn app(&self) -> &'static str {
        "mcp"
    }

    fn call<'a>(&'a self, tool: &'a str, arguments: Value) -> futures_util::future::BoxFuture<'a, Result<Value>> {
        self.call_for(tool, arguments, None)
    }

    fn call_for<'a>(&'a self, tool: &'a str, arguments: Value, signed: Option<crate::signed::Call>) -> futures_util::future::BoxFuture<'a, Result<Value>> {
        Box::pin(async move {
            // The app whose call its person signed, whose helper alone it runs.
            let app = signed.as_ref().and_then(crate::signed::app).map(str::to_owned);
            let answer = match tool {
                "about" => Ok(json!({"name": crate::name(), "os": std::env::consts::OS})),
                // The program's own result, whole, which says what it couldn't do itself (`isError`).
                "call" => match app {
                    Some(app) => self.forward(&app, &arguments).await,
                    None => Err(anyhow::anyhow!("an app's program runs only for a call its person signed")),
                },
                _ => Err(anyhow::anyhow!("this computer has no tool mcp_{tool}")),
            };
            let answer = answer.unwrap_or_else(|why| json!({"error": format!("{why:#}")}));
            Ok(json!({"content": [{"type": "text", "text": answer.to_string()}], "structuredContent": answer}))
        })
    }

    /// A call of an app's tool its program answers, as the app's server asks it (`mcp_call`): the program's tool of the
    /// same name, with what the tool was called with.
    fn allows(&self, tool: &str, arguments: &Value, call: &crate::signed::Call) -> bool {
        tool == "call"
            && call.name.split_once('_').is_some_and(|(_, called)| arguments["tool"].as_str() == Some(called))
            && arguments.get("arguments").unwrap_or(&json!({})) == &call.arguments
    }
}

impl Programs {
    /// Calls the tool `arguments.tool` of `app`'s program `arguments.server` (its build's `url`, `sha256` and
    /// `program`) with `arguments.arguments`: its result, MCP's `CallToolResult`.
    pub async fn forward(&self, app: &str, arguments: &Value) -> Result<Value> {
        let server = &arguments["server"];
        let (Some(url), Some(sha), Some(program)) = (server["url"].as_str(), server["sha256"].as_str(), server["program"].as_str()) else {
            bail!("say the server's url, sha256 and program");
        };
        let tool = arguments["tool"].as_str().context("say which tool")?;
        let running = self.started(app, url, sha, program).await?;
        running.call(tool, arguments["arguments"].clone()).await
    }

    async fn started(&self, app: &str, url: &str, sha: &str, program: &str) -> Result<Arc<Server>> {
        // Kept by the app it's for, as it's checked to be its helper as it's unpacked.
        let built = format!("{app}/{sha}");
        let mut running = self.running.lock().await;
        running.retain(|_, (_, used)| used.elapsed() < IDLE);
        if let Some((server, used)) = running.get_mut(&built)
            && server.running().await
        {
            *used = std::time::Instant::now();
            return Ok(server.clone());
        }
        if !url.starts_with("https://") || sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            bail!("a server's build is fetched over https and checked by its SHA-256");
        }
        if app.is_empty() || !app.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') {
            bail!("{app} isn't an app's name");
        }
        let folder = crate::home()?.join("mcp").join(app).join(sha);
        if !folder.exists() {
            let body = crate::web()?.get(url).send().await?.error_for_status()?.bytes().await?;
            let got = crate::hex(&<sha2::Sha256 as sha2::Digest>::digest(&body));
            if got != sha {
                bail!("{url} isn't the build it should be: its SHA-256 isn't {sha}");
            }
            let writing = folder.with_extension("writing");
            let _ = std::fs::remove_dir_all(&writing);
            std::fs::create_dir_all(&writing)?;
            std::fs::write(writing.join("build.tar.gz"), &body)?;
            let unpacked = Command::new("tar").arg("-xzf").arg("build.tar.gz").current_dir(&writing).output().await?;
            if !unpacked.status.success() {
                bail!("couldn't unpack {url}: {}", String::from_utf8_lossy(&unpacked.stderr).trim());
            }
            std::fs::remove_file(writing.join("build.tar.gz"))?;
            // Checked as it's unpacked, before anything of it runs: `codesign` can't check an app whose program runs.
            signed_as_ours(&writing, program, app).await?;
            std::fs::rename(&writing, &folder)?;
        }
        let path = folder.join(program);
        if !path.starts_with(&folder) || program.split(['/', '\\']).any(|part| part == "..") {
            bail!("{program} isn't in its build");
        }
        let server = Arc::new(Server::start(Command::new(&path), &folder.with_extension("log")).await?);
        running.insert(built, (server.clone(), std::time::Instant::now()));
        Ok(server)
    }
}


/// Whether `program` in the build unpacked at `folder` is an app (`<name>.app/...`) that the developer who signed this
/// One App signed, with Apple's Developer ID, as macOS's `codesign` checks it, every file of it, as the helper of `app`
/// (its identifier `app.theone.<app>`): an app's helper for a Mac is (`tooling/mac-helper`). On another system, or a
/// One App nobody signed, no program is run.
async fn signed_as_ours(folder: &std::path::Path, program: &str, app: &str) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        let bundle = program.split('/').next().filter(|first| first.ends_with(".app")).context("an app's program for a Mac is in an app it signed")?;
        let team = own_team().await.context("this One App isn't signed by a developer, so it runs no app's program")?;
        let requirement = format!("=identifier \"{}\" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = \"{team}\"", identifier(app));
        let checked = Command::new("codesign").args(["--verify", "--strict", "--deep", "-R", &requirement]).arg(folder.join(bundle)).output().await?;
        if !checked.status.success() {
            bail!("{bundle} isn't {app}'s helper, signed by the One App's own developer, so it isn't run: {}", String::from_utf8_lossy(&checked.stderr).trim());
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (folder, program, app);
        bail!("an app's program runs only on a Mac, where its developer's signature is checked")
    }
}

/// The identifier an app's helper for a Mac is signed with (its `CFBundleIdentifier`, `tooling/mac-helper`), which no
/// other app's helper has.
pub fn identifier(app: &str) -> String {
    format!("app.theone.{app}")
}

/// The team that signed this One App, as `codesign` says it (`TeamIdentifier`), or none.
#[cfg(target_os = "macos")]
async fn own_team() -> Option<String> {
    static TEAM: tokio::sync::OnceCell<Option<String>> = tokio::sync::OnceCell::const_new();
    TEAM.get_or_init(|| async {
        let exe = std::env::current_exe().ok()?;
        let described = Command::new("codesign").args(["-dv", "--verbose=2"]).arg(&exe).output().await.ok()?;
        let said = String::from_utf8_lossy(&described.stderr).into_owned();
        said.lines().find_map(|line| line.strip_prefix("TeamIdentifier=")).filter(|team| *team != "not set").map(str::to_owned)
    })
    .await
    .clone()
}
